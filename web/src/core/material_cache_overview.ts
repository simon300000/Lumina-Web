// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_cache_overview.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Read-only cache overview of a material combination (from metadata sidecars only) and the explicit "prepare" and
// "delete" actions for dynamic layer counts. Results are plain objects with upstream's field names; upstream's
// `is_ready` property is dynamicOverviewIsReady(). Functions that build take OpenCV first.
//
// Differences: report_worker_stage (worker diagnostics) is not ported. A saved file's size and modification time
// come from its large-file record (size and updated_at) instead of stat(); the .npz bytes differ from upstream's (see
// core/material_cache.ts), so the sizes do too.
import { readLargeFile } from "../engine/large_files";
import type { TaskContext } from "../engine/tasks";
import { pyRound } from "../lib/py_builtins";
import type { OpenCV } from "../wasm/opencv";
import { findAnyCachedGrid } from "./material_cache";
import {
  PREVIEW_SAFE_CANDIDATE_BUDGET, deleteMaterialCandidateRuntime, loadMaterialCandidateRuntimeMetadata,
} from "./material_candidate_cache";
import type { MaterialParams } from "./material_color_solver";
import {
  type DynamicCatalogCacheKey, buildDynamicCatalogCacheKey, deleteDynamicCandidateCatalog,
  dynamicMaterialCanonicalOrder, findDynamicCandidateCatalogFile,
} from "./material_dynamic_catalog_cache";
import {
  DynamicMaterialSolveConfig, dynamicPerLayerCandidateBudget, loadOrBuildPersistentDynamicCatalog,
} from "./material_dynamic_solver";
import {
  PERSISTED_RUNTIME_PROBE_BUDGETS, dynamicLayerRuntimeRoot, loadDynamicCandidateRuntime,
} from "./material_lut_provider";

/** Base catalog budget; wide ranges split it using the converter's policy. */
export const DYNAMIC_CANDIDATE_BUDGET = PREVIEW_SAFE_CANDIDATE_BUDGET;

/** Size and modification time of one saved cache file. */
export interface SavedFileInfo {
  size_bytes: number;
  modified_at: string | null;
}

/** Saved caches a fixed-layer conversion can use. */
export interface FixedLayerCacheOverview {
  /** Grids of saved exhaustive caches, finest first. */
  exhaustive_grid_resolutions: number[];
  /** Budgets of saved smart caches, largest first. */
  saved_runtime_budgets: number[];
}

/** Saved data a dynamic-layer conversion can use. */
export interface DynamicLayerCacheOverview {
  /** Budget pinned for every layer count. */
  candidate_budget: number;
  /** Saved merged catalog for exactly these settings, if any. */
  catalog: SavedFileInfo | null;
  saved_layer_counts: number[];
  /** Layer counts that would be built from scratch. */
  missing_layer_counts: number[];
  prepared_layer_counts: number[];
}

/** `DynamicLayerCacheOverview.is_ready`: a conversion can skip all candidate building. */
export function dynamicOverviewIsReady(overview: DynamicLayerCacheOverview): boolean {
  return overview.catalog !== null;
}

/** Outcome of an explicit dynamic-cache preparation. */
export interface DynamicLayerCachePrepareResult {
  overview: DynamicLayerCacheOverview;
  built: boolean;
  elapsed_seconds: number;
}

export interface CacheRootOption {
  /** Upstream's `cache_root` (see defaultCacheDirectory in core/material_cache.ts). */
  cacheRoot?: string | null;
}

export interface BuildCacheOptions extends CacheRootOption {
  /** Lets candidate runtime builds use helper Workers. */
  context?: TaskContext;
}

/** `_file_info()`: size and `%Y-%m-%dT%H:%M:%SZ` UTC time of a saved file, or null when it is missing. */
async function fileInfo(key: string): Promise<SavedFileInfo | null> {
  const stored = await readLargeFile(key);
  if (stored === null) return null;
  const modified = `${new Date(Math.floor(stored.record.updated_at) * 1000).toISOString().slice(0, 19)}Z`;
  return { size_bytes: Math.trunc(stored.record.size), modified_at: modified };
}

