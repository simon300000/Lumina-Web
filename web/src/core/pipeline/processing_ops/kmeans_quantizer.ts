// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/kmeans_quantizer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { getLogger } from "../../../api/structured_logging";
import { ValueError } from "../../../engine/errors";
import { KDTree } from "../../../lib/kdtree";
import { allclose, linspaceInt64 } from "../../../lib/np_math";
import { RandomState, defaultRng } from "../../../lib/np_random";
import { mean, sum } from "../../../lib/np_reduce";
import { truncToUint8 } from "../../../lib/np_round";
import { bincount, union1d, unique } from "../../../lib/np_sort";
import type { ImageArray } from "../../../lib/types";
import {
  INTER_AREA,
  KMEANS_PP_CENTERS,
  TERM_CRITERIA_EPS,
  TERM_CRITERIA_MAX_ITER,
  type OpenCV,
} from "../../../wasm/opencv";
import { checkTaskCancelled } from "../../task_cancellation";
import { RGB_LOOKUP_BLOCK_PIXELS, packRgb24 } from "./color_histogram";
import { rgbToLab } from "./lut_color_matcher";

const log = getLogger("core.pipeline.processing_ops.kmeans_quantizer");

const KMEANS_PIXEL_THRESHOLD = 500_000;
const KMEANS_CACHE_MAX = 4;

type CacheArray = Uint8Array | Float64Array;
interface CacheEntry {
  parameters: string;
  arrays: CacheArray[];
  result: ImageArray;
}
/** Exact copies of the input and result of at most four calls, oldest first. Hits do not change the order. */
export const kmeansCache: CacheEntry[] = [];

const copyImage = (image: ImageArray): ImageArray => ({ ...image, data: image.data.slice() });

function sameValues(a: CacheArray, b: CacheArray): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function cachedQuantization(parameters: string, arrays: readonly CacheArray[]): ImageArray | null {
  const entry = kmeansCache.find(
    (saved) => saved.parameters === parameters && saved.arrays.every((array, i) => sameValues(arrays[i], array)),
  );
  return entry ? copyImage(entry.result) : null;
}

function storeQuantization(parameters: string, arrays: readonly CacheArray[], result: ImageArray): void {
  if (kmeansCache.length >= KMEANS_CACHE_MAX) kmeansCache.shift();
  kmeansCache.push({ parameters, arrays: arrays.map((array) => array.slice()), result: copyImage(result) });
}

/** Whether the pixels have at most `limit` colors, so K-Means is not needed. */
function hasFewColors(pixels: Uint8Array, limit: number): boolean {
  let keys = new Uint32Array(0);
  for (let start = 0; start < pixels.length; start += RGB_LOOKUP_BLOCK_PIXELS * 3) {
    const block = unique(packRgb24(pixels.subarray(start, start + RGB_LOOKUP_BLOCK_PIXELS * 3))).values;
    if (block.length > limit) return false;
    keys = union1d(keys, block) as Uint32Array<ArrayBuffer>;
    if (keys.length > limit) return false;
  }
  log.debug("K-Means skipped because unique RGB count is within budget", {
    event: "kmeans_low_unique_fast_path",
    unique_colors: keys.length,
    effective_n_colors: limit,
  });
  return true;
}

/** One reproducible random index from each of `sampleSize` contiguous parts. */
function stratifiedSampleIndices(populationSize: number, sampleSize: number, seed: number): Float64Array {
  // The values are int64, but they are at most the number of pixels, so numbers hold them exactly.
  const boundaries = Float64Array.from(linspaceInt64(0, populationSize, sampleSize + 1), Number);
  const widths = Float64Array.from({ length: sampleSize }, (_, i) => boundaries[i + 1] - boundaries[i]);
  const offsets = defaultRng(seed).integers(widths);
  return offsets.map((offset, i) => boundaries[i] + offset);
}

