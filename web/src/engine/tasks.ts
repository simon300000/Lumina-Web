// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CPU tasks that run in compute Workers, like Python's `api/workers/*`.
 *
 * A task is a function that takes one payload and returns one result. Both are copied between Workers, so
 * they can contain plain data, typed arrays, Blobs and SharedArrayBuffers, but not functions or class
 * instances. Registered errors keep their type. To avoid copying large arrays, list their buffers in
 * `submit(…, { transfer })` and return `transferResult(value)`.
 */
import { e2eTasks } from "./e2e_tasks";
import { ResourceLoadError } from "./site_files";

export interface TaskContext {
  /** How many threads this task may use in total, including its own: WASM pthreads plus this Worker. */
  readonly threads: number;
  /** Throws `TaskCancelled` after a cancellation. Same as `checkTaskCancelled()`. */
  checkCancelled(): void;
  /**
   * Estimate of the memory that this task can still use, without the arrays it has registered. Only use it
   * to choose the number of Workers, never to refuse a task. Undefined if the size is unknown.
   */
  readonly availableBytes?: number;
  /**
   * Register a large array with its size before it is created, and with the negative size after it is
   * released. Helper Workers add to the same task. Whatever is left is dropped when the task ends.
   */
  readonly reserve?: (bytes: number) => void;
  /**
   * Run a task for each payload, using up to `threads` helper Workers, like `ThreadPoolExecutor.map`.
   * Results are in input order. With one thread, the tasks run here one by one.
   * `maxWorkers` can lower that number. A task function that calls `map` needs an explicit return type.
   */
  map<K extends TaskName>(
    name: K,
    payloads: readonly TaskPayload<K>[],
    transfer?: (payload: TaskPayload<K>) => Transferable[],
    maxWorkers?: number,
  ): Promise<TaskResult<K>[]>;
}

/**
 * Task name → loader. Use a dynamic import so each module is only loaded when needed:
 *
 *   "vectorizer.run": async () => (await import("../api/workers/vectorizer_worker")).workerVectorize,
 */
export const TASKS = {
  "feedback.archive": async () => (await import("../api/workers/feedback_worker")).writeArchive,
  "feedback.hash": async () => (await import("../api/workers/feedback_worker")).hashFiles,
  "feedback.proof_of_work": async () => (await import("../api/workers/feedback_worker")).solveProofOfWork,
  ...e2eTasks,
  "file_bridge.heicToPng": async () => (await import("../api/workers/file_bridge_workers")).workerHeicToPng,
  "file_bridge.rawToPng": async () => (await import("../api/workers/file_bridge_workers")).workerRawToPng,
  "vectorizer.run": async () => (await import("../api/workers/vectorizer_workers")).workerVectorize,
  "converter.preview": async () => (await import("../api/workers/converter_workers")).workerGeneratePreview,
  "converter.model": async () => (await import("../api/workers/converter_workers")).workerGenerateModel,
  "converter.puzzle_piece": async () => (await import("../api/workers/converter_workers_extra")).submitPuzzleWorker,
  "converter.batch_item": async () => (await import("../api/workers/converter_workers_extra")).workerBatchConvertItem,
  "converter.large_format_svg_native": async () =>
    (await import("../api/workers/converter_workers_extra")).workerGenerateLargeFormatSvgNative,
  "converter.large_format_canvas": async () => (await import("../api/workers/converter_workers_extra")).rasterizeCanvasTask,
  "converter.model_surface": async () =>
    (await import("../api/workers/converter_workers")).workerGenerateModelSurfaceOverlay,
  "converter.model_surface_candidates": async () => (await import("../core/model_surface/analysis")).analyzeModelSurface,
  "converter.model_surface_face": async () => (await import("../core/model_surface/analysis")).selectModelSurfaceFace,
  "converter.surface_artwork": async () => (await import("../core/model_surface/artwork")).renderSurfaceArtwork,
  "converter.preview_glb": async () => (await import("../api/workers/converter_workers")).workerBuildPreviewGlb,
  "converter.layer_images": async () => (await import("../api/workers/converter_workers")).workerLayerImages,
  "converter.prepare_material_catalog": async () =>
    (await import("../api/workers/converter_workers")).workerPrepareMaterialCatalog,
  "converter.visible_regions": async () => (await import("../api/visible_region_cache")).buildVisibleRegionsWorker,
  "converter.svg_requires_raster": async () =>
    (await import("../api/workers/preview_inputs")).workerSvgRequiresRaster,
  "converter.wire_map_thumbnail": async () => (await import("../api/workers/wire_map_worker")).workerWireMapThumbnail,
  "converter.relief_wall_layers": async () =>
    (await import("../api/workers/relief_preview_worker")).workerReliefWallLayers,
  "converter.outline_preview": async () =>
    (await import("../api/workers/relief_preview_worker")).workerOutlinePreview,
  "converter.keychain_anchor": async () => (await import("../api/workers/keychain")).workerKeychainAnchor,
  "vector.material": async () => (await import("../core/vector_material_meshing")).buildMaterialMesh,
  "raster.material_mesh": async () => (await import("../core/pipeline/s07_mesh_generation")).buildMaterialMesh,
  "material.candidate_predict": async () => (await import("../core/material_candidate_cache")).predictCandidateChunkTask,
  "material.dynamic_search": async () => (await import("../core/material_dynamic_solver")).searchExactBlockTask,
  "material_workbench.material_gamut_coverage": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialGamutCoverage,
  "material_workbench.material_gamut_contributions": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialGamutContributions,
  "material_workbench.material_cache_prepare": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialCachePrepare,
  "material_workbench.material_cache_delete": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialCacheDelete,
  "material_workbench.material_solver_cache_build": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialSolverCacheBuild,
  "material_workbench.material_solver_runtime_build": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialSolverRuntimeBuild,
  "material_workbench.material_suggest_colors": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialSuggestColors,
  "material_workbench.material_preview_runtime_suggest": async () =>
    (await import("../api/workers/material_workbench_workers")).workerMaterialPreviewRuntimeSuggest,
  "vector.legacy_svg": async () => (await import("../core/vector_engine/legacy_worker")).legacySvgWorker,
  "vector.legacy_surface_svg": async () => (await import("../core/vector_engine/legacy_worker")).legacySurfaceSvgWorker,
  "system.validate_heightmap": async () => (await import("../api/workers/system_images")).validateHeightmap,
  "system.prepare_browser_preview": async () => (await import("../api/workers/system_images")).prepareBrowserPreview,
  "calibration.generate": async () => (await import("../api/workers/calibration_workers")).workerGenerateCalibration,
  "single_stage.kit": async () => (await import("../core/single_stage/kit")).singleStageKitTask,
};

