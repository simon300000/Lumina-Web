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
import type { MaterialParams } from "../../core/material_color_solver";
import type { GamutContributionResult, GamutCoverageResult } from "../../core/material_gamut_coverage";
import { loadMultipleMaterials } from "../../core/material_lut_synthesis";
import { nativeOpenCV } from "../../core/native_reference";
import { PyTypeError } from "../../engine/errors";
import type { TaskContext } from "../../engine/tasks";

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

/** `worker_material_cache_delete()`. */
export async function workerMaterialCacheDelete(params: MaterialWorkbenchParams): Promise<boolean> {
  const { deleteDynamicLayerCache } = await import("../../core/material_cache_overview");
  const materials = await loadMaterials(params);
  return deleteDynamicLayerCache(
    materials, int(params.backing_index), params.layer_height_mm, params.substrate, int(params.min_layer_count),
    params.layer_count, { cacheRoot: params.cache_root },
  );
}