/** `describe_fixed_layer_caches()`: saved exhaustive grids and smart-cache budgets, without loading them. */
export async function describeFixedLayerCaches(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { cacheRoot = null }: CacheRootOption = {},
): Promise<FixedLayerCacheOverview> {
  const grids = (await findAnyCachedGrid(materials, layerCount, layerHeightMm, substrate, { cacheRoot }))
    .map(([grid]) => grid);
  const budgets: number[] = [];
  for (const budget of PERSISTED_RUNTIME_PROBE_BUDGETS) {
    const record = await loadMaterialCandidateRuntimeMetadata(materials, layerCount, layerHeightMm, substrate, {
      candidateBudget: Math.trunc(budget), cacheRoot,
    });
    if (record !== null) budgets.push(Math.trunc(budget));
  }
  return { exhaustive_grid_resolutions: grids, saved_runtime_budgets: budgets };
}

function dynamicKey(
  materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  config: DynamicMaterialSolveConfig,
): Promise<DynamicCatalogCacheKey> {
  return buildDynamicCatalogCacheKey(materials, {
    backingMaterialIndex: Math.trunc(backingIndex), layerHeightMm, substrate: String(substrate),
    minLayerCount: config.min_layer_count, maxLayerCount: config.max_layer_count,
    candidateBudget: DYNAMIC_CANDIDATE_BUDGET,
  });
}

/** `_canonical_dynamic_palette()`: the material order dynamic conversion uses when loading per-layer runtimes. */
async function canonicalDynamicPalette(materials: readonly MaterialParams[]): Promise<MaterialParams[]> {
  return (await dynamicMaterialCanonicalOrder(materials)).map((index) => materials[index]!);
}

/**
 * `_dynamic_layer_runtime_sources()`: whether candidates are reusable (a matching-budget shared smart cache, then
 * the isolated Prepare folder) and whether Prepare owns a saved copy.
 */
async function dynamicLayerRuntimeSources(
  canonical: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  cacheRoot: string | null, candidateBudget: number,
): Promise<[boolean, boolean]> {
  const available: boolean[] = [];
  for (const root of [cacheRoot, dynamicLayerRuntimeRoot(cacheRoot)]) {
    const record = await loadMaterialCandidateRuntimeMetadata(canonical, layerCount, layerHeightMm, String(substrate), {
      candidateBudget, cacheRoot: root,
    });
    available.push(record !== null);
  }
  return [available.some(Boolean), available[1]!];
}

/** `describe_dynamic_layer_caches()`: saved dynamic-mode data, without loading or building anything. */
export async function describeDynamicLayerCaches(
  materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  minLayerCount: number, maxLayerCount: number, { cacheRoot = null }: CacheRootOption = {},
): Promise<DynamicLayerCacheOverview> {
  const config = new DynamicMaterialSolveConfig(Math.trunc(minLayerCount), Math.trunc(maxLayerCount), 0.0);
  const key = await dynamicKey(materials, backingIndex, layerHeightMm, substrate, config);
  const catalogPath = await findDynamicCandidateCatalogFile(key, { cacheRoot });
  const perLayerBudget = dynamicPerLayerCandidateBudget(
    DYNAMIC_CANDIDATE_BUDGET, config.max_layer_count - config.min_layer_count + 1);
  const canonical = await canonicalDynamicPalette(materials);
  const saved: number[] = [];
  const missing: number[] = [];
  const prepared: number[] = [];
  for (let layerCount = config.min_layer_count; layerCount <= config.max_layer_count; layerCount++) {
    const [isSaved, isPrepared] = await dynamicLayerRuntimeSources(
      canonical, layerCount, layerHeightMm, substrate, cacheRoot, perLayerBudget);
    (isSaved ? saved : missing).push(layerCount);
    if (isPrepared) prepared.push(layerCount);
  }
  return {
    candidate_budget: perLayerBudget,
    catalog: catalogPath !== null ? await fileInfo(catalogPath) : null,
    saved_layer_counts: saved,
    missing_layer_counts: missing,
    prepared_layer_counts: prepared,
  };
}

