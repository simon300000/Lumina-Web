// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/material_workbench_workers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material-workbench compute tasks ("material_workbench.*" in engine/tasks.ts): inputs are material directory
// names, the materials root, the cache root and scalars; results are plain objects.
//
// `materials_dir` is the user-files root of the materials (upstream passes its resolved MATERIALS_DIR) and
// `cache_root` is a cache root of core/material_cache.ts: null means the default solver cache directory. (Upstream's
// route passes the parent of its default cache directory, which the cache helpers turn back into that directory; a
// non-null root here maps to "<root>/_solver_cache" instead, see defaultCacheDirectory.)
//
// Difference: report_worker_stage (worker diagnostics) is not ported.
import type { DynamicLayerCachePrepareResult } from "../../core/material_cache_overview";
import type { ColorSuggestion, MaterialParams } from "../../core/material_color_solver";
import type { GamutContributionResult, GamutCoverageResult } from "../../core/material_gamut_coverage";
import { loadMultipleMaterials } from "../../core/material_lut_synthesis";
import { nativeOpenCV } from "../../core/native_reference";
import { toPlainJson } from "../../core/single_stage/python_support";
import { OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import type { TaskContext } from "../../engine/tasks";
import { getLogger } from "../structured_logging";

const log = getLogger("api.routers.single_stage");

export interface MaterialWorkbenchParams {
  directory_names: string[];
  materials_dir: string | null;
  cache_root: string | null;
  layer_mode: string;
  layer_count: number;
  min_layer_count: number | null;
  backing_index: number | null;
  layer_height_mm: number;
  substrate: string;
  max_points: number;
}

/** `int(None)` of a missing dynamic setting: Python's TypeError text. */
function int(value: number | null): number {
  if (value === null) {
    throw new PyTypeError("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
  }
  return Math.trunc(value);
}

function loadMaterials(params: MaterialWorkbenchParams): Promise<MaterialParams[]> {
  return loadMultipleMaterials(params.directory_names, { materialsDir: params.materials_dir });
}

/** `worker_material_gamut_coverage()`: dynamic or fixed-layer gamut coverage. */
export async function workerMaterialGamutCoverage(
  params: MaterialWorkbenchParams, context?: TaskContext,
): Promise<GamutCoverageResult> {
  const { computeDynamicLayerGamut, computeFixedLayerGamut } = await import("../../core/material_gamut_coverage");
  const materials = await loadMaterials(params);
  const cv = await nativeOpenCV();
  if (params.layer_mode === "dynamic") {
    return computeDynamicLayerGamut(
      cv, materials, int(params.backing_index), params.layer_height_mm, params.substrate,
      int(params.min_layer_count), params.layer_count,
      { maxPoints: params.max_points, cacheRoot: params.cache_root, context },
    );
  }
  return computeFixedLayerGamut(cv, materials, params.layer_count, params.layer_height_mm, params.substrate, {
    maxPoints: params.max_points, cacheRoot: params.cache_root, context,
  });
}

/** `worker_material_gamut_contributions()`. */
export async function workerMaterialGamutContributions(
  params: MaterialWorkbenchParams, context?: TaskContext,
): Promise<GamutContributionResult> {
  const { computeMaterialContributions } = await import("../../core/material_gamut_coverage");
  const materials = await loadMaterials(params);
  return computeMaterialContributions(
    await nativeOpenCV(), materials, params.layer_count, params.layer_height_mm, params.substrate, { context });
}

/** `worker_material_cache_prepare()`. */
export async function workerMaterialCachePrepare(
  params: MaterialWorkbenchParams, context?: TaskContext,
): Promise<DynamicLayerCachePrepareResult> {
  const { prepareDynamicLayerCache } = await import("../../core/material_cache_overview");
  const materials = await loadMaterials(params);
  return prepareDynamicLayerCache(
    await nativeOpenCV(), materials, int(params.backing_index), params.layer_height_mm, params.substrate,
    int(params.min_layer_count), params.layer_count, { cacheRoot: params.cache_root, context },
  );
}

// ---- route work that upstream runs in a thread (anyio.to_thread) of api/routers/single_stage.py ----
// These take the MaterialParams the route loaded. Metadata comes back as plain JSON numbers (no PyFloat).

/** Size of a saved large file, or 0 (upstream's `stat().st_size` with `except OSError: 0`). */
async function savedFileSize(key: string): Promise<number> {
  const { readLargeFile } = await import("../../engine/large_files");
  try {
    return (await readLargeFile(key))?.record.size ?? 0;
  } catch (error) {
    if (error instanceof OSError) return 0;
    throw error;
  }
}

export interface MaterialSolverBuildPayload {
  materials: MaterialParams[];
  layer_count: number;
  layer_height_mm: number;
  substrate: string;
  grid_resolution: number;
}

export interface SavedMaterialSolverEntry {
  metadata: Record<string, unknown>;
  cache_file_size_bytes: number;
}

/**
 * `_run_build()` of /material-solver-cache/build (without its semaphore, which the route holds): build and save an
 * exhaustive cache; the metadata and the saved file's size. Upstream turns a save OSError into its HTTP 500
 * "could not be built" answer; here it becomes a RuntimeError, which the route answers with the same 500.
 */
export async function workerMaterialSolverCacheBuild(payload: MaterialSolverBuildPayload): Promise<SavedMaterialSolverEntry> {
  const { buildMaterialSolverCache, saveMaterialSolverCache } = await import("../../core/material_cache");
  const cache = await buildMaterialSolverCache(
    await nativeOpenCV(), payload.materials, payload.layer_count, payload.layer_height_mm, payload.substrate,
    { gridResolution: payload.grid_resolution },
  );
  let key: string;
  try {
    key = await saveMaterialSolverCache(cache);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    log.error("Material solver cache save failed", {
      event: "material_solver_cache_build_failed", stage: "save", error_type: error.name, error_message: error.message,
      material_count: payload.materials.length, layer_count: payload.layer_count,
      grid_resolution: payload.grid_resolution,
    });
    throw new RuntimeError("Material solver cache save failed", { cause: error });
  }
  return { metadata: toPlainJson({ ...cache.metadata }), cache_file_size_bytes: await savedFileSize(key) };
}

export interface MaterialSolverRuntimeBuildPayload {
  materials: MaterialParams[];
  layer_count: number;
  layer_height_mm: number;
  substrate: string;
  candidate_budget: number;
}

/** The build-and-save part of `_run_build_or_reuse()` of /material-solver-runtime/build. */
export async function workerMaterialSolverRuntimeBuild(
  payload: MaterialSolverRuntimeBuildPayload, context?: TaskContext,
): Promise<SavedMaterialSolverEntry> {
  const { MaterialCandidateCacheConfig, buildMaterialCandidateRuntime, saveMaterialCandidateRuntime } =
    await import("../../core/material_candidate_cache");
  const runtime = await buildMaterialCandidateRuntime(await nativeOpenCV(), {
    materials: payload.materials, layerCount: payload.layer_count, layerHeightMm: payload.layer_height_mm,
    substrate: payload.substrate,
    config: MaterialCandidateCacheConfig.persistedForBudget(Math.trunc(payload.candidate_budget)),
  }, context);
  let key: string;
  try {
    key = await saveMaterialCandidateRuntime(runtime);
  } catch (error) {
    if (error instanceof OSError) throw new RuntimeError(`Failed to save runtime: ${error.message}`, { cause: error });
    throw error;
  }
  return { metadata: toPlainJson({ ...runtime.metadata }), cache_file_size_bytes: await savedFileSize(key) };
}

export interface MaterialSuggestPayload {
  materials: MaterialParams[];
  layer_count: number;
  layer_height_mm: number;
  substrate: string;
  target_rgb: number[];
  top_k: number;
  min_spacing: number;
}

/** `_run_suggest()` of /material-solver-cache/suggest-colors: the MITM fallback. */
export async function workerMaterialSuggestColors(payload: MaterialSuggestPayload): Promise<ColorSuggestion[]> {
  const { suggestColorsForTarget } = await import("../../core/material_color_solver");
  return suggestColorsForTarget(
    await nativeOpenCV(), Uint8Array.from(payload.target_rgb), payload.materials, payload.layer_count,
    payload.layer_height_mm, payload.substrate, { topK: payload.top_k, minSpacing: payload.min_spacing },
  );
}

/**
 * `_build_preview_runtime()` of /material-solver-cache/suggest-colors (deep stacks without a saved runtime) and the
 * `lookup_top_k` that follows it. The runtime cannot leave this Worker, so the lookup runs here too; a ValueError of
 * the lookup (the route's 422) comes back as `lookup_error`, while errors of the build stay errors.
 */
export async function workerMaterialPreviewRuntimeSuggest(
  payload: MaterialSuggestPayload, context?: TaskContext,
): Promise<{ suggestions: ColorSuggestion[]; valid_cell_count: number } | { lookup_error: string }> {
  const { MaterialCandidateCacheConfig, buildMaterialCandidateRuntime } = await import("../../core/material_candidate_cache");
  const cv = await nativeOpenCV();
  const runtime = await buildMaterialCandidateRuntime(cv, {
    materials: payload.materials, layerCount: payload.layer_count, layerHeightMm: payload.layer_height_mm,
    substrate: payload.substrate, config: MaterialCandidateCacheConfig.previewSafe(),
  }, context);
  try {
    const suggestions = await runtime.lookupTopK(cv, { data: payload.target_rgb, shape: [3] }, payload.materials, {
      topK: payload.top_k, minSpacing: payload.min_spacing,
    });
    return { suggestions, valid_cell_count: runtime.validCellCount };
  } catch (error) {
    if (error instanceof ValueError) return { lookup_error: error.message };
    throw error;
  }
}

/** `worker_material_cache_delete()`. */
export async function workerMaterialCacheDelete(params: MaterialWorkbenchParams): Promise<boolean> {
  const { deleteDynamicLayerCache } = await import("../../core/material_cache_overview");
  const materials = await loadMaterials(params);
  return deleteDynamicLayerCache(
    materials, int(params.backing_index), params.layer_height_mm, params.substrate, int(params.min_layer_count),
    params.layer_count, { cacheRoot: params.cache_root },
  );
}