type Tasks = typeof TASKS;
export type TaskName = keyof Tasks;
type TaskFunction<K extends TaskName> = Awaited<ReturnType<Tasks[K]>>;
export type TaskPayload<K extends TaskName> = Parameters<TaskFunction<K>>[0];
export type TaskResult<K extends TaskName> = Awaited<ReturnType<TaskFunction<K>>>;

const transferable = new WeakSet<object>();

/**
 * Move every ArrayBuffer in a task result instead of copying it. The task must not keep using these arrays
 * (for example in a cache), and they must not be views of WASM memory. Returns the same value.
 */
export function transferResult<T extends object>(value: T): T {
  transferable.add(value);
  return value;
}

/** Find the ArrayBuffers in plain data. */
export function collectBuffers(value: unknown): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const seen = new Set<object>();
  const visit = (item: unknown): void => {
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    if (item instanceof ArrayBuffer) buffers.add(item);
    else if (ArrayBuffer.isView(item)) {
      if (item.buffer instanceof ArrayBuffer) buffers.add(item.buffer);
    } else if (Array.isArray(item) || item instanceof Set) item.forEach(visit);
    else if (item instanceof Map) {
      for (const [key, entry] of item) {
        visit(key);
        visit(entry);
      }
    } else if (Object.getPrototypeOf(item) === Object.prototype) Object.values(item).forEach(visit);
  };
  visit(value);
  return [...buffers];
}

/** @internal */
export function resultTransferList(value: unknown): Transferable[] {
  return value !== null && typeof value === "object" && transferable.has(value) ? collectBuffers(value) : [];
}

/** @internal */
export async function loadTask(name: string): Promise<(payload: unknown, context: TaskContext) => unknown> {
  const loader = (TASKS as Record<string, (() => Promise<unknown>) | undefined>)[name];
  if (!loader) throw new Error(`Unknown task: ${name}`);
  try {
    return (await loader()) as (payload: unknown, context: TaskContext) => unknown;
  } catch (error) {
    // The code of the task is part of the site. Its own errors happen when it runs, not here.
    if (error instanceof TypeError) throw new ResourceLoadError(`task ${name}`, { cause: error });
    throw error;
  }
}
