// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_lut_provider.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material archives and solver caches for the conversion hot path: load_materials, clear_memo_caches,
// load_solver_cache, load_solver_runtime, dynamic_layer_runtime_root and load_dynamic_candidate_runtime.
//
// Differences: upstream memoizes loaded palettes in the process, keyed by the archive files' contents; here every
// call reads the archives again. The results are the same (the key compares the contents), only the work is repeated.
// The available memory of load_dynamic_candidate_runtime comes from the task (TaskContext.availableBytes) instead
// of get_effective_memory_capacity(); report_worker_stage (worker diagnostics) is not ported.
import { FileNotFoundError, OSError, ValueError } from "../engine/errors";
import type { TaskContext } from "../engine/tasks";
import type { OpenCV } from "../wasm/opencv";
import { getLogger } from "../api/structured_logging";
import { MaterialArchiveUnavailableError } from "./errors";
import {
  DEFAULT_GRID_RESOLUTION, type MaterialSolverCache, defaultCacheDirectory, loadMaterialSolverCacheWithFallback,
} from "./material_cache";
import {
  DEFAULT_PERSISTED_CANDIDATE_BUDGET, LEGACY_PERSISTED_CANDIDATE_BUDGET, MAX_PERSISTED_CANDIDATE_BUDGET,
  MaterialCandidateCacheConfig, type MaterialCandidateRuntime, PREVIEW_SAFE_CANDIDATE_BUDGET,
  QUALITY_8M_CANDIDATE_BUDGET, buildMaterialCandidateRuntime, loadMaterialCandidateRuntime,
  saveMaterialCandidateRuntime,
} from "./material_candidate_cache";
import type { MaterialParams } from "./material_color_solver";
import { type LoadMaterialOptions, loadMultipleMaterials } from "./material_lut_synthesis";

const log = getLogger("core.material_lut_provider");

/** Per-layer runtimes saved by dynamic Prepare; fixed-layer lookups never scan this subfolder. */
export const DYNAMIC_LAYER_RUNTIME_SUBDIRECTORY = "dynamic-layer-runtimes";

/** Saved smart-cache budgets probed by fixed-layer lookups, largest first. */
export const PERSISTED_RUNTIME_PROBE_BUDGETS: readonly number[] = [
  MAX_PERSISTED_CANDIDATE_BUDGET,
  DEFAULT_PERSISTED_CANDIDATE_BUDGET,
  QUALITY_8M_CANDIDATE_BUDGET,
  LEGACY_PERSISTED_CANDIDATE_BUDGET,
  PREVIEW_SAFE_CANDIDATE_BUDGET,
];

export interface SolverCacheOptions {
  gridResolution?: number;
  /** Upstream's `cache_root` (see defaultCacheDirectory in core/material_cache.ts). */
  cacheRoot?: string | null;
}

/** `load_solver_cache()`: load_material_solver_cache_with_fallback, not memoized (as upstream). */
export function loadSolverCache(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { gridResolution = DEFAULT_GRID_RESOLUTION, cacheRoot = null }: SolverCacheOptions = {},
): Promise<[MaterialSolverCache | null, number | null]> {
  return loadMaterialSolverCacheWithFallback(materials, layerCount, layerHeightMm, substrate, {
    gridResolution, cacheRoot,
  });
}

/**
 * `load_solver_runtime()`: a persisted solver cache first; then a persisted candidate runtime (of the probe budgets,
 * or only of `candidateBudget`); otherwise a bounded candidate runtime is built (not saved). `context` lets the
 * build use helper Workers and registers its arrays.
 */
export async function loadSolverRuntime(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { gridResolution = DEFAULT_GRID_RESOLUTION, cacheRoot = null, candidateBudget = null, context }:
  SolverCacheOptions & { candidateBudget?: number | null; context?: TaskContext } = {},
): Promise<[MaterialSolverCache | MaterialCandidateRuntime | null, number | null]> {
  const [cache, actualGrid] = await loadSolverCache(materials, layerCount, layerHeightMm, substrate, {
    gridResolution, cacheRoot,
  });
  if (cache !== null) return [cache, actualGrid];
  let config: MaterialCandidateCacheConfig;
  if (candidateBudget === null) {
    for (const budget of PERSISTED_RUNTIME_PROBE_BUDGETS) {
      const persisted = await loadMaterialCandidateRuntime(materials, layerCount, layerHeightMm, substrate, {
        candidateBudget: budget, cacheRoot,
      });
      if (persisted !== null) return [persisted, persisted.gridResolution];
    }
    config = MaterialCandidateCacheConfig.previewSafe();
  } else {
    config = MaterialCandidateCacheConfig.persistedForBudget(Math.trunc(candidateBudget));
    const persisted = await loadMaterialCandidateRuntime(materials, layerCount, layerHeightMm, substrate, {
      candidateBudget: config.candidate_budget, cacheRoot,
    });
    if (persisted !== null) return [persisted, persisted.gridResolution];
  }
  const runtime = await buildMaterialCandidateRuntime(cv, {
    materials, layerCount: Math.trunc(layerCount), layerHeightMm, substrate: String(substrate), config,
  }, context);
  return [runtime, runtime.gridResolution];
}

