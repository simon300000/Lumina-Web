// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/kmeans_quantizer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Not ported yet: LUT-constrained K-Means, and masks with more than 500,000 selected pixels. They need
// numpy.allclose and numpy.linspace for int64, which are not in lib yet, and throw NotImplementedError.

import { getLogger } from "../../../api/structured_logging";
import { NotImplementedError, ValueError } from "../../../engine/errors";
import { KDTree } from "../../../lib/kdtree";
import { truncToUint8 } from "../../../lib/np_round";
import { union1d, unique } from "../../../lib/np_sort";
import type { ImageArray } from "../../../lib/types";
import {
  INTER_AREA,
  KMEANS_PP_CENTERS,
  TERM_CRITERIA_EPS,
  TERM_CRITERIA_MAX_ITER,
  type OpenCV,
} from "../../../wasm/opencv";
import { RGB_LOOKUP_BLOCK_PIXELS, packRgb24 } from "./color_histogram";

const log = getLogger("core.pipeline.processing_ops.kmeans_quantizer");

const KMEANS_PIXEL_THRESHOLD = 500_000;
const KMEANS_CACHE_MAX = 4;

interface CacheEntry {
  parameters: string;
  arrays: Uint8Array[];
  result: ImageArray;
}
/** Exact copies of the input and result of at most four calls, oldest first. Hits do not change the order. */
export const kmeansCache: CacheEntry[] = [];

const copyImage = (image: ImageArray): ImageArray => ({ ...image, data: image.data.slice() });

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function cachedQuantization(parameters: string, arrays: readonly Uint8Array[]): ImageArray | null {
  const entry = kmeansCache.find(
    (saved) => saved.parameters === parameters && saved.arrays.every((array, i) => sameBytes(arrays[i], array)),
  );
  return entry ? copyImage(entry.result) : null;
}

function storeQuantization(parameters: string, arrays: readonly Uint8Array[], result: ImageArray): void {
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
  { seed = 42, mask = null, lutLab = null, lutTree = null, useLutConstrained = false }: QuantizeOptions = {},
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
    throw new NotImplementedError("LUT-constrained K-Means is not ported yet");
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
    if (selected !== null) {
      throw new NotImplementedError("K-Means for more than 500,000 selected pixels is not ported yet");
    }
    const scale = Math.sqrt(totalPixels / KMEANS_PIXEL_THRESHOLD);
    const smallHeight = Math.trunc(height / scale);
    const smallWidth = Math.trunc(width / scale);
    log.debug(`Pre-scaling optimization: ${width}×${height} → ${smallWidth}×${smallHeight}`);
    const small = cv.resize(rgb, [smallWidth, smallHeight], INTER_AREA);
    cv.setRNGSeed(seed);
    const samples = { data: Float32Array.from(small.data), height: smallHeight * smallWidth, width: 3, channels: 1 };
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
