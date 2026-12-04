// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_candidate_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Bounded material candidate runtime: a finite candidate set covers a large material space, so production paths
// never enumerate M ** N recipes. Arrays are flat and row-major like NumPy's C order: recipes (K, N) with column 0
// the bottom layer, colours (K, 3). Functions that need OpenCV (rgb_to_lab) take it as their first argument.
//
// Storage follows core/material_cache.ts: the files of `<cache dir>/candidate-<uuid>.npz` and its `.meta.json`
// are large files under the cache directory's key prefix, with upstream's names and metadata format.
//
// Parallel builds: upstream predicts recipe chunks in a ThreadPoolExecutor of `build_worker_count` threads and
// consumes them in chunk order. With a TaskContext, the chunks run as "material.candidate_predict" tasks on helper
// Workers (at most min(build workers, context.threads) at a time) and are consumed in the same order; without one
// they run here one after the other. The results are the same either way.
// Difference: DEFAULT_CANDIDATE_BUILD_WORKERS uses navigator.hardwareConcurrency in place of os.cpu_count(); it
// only sets the parallelism and the `build_worker_count` metadata field, never the candidates.
import { AttributeError, JSONDecodeError, KeyError, OSError, ValueError } from "../engine/errors";
import { deleteLargeFile, readLargeFile } from "../engine/large_files";
import { type TaskContext, transferResult } from "../engine/tasks";
import { CKDTree } from "../lib/kdtree";
import { argsortStable } from "../lib/np_sort";
import type { NpyArray } from "../lib/npy";
import { pyBool } from "../lib/py_builtins";
import { type JsonValue, PyFloat, floatRepr, pyFloat } from "../lib/python_json";
import { type OpenCV, loadOpenCV } from "../wasm/opencv";
import {
  CacheNpz, cacheFileExists, cacheMetaPathFor, canonicalPaletteOrder, defaultCacheDirectory, describePalette,
  findCacheRecord, hueAwareRerank, neighborCoherenceRefine, newCacheId, pyEqual, readCacheJson, writeCacheJson,
  writeCacheNpz, type ShapedArray,
} from "./material_cache";
import {
  type CandidateRecipeBatch, lowDiscrepancyRecipes, pairRampRecipes, recipeSpaceChunk, safeTotalCount,
  uniformRecipes, uniqueRowsPreserveOrder,
} from "./material_candidate_sampling";
import {
  type ColorSuggestion, type MaterialParams, computeMaterialAffines, greedyLabSpacingDedup, linearToSrgbUint8,
  rgbToLab,
} from "./material_color_solver";
import {
  DEFAULT_INVERSE_REFINEMENT_CONFIG, type MaterialInverseRefinementConfig, refineMaterialMatches,
} from "./material_inverse_refinement";
import { DEFAULT_STATE_CELL_LAB as LAYER_DP_DEFAULT_CELL, generateLayerDpRecipesCached, layerDpMetadata } from "./material_layer_dp";

export const PREVIEW_SAFE_CANDIDATE_BUDGET = 1_048_576;
export const LEGACY_PERSISTED_CANDIDATE_BUDGET = 4_194_304;
export const QUALITY_8M_CANDIDATE_BUDGET = 8_388_608;
export const RECOMMENDED_PERSISTED_CANDIDATE_BUDGET = 33_554_432;
export const MAX_PERSISTED_CANDIDATE_BUDGET = 67_108_864;
export const DEFAULT_PERSISTED_CANDIDATE_BUDGET = RECOMMENDED_PERSISTED_CANDIDATE_BUDGET;
/** `max(1, min(16, os.cpu_count() or 1))`, with the browser's logical processor count. */
export const DEFAULT_CANDIDATE_BUILD_WORKERS = Math.max(1, Math.min(16, globalThis.navigator?.hardwareConcurrency || 1));
export const HYBRID_CANDIDATE_SCHEMA_VERSION = "3.0";
export const HYBRID_CANDIDATE_ALGORITHM_VERSION = "hybrid-v3";

type Metadata = Record<string, JsonValue>;
export type RecipeDtype = "uint8" | "uint16";
export type RecipeArray = Uint8Array | Uint16Array;

/** `_candidate_pool_multiplier_for_budget()`. */
export function candidatePoolMultiplierForBudget(candidateBudget: number): number {
  const budget = Math.trunc(candidateBudget);
  if (budget <= LEGACY_PERSISTED_CANDIDATE_BUDGET) return 8;
  if (budget <= QUALITY_8M_CANDIDATE_BUDGET) return 4;
  if (budget <= RECOMMENDED_PERSISTED_CANDIDATE_BUDGET) return 2;
  return 1;
}

export interface MaterialCandidateCacheConfigInit {
  candidate_budget: number;
  /** null derives a budget-aware value. */
  candidate_pool_multiplier?: number | null;
  batch_recipe_count?: number;
  build_worker_count?: number | null;
  lab_grid_resolution?: number;
  seed?: number;
  enable_inverse_refinement?: boolean;
  max_refine_materials?: number;
  max_refine_top_suffixes?: number;
  max_refine_bottom_prefixes?: number;
  refine_bottom_neighbors?: number;
  layer_dp_min_layer_count?: number;
  layer_dp_state_cell_lab?: number;
  /** Execution only: batch_recipe_count still defines the seeded Sobol stream. */
  execution_batch_recipe_count?: number | null;
}

/** `MaterialCandidateCacheConfig` (a frozen dataclass upstream), with upstream's field names. */
export class MaterialCandidateCacheConfig {
  readonly candidate_budget: number;
  readonly candidate_pool_multiplier: number;
  readonly batch_recipe_count: number;
  readonly build_worker_count: number | null;
  readonly lab_grid_resolution: number;
  readonly seed: number;
  readonly enable_inverse_refinement: boolean;
  readonly max_refine_materials: number;
  readonly max_refine_top_suffixes: number;
  readonly max_refine_bottom_prefixes: number;
  readonly refine_bottom_neighbors: number;
  readonly layer_dp_min_layer_count: number;
  readonly layer_dp_state_cell_lab: number;
  readonly execution_batch_recipe_count: number | null;

  constructor(init: MaterialCandidateCacheConfigInit) {
    this.candidate_budget = init.candidate_budget;
    const multiplier = init.candidate_pool_multiplier ?? null;
    this.candidate_pool_multiplier = multiplier === null
      ? candidatePoolMultiplierForBudget(Math.trunc(init.candidate_budget))
      : Math.max(1, Math.trunc(multiplier));
    this.batch_recipe_count = init.batch_recipe_count ?? 524_288;
    this.build_worker_count = init.build_worker_count ?? null;
    this.lab_grid_resolution = init.lab_grid_resolution ?? 64;
    this.seed = init.seed ?? 0;
    this.enable_inverse_refinement = init.enable_inverse_refinement ?? true;
    this.max_refine_materials = init.max_refine_materials ?? 12;
    this.max_refine_top_suffixes = init.max_refine_top_suffixes ?? 4096;
    this.max_refine_bottom_prefixes = init.max_refine_bottom_prefixes ?? 64;
    this.refine_bottom_neighbors = init.refine_bottom_neighbors ?? 2;
    this.layer_dp_min_layer_count = init.layer_dp_min_layer_count ?? 11;
    this.layer_dp_state_cell_lab = init.layer_dp_state_cell_lab ?? LAYER_DP_DEFAULT_CELL;
    this.execution_batch_recipe_count = init.execution_batch_recipe_count ?? null;
    Object.freeze(this);
  }

