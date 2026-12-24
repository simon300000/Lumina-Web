// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_dynamic_solver.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Exact dynamic-layer material candidate search: a catalog of every candidate recipe of each allowed layer count
// (padded with the backing material to the maximum width, one row per exact sRGB colour), searched exhaustively with
// CIEDE2000 for the best candidate at every layer cap.
//
// Arrays are flat and row-major like NumPy's C order. Functions that need OpenCV (rgb_to_lab) take it first.
//
// Search engines: upstream has a compiled kernel (lumina-kernels, production, "native") and a chunked NumPy path
// ("numpy"). Both find the lowest (ΔE, catalog index) per layer cap; they differ only in how `x ** 7` is computed
// (the kernel multiplies, NumPy calls pow). Here one kernel does both: searchDynamicCatalogExact() multiplies and reports
// "native", or with `preferNative: false` the NumPy arithmetic and "numpy". The match cache therefore keeps upstream's
// "native-then-numpy" policy, so its files and upstream's are interchangeable.
//
// Differences: report_worker_stage (worker diagnostics) is not ported. Upstream splits the targets over threads
// with its task-parallelism plan; here a TaskContext with more than one thread splits them over helper Workers
// ("material.dynamic_search"), which gives the same arrays. Python's distinction between 5 and 5.0 does not exist
// in JavaScript, so an integral number is accepted wherever upstream wants an int.
import { BrokenProcessPool } from "../engine/compute_client";
import { PyTypeError, ValueError } from "../engine/errors";
import { type TaskContext, transferResult } from "../engine/tasks";
import { atan2 } from "../lib/atan2";
import { average } from "../lib/np_reduce";
import { pow7 } from "../lib/pow7";
import { pyStr, pyTypeName } from "../lib/py_builtins";
import { degrees, floatMod, radians } from "../lib/py_math";
import { PyFloat, toNumber } from "../lib/python_json";
import type { OpenCV } from "../wasm/opencv";
import { MaterialSolverCache, canonicalPaletteOrder } from "./material_cache";
import { MaterialCandidateRuntime, PREVIEW_SAFE_CANDIDATE_BUDGET } from "./material_candidate_cache";
import { type MaterialParams, forwardBatchModel, linearToSrgbUint8, rgbToLab } from "./material_color_solver";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "./material_dynamic_errors";
import type { DynamicCatalogCacheResult } from "./material_dynamic_catalog_cache";
import { loadDynamicCandidateRuntime } from "./material_lut_provider";
import { TaskCancelled } from "./task_cancellation";

export { DynamicMaterialCandidateError, DynamicMaterialSolverError };

export const MIN_DYNAMIC_LAYER_COUNT = 5;
export const MAX_DYNAMIC_LAYER_COUNT = 30;
const DYNAMIC_REFERENCE_LAYER_SPAN = 6; // 5..10
const DYNAMIC_MIN_PER_LAYER_BUDGET = 131_072;
const CATALOG_BUILD_BLOCK_ROWS = 65_536;
const MIN_PARALLEL_SEARCH_COMPARISONS = 10_000;

/** An array with its NumPy shape, in C order. */
export interface ShapedArray {
  readonly data: ArrayLike<number>;
  readonly shape: readonly number[];
}

