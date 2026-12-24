// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/lut_color_matcher.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Not ported yet: match_colors_to_lut and the native model fallback. They need predictive_lut.

import { ValueError } from "../../../engine/errors";
import { KDTree } from "../../../lib/kdtree";
import { isclose } from "../../../lib/np_math";
import { norm } from "../../../lib/np_reduce";
import { argsort, searchsorted } from "../../../lib/np_sort";
import type { NpyArray } from "../../../lib/npy";
import type { ImageArray } from "../../../lib/types";
import { COLOR_BGR2Lab, COLOR_RGB2BGR, type OpenCV } from "../../../wasm/opencv";
import type { HueAwareColorMatcher } from "../../color_matching_hue_aware";
import type { MaterialMatrix } from "../../recipe_order";
import { checkTaskCancelled } from "../../task_cancellation";

const TIE_DISTANCE_ATOL = 1e-12;
const NEUTRAL_INPUT_CHROMA_MAX = 4.0;
const NEUTRAL_CANDIDATE_CHROMA_MAX = 8.0;
const NEUTRAL_QUERY_K = 128;
const NEUTRAL_LIGHTNESS_SLACK = 72.0;
const NEUTRAL_DISTANCE_RATIO = 3.0;
const NEUTRAL_DISTANCE_SLACK = 16.0;
const NEUTRAL_CHROMA_SCORE_WEIGHT = 4.0;

/** LUT colors, three values each, with the dtype of their file. */
export type LutColors = Extract<
  NpyArray,
  { dtype: "uint8" | "int8" | "uint16" | "int16" | "uint32" | "int32" | "uint64" | "int64" }
>;

/** value.astype(np.int32): keeps the lowest 32 bits. */
const toInt32 = (value: number | bigint): number =>
  typeof value === "bigint" ? Number(BigInt.asIntN(32, value)) : value | 0;

/** OpenCV's 8-bit Lab values as float64. Other integer types first become uint8, which keeps the lowest 8 bits. */
export function rgbToLab(cv: OpenCV, rgb: LutColors | Uint8Array): Float64Array {
  const values: ArrayLike<number | bigint> = rgb instanceof Uint8Array ? rgb : rgb.data;
  const data = values instanceof Uint8Array ? values : new Uint8Array(values.length);
  if (data !== values) for (let i = 0; i < data.length; i++) data[i] = toInt32(values[i]);
  const image = { data, height: 1, width: data.length / 3, channels: 3 };
  return Float64Array.from(cv.cvtColor(cv.cvtColor(image, COLOR_RGB2BGR), COLOR_BGR2Lab).data);
}

/** Lightness and chroma. Upstream also computes the hue but does not use it here. */
function lightnessAndChroma(lab: ArrayLike<number>, row: number): [lightness: number, chroma: number] {
  const a = lab[row * 3 + 1] - 128.0;
  const b = lab[row * 3 + 2] - 128.0;
  return [lab[row * 3], Math.sqrt(a * a + b * b)];
}

/**
 * Among LUT entries at the same Lab distance, selects the one nearest in RGB, and then the lowest index.
 * `uniqueLab` and `lutLab` are both float64 (database) or both float32 (predictive).
 */