  /** `uses_layer_dp()`. */
  usesLayerDp(layerCount: number): boolean {
    const threshold = Math.trunc(this.layer_dp_min_layer_count);
    return threshold > 0 && Math.trunc(layerCount) >= threshold;
  }

  static previewSafe(): MaterialCandidateCacheConfig {
    return new MaterialCandidateCacheConfig({
      candidate_budget: PREVIEW_SAFE_CANDIDATE_BUDGET, candidate_pool_multiplier: 1, max_refine_materials: 8,
      max_refine_top_suffixes: 4096, max_refine_bottom_prefixes: 4096, refine_bottom_neighbors: 2,
    });
  }

  static persistedForBudget(candidateBudget: number): MaterialCandidateCacheConfig {
    return new MaterialCandidateCacheConfig({
      candidate_budget: Math.trunc(candidateBudget),
      candidate_pool_multiplier: candidatePoolMultiplierForBudget(Math.trunc(candidateBudget)),
      max_refine_materials: 8, max_refine_top_suffixes: 32_768, max_refine_bottom_prefixes: 65_536,
      refine_bottom_neighbors: 2,
    });
  }

  static defaultPersisted(): MaterialCandidateCacheConfig {
    return MaterialCandidateCacheConfig.persistedForBudget(DEFAULT_PERSISTED_CANDIDATE_BUDGET);
  }

  static quality8m(): MaterialCandidateCacheConfig {
    return MaterialCandidateCacheConfig.persistedForBudget(QUALITY_8M_CANDIDATE_BUDGET);
  }

  static recommendedPersisted(): MaterialCandidateCacheConfig {
    return MaterialCandidateCacheConfig.defaultPersisted();
  }

  static maxPersisted(): MaterialCandidateCacheConfig {
    return MaterialCandidateCacheConfig.persistedForBudget(MAX_PERSISTED_CANDIDATE_BUDGET);
  }
}

/** `CandidatePredictionBatch`: (K, N) recipes and their predicted colours. */
export interface CandidatePredictionBatch {
  recipes: RecipeArray;
  achievedSrgb: Uint8Array;
  achievedLab: Float32Array;
}

/** `CandidateSelection`. */
interface CandidateSelection extends CandidatePredictionBatch {
  pinnedMask: Uint8Array;
  workerCount: number;
  buildInfo: Metadata | null;
}

/** `_recipe_dtype_for_material_count()`. */
export function recipeDtypeForMaterialCount(materialCount: number): RecipeDtype {
  return materialCount <= 256 ? "uint8" : "uint16";
}

function newRecipes(dtype: RecipeDtype, length: number): RecipeArray {
  return dtype === "uint8" ? new Uint8Array(length) : new Uint16Array(length);
}

/** `ndarray.astype(recipe_dtype, copy=False)` of a uint16 recipe array (C casts wrap). */
function asRecipeDtype(recipes: Uint16Array, dtype: RecipeDtype): RecipeArray {
  return dtype === "uint16" ? recipes : Uint8Array.from(recipes);
}

function resolveCandidateBuildWorkerCount(workerCount: number | null): number {
  return workerCount === null ? DEFAULT_CANDIDATE_BUILD_WORKERS : Math.max(1, Math.trunc(workerCount));
}

/** `_candidate_configuration()`. */
function candidateConfiguration(config: MaterialCandidateCacheConfig): Metadata {
  return {
    grid_resolution: Math.trunc(config.lab_grid_resolution),
    candidate_pool_multiplier: Math.trunc(config.candidate_pool_multiplier),
    batch_recipe_count: Math.trunc(config.batch_recipe_count),
    seed: Math.trunc(config.seed),
    inverse_refinement: {
      enabled: Boolean(config.enable_inverse_refinement),
      max_refine_materials: Math.trunc(config.max_refine_materials),
      max_refine_top_suffixes: Math.trunc(config.max_refine_top_suffixes),
      max_refine_bottom_prefixes: Math.trunc(config.max_refine_bottom_prefixes),
      refine_bottom_neighbors: Math.trunc(config.refine_bottom_neighbors),
    },
  };
}

/** `_candidate_cache_parameters()`: the values a saved runtime must have. */
export async function candidateCacheParameters(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  candidateBudget: number, config: MaterialCandidateCacheConfig | null = null,
): Promise<Metadata> {
  const effective = config ?? MaterialCandidateCacheConfig.persistedForBudget(candidateBudget);
  const parameters: Metadata = {
    schema_version: HYBRID_CANDIDATE_SCHEMA_VERSION,
    algorithm_version: HYBRID_CANDIDATE_ALGORITHM_VERSION,
    mode: "candidate_hybrid",
    canonical_materials: await describePalette(materials),
    layer_count: Math.trunc(layerCount),
    layer_height_mm: pyFloat(layerHeightMm),
    substrate: String(substrate),
    candidate_budget: Math.trunc(candidateBudget),
    ...candidateConfiguration(effective),
  };
  // Only deep stacks carry this key, so the existing <=10-layer cache records stay the same.
  if (effective.usesLayerDp(Math.trunc(layerCount))) {
    parameters.layer_dp = { state_cell_lab: pyFloat(effective.layer_dp_state_cell_lab) };
  }
  return parameters;
}

export interface CandidateCacheLocation {
  candidateBudget: number;
  /** Upstream's `cache_root` (see defaultCacheDirectory in core/material_cache.ts). */
  cacheRoot?: string | null;
  /** The effective settings; the persisted settings of this budget by default. */
  config?: MaterialCandidateCacheConfig | null;
}

/** `candidate_cache_file_path()`: the key of a matching record, or a new opaque key. */
export async function candidateCacheFilePath(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  { candidateBudget, cacheRoot = null, config = null }: CandidateCacheLocation,
): Promise<string> {
  const directory = defaultCacheDirectory(cacheRoot);
  const expected = await candidateCacheParameters(materials, layerCount, layerHeightMm, substrate, candidateBudget, config);
  return (await findCacheRecord(directory, expected)) ?? `${directory}/candidate-${newCacheId()}.npz`;
}

// ---------------------------------------------------------------------------- prediction

/** `_substrate_linear()`. */
function substrateLinear(substrate: string): number {
  const normalized = String(substrate).toLowerCase();
  if (normalized === "white") return 1;
  if (normalized === "black") return 0;
  throw new ValueError("substrate must be 'white' or 'black'");
}

/** Rows predicted per OpenCV call; the colours of each row do not depend on the blocks. */
const PREDICT_BLOCK_ROWS = 262_144;

/**
 * `_predict_candidate_srgb_lab()` (and `_predict_candidate_linear()` followed by the same conversion): the
 * Beer-Lambert stack of each recipe on the substrate, clipped, as sRGB uint8 and float32 Lab.
 */