function takeRows<T extends CacheArray>(values: T, rows: ArrayLike<number>): T {
  const out = new (values.constructor as new (length: number) => T)(rows.length * 3);
  for (let i = 0; i < rows.length; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = values[rows[i] * 3 + c];
  return out;
}

/** The squared distance to the nearest center, and which one it is. */
function nearestCenterSq(points: Float64Array, centers: Float64Array): { distSq: Float64Array; labels: Int32Array } {
  const { distances, indices } = new KDTree(centers).query(points);
  return { distSq: distances.map((d) => d * d), labels: indices };
}

/** K-Means whose centers are always LUT entries. Every pixel gets a LUT color. */
function lutConstrainedQuantize(
  cv: OpenCV,
  rgb: ImageArray,
  nColors: number,
  seed: number,
  lutLab: Float64Array,
  lutRgb: Uint8Array,
): ImageArray {
  const { height, width } = rgb;
  const totalPixels = height * width;
  const lutCount = lutLab.length / 3;
  const k = Math.min(nColors, lutCount);
  if (k < nColors) {
    log.info(`LUT-Constrained K-Means: K clamped from ${nColors} to ${k} (LUT has ${lutCount} entries)`, {
      event: "lut_constrained_kmeans_k_clamped",
      requested_k: nColors,
      effective_k: k,
      lut_count: lutCount,
    });
  }
  if (k <= 0) return copyImage(rgb);

  const parameters = JSON.stringify(["lut", k, seed, height, width, rgb.channels]);
  const arrays = [rgb.data, lutLab, lutRgb];
  const cached = cachedQuantization(parameters, arrays);
  if (cached !== null) return cached;

  const finish = (data: Uint8Array): ImageArray => {
    const result = { data, height, width, channels: 3 };
    storeQuantization(parameters, arrays, result);
    return result;
  };
  // Upstream builds its own tree, so that its ties do not depend on the caller's tree.
  const lutTree = new KDTree(lutLab);
  if (k === lutCount) {
    log.info(
      `LUT-Constrained K-Means: direct LUT nearest-neighbor mapping because effective_k covers all ${lutCount} LUT entries`,
      { event: "lut_constrained_kmeans_direct_map", effective_k: k, lut_count: lutCount },
    );
    return finish(takeRows(lutRgb, lutTree.query(rgbToLab(cv, rgb.data)).indices));
  }

  const rng = new RandomState(seed);
  let work = rgb;
  if (totalPixels > KMEANS_PIXEL_THRESHOLD) {
    const scale = Math.sqrt(totalPixels / KMEANS_PIXEL_THRESHOLD);
    const size = [Math.trunc(width / scale), Math.trunc(height / scale)] as const;
    log.debug(`LUT-Constrained pre-scaling: ${width}x${height} -> ${size[0]}x${size[1]}`);
    work = cv.resize(rgb, size, INTER_AREA);
  }
  const workLab = rgbToLab(cv, work.data);
  const workCount = workLab.length / 3;

  const counts = Float64Array.from(bincount(lutTree.query(workLab).indices, lutCount), (n) => (n === 0 ? 1e-9 : n));
  const countSum = sum(counts);
  const probabilities = counts.map((n) => n / countSum);

  let bestCenters: Float64Array | null = null;
  let bestSse = Infinity;
  for (let attempt = 0; attempt < 3; attempt++) {
    const chosen = [rng.choice(lutCount, probabilities)];
    while (chosen.length < k) {
      checkTaskCancelled();
      const weighted = nearestCenterSq(lutLab, takeRows(lutLab, chosen)).distSq.map((d, i) => d * counts[i]);
      const total = sum(weighted);
      chosen.push(total <= 0 ? rng.choice(lutCount) : rng.choice(lutCount, weighted.map((w) => w / total)));
    }

    let centers = takeRows(lutLab, chosen);
    for (let iteration = 0; iteration < 20; iteration++) {
      checkTaskCancelled();
      const { labels } = nearestCenterSq(workLab, centers);
      const sizes = bincount(labels, k);
      const members = Array.from(sizes, (size) => new Float64Array(size * 3));
      const used = new Int32Array(k);
      for (let i = 0; i < workCount; i++) {
        const label = labels[i];
        members[label].set(workLab.subarray(i * 3, i * 3 + 3), used[label]);
        used[label] += 3;
      }
      const next = centers.slice();
      let anyChanged = false;
      for (let c = 0; c < k; c++) {
        let entry: number;
        if (sizes[c] === 0) {
          entry = rng.choice(lutCount);
          anyChanged = true;
        } else {
          const center = mean({ data: members[c], shape: [sizes[c], 3] }, 0);
          entry = lutTree.query(center).indices[0];
        }
        next.set(lutLab.subarray(entry * 3, entry * 3 + 3), c * 3);
      }
      const stable = !anyChanged && allclose(centers, next);
      centers = next;
      if (stable) break;
    }

    const sse = sum(nearestCenterSq(workLab, centers).distSq);
    if (sse < bestSse) {
      bestSse = sse;
      bestCenters = centers;
    }
  }
  if (bestCenters === null) return copyImage(rgb);

  const centersRgb = takeRows(lutRgb, lutTree.query(bestCenters).indices);
  const allLab = work === rgb ? workLab : rgbToLab(cv, rgb.data);
  return finish(takeRows(centersRgb, nearestCenterSq(allLab, bestCenters).labels));
}

export interface QuantizeOptions {
  seed?: number;
  /**
   * (height, width), nonzero for the pixels to quantize. Other pixels keep their color, do not train K-Means
   * and do not use one of the colors.
   */
  mask?: ImageArray | null;
  lutLab?: Float64Array | null;
  lutRgb?: Uint8Array | null;
  /** Only shows that a LUT is loaded. Upstream builds its own tree from `lutLab`. */
  lutTree?: KDTree | null;
  useLutConstrained?: boolean;
}

/**
 * Reduces an RGB image to at most `nColors` colors with K-Means (or only the pixels in `mask`). Large images
 * are reduced for training, and then every original pixel gets the nearest center.
 */
export function quantizeColors(
  cv: OpenCV,
  rgb: ImageArray,
  nColors: number,
  { seed = 42, mask = null, lutLab = null, lutRgb = null, lutTree = null, useLutConstrained = false }: QuantizeOptions = {},
): ImageArray {
  const { height, width, data } = rgb;
  let totalPixels = height * width;
  let selectedMask: Uint8Array | null = null;
  let selected: Uint8Array | null = null;
  if (mask !== null) {
    if (mask.height !== height || mask.width !== width) {
      throw new ValueError(
        `mask shape (${mask.height}, ${mask.width}) does not match RGB shape (${height}, ${width})`,
      );
    }
    let count = 0;
    for (let i = 0; i < totalPixels; i++) if (mask.data[i]) count++;
    // With every pixel selected, upstream works as if there were no mask.
    if (count < totalPixels) {
      selectedMask = new Uint8Array(totalPixels);
      selected = new Uint8Array(count * 3);
      for (let i = 0, to = 0; i < totalPixels; i++) {
        if (!mask.data[i]) continue;
        selectedMask[i] = 1;
        for (let c = 0; c < 3; c++) selected[to++] = data[i * 3 + c];
      }
      totalPixels = count;
    }
  }
  if (totalPixels === 0) return copyImage(rgb);

  if (useLutConstrained && lutLab !== null && lutLab.length > 0 && lutTree !== null) {
    if (selected !== null) throw new ValueError("mask is not supported with LUT-constrained K-Means");
    // Callers always pass both. This is a programming error, not one of upstream's errors.
    if (lutRgb === null) throw new Error("lutRgb is required with lutLab");
    return lutConstrainedQuantize(cv, rgb, nColors, seed, lutLab, lutRgb);
  }

  const k = Math.max(1, Math.min(nColors, totalPixels));
  if (k !== nColors) log.debug(`Clamping K-Means colors from ${nColors} to ${k} for ${totalPixels} pixels`);
  const pixels = selected ?? data;
  if (hasFewColors(pixels, k)) return copyImage(rgb);

  const parameters = JSON.stringify(["rgb", k, seed, height, width, rgb.channels, selected !== null]);
  const arrays = selected !== null && selectedMask !== null ? [selected, selectedMask] : [data];
  const cached = cachedQuantization(parameters, arrays);
  if (cached !== null) {
    if (selectedMask !== null) {
      for (let i = 0; i < selectedMask.length; i++) {
        if (!selectedMask[i]) for (let c = i * 3; c < i * 3 + 3; c++) cached.data[c] = data[c];
      }
    }
    return cached;
  }

  const started = performance.now();
  let labels: Int32Array;
  let centers: Float32Array;
  if (totalPixels > KMEANS_PIXEL_THRESHOLD) {
    let training: Uint8Array;
    if (selected !== null) {
      // Reducing the image would mix the selected pixels with the others.
      training = takeRows(selected, stratifiedSampleIndices(totalPixels, KMEANS_PIXEL_THRESHOLD, seed));
    } else {
      const scale = Math.sqrt(totalPixels / KMEANS_PIXEL_THRESHOLD);
      const size = [Math.trunc(width / scale), Math.trunc(height / scale)] as const;
      log.debug(`Pre-scaling optimization: ${width}×${height} → ${size[0]}×${size[1]}`);
      training = cv.resize(rgb, size, INTER_AREA).data;
    }
    cv.setRNGSeed(seed);
    const samples = { data: Float32Array.from(training), height: training.length / 3, width: 3, channels: 1 };
    const criteria = [TERM_CRITERIA_EPS + TERM_CRITERIA_MAX_ITER, 50, 0.5] as const;
    centers = cv.kmeans(samples, k, null, criteria, 5, KMEANS_PP_CENTERS).centers.data;
    labels = new KDTree(centers).query(pixels).indices;
  } else {
    cv.setRNGSeed(seed);
    const samples = { data: Float32Array.from(pixels), height: totalPixels, width: 3, channels: 1 };
    const criteria = [TERM_CRITERIA_EPS + TERM_CRITERIA_MAX_ITER, 100, 0.2] as const;
    const result = cv.kmeans(samples, k, null, criteria, 10, KMEANS_PP_CENTERS);
    labels = result.labels;
    centers = result.centers.data;
  }

  const colors = truncToUint8(centers);
  const result = copyImage(rgb);
  for (let i = 0, next = 0; i < height * width; i++) {
    if (selectedMask !== null && !selectedMask[i]) continue;
    const color = labels[next++] * 3;
    for (let c = 0; c < 3; c++) result.data[i * 3 + c] = colors[color + c];
  }
  log.debug(`⏱️ Total quantization: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  storeQuantization(parameters, arrays, result);
  return result;
}
