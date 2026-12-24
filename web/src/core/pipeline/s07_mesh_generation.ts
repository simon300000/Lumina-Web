// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s07_mesh_generation.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * S07 — Multi-material 3D mesh generation.
 *
 * Upstream uses threads that share the voxels. Here, compute Workers share them in a SharedArrayBuffer.
 * The engine limits the threads, in place of upstream's CPU detection and environment variables.
 */

import { getLogger } from "../../api/structured_logging.ts";
import {
  OSError, PyTypeError, RuntimeError, type SerializedError, ValueError, deserializeError, serializeError,
} from "../../engine/errors.ts";
import { type TaskContext, transferResult } from "../../engine/tasks.ts";
import { Scene, type Trimesh } from "../../lib/trimesh.ts";
import type { NumberArray } from "../../lib/types.ts";
import type { ReserveMemory } from "../../lib/reserve.ts";
import { type Geometry, initGeos } from "../../wasm/geos.ts";
import { initManifold } from "../../wasm/manifold.ts";
import type { CloisonneMeshContext } from "../cloisonne_mesh.ts";
import { MeshArrays, type NdArray, type SurfaceMesh } from "../layered_meshing.ts";
import {
  type BaseMesher, type MesherConfig, type ModelingMode, getMesher,
} from "../mesh_generators.ts";
import { outlineWidths } from "../outline_geometry.ts";
import { resolveLayerHeightMm } from "../print_layers.ts";
import { type FrameContext, type RasterFrame, prepareRasterFrame } from "../raster_frame.ts";
import { diagonalMatrix, meshBytes, toTrimesh, transformMesh } from "./mesh_transforms.ts";
import { loadPieceBoundary } from "./piece_boundary.ts";
import { previewColorMap } from "./pipeline_context.ts";

export { diagonalMatrix, meshBytes, toTrimesh, transformMesh };

const log = getLogger("core.pipeline.s07_mesh_generation");

const MIN_PARALLEL_WORK_UNITS = 100_000;
// Upstream's rule for choosing the number of workers. These are not measurements of this port.
const GRID_BYTES_PER_VOXEL = 10;
const BYTES_PER_FACE_RUN = 512;

type Rgba = readonly number[];

export interface MeshContext {
  full_matrix: NdArray<NumberArray>;
  voxel_z_edges?: BigInt64Array | null;
  slot_names: readonly string[];
  preview_colors: ReadonlyMap<number, Rgba> | Readonly<Record<number, Rgba>>;
  modeling_mode: ModelingMode;
  target_h: number;
  pixel_scale: number;
  layer_height_mm?: unknown;
  material_source?: unknown;
  material_layer_height_mm?: unknown;
  piece_boundary_geometry_path?: string | null;
  disable_material_dilation?: boolean;
  /** The outline, as of outlineWidths(). With one, the keys of FrameContext are also read. */
  enable_outline?: boolean;
  outline_width?: number;
  enable_inner_outline?: boolean | null;
  inner_outline_width?: number;
  _bench_enabled?: boolean;
  /** From S06 in cloisonné mode. Then the keys of CloisonneMeshContext are also read, and its results are written. */
  cloisonne_design?: CloisonneMeshContext["cloisonne_design"];
  // Results
  /** The scene has the parts of the design, not one mesh for each material. */
  cloisonne_parts_built?: boolean;
  scene?: Scene;
  valid_slot_names?: string[];
  /** Row-major 4x4 matrix from pixels and layers to mm. */
  transform?: Float64Array;
  mesher?: BaseMesher;
  /** The footprint of the outline, when there is one. Its masks are not registered. */
  raster_frame?: RasterFrame;
  /** Read when there is no path. To send it to another Worker, use `encodeGeometries()`. */
  boundary_geometry?: Geometry | null;
  _hifi_timings?: Record<string, unknown>;
}

/** Shared voxels and one material. */
export interface MaterialPayload {
  volume: NdArray<NumberArray>;
  zEdges: BigInt64Array | null;
  materialId: number;
  heightPx: number;
  mesher: MesherConfig;
}