function predictCandidateSrgbLab(
  cv: OpenCV, recipes: ArrayLike<number>, layerCount: number, materials: readonly MaterialParams[],
  layerHeightMm: number, substrate: string,
): { achievedSrgb: Uint8Array; achievedLab: Float32Array } {
  const { a, b } = computeMaterialAffines(materials, layerHeightMm);
  const background = substrateLinear(substrate);
  const rows = layerCount === 0 ? 0 : recipes.length / layerCount;
  const achievedSrgb = new Uint8Array(rows * 3);
  const achievedLab = new Float32Array(rows * 3);
  for (let start = 0; start < rows; start += PREDICT_BLOCK_ROWS) {
    const end = Math.min(start + PREDICT_BLOCK_ROWS, rows);
    const colors = new Float64Array((end - start) * 3);
    for (let row = start; row < end; row++) {
      let c0 = background;
      let c1 = background;
      let c2 = background;
      for (let layer = 0; layer < layerCount; layer++) {
        const m = recipes[row * layerCount + layer]! * 3;
        c0 = a[m]! * c0 + b[m]!;
        c1 = a[m + 1]! * c1 + b[m + 1]!;
        c2 = a[m + 2]! * c2 + b[m + 2]!;
      }
      const o = (row - start) * 3;
      // np.clip(colors, 0.0, 1.0)
      colors[o] = c0 < 0 ? 0 : c0 > 1 ? 1 : c0;
      colors[o + 1] = c1 < 0 ? 0 : c1 > 1 ? 1 : c1;
      colors[o + 2] = c2 < 0 ? 0 : c2 > 1 ? 1 : c2;
    }
    const srgb = linearToSrgbUint8(colors);
    achievedSrgb.set(srgb, start * 3);
    achievedLab.set(rgbToLab(cv, srgb), start * 3);
  }
  return { achievedSrgb, achievedLab };
}

/** A chunk of predictions, run here or as the "material.candidate_predict" task. */
export interface CandidatePredictPayload {
  /** "space": `_predict_recipe_space_batch()`; "low_discrepancy": `_predict_low_discrepancy_recipe_batch()`. */
  kind: "space" | "low_discrepancy";
  materialCount: number;
  layerCount: number;
  /** First recipe of the space ("space"). */
  start: number;
  count: number;
  /** Sobol seed ("low_discrepancy"). */
  seed: number;
  materials: MaterialParams[];
  layerHeightMm: number;
  substrate: string;
  recipeDtype: RecipeDtype;
  executionRows: number | null;
}

function predictChunk(cv: OpenCV, payload: CandidatePredictPayload): CandidatePredictionBatch {
  const { materialCount, layerCount, count, recipeDtype } = payload;
  const recipes = payload.kind === "space"
    ? asRecipeDtype(recipeSpaceChunk(materialCount, layerCount, payload.start, count), recipeDtype)
    : asRecipeDtype(lowDiscrepancyRecipes({
      materialCount, layerCount, count, seed: payload.seed, blockRows: payload.executionRows,
    }), recipeDtype);
  return {
    recipes,
    ...predictCandidateSrgbLab(cv, recipes, layerCount, payload.materials, payload.layerHeightMm, payload.substrate),
  };
}

let taskOpenCV: Promise<OpenCV> | null = null;

/** The "material.candidate_predict" task: one prediction chunk on a helper Worker. */
export async function predictCandidateChunkTask(payload: CandidatePredictPayload): Promise<CandidatePredictionBatch> {
  taskOpenCV ??= loadOpenCV().catch((error: unknown) => {
    taskOpenCV = null;
    throw error;
  });
  return transferResult(predictChunk(await taskOpenCV, payload));
}

/**
 * Predict the chunks and pass each result to `consume` in chunk order, like upstream's executor loop. With a
 * TaskContext and more than one worker, up to `workers` chunks run at a time on helper Workers.
 */
async function predictInOrder(
  cv: OpenCV, payloads: CandidatePredictPayload[], workerCount: number, rowBytes: number,
  context: TaskContext | undefined, consume: (batch: CandidatePredictionBatch) => void,
): Promise<void> {
  const workers = context === undefined ? 1 : Math.max(1, Math.min(workerCount, context.threads, payloads.length));
  if (context === undefined || workers <= 1) {
    for (const payload of payloads) {
      context?.checkCancelled();
      const bytes = payload.count * rowBytes;
      context?.reserve?.(bytes);
      consume(predictChunk(cv, payload));
      context?.reserve?.(-bytes);
    }
    return;
  }
  for (let first = 0; first < payloads.length; first += workers) {
    context.checkCancelled();
    const group = payloads.slice(first, first + workers);
    const bytes = group.reduce((total, payload) => total + payload.count * rowBytes, 0);
    context.reserve?.(bytes);
    try {
      const results = await context.map("material.candidate_predict", group, undefined, workers);
      for (const batch of results) consume(batch);
    } finally {
      context.reserve?.(-bytes);
    }
  }
}

/** `_anchor_candidate_recipes()`: the uniform recipes, then two-material ramps, without repeats. */
export function anchorCandidateRecipes(
  { materialCount, layerCount, budget, recipeDtype }:
  { materialCount: number; layerCount: number; budget: number; recipeDtype: RecipeDtype },
): RecipeArray {
  const uniform = uniformRecipes(materialCount, layerCount);
  const pinned = uniform.subarray(0, Math.min(budget, materialCount) * layerCount);
  const pinnedRows = layerCount === 0 ? 0 : pinned.length / layerCount;
  const ramps = pairRampRecipes({ materialCount, layerCount, limit: Math.max(0, budget - pinnedRows) });
  const stacked = new Uint16Array(pinned.length + ramps.length);
  stacked.set(pinned);
  stacked.set(ramps, pinned.length);
  const unique = uniqueRowsPreserveOrder(stacked, layerCount);
  return asRecipeDtype(unique.slice(0, Math.min(unique.length, Math.max(0, budget) * layerCount)), recipeDtype);
}

/** `_chunk_counts()`. */
export function chunkCounts(totalCount: number, chunkSize: number): number[] {
  let remaining = Math.trunc(totalCount);
  const counts: number[] = [];
  while (remaining > 0) {
    const count = Math.min(Math.trunc(chunkSize), remaining);
    counts.push(count);
    remaining -= count;
  }
  return counts;
}