const shapeRepr = (shape: readonly number[]) => (shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`);
const isPyInt = (value: unknown) =>
  typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));
const isPyReal = (value: unknown) => typeof value === "number" || typeof value === "bigint" || value instanceof PyFloat;

/** `isinstance(value, MaterialParams)`. */
export function isMaterialParams(value: unknown): value is MaterialParams {
  const m = value as MaterialParams | null;
  return typeof m === "object" && m !== null && m.E instanceof Float64Array && m.k instanceof Float64Array
    && m.C0_white instanceof Float64Array && typeof m.name === "string";
}

/** Errors that must reach the task runner unchanged (cancellation, a lost Worker), never a candidate failure. */
export function isTaskFailure(error: unknown): boolean {
  return error instanceof TaskCancelled || error instanceof BrokenProcessPool;
}

// ---------------------------------------------------------------------------- data classes

/** Configure exact dynamic material-layer selection. */
export class DynamicMaterialSolveConfig {
  readonly min_layer_count: number;
  readonly max_layer_count: number;
  readonly delta_e00_tolerance: number;

  constructor(minLayerCount: number, maxLayerCount: number, deltaE00Tolerance: number) {
    const minimum = validateLayerBound(minLayerCount, "min_layer_count");
    const maximum = validateLayerBound(maxLayerCount, "max_layer_count");
    if (minimum > maximum) throw new ValueError("min_layer_count must not exceed max_layer_count");
    if (!isPyReal(deltaE00Tolerance)) throw new PyTypeError("delta_e00_tolerance must be a real number");
    const tolerance = toNumber(deltaE00Tolerance);
    if (!Number.isFinite(tolerance)) throw new ValueError("delta_e00_tolerance must be finite");
    if (!(tolerance >= 0.0 && tolerance <= 5.0)) throw new ValueError("delta_e00_tolerance must be between 0 and 5");
    this.min_layer_count = minimum;
    this.max_layer_count = maximum;
    this.delta_e00_tolerance = tolerance;
    Object.freeze(this);
  }
}

/** Immutable identity of an exact search universe in caller material order (floats are Python floats). */
export interface DynamicMaterialSolveSignature {
  readonly material_fingerprints: readonly string[];
  readonly backing_material_index: number;
  readonly substrate: string;
  readonly layer_height_mm: number;
  readonly min_layer_count: number;
  readonly max_layer_count: number;
  readonly candidate_budget: number;
  readonly delta_e00_tolerance: number;
  readonly algorithm_version: string;
  readonly catalog_algorithm_version: string;
  readonly candidate_source_version: string;
  readonly catalog_fingerprint: string;
  readonly search_engine_policy: string;
}

/** The exact match available at one effective-layer cap. */
export interface DynamicMaterialLayerOption {
  readonly max_effective_layer_count: number;
  readonly actual_layer_count: number;
  readonly matched_srgb: readonly [number, number, number];
  /** Unpadded Bottom-to-Top recipe. */
  readonly actual_recipe_bottom_to_top: readonly number[];
  /** Maximum-width Bottom-to-Top print recipe. */
  readonly print_recipe_bottom_to_top: readonly number[];
  readonly delta_e00: number;
}

/** Dynamic-layer choices for one target color. */
export interface DynamicMaterialColorMatch {
  readonly target_srgb: readonly [number, number, number];
  /** Earliest option within tolerance. */
  readonly selected: DynamicMaterialLayerOption;
  /** Exact best option across the full range. */
  readonly best_range: DynamicMaterialLayerOption;
  readonly fixed_max_delta_e00: number;
  readonly delta_e00_sacrifice: number;
  readonly layer_cap_options: readonly DynamicMaterialLayerOption[];
}

export interface DynamicMaterialSolveResult {
  readonly matches: readonly DynamicMaterialColorMatch[];
  readonly engine: string;
  readonly candidate_count_before_dedup: number;
  readonly candidate_count_after_dedup: number;
  readonly layer_counts: readonly number[];
}

export interface MaterialLayerBenefitPoint {
  readonly max_effective_layer_count: number;
  readonly weighted_mean_delta_e00: number;
  readonly marginal_delta_e00_reduction: number;
}

export interface DynamicCandidateCatalogInit {
  /** (U, 3) unique scored sRGB rows. */
  readonly score_srgb: Uint8Array;
  /** (U, 3) Lab of score_srgb (rgb_to_lab). */
  readonly score_lab: Float64Array;
  /** (U, recipe_width) fixed-width Bottom-to-Top recipes. */
  readonly print_recipes: Int32Array;
  readonly recipe_width: number;
  /** (U,) shortest actual recipe length of each colour. */
  readonly minimum_actual_layer_counts: Int16Array;
  /** (U,) 0/1: some source row of the colour was built at the catalog maximum. */
  readonly max_layer_reachable: Uint8Array;
  /** (U,) retained source-row indices. */
  readonly source_indices: BigInt64Array;
}

/** Lossless catalog of scored material candidates. */
export class DynamicCandidateCatalog implements DynamicCandidateCatalogInit {
  readonly score_srgb: Uint8Array;
  readonly score_lab: Float64Array;
  readonly print_recipes: Int32Array;
  readonly recipe_width: number;
  readonly minimum_actual_layer_counts: Int16Array;
  readonly max_layer_reachable: Uint8Array;
  readonly source_indices: BigInt64Array;

  constructor(init: DynamicCandidateCatalogInit) {
    this.score_srgb = init.score_srgb instanceof Uint8Array ? init.score_srgb : Uint8Array.from(init.score_srgb);
    this.score_lab = init.score_lab instanceof Float64Array ? init.score_lab : Float64Array.from(init.score_lab);
    this.print_recipes = init.print_recipes instanceof Int32Array ? init.print_recipes : Int32Array.from(init.print_recipes);
    this.recipe_width = init.recipe_width;
    this.minimum_actual_layer_counts = init.minimum_actual_layer_counts instanceof Int16Array
      ? init.minimum_actual_layer_counts : Int16Array.from(init.minimum_actual_layer_counts);
    this.max_layer_reachable = init.max_layer_reachable instanceof Uint8Array
      ? init.max_layer_reachable : Uint8Array.from(init.max_layer_reachable, Number);
    this.source_indices = init.source_indices instanceof BigInt64Array
      ? init.source_indices : BigInt64Array.from(init.source_indices as ArrayLike<bigint>);
    if (this.score_srgb.length % 3 !== 0) throw new ValueError("score_srgb must have shape (U, 3)");
    const rows = this.score_srgb.length / 3;
    if (this.score_lab.length !== rows * 3) throw new ValueError("score_lab must have shape (U, 3)");
    if (!Number.isInteger(this.recipe_width) || this.recipe_width < 0 || this.print_recipes.length !== rows * this.recipe_width) {
      throw new ValueError("print_recipes must have shape (U, max_layer_count)");
    }
    for (const name of ["minimum_actual_layer_counts", "max_layer_reachable", "source_indices"] as const) {
      if (this[name].length !== rows) throw new ValueError(`${name} must have shape (U,)`);
    }
    Object.freeze(this);
  }

  get row_count(): number {
    return this.score_srgb.length / 3;
  }

  /** Retained source rows in stable catalog order. */
  get stable_source_indices(): BigInt64Array {
    return this.source_indices;
  }
}

/** Exact per-layer-cap search results: (T, caps) frontiers and (T,) fixed-maximum baselines. */
export class ExactDynamicSearchResult {
  readonly cumulative_best_candidate_indices: BigInt64Array;
  readonly cumulative_best_delta_e00: Float64Array;
  readonly fixed_max_delta_e00: Float64Array;
  readonly target_count: number;
  readonly cap_count: number;
  readonly engine: string;

  constructor(init: {
    cumulative_best_candidate_indices: BigInt64Array; cumulative_best_delta_e00: Float64Array;
    fixed_max_delta_e00: Float64Array; target_count: number; cap_count: number; engine: string;
  }) {
    const { target_count: targets, cap_count: caps } = init;
    if (init.cumulative_best_candidate_indices.length !== targets * caps) {
      throw new ValueError("cumulative_best_candidate_indices must be two-dimensional");
    }
    if (init.cumulative_best_delta_e00.length !== targets * caps) {
      throw new ValueError("cumulative Delta-E00 values must match candidate indices");
    }
    if (init.fixed_max_delta_e00.length !== targets) throw new ValueError("fixed_max_delta_e00 must have shape (T,)");
    if (init.engine !== "native" && init.engine !== "numpy") {
      throw new ValueError("engine must be 'native', 'numba' or 'numpy'");
    };
    this.cumulative_best_candidate_indices = init.cumulative_best_candidate_indices;
    this.cumulative_best_delta_e00 = init.cumulative_best_delta_e00;
    this.fixed_max_delta_e00 = init.fixed_max_delta_e00;
    this.target_count = targets;
    this.cap_count = caps;
    this.engine = init.engine;
    Object.freeze(this);
  }

  get best_candidate_indices(): BigInt64Array {
    return this.cumulative_best_candidate_indices;
  }

  get best_delta_e00(): Float64Array {
    return this.cumulative_best_delta_e00;
  }

  get fixed_max_delta_e00_values(): Float64Array {
    return this.fixed_max_delta_e00;
  }

  get engine_name(): string {
    return this.engine;
  }
}

// ---------------------------------------------------------------------------- ΔE00 kernel

const POW_25_7 = 25.0 ** 7; // 6103515625, exact

/** `x ** 7` in the compiled kernel: repeated squaring, rounded after each product. */
function nativePow7(x: number): number {
  const square = x * x;
  return (x * square) * (square * square);
}

function deltaE00Components(
  lightness1: number, a1: number, b1: number, lightness2: number, a2: number, b2: number,
  seventh: (x: number) => number,
): number {
  const chroma1 = Math.sqrt(a1 * a1 + b1 * b1);
  const chroma2 = Math.sqrt(a2 * a2 + b2 * b2);
  const meanChroma = (chroma1 + chroma2) / 2.0;
  const meanChromaSeventh = seventh(meanChroma);
  const compensation = 0.5 * (1.0 - Math.sqrt(meanChromaSeventh / (meanChromaSeventh + POW_25_7)));

  const adjustedA1 = a1 * (1.0 + compensation);
  const adjustedA2 = a2 * (1.0 + compensation);
  const adjustedChroma1 = Math.sqrt(adjustedA1 * adjustedA1 + b1 * b1);
  const adjustedChroma2 = Math.sqrt(adjustedA2 * adjustedA2 + b2 * b2);
  const hue1 = floatMod(degrees(atan2(b1, adjustedA1)), 360.0);
  const hue2 = floatMod(degrees(atan2(b2, adjustedA2)), 360.0);

  const deltaLightness = lightness2 - lightness1;
  const deltaChroma = adjustedChroma2 - adjustedChroma1;
  const zero = adjustedChroma1 * adjustedChroma2 === 0.0;
  let deltaHueDegrees: number;
  if (zero) deltaHueDegrees = 0.0;
  else if (Math.abs(hue2 - hue1) <= 180.0) deltaHueDegrees = hue2 - hue1;
  else if (hue2 - hue1 > 180.0) deltaHueDegrees = hue2 - hue1 - 360.0;
  else deltaHueDegrees = hue2 - hue1 + 360.0;
  const deltaHue = 2.0 * Math.sqrt(adjustedChroma1 * adjustedChroma2) * Math.sin(radians(deltaHueDegrees / 2.0));

  const meanLightness = (lightness1 + lightness2) / 2.0;
  const meanAdjustedChroma = (adjustedChroma1 + adjustedChroma2) / 2.0;
  let meanHue: number;
  if (zero) meanHue = hue1 + hue2;
  else if (Math.abs(hue1 - hue2) <= 180.0) meanHue = (hue1 + hue2) / 2.0;
  else if (hue1 + hue2 < 360.0) meanHue = (hue1 + hue2 + 360.0) / 2.0;
  else meanHue = (hue1 + hue2 - 360.0) / 2.0;

  const hueRotation = 1.0
    - 0.17 * Math.cos(radians(meanHue - 30.0))
    + 0.24 * Math.cos(radians(2.0 * meanHue))
    + 0.32 * Math.cos(radians(3.0 * meanHue + 6.0))
    - 0.20 * Math.cos(radians(4.0 * meanHue - 63.0));
  const lightnessOffset = (meanLightness - 50.0) * (meanLightness - 50.0);
  const lightnessScale = 1.0 + (0.015 * lightnessOffset / Math.sqrt(20.0 + lightnessOffset));
  const chromaScale = 1.0 + 0.045 * meanAdjustedChroma;
  const hueScale = 1.0 + 0.015 * meanAdjustedChroma * hueRotation;

  const meanAdjustedChromaSeventh = seventh(meanAdjustedChroma);
  const rotationChroma = 2.0 * Math.sqrt(meanAdjustedChromaSeventh / (meanAdjustedChromaSeventh + POW_25_7));
  const hueOffset = (meanHue - 275.0) / 25.0;
  const rotationAngle = 30.0 * Math.exp(-(hueOffset * hueOffset));
  const rotationTerm = -Math.sin(radians(2.0 * rotationAngle)) * rotationChroma;

  const lightnessTerm = deltaLightness / lightnessScale;
  const chromaTerm = deltaChroma / chromaScale;
  const hueTerm = deltaHue / hueScale;
  return Math.sqrt(
    lightnessTerm * lightnessTerm + chromaTerm * chromaTerm + hueTerm * hueTerm + rotationTerm * chromaTerm * hueTerm,
  );
}

/** The colour difference in `kernels.search_exact()`, the production kernel. */
export function deltaE00ScalarComponents(
  lightness1: number, a1: number, b1: number, lightness2: number, a2: number, b2: number,
): number {
  return deltaE00Components(lightness1, a1, b1, lightness2, a2, b2, nativePow7);
}

/** One block of target rows for the exact search (also the "material.dynamic_search" task). */
export interface ExactSearchBlockPayload {
  /** (T, 3) target Lab. */
  targetLab: Float64Array;
  /** (U, 3) catalog Lab. */
  candidateLab: Float64Array;
  minimumActualLayerCounts: Int16Array;
  maxLayerReachable: Uint8Array;
  minLayerCount: number;
  maxLayerCount: number;
  engine: "native" | "numpy";
}

export interface ExactSearchBlock {
  /** (T, caps) best catalog index per cap, -1 when none. */
  indices: Int32Array;
  values: Float64Array;
  fixed: Float64Array;
}

/**
 * `kernels.search_exact()` / `_search_exact_numpy()`: for every target and cap, the lowest (ΔE, index) among
 * the candidates whose shortest recipe fits the cap; the fixed-maximum baseline is the lowest ΔE among the
 * max-reachable candidates. The best of each layer count is found first, then the caps take the running best.
 */
export function searchExactBlockTask(payload: ExactSearchBlockPayload, context?: TaskContext): ExactSearchBlock {
  const { targetLab, candidateLab, minimumActualLayerCounts: counts, maxLayerReachable: reachable } = payload;
  const minimum = payload.minLayerCount;
  const capCount = payload.maxLayerCount - minimum + 1;
  const seventh = payload.engine === "native" ? nativePow7 : pow7;
  const targetCount = targetLab.length / 3;
  const candidateCount = candidateLab.length / 3;
  const indices = new Int32Array(targetCount * capCount).fill(-1);
  const values = new Float64Array(targetCount * capCount).fill(Infinity);
  const fixed = new Float64Array(targetCount).fill(Infinity);
  const groupValues = new Float64Array(capCount);
  const groupIndices = new Int32Array(capCount);
  for (let t = 0; t < targetCount; t++) {
    context?.checkCancelled();
    const L = targetLab[3 * t]!;
    const a = targetLab[3 * t + 1]!;
    const b = targetLab[3 * t + 2]!;
    groupValues.fill(Infinity);
    groupIndices.fill(-1);
    let fixedValue = Infinity;
    for (let c = 0; c < candidateCount; c++) {
      const value = deltaE00Components(
        L, a, b, candidateLab[3 * c]!, candidateLab[3 * c + 1]!, candidateLab[3 * c + 2]!, seventh);
      const offset = Math.max(counts[c]!, minimum) - minimum;
      if (offset < capCount && (value < groupValues[offset]! || (value === groupValues[offset] && groupIndices[offset]! < 0))) {
        groupValues[offset] = value;
        groupIndices[offset] = c;
      }
      if (reachable[c] && value < fixedValue) fixedValue = value;
    }
    let bestValue = Infinity;
    let bestIndex = -1;
    for (let k = 0; k < capCount; k++) {
      const index = groupIndices[k]!;
      const value = groupValues[k]!;
      if (index >= 0 && (value < bestValue || (value === bestValue && (bestIndex < 0 || index < bestIndex)))) {
        bestValue = value;
        bestIndex = index;
      }
      indices[t * capCount + k] = bestIndex;
      values[t * capCount + k] = bestValue;
    }
    fixed[t] = fixedValue;
  }
  return transferResult({ indices, values, fixed });
}

// ---------------------------------------------------------------------------- validation

function validateLayerBound(value: unknown, name: string): number {
  if (typeof value === "boolean" || !isPyInt(value)) throw new PyTypeError(`${name} must be an integer`);
  const normalized = Number(value);
  if (!(normalized >= MIN_DYNAMIC_LAYER_COUNT && normalized <= MAX_DYNAMIC_LAYER_COUNT)) {
    throw new ValueError(`${name} must be between ${MIN_DYNAMIC_LAYER_COUNT} and ${MAX_DYNAMIC_LAYER_COUNT}`);
  }
  return normalized;
}

/** `_coerce_integral_array()`: the values, checked to be finite integers within [minimum, maximum]. */
function coerceIntegralArray(
  data: ArrayLike<number>, { name, minimum, maximum }: { name: string; minimum: number; maximum: number },
): ArrayLike<number> {
  const n = data.length;
  for (let i = 0; i < n; i++) if (!Number.isFinite(data[i])) throw new ValueError(`${name} must contain finite values`);
  for (let i = 0; i < n; i++) {
    if (data[i] !== Math.floor(data[i]!)) throw new ValueError(`${name} must contain integer-compatible values`);
  }
  for (let i = 0; i < n; i++) {
    if (data[i]! < minimum || data[i]! > maximum) throw new ValueError(`${name} values must be between ${minimum} and ${maximum}`);
  }
  return data;
}

function sameShape(shape: readonly number[], expected: readonly number[]): boolean {
  return shape.length === expected.length && shape.every((n, i) => n === expected[i]);
}

/** `_coerce_integral_array(target_srgb, ...)` of a (T, 3) array as uint8. */
function coerceTargets(targetSrgb: ShapedArray): Uint8Array {
  if (targetSrgb.shape.length !== 2 || targetSrgb.shape[1] !== 3) throw new ValueError("target_srgb must have shape (T, 3)");
  return Uint8Array.from(coerceIntegralArray(targetSrgb.data, { name: "target_srgb", minimum: 0, maximum: 255 }));
}

const packRow = (srgb: ArrayLike<number>, row: number) =>
  (srgb[3 * row]! << 16) | (srgb[3 * row + 1]! << 8) | srgb[3 * row + 2]!;

// ---------------------------------------------------------------------------- catalog and search

/**
 * `build_dynamic_candidate_catalog()`: one row per exact sRGB colour, in order of first appearance; each colour keeps
 * the source row with the fewest layers (the earliest on ties) and is max-reachable when any of its rows uses
 * `maxLayerCount` layers.
 */
export function buildDynamicCandidateCatalog(
  cv: OpenCV, scoreSrgb: ShapedArray, printRecipesBottomToTop: ShapedArray, actualLayerCounts: ShapedArray,
  maxLayerCount: number,
): DynamicCandidateCatalog {
  const normalizedMax = validateLayerBound(maxLayerCount, "max_layer_count");
  if (scoreSrgb.shape.length !== 2 || scoreSrgb.shape[1] !== 3) throw new ValueError("score_srgb must have shape (N, 3)");
  const rowCount = scoreSrgb.shape[0]!;
  if (rowCount === 0) throw new ValueError("score_srgb must contain at least one row");
  const rgb = Uint8Array.from(coerceIntegralArray(scoreSrgb.data, { name: "score_srgb", minimum: 0, maximum: 255 }));

  const expectedRecipeShape = [rowCount, normalizedMax];
  if (!sameShape(printRecipesBottomToTop.shape, expectedRecipeShape)) {
    throw new ValueError(`print_recipes_bottom_to_top must have shape ${shapeRepr(expectedRecipeShape)}`);
  }
  const recipes = Int32Array.from(coerceIntegralArray(printRecipesBottomToTop.data, {
    name: "print_recipes_bottom_to_top", minimum: 0, maximum: 2 ** 31 - 1,
  }));
  if (!sameShape(actualLayerCounts.shape, [rowCount])) throw new ValueError("actual_layer_counts must have shape (N,)");
  const counts = Int16Array.from(coerceIntegralArray(actualLayerCounts.data, {
    name: "actual_layer_counts", minimum: MIN_DYNAMIC_LAYER_COUNT, maximum: normalizedMax,
  }));

  // _deduplicate_catalog_rows(): the first row of a colour opens it; a later row replaces it only with fewer layers.
  const slot = new Map<number, number>();
  const retained: number[] = [];
  const reaches: number[] = [];
  for (let row = 0; row < rowCount; row++) {
    const key = packRow(rgb, row);
    const position = slot.get(key);
    if (position === undefined) {
      slot.set(key, retained.length);
      retained.push(row);
      reaches.push(counts[row] === normalizedMax ? 1 : 0);
    } else {
      if (counts[row]! < counts[retained[position]!]!) retained[position] = row;
      if (counts[row] === normalizedMax) reaches[position] = 1;
    }
  }
  const u = retained.length;
  const retainedRgb = new Uint8Array(u * 3);
  const retainedRecipes = new Int32Array(u * normalizedMax);
  const retainedCounts = new Int16Array(u);
  retained.forEach((row, i) => {
    retainedRgb.set(rgb.subarray(3 * row, 3 * row + 3), 3 * i);
    retainedRecipes.set(recipes.subarray(row * normalizedMax, (row + 1) * normalizedMax), i * normalizedMax);
    retainedCounts[i] = counts[row]!;
  });
  return new DynamicCandidateCatalog({
    score_srgb: retainedRgb, score_lab: rgbToLab(cv, retainedRgb), print_recipes: retainedRecipes,
    recipe_width: normalizedMax, minimum_actual_layer_counts: retainedCounts, max_layer_reachable: Uint8Array.from(reaches),
    source_indices: BigInt64Array.from(retained, BigInt),
  });
}

/** Split `count` rows into `parts` blocks like np.array_split. */
function arraySplitBounds(count: number, parts: number): [number, number][] {
  const size = Math.floor(count / parts);
  const extra = count % parts;
  const bounds: [number, number][] = [];
  let start = 0;
  for (let i = 0; i < parts; i++) {
    const end = start + size + (i < extra ? 1 : 0);
    bounds.push([start, end]);
    start = end;
  }
  return bounds;
}

/**
 * `search_dynamic_catalog_exact()`: exhaustive CIEDE2000 search of a catalog. With a TaskContext of more than one
 * thread, blocks of targets run as "material.dynamic_search" tasks (same results).
 */
export async function searchDynamicCatalogExact(
  cv: OpenCV, targetSrgb: ShapedArray, catalog: DynamicCandidateCatalog, minLayerCount: number, maxLayerCount: number,
  { preferNative = true, context }: { preferNative?: boolean; context?: TaskContext } = {},
): Promise<ExactDynamicSearchResult> {
  const normalizedMin = validateLayerBound(minLayerCount, "min_layer_count");
  const normalizedMax = validateLayerBound(maxLayerCount, "max_layer_count");
  if (normalizedMin > normalizedMax) throw new ValueError("min_layer_count must not exceed max_layer_count");
  if (!(catalog instanceof DynamicCandidateCatalog)) throw new PyTypeError("catalog must be a DynamicCandidateCatalog");
  if (catalog.row_count === 0) throw new ValueError("catalog must contain at least one candidate");
  const catalogMax = catalog.recipe_width;
  if (normalizedMax > catalogMax) throw new ValueError("max_layer_count exceeds the catalog recipe width");
  if (catalog.minimum_actual_layer_counts.some((n) => n < MIN_DYNAMIC_LAYER_COUNT || n > catalogMax)) {
    throw new ValueError("catalog minimum layer counts are outside its recipe bounds");
  }
  const targets = coerceTargets(targetSrgb);
  const targetCount = targets.length / 3;
  const targetLab = targetCount === 0 ? new Float64Array(0) : rgbToLab(cv, targets);
  const engine = preferNative ? "native" : "numpy";
  const capCount = normalizedMax - normalizedMin + 1;

  const payload = (lab: Float64Array): ExactSearchBlockPayload => ({
    targetLab: lab, candidateLab: catalog.score_lab, minimumActualLayerCounts: catalog.minimum_actual_layer_counts,
    maxLayerReachable: catalog.max_layer_reachable, minLayerCount: normalizedMin, maxLayerCount: normalizedMax, engine,
  });
  let blocks: ExactSearchBlock[];
  try {
    const workers = context === undefined ? 1 : Math.min(context.threads, targetCount);
    if (context !== undefined && workers > 1 && targetCount * catalog.row_count >= MIN_PARALLEL_SEARCH_COMPARISONS) {
      const payloads = arraySplitBounds(targetCount, workers).map(([start, end]) => payload(targetLab.slice(3 * start, 3 * end)));
      blocks = await context.map("material.dynamic_search", payloads);
    } else {
      blocks = [searchExactBlockTask(payload(targetLab), context)];
    }
  } catch (error) {
    if (isTaskFailure(error)) throw error;
    // Upstream tries the compiled kernel first and then NumPy; one kernel here stands for both.
    const failure = new DynamicMaterialSolverError(preferNative
      ? "exact dynamic search failed in both native and numpy engines"
      : "exact dynamic search failed in the numpy engine");
    failure.cause = error;
    throw failure;
  }
  const indices = new BigInt64Array(targetCount * capCount);
  const values = new Float64Array(targetCount * capCount);
  const fixed = new Float64Array(targetCount);
  let row = 0;
  for (const block of blocks) {
    block.indices.forEach((index, i) => { indices[row * capCount + i] = BigInt(index); });
    values.set(block.values, row * capCount);
    fixed.set(block.fixed, row);
    row += block.fixed.length;
  }
  return new ExactDynamicSearchResult({
    cumulative_best_candidate_indices: indices, cumulative_best_delta_e00: values, fixed_max_delta_e00: fixed,
    target_count: targetCount, cap_count: capCount, engine,
  });
}

// ---------------------------------------------------------------------------- catalog from runtimes

/** Called once per allowed layer count; returns `[runtime, diagnostic grid resolution]`. */
export type MaterialRuntimeLoader = (
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
) => unknown;

function candidateFailure(
  message: string,
  options: { layerCount: number; phase: string; targetSrgb?: readonly number[] | null; cause?: unknown },
): DynamicMaterialCandidateError {
  const error = new DynamicMaterialCandidateError(message, {
    layer_count: options.layerCount, phase: options.phase, target_srgb: options.targetSrgb ?? null,
  });
  if (options.cause !== undefined) error.cause = options.cause;
  return error;
}

/** `str(exc)`. */
const errorText = (error: unknown) => (error instanceof Error ? error.message : pyStr(error));

interface RecipeTable {
  readonly data: ArrayLike<number>;
  readonly rows: number;
}

const INTEGER_ARRAYS = [Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array];

/** `_normalize_runtime_recipe_table()` of a (rows, width) table. */
function normalizeRuntimeRecipeTable(
  data: ArrayLike<number> | BigInt64Array | BigUint64Array, shape: readonly number[],
  { layerCount, materialCount, phase }: { layerCount: number; materialCount: number; phase: string },
): RecipeTable {
  if (shape.length !== 2) {
    throw candidateFailure(`recipe table must be two-dimensional, got ${shapeRepr(shape)}`, { layerCount, phase });
  }
  if (shape[1] !== layerCount) {
    throw candidateFailure(`recipe width ${shape[1]} does not match layer count`, { layerCount, phase });
  }
  const rows = shape[0]!;
  if (rows === 0) return { data: new Int32Array(0), rows: 0 };
  const values: ArrayLike<number> = data instanceof BigInt64Array || data instanceof BigUint64Array
    ? Float64Array.from(data, Number) : data as ArrayLike<number>;
  try {
    if (INTEGER_ARRAYS.some((type) => data instanceof type) || data instanceof BigInt64Array || data instanceof BigUint64Array) {
      let low = Infinity;
      let high = -Infinity;
      for (let i = 0; i < values.length; i++) {
        low = Math.min(low, values[i]!);
        high = Math.max(high, values[i]!);
      }
      if (low < 0 || high >= materialCount) {
        throw new ValueError(`runtime recipes values must be between 0 and ${materialCount - 1}`);
      }
      return { data: values, rows };
    }
    const integral = new Int32Array(values.length);
    for (let start = 0; start < rows; start += CATALOG_BUILD_BLOCK_ROWS) {
      const end = Math.min(rows, start + CATALOG_BUILD_BLOCK_ROWS);
      const block = Array.prototype.slice.call(values, start * layerCount, end * layerCount) as number[];
      integral.set(coerceIntegralArray(block, { name: "runtime recipes", minimum: 0, maximum: materialCount - 1 }), start * layerCount);
    }
    return { data: integral, rows };
  } catch (error) {
    if (isTaskFailure(error)) throw error;
    throw candidateFailure(errorText(error), { layerCount, phase, cause: error });
  }
}

function concatTables(first: RecipeTable, second: RecipeTable, width: number): RecipeTable {
  const data = new Int32Array((first.rows + second.rows) * width);
  for (let i = 0; i < first.rows * width; i++) data[i] = first.data[i]!;
  for (let i = 0; i < second.rows * width; i++) data[first.rows * width + i] = second.data[i]!;
  return { data, rows: first.rows + second.rows };
}

/** `_runtime_recipes_canonical()`: the runtime's canonical recipe table, checked against the layer count. */
function runtimeRecipesCanonical(runtime: unknown, layerCount: number, materialCount: number): RecipeTable {
  let runtimeLayerCount: number;
  try {
    const metadata = (runtime as { metadata: Record<string, unknown> }).metadata;
    if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new PyTypeError(`'${pyTypeName(runtime)}' object has no attribute 'metadata'`);
    }
    if (!Object.hasOwn(metadata, "layer_count")) throw new ValueError("layer_count");
    const raw = metadata.layer_count;
    if (typeof raw === "boolean" || !isPyReal(raw)) throw new PyTypeError("runtime layer count must be an integer");
    const numeric = Number(raw instanceof PyFloat ? raw.value : raw);
    if (!Number.isFinite(numeric)) throw new ValueError("runtime layer count must be finite");
    if (numeric !== Math.floor(numeric)) throw new ValueError("runtime layer count must be integral");
    runtimeLayerCount = numeric;
  } catch (error) {
    if (isTaskFailure(error)) throw error;
    throw candidateFailure("runtime does not expose a valid layer count", {
      layerCount, phase: "runtime_metadata", cause: error,
    });
  }
  if (runtimeLayerCount !== layerCount) {
    throw candidateFailure(`runtime layer count is ${runtimeLayerCount}`, { layerCount, phase: "runtime_metadata" });
  }

  const options = { layerCount, materialCount };
  const widthOf = (length: number, rows: number) => (rows === 0 ? layerCount : length / rows);
  let recipes: RecipeTable;
  if (runtime instanceof MaterialCandidateRuntime) {
    const rows = runtime.validCellCount;
    recipes = normalizeRuntimeRecipeTable(runtime.candidateRecipes, [rows, widthOf(runtime.candidateRecipes.length, rows)], {
      ...options, phase: "candidate_recipes",
    });
  } else if (runtime instanceof MaterialSolverCache) {
    const rows = runtime.validCellCount;
    recipes = normalizeRuntimeRecipeTable(runtime.recipes, [rows, widthOf(runtime.recipes.length, rows)], {
      ...options, phase: "cache_recipes",
    });
    const uniform = runtime.uniformRecipes;
    if (uniform.data.length) {
      const table = normalizeRuntimeRecipeTable(uniform.data as ArrayLike<number>, uniform.shape, {
        ...options, phase: "cache_uniform_recipes",
      });
      recipes = concatTables(recipes, table, layerCount);
    }
  } else {
    throw candidateFailure(`unsupported runtime type ${pyTypeName(runtime)}`, { layerCount, phase: "runtime_type" });
  }
  if (recipes.rows === 0) {
    throw candidateFailure("runtime contains no candidate recipes", { layerCount, phase: "candidate_recipes" });
  }
  return recipes;
}

function layerOptionFromCatalog(
  catalog: DynamicCandidateCatalog, candidateIndex: number, layerCap: number, deltaE00: number,
): DynamicMaterialLayerOption {
  const actualCount = catalog.minimum_actual_layer_counts[candidateIndex]!;
  const width = catalog.recipe_width;
  const printRecipe = [...catalog.print_recipes.subarray(candidateIndex * width, (candidateIndex + 1) * width)];
  const srgb = catalog.score_srgb;
  return {
    max_effective_layer_count: layerCap,
    actual_layer_count: actualCount,
    matched_srgb: [srgb[3 * candidateIndex]!, srgb[3 * candidateIndex + 1]!, srgb[3 * candidateIndex + 2]!],
    actual_recipe_bottom_to_top: printRecipe.slice(-actualCount),
    print_recipe_bottom_to_top: printRecipe,
    delta_e00: deltaE00,
  };
}

type RecipeArray = Uint8Array | Uint16Array | Uint32Array;

/**
 * `_build_dynamic_candidate_catalog_from_runtimes()`: every layer count's runtime recipes, padded with the backing
 * material to `config.max_layer_count`, simulated with the full stack; a colour keeps its first recipe in ascending
 * layer order. Returns the catalog, the number of rows before deduplication and the layer counts.
 */
export async function buildDynamicCandidateCatalogFromRuntimes(
  cv: OpenCV, materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  config: DynamicMaterialSolveConfig, runtimeLoader: MaterialRuntimeLoader,
): Promise<[DynamicCandidateCatalog, number, number[]]> {
  // The canonical order can move the backing anywhere. Only the paint slots are enumerated; their recipes are mapped
  // back before the padding is simulated.
  const slots = [...materials.keys()].filter((index) => !materials[index]!.backing_only);
  const candidates = slots.map((index) => materials[index]!);
  const canonicalToUser = Int32Array.from(await canonicalPaletteOrder(candidates), (index) => slots[index]!);
  if (canonicalToUser.length !== candidates.length) throw new ValueError("canonical palette mapping has an invalid shape");
  const substrateLinear = substrate === "white" ? [1, 1, 1] : [0, 0, 0];
  const maximum = config.max_layer_count;
  const layerCounts: number[] = [];
  for (let n = config.min_layer_count; n <= maximum; n++) layerCounts.push(n);
  const retainedRecipes: RecipeArray[] = [];
  const retainedSrgb: Uint8Array[] = [];
  const retainedCounts: number[] = [];
  const retainedSources: number[] = [];
  // RGB8 has a fixed domain: first encounters in ascending layer order, and a separate bit for the fixed maximum.
  const seenColors = new Uint8Array(1 << 24);
  const reachesMaximum = new Uint8Array(1 << 24);
  const top = materials.length - 1;
  const RecipeType = top <= 0xff ? Uint8Array : top <= 0xffff ? Uint16Array : Uint32Array;
  let beforeCount = 0;

  for (const layerCount of layerCounts) {
    let loaded: unknown;
    try {
      loaded = await runtimeLoader(candidates, layerCount, layerHeightMm, substrate);
    } catch (error) {
      if (isTaskFailure(error)) throw error;
      throw candidateFailure(errorText(error), { layerCount, phase: "runtime_load", cause: error });
    }
    if (!Array.isArray(loaded) || loaded.length !== 2) {
      throw candidateFailure("runtime loader must return a two-item tuple", { layerCount, phase: "runtime_load" });
    }
    const runtime: unknown = loaded[0];
    if (runtime === null || runtime === undefined) {
      throw candidateFailure("runtime loader returned no runtime", { layerCount, phase: "runtime_load" });
    }
    const table = runtimeRecipesCanonical(runtime, layerCount, candidates.length);
    const padding = maximum - layerCount;
    for (let start = 0; start < table.rows; start += CATALOG_BUILD_BLOCK_ROWS) {
      const rows = Math.min(CATALOG_BUILD_BLOCK_ROWS, table.rows - start);
      const printed = new RecipeType(rows * maximum);
      for (let r = 0; r < rows; r++) {
        const base = r * maximum;
        printed.fill(backingIndex, base, base + padding);
        const source = (start + r) * layerCount;
        for (let j = 0; j < layerCount; j++) printed[base + padding + j] = canonicalToUser[table.data[source + j]!]!;
      }
      let srgb: Uint8Array;
      try {
        const simulated = forwardBatchModel({ shape: [rows, maximum], data: printed }, materials, layerHeightMm, substrateLinear);
        if (simulated.length !== rows * 3) throw new ValueError(`simulation returned shape (${simulated.length / 3}, 3)`);
        if (!simulated.every(Number.isFinite)) throw new ValueError("simulation returned non-finite colors");
        srgb = linearToSrgbUint8(simulated);
      } catch (error) {
        if (isTaskFailure(error)) throw error;
        throw candidateFailure(errorText(error), { layerCount, phase: "full_stack_simulation", cause: error });
      }
      const newPositions: number[] = [];
      for (let r = 0; r < rows; r++) {
        const key = packRow(srgb, r);
        if (layerCount === maximum) reachesMaximum[key] = 1;
        if (!seenColors[key]) {
          seenColors[key] = 1;
          newPositions.push(r);
        }
      }
      if (newPositions.length) {
        const recipes = new RecipeType(newPositions.length * maximum);
        const colors = new Uint8Array(newPositions.length * 3);
        newPositions.forEach((r, i) => {
          recipes.set(printed.subarray(r * maximum, (r + 1) * maximum), i * maximum);
          colors.set(srgb.subarray(3 * r, 3 * r + 3), 3 * i);
          retainedCounts.push(layerCount);
          retainedSources.push(beforeCount + r);
        });
        retainedRecipes.push(recipes);
        retainedSrgb.push(colors);
      }
      beforeCount += rows;
    }
  }

  if (retainedSrgb.length === 0) throw new ValueError("need at least one array to concatenate");
  const total = retainedCounts.length;
  const scoredSrgb = new Uint8Array(total * 3);
  const printRecipes = new Int32Array(total * maximum);
  let offset = 0;
  retainedSrgb.forEach((colors, i) => {
    scoredSrgb.set(colors, offset * 3);
    printRecipes.set(retainedRecipes[i]!, offset * maximum);
    offset += colors.length / 3;
  });
  const scoreLab = new Float64Array(total * 3);
  for (let start = 0; start < total; start += CATALOG_BUILD_BLOCK_ROWS) {
    const end = Math.min(total, start + CATALOG_BUILD_BLOCK_ROWS);
    scoreLab.set(rgbToLab(cv, scoredSrgb.subarray(3 * start, 3 * end)), 3 * start);
  }
  const reachable = new Uint8Array(total);
  for (let r = 0; r < total; r++) reachable[r] = reachesMaximum[packRow(scoredSrgb, r)]!;
  const catalog = new DynamicCandidateCatalog({
    score_srgb: scoredSrgb, score_lab: scoreLab, print_recipes: printRecipes, recipe_width: maximum,
    minimum_actual_layer_counts: Int16Array.from(retainedCounts), max_layer_reachable: reachable,
    source_indices: BigInt64Array.from(retainedSources, BigInt),
  });
  return [catalog, beforeCount, layerCounts];
}

function buildDynamicColorMatches(
  targets: Uint8Array, catalog: DynamicCandidateCatalog, search: ExactDynamicSearchResult,
  layerCounts: readonly number[], tolerance: number,
): DynamicMaterialColorMatch[] {
  const matches: DynamicMaterialColorMatch[] = [];
  const caps = search.cap_count;
  for (let t = 0; t < targets.length / 3; t++) {
    const target = [targets[3 * t]!, targets[3 * t + 1]!, targets[3 * t + 2]!] as const;
    const options: DynamicMaterialLayerOption[] = [];
    layerCounts.forEach((layerCap, capOffset) => {
      const candidateIndex = Number(search.cumulative_best_candidate_indices[t * caps + capOffset]);
      const deltaE00 = search.cumulative_best_delta_e00[t * caps + capOffset]!;
      if (candidateIndex < 0 || candidateIndex >= catalog.row_count || !Number.isFinite(deltaE00)) {
        throw candidateFailure("no candidate is available for this layer cap", {
          layerCount: layerCap, phase: "exact_search", targetSrgb: target,
        });
      }
      options.push(layerOptionFromCatalog(catalog, candidateIndex, layerCap, deltaE00));
    });
    const fixedMax = search.fixed_max_delta_e00[t]!;
    if (!Number.isFinite(fixedMax)) {
      throw candidateFailure("fixed maximum-layer baseline is unavailable", {
        layerCount: layerCounts[layerCounts.length - 1]!, phase: "fixed_max_baseline", targetSrgb: target,
      });
    }
    const bestRange = options[options.length - 1]!;
    const threshold = bestRange.delta_e00 + tolerance;
    const selected = options.find((option) => option.delta_e00 <= threshold)!;
    let sacrifice = selected.delta_e00 - bestRange.delta_e00;
    if (sacrifice < 0.0 && Math.abs(sacrifice) < 1e-12) sacrifice = 0.0;
    matches.push({
      target_srgb: target, selected, best_range: bestRange, fixed_max_delta_e00: fixedMax,
      delta_e00_sacrifice: sacrifice, layer_cap_options: options,
    });
  }
  return matches;
}

/**
 * `dynamic_per_layer_candidate_budget()`: ranges wider than the original 5..10 span share the total budget of six
 * runtimes (at least 131072 per layer); ranges of up to six layer counts keep the full budget.
 */
export function dynamicPerLayerCandidateBudget(candidateBudget: number, layerCountSpan: number): number {
  const budget = Math.trunc(candidateBudget);
  const span = Math.trunc(layerCountSpan);
  if (span <= DYNAMIC_REFERENCE_LAYER_SPAN) return budget;
  return Math.max(DYNAMIC_MIN_PER_LAYER_BUDGET, Math.floor((budget * DYNAMIC_REFERENCE_LAYER_SPAN) / span));
}

export interface PersistentCatalogOptions {
  /** Candidate budget pinned for every layer count. */
  candidateBudget?: number;
  /** Upstream's `cache_root` (see defaultCacheDirectory in core/material_cache.ts). */
  cacheRoot?: string | null;
  colorsOnly?: boolean;
  /** Lets candidate runtime builds use helper Workers. */
  context?: TaskContext;
}

/**
 * `load_or_build_persistent_dynamic_catalog()`: the saved dynamic catalog, or one built from (unsaved) candidate
 * runtimes and saved. The single production entry point of the padded catalog.
 */
export async function loadOrBuildPersistentDynamicCatalog(
  cv: OpenCV, materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  config: DynamicMaterialSolveConfig,
  { candidateBudget = PREVIEW_SAFE_CANDIDATE_BUDGET, cacheRoot = null, colorsOnly = false, context }: PersistentCatalogOptions = {},
): Promise<DynamicCatalogCacheResult> {
  const cache = await import("./material_dynamic_catalog_cache");
  const key = await cache.buildDynamicCatalogCacheKey(materials, {
    backingMaterialIndex: backingIndex, layerHeightMm, substrate, minLayerCount: config.min_layer_count,
    maxLayerCount: config.max_layer_count, candidateBudget,
  });
  const canonicalToUser = Int32Array.from(await cache.dynamicMaterialCanonicalOrder(materials));
  const userToCanonical = new Int32Array(materials.length);
  canonicalToUser.forEach((user, canonical) => { userToCanonical[user] = canonical; });
  const canonicalMaterials = [...canonicalToUser].map((index) => materials[index]!);
  const canonicalBackingIndex = userToCanonical[backingIndex]!;
  const perLayerBudget = dynamicPerLayerCandidateBudget(
    candidateBudget, config.max_layer_count - config.min_layer_count + 1);

  const productionRuntimeLoader: MaterialRuntimeLoader = (loaderMaterials, layerCount, loaderHeight, loaderSubstrate) =>
    loadDynamicCandidateRuntime(cv, loaderMaterials, layerCount, loaderHeight, loaderSubstrate, {
      candidateBudget: perLayerBudget, cacheRoot, context,
    });

  const buildCatalog = async (): Promise<[DynamicCandidateCatalog, number]> => {
    const [canonicalCatalog, beforeCount] = await buildDynamicCandidateCatalogFromRuntimes(
      cv, canonicalMaterials, canonicalBackingIndex, layerHeightMm, key.substrate, config, productionRuntimeLoader);
    if (colorsOnly) return [canonicalCatalog, beforeCount];
    return [new DynamicCandidateCatalog({
      ...canonicalCatalog, print_recipes: canonicalCatalog.print_recipes.map((index) => canonicalToUser[index]!),
    }), beforeCount];
  };

  return cache.loadOrBuildDynamicCandidateCatalog(cv, {
    materials: colorsOnly ? canonicalMaterials : materials, key, builder: buildCatalog, cacheRoot, colorsOnly,
  });
}

/** `prepare_dynamic_material_catalog()`: the converter's palette through the workbench's shared catalog path. */
export function prepareDynamicMaterialCatalog(
  cv: OpenCV, materials: readonly MaterialParams[], backingMaterialIndex: number, layerHeightMm: number,
  substrate: string, config: DynamicMaterialSolveConfig,
  { materialCandidateBudget = PREVIEW_SAFE_CANDIDATE_BUDGET, catalogCacheRoot = null, context }: SolveOptions = {},
): Promise<DynamicCatalogCacheResult> {
  return loadOrBuildPersistentDynamicCatalog(cv, materials, backingMaterialIndex, layerHeightMm, substrate, config, {
    candidateBudget: materialCandidateBudget, cacheRoot: catalogCacheRoot, context,
  });
}

export interface SolveOptions {
  /** Production candidate budget pinned identically for every allowed layer. */
  materialCandidateBudget?: number;
  /** Persistent catalog/candidate cache root. */
  catalogCacheRoot?: string | null;
  /** Lets runtime builds and the search use helper Workers. */
  context?: TaskContext;
}

/**
 * `solve_dynamic_material_colors()`: build padded candidates and solve every (T, 3) target with exact CIEDE2000.
 * A custom `runtimeLoader` bypasses the persistent catalog and the exact-match cache.
 */
export async function solveDynamicMaterialColors(
  cv: OpenCV, targetSrgb: ShapedArray, materials: readonly MaterialParams[], backingMaterialIndex: number,
  layerHeightMm: number, substrate: string, config: DynamicMaterialSolveConfig,
  runtimeLoader: MaterialRuntimeLoader | null = null,
  { materialCandidateBudget = PREVIEW_SAFE_CANDIDATE_BUDGET, catalogCacheRoot = null, context }: SolveOptions = {},
): Promise<DynamicMaterialSolveResult> {
  if (!(config instanceof DynamicMaterialSolveConfig)) throw new PyTypeError("config must be a DynamicMaterialSolveConfig");
  if (!Array.isArray(materials) || materials.length === 0) throw new ValueError("materials must be a non-empty list");
  if (!materials.every(isMaterialParams)) throw new PyTypeError("materials must contain MaterialParams values");
  if (typeof backingMaterialIndex === "boolean" || !isPyInt(backingMaterialIndex)) {
    throw new PyTypeError("backing_material_index must be an integer");
  }
  const backingIndex = Number(backingMaterialIndex);
  if (!(backingIndex >= 0 && backingIndex < materials.length)) {
    throw new ValueError("backing_material_index is outside the material palette");
  }
  if (typeof layerHeightMm === "boolean" || !isPyReal(layerHeightMm)) {
    throw new PyTypeError("layer_height_mm must be a real number");
  }
  const normalizedHeight = toNumber(layerHeightMm);
  if (!Number.isFinite(normalizedHeight) || normalizedHeight <= 0.0) {
    throw new ValueError("layer_height_mm must be finite and positive");
  }
  const normalizedSubstrate = pyStr(substrate).toLowerCase();
  if (normalizedSubstrate !== "white" && normalizedSubstrate !== "black") {
    throw new ValueError("substrate must be 'white' or 'black'");
  }
  if (typeof materialCandidateBudget === "boolean" || !isPyInt(materialCandidateBudget)) {
    throw new PyTypeError("material_candidate_budget must be an integer");
  }
  const candidateBudget = Number(materialCandidateBudget);
  if (candidateBudget <= 0) throw new ValueError("material_candidate_budget must be positive");
  const targets = coerceTargets(targetSrgb);
  const targetShape = (rows: Uint8Array) => ({ data: rows, shape: [rows.length / 3, 3] });

  let layerCounts: number[] = [];
  for (let n = config.min_layer_count; n <= config.max_layer_count; n++) layerCounts.push(n);
  let catalog: DynamicCandidateCatalog;
  let candidateCountBeforeDedup: number;
  if (runtimeLoader !== null) {
    [catalog, candidateCountBeforeDedup, layerCounts] = await buildDynamicCandidateCatalogFromRuntimes(
      cv, materials, backingIndex, normalizedHeight, normalizedSubstrate, config, runtimeLoader);
  } else {
    const cached = await prepareDynamicMaterialCatalog(
      cv, materials, backingIndex, normalizedHeight, normalizedSubstrate, config,
      { materialCandidateBudget: candidateBudget, catalogCacheRoot, context });
    catalog = cached.catalog as DynamicCandidateCatalog;
    candidateCountBeforeDedup = cached.candidate_count_before_dedup;
  }
  let search: ExactDynamicSearchResult;
  if (runtimeLoader !== null) {
    search = await searchDynamicCatalogExact(
      cv, targetShape(targets), catalog, config.min_layer_count, config.max_layer_count, { context });
  } else {
    const { loadOrSearchDynamicMatches } = await import("./material_dynamic_match_cache");
    search = await loadOrSearchDynamicMatches({
      targets, catalog, materials, backingMaterialIndex: backingIndex, layerHeightMm: normalizedHeight,
      substrate: normalizedSubstrate, config, candidateBudget,
      searcher: (missing) => searchDynamicCatalogExact(
        cv, targetShape(missing), catalog, config.min_layer_count, config.max_layer_count, { context }),
      searchEnginePolicy: "native-then-numpy", cacheRoot: catalogCacheRoot,
    });
  }
  const matches = buildDynamicColorMatches(targets, catalog, search, layerCounts, config.delta_e00_tolerance);
  return {
    matches, engine: search.engine, candidate_count_before_dedup: candidateCountBeforeDedup,
    candidate_count_after_dedup: catalog.row_count, layer_counts: layerCounts,
  };
}

function isColorMatch(value: unknown): value is DynamicMaterialColorMatch {
  const match = value as DynamicMaterialColorMatch | null;
  return typeof match === "object" && match !== null && Array.isArray(match.layer_cap_options)
    && typeof match.selected === "object" && typeof match.best_range === "object";
}

/** `build_material_layer_benefit_curve()`: the pixel-weighted mean exact ΔE00 at every layer cap. */
export function buildMaterialLayerBenefitCurve(
  matches: readonly DynamicMaterialColorMatch[], pixelCounts: readonly number[],
): MaterialLayerBenefitPoint[] {
  if (matches.length !== pixelCounts.length) throw new ValueError("pixel_counts must contain one value per match");
  if (matches.length === 0) return [];
  if (!matches.every(isColorMatch)) throw new PyTypeError("matches must contain DynamicMaterialColorMatch values");
  const counts: number[] = [];
  for (const value of pixelCounts) {
    if (typeof value === "boolean" || !isPyInt(value)) throw new PyTypeError("pixel counts must be integers");
    const count = Number(value);
    if (count <= 0) throw new ValueError("pixel counts must be positive");
    counts.push(count);
  }
  const expectedCaps = matches[0]!.layer_cap_options.map((option) => option.max_effective_layer_count);
  if (expectedCaps.length === 0) throw new ValueError("matches must contain at least one layer-cap option");
  for (const match of matches) {
    const caps = match.layer_cap_options.map((option) => option.max_effective_layer_count);
    if (caps.length !== expectedCaps.length || caps.some((cap, i) => cap !== expectedCaps[i])) {
      throw new ValueError("all matches must use identical layer caps");
    }
  }
  const weights = Float64Array.from(counts);
  const means = expectedCaps.map((_cap, capOffset) => {
    const values = Float64Array.from(matches, (match) => match.layer_cap_options[capOffset]!.delta_e00);
    if (!values.every(Number.isFinite)) throw new ValueError("layer-cap Delta-E00 values must be finite");
    return average(values, weights);
  });
  return expectedCaps.map((layerCap, index) => ({
    max_effective_layer_count: layerCap,
    weighted_mean_delta_e00: means[index]!,
    marginal_delta_e00_reduction: index === 0 ? 0.0 : means[index - 1]! - means[index]!,
  }));
}