export interface MaterialResult {
  mesh: SurfaceMesh | null;
  /** An error that upstream collects until every material is done. */
  error: SerializedError | null;
  seconds: number;
}

export interface RunOptions {
  /** The running compute task. Without it, the materials are built one by one. */
  context?: Pick<TaskContext, "threads" | "map" | "availableBytes" | "reserve">;
  /** Replaces the mesher in tests, and builds one by one. */
  mesher?: BaseMesher;
}

/** Transitions between neighbors along one axis. */
function countTransitions({ data }: NdArray<NumberArray>, shape: readonly number[], axis: 1 | 2): number {
  const step = axis === 2 ? 1 : shape[2];
  const period = step * shape[axis];
  let count = 0;
  for (let start = step; start < data.length; start += period) {
    for (let index = start; index < start + period - step; index++) if (data[index] !== data[index - step]) count++;
  }
  return count;
}

/** Bound all materials' face runs from label transitions in two axes. */
export function meshSurfaceRunUpperBound(volume: NdArray<NumberArray>): number {
  const { shape } = volume;
  const size = volume.data.length;
  const [alongX, alongY] = ([2, 1] as const).map(
    (axis) => size / shape[axis] + countTransitions(volume, shape, axis),
  );
  // A pair of adjacent label runs creates at most two oriented face runs. Each row meets at most two
  // neighbors. Z/Y faces run along X; X faces run along Y.
  return Math.min(6 * size, 8 * alongX + 4 * alongY);
}

/**
 * Estimate grid buffers plus surface complexity of each material, without building meshes.
 *
 * Counts contiguous runs of a material on exposed face planes. Unlike the face area, they stay few on
 * smooth slabs, whose pixel faces merge into rectangles.
 */
export function estimateMaterialMeshWorkingBytes(
  volume: NdArray<NumberArray>, materialCount: number,
): Float64Array {
  const { data, shape } = volume;
  const steps = [shape[1] * shape[2], shape[2], 1];
  const faceRuns = new Float64Array(materialCount);
  const add = (value: number): void => {
    if (value >= 0 && value < materialCount) faceRuns[value]++;
  };
  for (let normal = 0; normal < 3; normal++) {
    const runAxis = normal === 2 ? 1 : 2;
    const otherAxis = 3 - normal - runAxis;
    const step = steps[normal];
    // Plane 0 is the outside below the volume, and the last plane is the outside above it.
    for (let plane = 0; plane <= shape[normal]; plane++) {
      const hasLeft = plane > 0;
      const hasRight = plane < shape[normal];
      for (let row = 0; row < shape[otherAxis]; row++) {
        let right = plane * step + row * steps[otherAxis];
        let beforeLeft = 0;
        let beforeRight = 0;
        for (let run = 0; run < shape[runAxis]; run++, right += steps[runAxis]) {
          const leftValue = hasLeft ? data[right - step] : -1;
          const rightValue = hasRight ? data[right] : -1;
          if (leftValue !== rightValue) {
            const wasHidden = run === 0 || beforeLeft === beforeRight;
            if (hasLeft && (wasHidden || leftValue !== beforeLeft)) add(leftValue);
            if (hasRight && (wasHidden || rightValue !== beforeRight)) add(rightValue);
          }
          beforeLeft = leftValue;
          beforeRight = rightValue;
        }
      }
    }
  }
  // Absent materials only need the mask of selected voxels.
  return faceRuns.map(
    (runs) => data.length * (runs > 0 ? GRID_BYTES_PER_VOXEL : 1) + runs * BYTES_PER_FACE_RUN,
  );
}

export interface WorkerPlan {
  workers: number;
  limit: string;
}