function clip(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

/** The int64 key of one Lab colour in `_lab_cell_keys()`; `grid` is already at least 1. */
function labCellKey(L: number, a: number, b: number, grid: number): number {
  const l = clip(Math.floor((L / 100.0) * grid), 0, grid - 1);
  const ai = clip(Math.floor(((a + 128.0) / 255.0) * grid), 0, grid - 1);
  const bi = clip(Math.floor(((b + 128.0) / 255.0) * grid), 0, grid - 1);
  return l * grid * grid + ai * grid + bi;
}

/** `_lab_cell_keys()`: the cell of each (K, 3) Lab row on a grid of `gridResolution` cells per axis. */
export function labCellKeys(lab: ArrayLike<number>, gridResolution: number): Float64Array {
  const grid = Math.max(1, Math.trunc(gridResolution));
  const rows = lab.length / 3;
  const keys = new Float64Array(rows);
  for (let i = 0; i < rows; i++) keys[i] = labCellKey(lab[i * 3]!, lab[i * 3 + 1]!, lab[i * 3 + 2]!, grid);
  return keys;
}

/**
 * `_coverage_selected_recipes()`: replace unpinned rows of a full candidate batch with oversampled recipes that
 * reach Lab cells the batch does not cover yet.
 */
export function coverageSelectedRecipes(
  cv: OpenCV,
  { initial, materials, layerHeightMm, substrate, config }: {
    initial: CandidateRecipeBatch; materials: readonly MaterialParams[]; layerHeightMm: number; substrate: string;
    config: MaterialCandidateCacheConfig;
  },
): CandidateRecipeBatch {
  const budget = Math.trunc(config.candidate_budget);
  const multiplier = Math.max(1, Math.trunc(config.candidate_pool_multiplier));
  const count = initial.pinnedMask.length;
  if (multiplier <= 1 || count === 0 || count < budget) return initial;

  const N = initial.recipes.length / count;
  const selected = Uint16Array.from(initial.recipes);
  const pinned = Uint8Array.from(initial.pinnedMask, (v) => (v ? 1 : 0));
  const grid = Math.max(1, Math.trunc(config.lab_grid_resolution));
  const selectedLab = predictCandidateSrgbLab(cv, selected, N, materials, layerHeightMm, substrate).achievedLab;
  const cellKeys = labCellKeys(selectedLab, grid);
  const cellCounts = new Map<number, number>();
  for (const key of cellKeys) cellCounts.set(key, (cellCounts.get(key) ?? 0) + 1);
  const seenCells = new Set(cellCounts.keys());
  let replaceCursor = count - 1;

  const replaceableIndex = (): number | null => {
    for (let i = 0; i < count; i++) {
      const idx = replaceCursor;
      replaceCursor = (replaceCursor - 1 + count) % count;
      if (pinned[idx]) continue;
      if ((cellCounts.get(cellKeys[idx]!) ?? 0) > 1) return idx;
    }
    for (let i = 0; i < count; i++) {
      const idx = replaceCursor;
      replaceCursor = (replaceCursor - 1 + count) % count;
      if (!pinned[idx]) return idx;
    }
    return null;
  };

  const extraTotal = Math.max(0, budget * (multiplier - 1));
  let scanned = 0;
  const chunkSize = Math.max(1, Math.min(Math.trunc(config.batch_recipe_count), budget));
  let chunkIndex = 0;
  while (scanned < extraTotal) {
    const size = Math.min(chunkSize, extraTotal - scanned);
    const chunk = lowDiscrepancyRecipes({
      materialCount: materials.length, layerCount: N, count: size, seed: Math.trunc(config.seed) + 10_000 + chunkIndex,
    });
    const chunkLab = predictCandidateSrgbLab(cv, chunk, N, materials, layerHeightMm, substrate).achievedLab;
    const chunkCells = labCellKeys(chunkLab, grid);
    for (let row = 0; row < size; row++) {
      const key = chunkCells[row]!;
      if (seenCells.has(key)) continue;
      const idx = replaceableIndex();
      if (idx === null) return { recipes: selected, pinnedMask: pinned };
      const oldKey = cellKeys[idx]!;
      const remaining = Math.max(0, (cellCounts.get(oldKey) ?? 0) - 1);
      cellCounts.set(oldKey, remaining);
      if (remaining === 0) seenCells.delete(oldKey);
      selected.set(chunk.subarray(row * N, (row + 1) * N), idx * N);
      cellKeys[idx] = key;
      cellCounts.set(key, (cellCounts.get(key) ?? 0) + 1);
      seenCells.add(key);
    }
    scanned += size;
    chunkIndex += 1;
  }
  return { recipes: selected, pinnedMask: pinned };
}

/** `_streaming_candidate_selection()`: the exact recipe space when it fits the budget, else the streamed selection. */
async function streamingCandidateSelection(
  cv: OpenCV,
  { materials, layerCount, layerHeightMm, substrate, config, recipeDtype }: {
    materials: MaterialParams[]; layerCount: number; layerHeightMm: number; substrate: string;
    config: MaterialCandidateCacheConfig; recipeDtype: RecipeDtype;
  },
  context: TaskContext | undefined,
): Promise<CandidateSelection> {
  const materialCount = materials.length;
  const N = layerCount;
  const requestedBudget = Math.trunc(config.candidate_budget);
  const totalCount = safeTotalCount({ materialCount, layerCount: N, limit: requestedBudget + 1 });
  const budget = Math.min(requestedBudget, totalCount);
  const workerCount = resolveCandidateBuildWorkerCount(config.build_worker_count);
  const chunkSize = Math.max(1, Math.trunc(config.batch_recipe_count));
  const executionRows = config.execution_batch_recipe_count === null
    ? null : Math.max(1, Math.trunc(config.execution_batch_recipe_count));
  const recipeBytes = recipeDtype === "uint8" ? 1 : 2;
  const rowBytes = N * recipeBytes + 3 + 12;
  const common = { materialCount, layerCount: N, materials, layerHeightMm, substrate, recipeDtype, executionRows };
  let reserved = 0;
  // Bytes of the returned arrays: they stay registered until the task ends, since the caller keeps them.
  let kept = 0;
  let succeeded = false;
  const reserve = (bytes: number) => {
    context?.reserve?.(bytes);
    reserved += bytes;
  };

  try {
    if (totalCount <= budget) {
      const exactCount = totalCount;
      reserve(exactCount * (rowBytes + 1));
      kept = exactCount * (rowBytes + 1);
      const recipes = newRecipes(recipeDtype, exactCount * N);
      const achievedSrgb = new Uint8Array(exactCount * 3);
      const achievedLab = new Float32Array(exactCount * 3);
      const pinnedMask = new Uint8Array(exactCount);
      const payloads: CandidatePredictPayload[] = [];
      let offset = 0;
      for (const count of chunkCounts(exactCount, executionRows || chunkSize)) {
        payloads.push({ ...common, kind: "space", start: offset, count, seed: 0 });
        offset += count;
      }
      let start = 0;
      await predictInOrder(cv, payloads, workerCount, rowBytes, context, (batch) => {
        const rows = batch.achievedSrgb.length / 3;
        recipes.set(batch.recipes, start * N);
        achievedSrgb.set(batch.achievedSrgb, start * 3);
        achievedLab.set(batch.achievedLab, start * 3);
        for (let row = 0; row < rows; row++) {
          let same = true;
          for (let layer = 1; layer < N && same; layer++) {
            same = batch.recipes[row * N + layer] === batch.recipes[row * N];
          }
          pinnedMask[start + row] = same ? 1 : 0;
        }
        start += rows;
      });
      succeeded = true;
      return { recipes, achievedSrgb, achievedLab, pinnedMask, workerCount, buildInfo: null };
    }

    reserve(budget * (rowBytes + 1 + 4));
    kept = budget * (rowBytes + 1);
    const selected = newRecipes(recipeDtype, budget * N);
    const selectedSrgb = new Uint8Array(budget * 3);
    const selectedLab = new Float32Array(budget * 3);
    const pinnedMask = new Uint8Array(budget);
    const cellKeys = new Int32Array(budget).fill(-1);
    const cellCounts = new Map<number, number>();
    const seenCells = new Set<number>();
    let selectedCount = 0;
    let replaceCursor = budget - 1;
    const grid = Math.max(1, Math.trunc(config.lab_grid_resolution));

    const recordCell = (index: number, key: number) => {
      cellKeys[index] = key;
      cellCounts.set(key, (cellCounts.get(key) ?? 0) + 1);
      seenCells.add(key);
    };

    const replaceableIndex = (): number | null => {
      for (let i = 0; i < budget; i++) {
        const idx = replaceCursor;
        replaceCursor = (replaceCursor - 1 + budget) % budget;
        if (pinnedMask[idx]) continue;
        if ((cellCounts.get(cellKeys[idx]!) ?? 0) > 1) return idx;
      }
      for (let i = 0; i < budget; i++) {
        const idx = replaceCursor;
        replaceCursor = (replaceCursor - 1 + budget) % budget;
        if (!pinnedMask[idx]) return idx;
      }
      return null;
    };

    const consumeBatch = (batch: CandidatePredictionBatch, pinned: boolean): void => {
      const rows = batch.achievedSrgb.length / 3;
      if (rows === 0) return;
      const lab = batch.achievedLab;
      // `.astype(np.int32)` of the int64 keys.
      const key = (row: number) => labCellKey(lab[row * 3]!, lab[row * 3 + 1]!, lab[row * 3 + 2]!, grid) | 0;
      let offset = 0;
      if (selectedCount < budget) {
        const take = Math.min(budget - selectedCount, rows);
        selected.set(batch.recipes.subarray(0, take * N), selectedCount * N);
        selectedSrgb.set(batch.achievedSrgb.subarray(0, take * 3), selectedCount * 3);
        selectedLab.set(lab.subarray(0, take * 3), selectedCount * 3);
        pinnedMask.fill(pinned ? 1 : 0, selectedCount, selectedCount + take);
        for (let row = 0; row < take; row++) recordCell(selectedCount + row, key(row));
        selectedCount += take;
        offset = take;
      }
      if (selectedCount < budget) return;
      for (let row = offset; row < rows; row++) {
        const cell = key(row);
        if (seenCells.has(cell)) continue;
        const idx = replaceableIndex();
        if (idx === null) return;
        const oldKey = cellKeys[idx]!;
        const remaining = Math.max(0, (cellCounts.get(oldKey) ?? 0) - 1);
        cellCounts.set(oldKey, remaining);
        if (remaining === 0) seenCells.delete(oldKey);
        selected.set(batch.recipes.subarray(row * N, (row + 1) * N), idx * N);
        selectedSrgb.set(batch.achievedSrgb.subarray(row * 3, row * 3 + 3), idx * 3);
        selectedLab.set(lab.subarray(row * 3, row * 3 + 3), idx * 3);
        pinnedMask[idx] = 0;
        recordCell(idx, cell);
      }
    };

    const anchors = anchorCandidateRecipes({ materialCount, layerCount: N, budget, recipeDtype });
    if (anchors.length > 0) {
      consumeBatch({
        recipes: anchors, ...predictCandidateSrgbLab(cv, anchors, N, materials, layerHeightMm, substrate),
      }, true);
    }

    let buildInfo: Metadata | null = null;
    const useLayerDp = config.usesLayerDp(N);
    if (useLayerDp) {
      const started = performance.now();
      const dp = generateLayerDpRecipesCached(cv, materials, N, layerHeightMm, substrate, {
        stateCellLab: config.layer_dp_state_cell_lab,
        maxStates: Math.max(materialCount, budget - selectedCount),
        recipeDtype,
      });
      const dpSrgb = linearToSrgbUint8(dp.linearRgb);
      consumeBatch({
        recipes: dp.recipes as RecipeArray, achievedSrgb: dpSrgb, achievedLab: Float32Array.from(rgbToLab(cv, dpSrgb)),
      }, false);
      const info = layerDpMetadata(dp);
      buildInfo = {
        algorithm: info.algorithm as string,
        state_cell_lab: pyFloat(info.state_cell_lab as number),
        state_count: info.state_count as number,
        states_per_layer: info.states_per_layer as number[],
        elapsed_seconds: pyFloat((performance.now() - started) / 1000),
      };
    }

    let totalStreamCount = Math.max(0, budget - selectedCount);
    const multiplier = Math.max(1, Math.trunc(config.candidate_pool_multiplier));
    // The DP output already covers the reachable gamut; random oversampling of a deep recipe space would only
    // cost time.
    if (multiplier > 1 && !useLayerDp) totalStreamCount += budget * (multiplier - 1);

    const payloads = chunkCounts(totalStreamCount, chunkSize).map((count, chunkIndex): CandidatePredictPayload => ({
      ...common, kind: "low_discrepancy", start: 0, count, seed: Math.trunc(config.seed) + chunkIndex,
    }));
    await predictInOrder(cv, payloads, workerCount, rowBytes, context, (batch) => consumeBatch(batch, false));

    succeeded = true;
    return {
      recipes: selected.subarray(0, selectedCount * N),
      achievedSrgb: selectedSrgb.subarray(0, selectedCount * 3),
      achievedLab: selectedLab.subarray(0, selectedCount * 3),
      pinnedMask: pinnedMask.subarray(0, selectedCount),
      workerCount,
      buildInfo,
    };
  } finally {
    // Release the temporaries; the selected arrays belong to the caller and stay registered until the task ends.
    context?.reserve?.(-(succeeded ? reserved - kept : reserved));
  }
}

// ---------------------------------------------------------------------------- the runtime

function isDict(value: unknown): value is Metadata {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat);
}