/**
 * `dynamic_layer_runtime_root()`: the `cacheRoot` of runtimes saved by dynamic Prepare. It is inside the solver
 * cache directory but never scanned by fixed-layer lookups.
 */
export function dynamicLayerRuntimeRoot(cacheRoot: string | null = null): string {
  return `${defaultCacheDirectory(cacheRoot)}/${DYNAMIC_LAYER_RUNTIME_SUBDIRECTORY}`;
}

/**
 * `load_dynamic_candidate_runtime()`: one pinned-budget candidate runtime, never a solver cache. A persisted runtime
 * of the budget wins, then one saved under dynamicLayerRuntimeRoot; otherwise it is built (and saved there with
 * `persist`; save failures are only logged). `availableBytes` defaults to the task's estimate.
 */
export async function loadDynamicCandidateRuntime(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { candidateBudget = PREVIEW_SAFE_CANDIDATE_BUDGET, cacheRoot = null, persist = false, context, availableBytes }: {
    candidateBudget?: number; cacheRoot?: string | null; persist?: boolean; context?: TaskContext;
    availableBytes?: number;
  } = {},
): Promise<[MaterialCandidateRuntime, number | null]> {
  let config = MaterialCandidateCacheConfig.persistedForBudget(Math.trunc(candidateBudget));
  const location = { candidateBudget: config.candidate_budget };
  const persisted = await loadMaterialCandidateRuntime(materials, Math.trunc(layerCount), layerHeightMm, String(substrate), {
    ...location, cacheRoot,
  });
  if (persisted !== null) return [persisted, persisted.gridResolution];
  const preparedRoot = dynamicLayerRuntimeRoot(cacheRoot);
  const prepared = await loadMaterialCandidateRuntime(materials, Math.trunc(layerCount), layerHeightMm, String(substrate), {
    ...location, cacheRoot: preparedRoot,
  });
  if (prepared !== null) return [prepared, prepared.gridResolution];

  const available = availableBytes ?? context?.availableBytes;
  // Bound prediction scratch and in-flight Sobol batches independently of the sample count and seeds.
  const executionRows = available === undefined ? 65_536 : Math.max(1024, Math.min(65_536, Math.floor(available / (8 * 256))));
  config = new MaterialCandidateCacheConfig({
    ...config,
    execution_batch_recipe_count: executionRows,
    build_worker_count: available !== undefined && available < 512 * 1024 ** 2 ? 1 : 2,
  });
  const runtime = await buildMaterialCandidateRuntime(cv, {
    materials, layerCount: Math.trunc(layerCount), layerHeightMm, substrate: String(substrate), config,
  }, context);
  if (persist) {
    try {
      await saveMaterialCandidateRuntime(runtime, { cacheRoot: preparedRoot });
    } catch (error) {
      if (!(error instanceof OSError)) throw error;
      log.warning("Dynamic layer runtime could not be saved", {
        event: "dynamic_layer_runtime_save_failed", error_type: error.name, error_message: error.message,
        layer_count: Math.trunc(Number(runtime.metadata.layer_count ?? 0)),
        candidate_budget: Math.trunc(Number(runtime.metadata.candidate_budget ?? 0)),
      });
    }
  }
  return [runtime, runtime.gridResolution];
}

/**
 * `load_materials()`: the material archives in the given order. A missing or unusable archive is a
 * MaterialArchiveUnavailableError (a conversion input error). The returned list and its MaterialParams are
 * read-only.
 */
export async function loadMaterials(
  directoryNames: readonly string[], options: LoadMaterialOptions & { useCache?: boolean } = {},
): Promise<readonly MaterialParams[]> {
  const { useCache: _useCache, ...loadOptions } = options;
  try {
    return Object.freeze(await loadMultipleMaterials(directoryNames, loadOptions));
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      throw new MaterialArchiveUnavailableError(
        `${error.message} Select an available material or import a complete material archive.`,
      );
    }
    if (error instanceof ValueError) throw new MaterialArchiveUnavailableError(error.message);
    throw error;
  }
}

/** `clear_memo_caches()`: nothing is memoized here (see the header). */
export function clearMemoCaches(): void {}