/** Choose how many materials are built at the same time. This never changes the result. */
export function planWorkers(
  volume: NdArray<NumberArray>, materialCount: number, threads: number, availableBytes: number | null,
  minWorkUnits = MIN_PARALLEL_WORK_UNITS,
): WorkerPlan {
  const size = volume.data.length;
  if (materialCount < 2) return { workers: 1, limit: "insufficient_items" };
  if (size < minWorkUnits) return { workers: 1, limit: "insufficient_work_units" };
  const workers = Math.max(1, Math.min(threads, materialCount));
  const limit = workers === threads ? "cpu_fair_share" : "work_items";
  if (workers === 1) return { workers, limit };

  let memoryWorkers = 1;
  if (availableBytes !== null) {
    const budget = Math.floor(Math.max(0, Math.trunc(availableBytes)) / 2);
    const gridBytes = size * GRID_BYTES_PER_VOXEL * workers;
    // Skip the statistics when even six exposed runs per voxel fit alongside concurrent grid buffers.
    if (gridBytes + size * 6 * BYTES_PER_FACE_RUN <= budget) {
      memoryWorkers = workers;
    } else if (budget >= 2 * size) {
      if (gridBytes + meshSurfaceRunUpperBound(volume) * BYTES_PER_FACE_RUN <= budget) {
        memoryWorkers = workers;
      } else {
        // The largest materials can overlap.
        const estimates = estimateMaterialMeshWorkingBytes(volume, materialCount).sort().reverse();
        let total = 0;
        memoryWorkers = Math.max(1, estimates.filter((bytes) => (total += bytes) <= budget).length);
      }
    }
  }
  return memoryWorkers < workers ? { workers: memoryWorkers, limit: "memory_budget" } : { workers, limit };
}

/** Build one material. Errors that upstream collects are part of the result. */
function buildMaterial(
  mesher: BaseMesher, payload: Omit<MaterialPayload, "mesher">, reserve: ReserveMemory | undefined,
): { mesh: SurfaceMesh | null; error: Error | null; seconds: number } {
  const start = performance.now();
  let mesh: SurfaceMesh | null = null;
  let error: Error | null = null;
  try {
    mesh = mesher.generateMesh(
      payload.volume, payload.materialId, payload.heightPx, { zEdges: payload.zEdges, reserve },
    );
  } catch (caught) {
    const isCollected = [ValueError, PyTypeError, RuntimeError, OSError].some((type) => caught instanceof type);
    if (!isCollected) throw caught;
    error = caught as Error;
  }
  return { mesh, error, seconds: (performance.now() - start) / 1000 };
}

/**
 * The `raster.material_mesh` task. The arrays of its result stay reserved in the task that started it,
 * which releases them.
 */
export function buildMaterialMesh(
  payload: MaterialPayload, context: Pick<TaskContext, "reserve">,
): MaterialResult {
  const { mode, disableMaterialDilation, boundaryMask } = payload.mesher;
  const mesher = getMesher(mode, disableMaterialDilation, null, { boundaryMask });
  const { mesh, error, seconds } = buildMaterial(mesher, payload, context.reserve);
  return transferResult({ mesh, error: error === null ? null : serializeError(error), seconds });
}

/** Copy an array once, so that the Workers can share it. */
function shareArray<T extends NumberArray>(data: T, arrays: MeshArrays): T {
  if (data.buffer instanceof SharedArrayBuffer) return data;
  const type = data.constructor as new (source: number | SharedArrayBuffer) => T;
  class SharedData {
    static readonly BYTES_PER_ELEMENT = data.BYTES_PER_ELEMENT;

    constructor(length: number) {
      return new type(new SharedArrayBuffer(length * data.BYTES_PER_ELEMENT));
    }
  }
  const shared = arrays.create(SharedData as unknown as Int8ArrayConstructor, data.length) as NumberArray as T;
  shared.set(data);
  return shared;
}

/**
 * Put the parts of the cloisonné design in the scene and register them. S08 registers the parts that it adds: the
 * outline, the separate backing and the coating.
 */
async function addCloisonneParts(
  ctx: MeshContext & CloisonneMeshContext, mesher: BaseMesher, transform: Float64Array, reserve?: ReserveMemory,
): Promise<void> {
  const [{ makePrintParts }] = await Promise.all([import("../cloisonne_mesh.ts"), initGeos(), initManifold()]);
  Object.assign(ctx, { preview_colors: previewColorMap(ctx.preview_colors) });
  const parts = await makePrintParts(ctx, mesher, Array.from(transform));
  const scene = new Scene();
  for (const [name, mesh] of parts) {
    reserve?.(meshBytes(mesh));
    scene.addGeometry(mesh, name, name);
  }
  Object.assign(ctx, { scene, valid_slot_names: [...parts.keys()], transform, mesher, cloisonne_parts_built: true });
}