/** `int(metadata[key])` / `float(metadata[key])` of a metadata value. */
function metaNumber(metadata: Metadata, key: string): number {
  if (!Object.hasOwn(metadata, key)) throw new KeyError(key);
  const value = metadata[key]!;
  if (typeof value === "number" || typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") return Number(value);
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  throw new ValueError(`invalid literal for int() with base 10: ${JSON.stringify(value)}`);
}

/** `inverse.get(key, default)` as an int. */
function intOr(inverse: Metadata, key: string, fallback: number): number {
  return Object.hasOwn(inverse, key) ? Math.trunc(metaNumber(inverse, key)) : fallback;
}

function shapeRepr(shape: readonly number[]): string {
  return shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
}

function argminRow(values: Float64Array, start: number, length: number): number {
  let best = 0;
  let bestValue = values[start]!;
  for (let j = 1; j < length; j++) {
    const v = values[start + j]!;
    if (Number.isNaN(bestValue)) break;
    if (v < bestValue || Number.isNaN(v)) {
      best = j;
      bestValue = v;
    }
  }
  return best;
}

/** `MaterialCandidateRuntime`: the lookup-compatible bounded material runtime. */
export class MaterialCandidateRuntime {
  #tree: CKDTree | null = null;

  constructor(
    /** (K, N) canonical bottom-to-top recipes. */
    readonly candidateRecipes: RecipeArray,
    /** (K, 3) predicted sRGB. */
    readonly achievedSrgb: Uint8Array,
    /** (K, 3) predicted Lab. */
    readonly achievedLab: Float32Array,
    /** (K,) rows from deterministic anchors (0/1). */
    readonly pinnedMask: Uint8Array,
    public metadata: Metadata,
  ) {}

  get mode(): string {
    return "candidate_hybrid";
  }

  get layerCount(): number {
    return Math.trunc(metaNumber(this.metadata, "layer_count"));
  }

  get layerHeightMm(): number {
    return metaNumber(this.metadata, "layer_height_mm");
  }

  get substrate(): string {
    if (!Object.hasOwn(this.metadata, "substrate")) throw new KeyError("substrate");
    return String(this.metadata.substrate);
  }

  /** The opaque cache record id. */
  get cacheId(): string {
    if (!Object.hasOwn(this.metadata, "cache_id")) throw new KeyError("cache_id");
    return String(this.metadata.cache_id);
  }

  /** The record id under its historic public name. */
  get paletteHash(): string {
    return this.cacheId;
  }

  get gridResolution(): number {
    return Math.trunc(metaNumber(this.metadata, "grid_resolution"));
  }

  get validCellCount(): number {
    return this.achievedSrgb.length / 3;
  }

  #refinementConfig(): MaterialInverseRefinementConfig {
    const raw = Object.hasOwn(this.metadata, "inverse_refinement") ? this.metadata.inverse_refinement! : null;
    const inverse: Metadata = pyBool(raw) && isDict(raw) ? raw : {};
    return {
      enabled: Object.hasOwn(inverse, "enabled") ? pyBool(inverse.enabled) : false,
      max_refine_materials: intOr(inverse, "max_refine_materials", 8),
      max_refine_top_suffixes: intOr(inverse, "max_refine_top_suffixes", 32_768),
      max_refine_bottom_prefixes: intOr(inverse, "max_refine_bottom_prefixes", 65_536),
      refine_bottom_neighbors: intOr(inverse, "refine_bottom_neighbors", 2),
      required_color_tolerance: DEFAULT_INVERSE_REFINEMENT_CONFIG.required_color_tolerance,
      seed: intOr(this.metadata, "seed", 0),
    };
  }

  #ensureTree(): CKDTree {
    this.#tree ??= new CKDTree(Float64Array.from(this.achievedLab));
    return this.#tree;
  }

  async #checkPalette(userMaterials: readonly MaterialParams[]): Promise<void> {
    if (!pyEqual(await describePalette(userMaterials), this.metadata.canonical_materials ?? null)) {
      throw new ValueError("MaterialCandidateRuntime material descriptors mismatch");
    }
  }

  /**
   * `lookup()`: the nearest candidate of each (C, 3) target, then inverse refinement and neighbour coherence.
   * Returns matched sRGB (C, 3), recipes in the user's order (C, N) int32 and CIE76 ΔE (C,).
   */
  async lookup(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[],
    { hueWeight = 0.0, neighborCoherence = 0.5, parallelism = 1 }:
    { hueWeight?: number; neighborCoherence?: number; parallelism?: number } = {},
  ): Promise<[Uint8Array, Int32Array, Float64Array]> {
    if (targetSrgb.shape.length !== 2 || targetSrgb.shape[1] !== 3) {
      throw new ValueError("target_srgb must have shape (C, 3)");
    }
    const count = targetSrgb.shape[0]!;
    if (count === 0) return [new Uint8Array(0), new Int32Array(0), new Float64Array(0)];
    await this.#checkPalette(userMaterials);
    if (this.validCellCount <= 0) throw new ValueError("MaterialCandidateRuntime has no candidates");

    const N = this.layerCount;
    const targets = Uint8Array.from(targetSrgb.data);
    const targetLab = rgbToLab(cv, targets);
    const neighborCount = Math.min(64, this.validCellCount);
    const { indices } = this.#ensureTree().query(targetLab, neighborCount);

    const candidateLab = new Float64Array(count * neighborCount * 3);
    const delta = new Float64Array(count * neighborCount);
    for (let c = 0; c < count; c++) {
      for (let j = 0; j < neighborCount; j++) {
        const row = indices[c * neighborCount + j]!;
        const o = (c * neighborCount + j) * 3;
        let s = 0;
        for (let d = 0; d < 3; d++) {
          const value = this.achievedLab[row * 3 + d]!;
          candidateLab[o + d] = value;
          const diff = value - targetLab[c * 3 + d]!;
          s += diff * diff;
        }
        delta[c * neighborCount + j] = Math.sqrt(s);
      }
    }
    const bestOffsets = hueWeight > 0.0
      ? hueAwareRerank(targetLab, candidateLab, delta, count, neighborCount, hueWeight)
      : Int32Array.from({ length: count }, (_v, c) => argminRow(delta, c * neighborCount, neighborCount));

    let matchedRgb = new Uint8Array(count * 3);
    let recipesCanonical = new Int32Array(count * N);
    let bestDelta = new Float64Array(count);
    for (let c = 0; c < count; c++) {
      const offset = bestOffsets[c]!;
      const row = indices[c * neighborCount + offset]!;
      matchedRgb.set(this.achievedSrgb.subarray(row * 3, row * 3 + 3), c * 3);
      for (let n = 0; n < N; n++) recipesCanonical[c * N + n] = this.candidateRecipes[row * N + n]!;
      bestDelta[c] = delta[c * neighborCount + offset]!;
    }

    const refinementConfig = this.#refinementConfig();
    if (refinementConfig.enabled) {
      const canonicalOrder = await canonicalPaletteOrder(userMaterials);
      const refined = refineMaterialMatches(cv, {
        targetSrgb: targets, baselineMatchedSrgb: matchedRgb, baselineRecipes: recipesCanonical,
        baselineDeltaE: bestDelta, materials: canonicalOrder.map((i) => userMaterials[i]!), layerCount: N,
        layerHeightMm: this.layerHeightMm, substrate: this.substrate, config: refinementConfig, parallelism,
      });
      matchedRgb = refined.matchedSrgb;
      recipesCanonical = refined.recipes;
      bestDelta = refined.deltaE;
    }

    const canonicalToUser = Int32Array.from(await canonicalPaletteOrder(userMaterials));
    let recipesUser = Int32Array.from(recipesCanonical, (index) => canonicalToUser.at(index)!);
    if (neighborCoherence > 0.0 && count >= 2) {
      // np.unique(indices): sorted unique candidate rows.
      const unique = Int32Array.from(new Set(indices)).sort();
      const allLab = new Float64Array(unique.length * 3);
      const allSrgb = new Uint8Array(unique.length * 3);
      const allRecipes = newRecipes(this.candidateRecipes instanceof Uint8Array ? "uint8" : "uint16", unique.length * N);
      unique.forEach((row, i) => {
        for (let d = 0; d < 3; d++) {
          allLab[i * 3 + d] = this.achievedLab[row * 3 + d]!;
          allSrgb[i * 3 + d] = this.achievedSrgb[row * 3 + d]!;
        }
        allRecipes.set(this.candidateRecipes.subarray(row * N, (row + 1) * N), i * N);
      });
      [matchedRgb, recipesUser, bestDelta] = neighborCoherenceRefine(cv, {
        targetLab, matchedRgb, recipesUserOrder: recipesUser, deltaE: bestDelta, allLab, allSrgb, allRecipes,
        userMapping: canonicalToUser, coherenceWeight: neighborCoherence, layerCount: N,
      });
    }
    return [matchedRgb, recipesUser, bestDelta];
  }

  /** `lookup_top_k()`: distinct candidates nearest to one (3,) target, recipes in the user's order. */
  async lookupTopK(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[],
    { topK, minSpacing }: { topK: number; minSpacing: number },
  ): Promise<ColorSuggestion[]> {
    if (targetSrgb.shape.length !== 1 || targetSrgb.shape[0] !== 3) {
      throw new ValueError(`target_srgb must be shaped (3,), got ${shapeRepr(targetSrgb.shape)}`);
    }
    if (topK <= 0) throw new ValueError(`top_k must be positive, got ${topK}`);
    if (minSpacing < 0.0) throw new ValueError(`min_spacing must be non-negative, got ${floatRepr(minSpacing)}`);
    await this.#checkPalette(userMaterials);
    if (this.validCellCount <= 0) return [];

    const target = Uint8Array.from(targetSrgb.data);
    const targetLab = rgbToLab(cv, target);
    const queryK = Math.min(Math.max(Math.trunc(topK) * 8, 64), this.validCellCount);
    const nearest = this.#ensureTree().query(targetLab, queryK).indices;

    const candidateLab = new Float64Array(queryK * 3);
    const candidateDelta = new Float64Array(queryK);
    for (let i = 0; i < queryK; i++) {
      const row = nearest[i]!;
      let s = 0;
      for (let d = 0; d < 3; d++) {
        const value = this.achievedLab[row * 3 + d]!;
        candidateLab[i * 3 + d] = value;
        const diff = value - targetLab[d]!;
        s += diff * diff;
      }
      candidateDelta[i] = Math.sqrt(s);
    }
    const order = argsortStable(candidateDelta);
    const sortedLab = new Float64Array(queryK * 3);
    order.forEach((source, i) => sortedLab.set(candidateLab.subarray(source * 3, source * 3 + 3), i * 3));
    const kept = greedyLabSpacingDedup(sortedLab, minSpacing, Math.trunc(topK));
    if (kept.length === 0) return [];

    const canonicalToUser = Int32Array.from(await canonicalPaletteOrder(userMaterials));
    const N = this.layerCount;
    return [...kept].map((i) => {
      const source = order[i]!;
      const row = nearest[source]!;
      const recipe = Int32Array.from(this.candidateRecipes.subarray(row * N, (row + 1) * N), (m) => canonicalToUser.at(m)!);
      return {
        matched_rgb: this.achievedSrgb.slice(row * 3, row * 3 + 3),
        recipe,
        delta_e: candidateDelta[source]!,
      };
    });
  }
}