export function breakNearestTiesByRgbDistance<T extends Float32Array | Float64Array>(
  uniqueColors: Uint8Array,
  uniqueLab: T,
  lutLab: T,
  lutRgb: LutColors | null,
  tree: KDTree,
  distances: Float64Array,
  indices: Int32Array,
): Int32Array {
  const count = uniqueLab.length / 3;
  if (lutLab.length / 3 <= 1 || count === 0) return indices;

  const neighbours = tree.query(uniqueLab, 2).distances;
  const second = Float64Array.from({ length: count }, (_, row) => neighbours[row * 2 + 1]);
  const close = isclose(second, distances, { rtol: 0.0, atol: TIE_DISTANCE_ATOL });
  const resolved = indices.slice();
  const colors: ArrayLike<number | bigint> | null = lutRgb && lutRgb.data.length === lutLab.length ? lutRgb.data : null;

  for (let row = 0; row < count; row++) {
    if (!close[row] || !Number.isFinite(second[row])) continue;
    checkTaskCancelled();
    const point = uniqueLab.subarray(row * 3, row * 3 + 3);
    const candidates = tree.queryBallPoint(point, distances[row] + TIE_DISTANCE_ATOL);
    if (candidates.length <= 1) continue;

    // Float32 values stay float32, and so do their differences and norms.
    const size = candidates.length * 3;
    const differences = lutLab instanceof Float32Array ? new Float32Array(size) : new Float64Array(size);
    for (let i = 0; i < size; i++) {
      differences[i] = lutLab[candidates[Math.floor(i / 3)] * 3 + (i % 3)] - point[i % 3];
    }
    const candidateDistances = norm({ data: differences, shape: [candidates.length, 3] }, 1);
    // distances[row] is a np.float64, which unlike a Python float does not become float32. So it must
    // be an array, not a number.
    const tied = isclose(candidateDistances, Float64Array.of(distances[row]), { rtol: 0.0, atol: TIE_DISTANCE_ATOL });
    const entries = candidates.filter((_, i) => tied[i]);
    if (entries.length <= 1) continue;

    let best = Infinity;
    for (const entry of entries) {
      let distance = 0;
      if (colors !== null) {
        for (let c = 0; c < 3; c++) {
          // int32 differences and squares wrap; the sum is int64.
          const delta = (toInt32(colors[entry * 3 + c]) - uniqueColors[row * 3 + c]) | 0;
          distance += Math.imul(delta, delta);
        }
      }
      if (distance < best || (distance === best && entry < resolved[row])) {
        best = distance;
        resolved[row] = entry;
      }
    }
  }
  return resolved;
}

/** For nearly gray colors, prefers a nearby LUT entry that is nearly gray too. */
function preferAchromaticMatches(
  uniqueLab: Float64Array,
  lutLab: Float64Array,
  tree: KDTree,
  distances: Float64Array,
  indices: Int32Array,
): Int32Array {
  const lutCount = lutLab.length / 3;
  if (lutCount <= 1 || uniqueLab.length === 0) return indices;
  const rows: number[] = [];
  for (let row = 0; row < uniqueLab.length / 3; row++) {
    if (lightnessAndChroma(uniqueLab, row)[1] <= NEUTRAL_INPUT_CHROMA_MAX) rows.push(row);
  }
  if (rows.length === 0) return indices;

  const k = Math.min(NEUTRAL_QUERY_K, lutCount);
  const resolved = indices.slice();
  for (const row of rows) {
    checkTaskCancelled();
    // Consider every LUT row within the k-th neighbour distance: widen the query until a tie at that boundary
    // is complete, because the tree lists equal distances in a build-dependent order. Upstream widens all rows
    // together; rows beyond the cutoff are not candidates, so the result is the same.
    const point = uniqueLab.subarray(row * 3, row * 3 + 3);
    let queryK = Math.min(k + 1, lutCount);
    let neighbours = tree.query(point, queryK);
    const cutoff = neighbours.distances[k - 1] + TIE_DISTANCE_ATOL;
    while (queryK < lutCount && neighbours.distances[queryK - 1] <= cutoff) {
      queryK = Math.min(2 * queryK, lutCount);
      neighbours = tree.query(point, queryK);
    }
    const [lightness] = lightnessAndChroma(uniqueLab, row);
    const allowedLightness = Math.max(NEUTRAL_LIGHTNESS_SLACK, distances[row] * NEUTRAL_DISTANCE_RATIO);
    const allowedDistance = distances[row] * NEUTRAL_DISTANCE_RATIO + NEUTRAL_DISTANCE_SLACK;
    let best = Infinity;
    const scores = new Float64Array(queryK).fill(Infinity);
    for (let i = 0; i < queryK; i++) {
      const [candidateLightness, chroma] = lightnessAndChroma(lutLab, neighbours.indices[i]);
      if (
        neighbours.distances[i] <= cutoff &&
        chroma <= NEUTRAL_CANDIDATE_CHROMA_MAX &&
        Math.abs(candidateLightness - lightness) <= allowedLightness &&
        neighbours.distances[i] <= allowedDistance
      ) {
        scores[i] = neighbours.distances[i] + chroma * NEUTRAL_CHROMA_SCORE_WEIGHT;
        best = Math.min(best, scores[i]);
      }
    }
    if (best === Infinity) continue;
    // Duplicate LUT colors take the lowest index, like the ties of the nearest match.
    let lowest = lutCount;
    for (let i = 0; i < queryK; i++) {
      if (scores[i] <= best + TIE_DISTANCE_ATOL) lowest = Math.min(lowest, neighbours.indices[i]);
    }
    resolved[row] = lowest;
  }
  return resolved;
}