/** `prepare_missing_layer_runtimes()`: build and save the missing per-layer runtimes before the catalog lock. */
export async function prepareMissingLayerRuntimes(
  cv: OpenCV, materials: readonly MaterialParams[], layerHeightMm: number, substrate: string,
  overview: DynamicLayerCacheOverview, { cacheRoot = null, context }: BuildCacheOptions = {},
): Promise<void> {
  if (overview.missing_layer_counts.length === 0) return;
  const canonical = await canonicalDynamicPalette(materials);
  for (const layerCount of overview.missing_layer_counts) {
    await loadDynamicCandidateRuntime(cv, canonical, layerCount, layerHeightMm, String(substrate), {
      candidateBudget: overview.candidate_budget, cacheRoot, persist: true, context,
    });
  }
}

/**
 * `prepare_dynamic_layer_cache()`: build and save everything a dynamic conversion needs (each per-layer candidate
 * set in the isolated Prepare folder, then the merged catalog). Nothing is built when all of it is saved.
 */
export async function prepareDynamicLayerCache(
  cv: OpenCV, materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  minLayerCount: number, maxLayerCount: number, { cacheRoot = null, context }: BuildCacheOptions = {},
): Promise<DynamicLayerCachePrepareResult> {
  const config = new DynamicMaterialSolveConfig(Math.trunc(minLayerCount), Math.trunc(maxLayerCount), 0.0);
  const before = await describeDynamicLayerCaches(
    materials, backingIndex, layerHeightMm, substrate, config.min_layer_count, config.max_layer_count, { cacheRoot });
  if (dynamicOverviewIsReady(before) && before.missing_layer_counts.length === 0) {
    return { overview: before, built: false, elapsed_seconds: 0.0 };
  }
  const started = performance.now();
  await prepareMissingLayerRuntimes(cv, materials, layerHeightMm, substrate, before, { cacheRoot, context });
  await loadOrBuildPersistentDynamicCatalog(
    cv, materials, Math.trunc(backingIndex), layerHeightMm, String(substrate), config,
    { candidateBudget: DYNAMIC_CANDIDATE_BUDGET, cacheRoot, context },
  );
  const elapsed = (performance.now() - started) / 1000;
  const overview = await describeDynamicLayerCaches(
    materials, backingIndex, layerHeightMm, substrate, config.min_layer_count, config.max_layer_count, { cacheRoot });
  return { overview, built: true, elapsed_seconds: pyRound(elapsed, 3) };
}

/**
 * `delete_dynamic_layer_cache()`: delete the merged catalog and the per-layer candidates Prepare saved for every
 * layer count of the range (shared smart caches are never touched). Whether any saved file was removed.
 */
export async function deleteDynamicLayerCache(
  materials: readonly MaterialParams[], backingIndex: number, layerHeightMm: number, substrate: string,
  minLayerCount: number, maxLayerCount: number, { cacheRoot = null }: CacheRootOption = {},
): Promise<boolean> {
  const config = new DynamicMaterialSolveConfig(Math.trunc(minLayerCount), Math.trunc(maxLayerCount), 0.0);
  const key = await dynamicKey(materials, backingIndex, layerHeightMm, substrate, config);
  let removed = await deleteDynamicCandidateCatalog(key, { cacheRoot });
  const canonical = await canonicalDynamicPalette(materials);
  const preparedRoot = dynamicLayerRuntimeRoot(cacheRoot);
  const perLayerBudget = dynamicPerLayerCandidateBudget(
    DYNAMIC_CANDIDATE_BUDGET, config.max_layer_count - config.min_layer_count + 1);
  for (let layerCount = config.min_layer_count; layerCount <= config.max_layer_count; layerCount++) {
    removed = (await deleteMaterialCandidateRuntime(canonical, layerCount, layerHeightMm, String(substrate), {
      candidateBudget: perLayerBudget, cacheRoot: preparedRoot,
    })) || removed;
  }
  return removed;
}