/** `MaterialCandidateRuntimeMetadata`: a persisted entry without its arrays. */
export interface MaterialCandidateRuntimeMetadata {
  metadata: Metadata;
  /** The large-file key of the .npz. */
  cacheFilePath: string;
  cacheFileSizeBytes: number;
}

export interface BuildMaterialCandidateRuntimeOptions {
  /** Materials in the user's order. */
  materials: readonly MaterialParams[];
  layerCount: number;
  layerHeightMm: number;
  /** "white" (default) or "black". */
  substrate?: string;
  /** MaterialCandidateCacheConfig.previewSafe() by default. */
  config?: MaterialCandidateCacheConfig | null;
}

/**
 * `build_material_candidate_runtime()`: an in-memory bounded candidate runtime. With a TaskContext, prediction
 * chunks run on helper Workers and large arrays are registered with `context.reserve` while the build runs.
 */
export async function buildMaterialCandidateRuntime(
  cv: OpenCV,
  { materials, layerCount, layerHeightMm, substrate = "white", config = null }: BuildMaterialCandidateRuntimeOptions,
  context?: TaskContext,
): Promise<MaterialCandidateRuntime> {
  if (materials.length === 0) throw new ValueError("materials must not be empty");
  const cfg = config ?? MaterialCandidateCacheConfig.previewSafe();
  const order = await canonicalPaletteOrder(materials);
  const canonicalMaterials = order.map((index) => materials[index]!);
  const recipeDtype = recipeDtypeForMaterialCount(canonicalMaterials.length);
  const N = Math.trunc(layerCount);
  const selection = await streamingCandidateSelection(cv, {
    materials: canonicalMaterials, layerCount: N, layerHeightMm, substrate: String(substrate), config: cfg, recipeDtype,
  }, context);
  const metadata: Metadata = {
    mode: "candidate_hybrid",
    cache_id: newCacheId(),
    layer_count: N,
    layer_height_mm: pyFloat(layerHeightMm),
    substrate: String(substrate),
    lab_grid_resolution: Math.trunc(cfg.lab_grid_resolution),
    candidate_budget: Math.trunc(cfg.candidate_budget),
    build_worker_count: Math.trunc(selection.workerCount),
    build_mode: "streaming_parallel",
    recipe_dtype: recipeDtype,
    ...candidateConfiguration(cfg),
    canonical_material_directory_names: canonicalMaterials.map((material) => String(material.directory_name)),
    canonical_materials: await describePalette(canonicalMaterials),
  };
  // `layer_dp` must equal the cache-key entry even when the recipe space was enumerated exactly; otherwise the
  // saved runtime is never found again. Build stats only exist for DP runs.
  if (cfg.usesLayerDp(N)) metadata.layer_dp = { state_cell_lab: pyFloat(cfg.layer_dp_state_cell_lab) };
  if (selection.buildInfo !== null) metadata.layer_dp_build = selection.buildInfo;
  return new MaterialCandidateRuntime(
    selection.recipes, selection.achievedSrgb, selection.achievedLab, selection.pinnedMask, metadata,
  );
}