export interface DbMatchOptions {
  lutLab: Float64Array;
  /** Of `lutLab`. */
  tree: KDTree | null;
  lutRgb?: LutColors | null;
  /** For predictive matching: both sets of colors in the runtime's float32 Lab encoding. */
  runtimeLab?: { unique: Float32Array; lut: Float32Array } | null;
  /** Prefers LUT colors with a similar hue; then there is no tie-breaking. */
  hueMatcher?: HueAwareColorMatcher | null;
}

/** The nearest LUT entry of each color, and its Lab distance as float32. */
export function matchColorsToDb(
  cv: OpenCV,
  uniqueColors: Uint8Array,
  { lutLab, tree, lutRgb = null, runtimeLab = null, hueMatcher = null }: DbMatchOptions,
): { indices: Int32Array; distances: Float32Array } {
  if (uniqueColors.length === 0) return { indices: new Int32Array(0), distances: new Float32Array(0) };

  if (runtimeLab !== null) {
    if (lutRgb === null || lutRgb.data.length === 0) {
      throw new ValueError("lut_rgb is required for native DB matching in runtime Lab space");
    }
    const runtimeTree = new KDTree(runtimeLab.lut);
    const { distances, indices } = runtimeTree.query(runtimeLab.unique);
    return {
      indices: breakNearestTiesByRgbDistance(
        uniqueColors, runtimeLab.unique, runtimeLab.lut, lutRgb, runtimeTree, distances, indices,
      ),
      distances: Float32Array.from(distances),
    };
  }

  const uniqueLab = rgbToLab(cv, uniqueColors);
  if (hueMatcher !== null) {
    const indices = hueMatcher.matchColorsBatch(uniqueColors, 32);
    const differences = uniqueLab.map((value, i) => value - lutLab[indices[Math.floor(i / 3)] * 3 + (i % 3)]);
    const distances = norm({ data: differences, shape: [indices.length, 3] }, 1);
    return { indices, distances: Float32Array.from(distances) };
  }
  if (tree === null) throw new ValueError("KDTree is required for DB LUT matching");
  const { distances, indices } = tree.query(uniqueLab);
  const resolved = breakNearestTiesByRgbDistance(uniqueColors, uniqueLab, lutLab, lutRgb, tree, distances, indices);
  return {
    indices: preferAchromaticMatches(uniqueLab, lutLab, tree, distances, resolved),
    distances: Float32Array.from(distances),
  };
}

/** array[rows] for rows of `size` values, in the same dtype. */
function takeRows<T extends LutColors | MaterialMatrix>(
  array: T,
  rows: Int32Array,
  size: number,
  shape: number[],
): T {
  const source = array.data as unknown as { [index: number]: number };
  const data = new (array.data.constructor as new (length: number) => typeof source)(rows.length * size);
  for (let i = 0, to = 0; i < rows.length; i++) {
    for (let j = 0, from = rows[i] * size; j < size; j++) data[to++] = source[from++];
  }
  return { dtype: array.dtype, shape, data } as unknown as T;
}

/**
 * The LUT color and recipe of each pixel. `uniqueColors` has every color of the image, three values each,
 * and `uniqueMatch` has the LUT row of each one. The results keep the dtypes of `lutRgb` and `refStacks`.
 */
export function mapPixelsToLut(
  quantizedImage: ImageArray,
  uniqueColors: Uint8Array,
  uniqueMatch: Int32Array,
  lutRgb: LutColors,
  refStacks: MaterialMatrix,
): { matchedRgb: LutColors; materialMatrix: MaterialMatrix } {
  const { height, width } = quantizedImage;
  const pack = (data: Uint8Array, count: number): Int32Array =>
    Int32Array.from({ length: count }, (_, i) => data[3 * i] * 65536 + data[3 * i + 1] * 256 + data[3 * i + 2]);
  const codes = pack(uniqueColors, uniqueMatch.length);
  const order = argsort(codes);
  const positions = searchsorted(
    Int32Array.from(order, (i) => codes[i]),
    pack(quantizedImage.data, height * width),
  );
  const rows = positions.map((position) => uniqueMatch[order[position]]);
  const layers = refStacks.shape[1];
  return {
    matchedRgb: takeRows(lutRgb, rows, 3, [height, width, 3]),
    materialMatrix: takeRows(refStacks, rows, layers, [height, width, layers]),
  };
}