/**
 * Generate multi-material 3D meshes, with optional parallel execution, and add them to the context.
 *
 * The available memory only limits the number of Workers. As in upstream, unknown memory means one
 * worker. Large arrays are registered with the task, also those from helper Workers. The caller releases
 * the arrays of the scene, and the boundary mask that the mesher keeps.
 */
export async function run(ctx: MeshContext, options: RunOptions = {}): Promise<MeshContext> {
  const { context } = options;
  const reserve = context?.reserve;
  const { full_matrix: volume, slot_names: slotNames, pixel_scale: pixelScale } = ctx;
  const layerHeightMm = resolveLayerHeightMm(ctx);
  const disableMaterialDilation = ctx.disable_material_dilation ?? true;
  const hasDesign = "cloisonne_design" in ctx;
  const boundaryGeometry = !hasDesign && ctx.piece_boundary_geometry_path
    ? await loadPieceBoundary(ctx.piece_boundary_geometry_path) : ctx.boundary_geometry ?? null;
  const start = performance.now();
  const arrays = new MeshArrays(reserve);
  let mesher: BaseMesher;
  try {
    mesher = options.mesher ?? getMesher(ctx.modeling_mode, disableMaterialDilation, boundaryGeometry, {
      boundaryShape: boundaryGeometry === null ? null : [volume.shape[1], volume.shape[2]], allocations: arrays,
    });
    ctx.boundary_geometry = boundaryGeometry;
    if (!hasDesign && outlineWidths(ctx).some(Boolean)) {
      ctx.raster_frame = await prepareRasterFrame(ctx as MeshContext & FrameContext, mesher.boundaryMask);
    }
  } catch (error) {
    arrays.releaseAll();
    throw error;
  }
  const { boundaryMask } = mesher;
  const transform = new Float64Array(16);
  transform.set([pixelScale, 0, 0, 0, 0, pixelScale, 0, 0, 0, 0, layerHeightMm, 0, 0, 0, 0, 1]);
  log.debug(`Transform: XY=${pixelScale}mm/px, Z=${layerHeightMm}mm/layer`, {
    event: "s07_transform_resolved", pixel_scale: pixelScale, layer_height_mm: layerHeightMm,
  });
  log.debug(`Using mesher: ${mesher.name}`, { event: "s07_mesher_resolved", mesher: mesher.name });
  if (hasDesign) {
    try {
      await addCloisonneParts(ctx as MeshContext & CloisonneMeshContext, mesher, transform, reserve);
      if (boundaryMask !== null) arrays.keep(boundaryMask.data);
    } finally {
      arrays.releaseAll();
    }
    return ctx;
  }
  log.debug(`Generating meshes for ${slotNames.length} materials...`, {
    event: "s07_mesh_generation_started", count: slotNames.length,
  });

  const threads = options.mesher ? 1 : context?.threads ?? 1;
  const { workers, limit } = planWorkers(volume, slotNames.length, threads, context?.availableBytes ?? null);
  const scene = new Scene();
  const validSlotNames: string[] = [];
  const errors = new Map<number, Error>();
  let computeSeconds = 0;
  let applySeconds = 0;
  try {
    const meshes: (SurfaceMesh | null)[] = [];
    const record = (materialId: number, result: ReturnType<typeof buildMaterial>): void => {
      meshes[materialId] = result.mesh;
      if (result.mesh !== null) {
        const { vertices, faces, exportPartRanges } = result.mesh;
        for (const array of [vertices, faces, exportPartRanges]) arrays.adopt(array);
      }
      if (result.error !== null) errors.set(materialId, result.error);
      else computeSeconds += result.seconds;
    };
    const common = { zEdges: ctx.voxel_z_edges ?? null, heightPx: ctx.target_h };
    if (workers > 1) {
      const shared = { ...volume, data: shareArray(volume.data, arrays) };
      const sharedMask = boundaryMask && { ...boundaryMask, data: shareArray(boundaryMask.data, arrays) };
      const payloads = slotNames.map((_, materialId): MaterialPayload => ({
        ...common, volume: shared, materialId,
        mesher: { mode: ctx.modeling_mode, disableMaterialDilation, boundaryMask: sharedMask },
      }));
      const results = await context!.map("raster.material_mesh", payloads, undefined, workers);
      results.forEach((result, materialId) => record(materialId, {
        ...result, error: result.error === null ? null : deserializeError(result.error),
      }));
      if (shared.data !== volume.data) arrays.release(shared.data);
      if (sharedMask && sharedMask.data !== boundaryMask!.data) arrays.release(sharedMask.data);
    } else {
      for (let materialId = 0; materialId < slotNames.length; materialId++) {
        record(materialId, buildMaterial(mesher, { ...common, volume, materialId }, reserve));
      }
    }

    if (errors.size > 0) {
      const failed = [...errors].sort(([a], [b]) => a - b);
      for (const [materialId, error] of failed) {
        log.warning(
          `Error generating mesh for material ${materialId} (${slotNames[materialId]}): ${error.message}`,
          {
            event: "s07_material_mesh_failed",
            material_id: materialId,
            material: slotNames[materialId],
            error_type: error.name,
            error_message: error.message,
          },
        );
      }
      throw new ValueError("Material mesh generation failed; refusing partial model export", { cause: failed[0][1] });
    }

    const added: Trimesh[] = [];
    meshes.forEach((surface, materialId) => {
      if (surface === null) return;
      const applyStart = performance.now();
      const slotName = slotNames[materialId];
      const built = toTrimesh(surface);
      const mesh = transformMesh(built, diagonalMatrix([pixelScale, pixelScale, layerHeightMm]));
      if (mesh !== built) {
        reserve?.(meshBytes(mesh));
        arrays.adopt(mesh.vertices);
        arrays.adopt(mesh.faces);
        arrays.release(surface.vertices, surface.faces);
      }
      const colors = ctx.preview_colors;
      mesh.visual.faceColors = (colors instanceof Map ? colors.get(materialId)
        : (colors as Record<number, Rgba>)[materialId])!;
      mesh.metadata.name = slotName;
      scene.addGeometry(mesh, slotName, slotName);
      added.push(mesh);
      validSlotNames.push(slotName);
      applySeconds += (performance.now() - applyStart) / 1000;
      if (slotNames.length <= 8) {
        log.debug(`${slotName}: ${mesh.vertices.length / 3}v ${mesh.faces.length / 3}f`, {
          event: "s07_material_mesh_generated",
          material_id: materialId,
          material: slotName,
          vertex_count: mesh.vertices.length / 3,
          face_count: mesh.faces.length / 3,
        });
      }
    });
    // Only the vertices and faces of the scene stay in use.
    for (const mesh of added) arrays.keep(mesh.vertices, mesh.faces);
    if (boundaryMask !== null) arrays.keep(boundaryMask.data);
  } finally {
    arrays.releaseAll();
  }

  if (ctx._bench_enabled ?? true) {
    const seconds = (performance.now() - start) / 1000;
    Object.assign(ctx._hifi_timings ??= {}, {
      mesh_gen_s: seconds,
      mesh_compute_s: computeSeconds,
      mesh_apply_transform_s: applySeconds,
      mesh_parallelism_requested: "auto",
      mesh_parallelism_workers: workers,
      mesh_parallelism_limit: limit,
    });
    log.debug(`mesh_gen done: ${seconds.toFixed(3)}s`, {
      event: "s07_mesh_gen_done",
      duration_ms: Math.round(seconds * 1e6) / 1000,
      count: validSlotNames.length,
      material_count: slotNames.length,
      error_count: 0,
      parallel_enabled: workers > 1,
      parallelism_requested: "auto",
      worker_count: workers,
      parallelism_limit: limit,
    });
  }
  ctx.scene = scene;
  ctx.valid_slot_names = validSlotNames;
  ctx.transform = transform;
  ctx.mesher = mesher;
  ctx.disable_material_dilation = disableMaterialDilation;
  return ctx;
}