// ---------------------------------------------------------------------------- persistence

/** `time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())`. */
function utcTimestamp(): string {
  return `${new Date().toISOString().slice(0, 19)}Z`;
}

const SAVE_KEYS = [
  "schema_version", "algorithm_version", "mode", "canonical_materials", "layer_count", "layer_height_mm", "substrate",
  "candidate_budget", "grid_resolution", "candidate_pool_multiplier", "batch_recipe_count", "seed",
  "inverse_refinement",
];

/** `save_material_candidate_runtime()`: write the runtime under its record (an existing record keeps its id). */
export async function saveMaterialCandidateRuntime(
  runtime: MaterialCandidateRuntime, { cacheRoot = null }: { cacheRoot?: string | null } = {},
): Promise<string> {
  const directory = defaultCacheDirectory(cacheRoot);
  const recipes = runtime.candidateRecipes;
  let maximum = 0;
  for (let i = 0; i < recipes.length; i++) if (recipes[i]! > maximum) maximum = recipes[i]!;
  const recipeDtype: RecipeDtype = maximum <= 255 ? "uint8" : "uint16";
  const recipesToSave = recipeDtype === "uint8" && !(recipes instanceof Uint8Array) ? Uint8Array.from(recipes) : recipes;
  const metadata: Metadata = { ...runtime.metadata };
  Object.assign(metadata, {
    schema_version: HYBRID_CANDIDATE_SCHEMA_VERSION,
    algorithm_version: HYBRID_CANDIDATE_ALGORITHM_VERSION,
    candidate_count: runtime.validCellCount,
    recipe_dtype: recipeDtype,
    built_at: pyBool(metadata.built_at ?? null) ? metadata.built_at! : utcTimestamp(),
  });

  const expected: Metadata = {};
  for (const key of SAVE_KEYS) {
    if (!Object.hasOwn(metadata, key)) throw new KeyError(key);
    expected[key] = metadata[key]!;
  }
  if (Object.hasOwn(metadata, "layer_dp")) expected.layer_dp = metadata.layer_dp!;
  let npzKey = await findCacheRecord(directory, expected);
  if (npzKey === null) {
    npzKey = `${directory}/candidate-${runtime.cacheId}.npz`;
  } else {
    const stored = await readCacheJson(cacheMetaPathFor(npzKey));
    if (!isDict(stored)) throw new AttributeError(`'list' object has no attribute 'get'`);
    if (!Object.hasOwn(stored, "cache_id")) throw new KeyError("cache_id");
    metadata.cache_id = stored.cache_id!;
  }

  const K = runtime.validCellCount;
  const N = K === 0 ? runtime.layerCount : recipesToSave.length / K;
  await writeCacheNpz(npzKey, {
    candidate_recipes: { dtype: recipeDtype, shape: [K, N], data: recipesToSave } as NpyArray,
    achieved_srgb: { dtype: "uint8", shape: [K, 3], data: runtime.achievedSrgb },
    achieved_lab: { dtype: "float32", shape: [K, 3], data: runtime.achievedLab },
    pinned_mask: { dtype: "bool", shape: [K], data: runtime.pinnedMask },
  });
  await writeCacheJson(cacheMetaPathFor(npzKey), metadata);
  Object.assign(runtime.metadata, metadata);
  return npzKey;
}

/** `_validated_candidate_runtime_metadata()`: a copy of the metadata, or null when it is for other parameters. */
async function validatedCandidateRuntimeMetadata(
  metadata: JsonValue, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number,
  substrate: string, candidateBudget: number, config: MaterialCandidateCacheConfig | null,
): Promise<Metadata | null> {
  let expected: Metadata;
  try {
    expected = await candidateCacheParameters(materials, layerCount, layerHeightMm, substrate, candidateBudget, config);
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
  if (!isDict(metadata)) throw new AttributeError(`'list' object has no attribute 'get'`);
  for (const [key, value] of Object.entries(expected)) {
    if (!pyEqual(Object.hasOwn(metadata, key) ? metadata[key] : null, value)) return null;
  }
  return { ...metadata };
}

/** `load_material_candidate_runtime_metadata()`: the metadata of a saved runtime without opening its arrays. */
export async function loadMaterialCandidateRuntimeMetadata(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { candidateBudget, cacheRoot = null, config = null }: CandidateCacheLocation,
): Promise<MaterialCandidateRuntimeMetadata | null> {
  const npzKey = await candidateCacheFilePath(materials, layerCount, layerHeightMm, substrate, {
    candidateBudget, cacheRoot, config,
  });
  const metaKey = cacheMetaPathFor(npzKey);
  if (!(await cacheFileExists(npzKey)) || !(await cacheFileExists(metaKey))) return null;
  let metadata: JsonValue;
  let fileSize: number;
  try {
    metadata = await readCacheJson(metaKey);
    const stored = await readLargeFile(npzKey);
    if (stored === null) return null;
    fileSize = stored.record.size;
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof JSONDecodeError) return null;
    throw error;
  }
  const validated = await validatedCandidateRuntimeMetadata(
    metadata, materials, layerCount, layerHeightMm, substrate, candidateBudget, config,
  );
  if (validated === null) return null;
  return { metadata: validated, cacheFilePath: npzKey, cacheFileSizeBytes: fileSize };
}

/** `ndarray.astype(dtype)` of a numeric array read from a cache file (C casts: integers wrap). */
function castArray(array: NpyArray, dtype: "uint8" | "uint16" | "float32" | "bool"): Uint8Array | Uint16Array | Float32Array {
  const source = array.data;
  if (array.dtype === dtype) return source as Uint8Array | Uint16Array | Float32Array;
  if (Array.isArray(source)) throw new ValueError(`could not convert ${array.dtype} to ${dtype}`);
  const values = source as ArrayLike<number | bigint>;
  const length = values.length;
  if (dtype === "float32") return Float32Array.from({ length }, (_v, i) => Number(values[i]!));
  // bool(NaN) is True.
  if (dtype === "bool") return Uint8Array.from({ length }, (_v, i) => (values[i] !== 0 && values[i] !== 0n ? 1 : 0));
  const bits = dtype === "uint8" ? 8 : 16;
  const out = dtype === "uint8" ? new Uint8Array(length) : new Uint16Array(length);
  for (let i = 0; i < length; i++) {
    const v = values[i]!;
    out[i] = typeof v === "bigint" ? Number(BigInt.asUintN(bits, v)) : Number.isFinite(v) ? Math.trunc(v) : 0;
  }
  return out;
}

/** `load_material_candidate_runtime()`: the saved runtime of these parameters, or null when missing or invalid. */
export async function loadMaterialCandidateRuntime(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { candidateBudget, cacheRoot = null, config = null }: CandidateCacheLocation,
): Promise<MaterialCandidateRuntime | null> {
  const npzKey = await candidateCacheFilePath(materials, layerCount, layerHeightMm, substrate, {
    candidateBudget, cacheRoot, config,
  });
  const metaKey = cacheMetaPathFor(npzKey);
  if (!(await cacheFileExists(npzKey)) || !(await cacheFileExists(metaKey))) return null;
  let raw: JsonValue;
  try {
    raw = await readCacheJson(metaKey);
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof JSONDecodeError) return null;
    throw error;
  }
  const metadata = await validatedCandidateRuntimeMetadata(
    raw, materials, layerCount, layerHeightMm, substrate, candidateBudget, config,
  );
  if (metadata === null) return null;

  let recipes: NpyArray;
  let candidateRecipes: RecipeArray;
  let achievedSrgb: NpyArray;
  let achievedLab: NpyArray;
  let pinnedMask: NpyArray;
  try {
    const loaded = await CacheNpz.open(npzKey);
    if (loaded === null) return null;
    recipes = await loaded.get("candidate_recipes");
    candidateRecipes = recipes.dtype === "uint8" || recipes.dtype === "uint16"
      ? recipes.data as RecipeArray : castArray(recipes, "uint16") as Uint16Array;
    const srgb = await loaded.get("achieved_srgb");
    achievedSrgb = { ...srgb, dtype: "uint8", data: castArray(srgb, "uint8") } as NpyArray;
    const lab = await loaded.get("achieved_lab");
    achievedLab = { ...lab, dtype: "float32", data: castArray(lab, "float32") } as NpyArray;
    const pinned = await loaded.get("pinned_mask");
    pinnedMask = { ...pinned, dtype: "bool", data: castArray(pinned, "bool") } as NpyArray;
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof KeyError) return null;
    throw error;
  }
  const K = recipes.shape[0]!;
  const same = (shape: number[], expectedShape: number[]) =>
    shape.length === expectedShape.length && shape.every((v, i) => v === expectedShape[i]);
  if (
    recipes.shape.length !== 2 || recipes.shape[1] !== Math.trunc(layerCount)
    || !same(achievedSrgb.shape, [K, 3]) || !same(achievedLab.shape, [K, 3]) || !same(pinnedMask.shape, [K])
  ) {
    return null;
  }
  metadata.candidate_count = K;
  return new MaterialCandidateRuntime(
    candidateRecipes, achievedSrgb.data as Uint8Array, achievedLab.data as Float32Array, pinnedMask.data as Uint8Array,
    metadata,
  );
}

/** `delete_material_candidate_runtime()`: remove the record's two files; true when one was removed. */
export async function deleteMaterialCandidateRuntime(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { candidateBudget, cacheRoot = null, config = null }: CandidateCacheLocation,
): Promise<boolean> {
  const npzKey = await candidateCacheFilePath(materials, layerCount, layerHeightMm, substrate, {
    candidateBudget, cacheRoot, config,
  });
  let deleted = false;
  for (const key of [npzKey, cacheMetaPathFor(npzKey)]) {
    if (await deleteLargeFile(key)) deleted = true;
  }
  return deleted;
}
