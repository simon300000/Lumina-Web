// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s07_mesh_generation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * S07 — Multi-material 3D mesh generation.
 *
 * Upstream uses threads that share the voxels. Here, compute Workers share them in a SharedArrayBuffer.
 * The engine limits the threads, in place of upstream's CPU detection and environment variables.
 *
 * Unfinished: boundaries need GEOS, and the scene is a plain list until the shared `Trimesh`, `Scene` and
 * export parts are in main.
 */

import { getLogger } from "../../api/structured_logging.ts";
import {
  OSError, PyTypeError, RuntimeError, type SerializedError, ValueError, deserializeError, serializeError,
} from "../../engine/errors.ts";
import { type TaskContext, transferResult } from "../../engine/tasks.ts";
import { pyInt } from "../../lib/py_builtins.ts";
import type { NumberArray } from "../../lib/types.ts";
import type { ReserveMemory } from "../../lib/reserve.ts";
import { MeshArrays, type NdArray, type SurfaceMesh } from "../layered_meshing.ts";
import { type BaseMesher, type MesherConfig, type ModelingMode, getMesher } from "../mesh_generators.ts";
import { resolveLayerHeightMm } from "../print_layers.ts";

const log = getLogger("core.pipeline.s07_mesh_generation");

const MIN_PARALLEL_WORK_UNITS = 100_000;
// Upstream's rule for choosing the number of workers. These are not measurements of this port.
const GRID_BYTES_PER_VOXEL = 10;
const BYTES_PER_FACE_RUN = 512;

type Rgba = readonly number[];

/** A geometry of the scene. `name` is unique; `mesh.metadata.name` is the slot name. */
export interface SceneMesh {
  name: string;
  mesh: SurfaceMesh;
  faceColor: Rgba;
}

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
  _bench_enabled?: boolean;
  // Results
  scene?: SceneMesh[];
  valid_slot_names?: string[];
  /** Row-major 4x4 matrix from pixels and layers to mm. */
  transform?: Float64Array;
  mesher?: BaseMesher;
  boundary_geometry?: unknown;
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
  const { mode, disableMaterialDilation } = payload.mesher;
  const { mesh, error, seconds } = buildMaterial(getMesher(mode, disableMaterialDilation), payload, context.reserve);
  return transferResult({ mesh, error: error === null ? null : serializeError(error), seconds });
}

/** Copy the voxels once, so that the Workers can share them. */
function shareVolume(volume: NdArray<NumberArray>, arrays: MeshArrays): NdArray<NumberArray> {
  const { data } = volume;
  if (data.buffer instanceof SharedArrayBuffer) return volume;
  const type = data.constructor as new (source: number | SharedArrayBuffer) => NumberArray;
  class SharedData {
    static readonly BYTES_PER_ELEMENT = data.BYTES_PER_ELEMENT;

    constructor(length: number) {
      return new type(new SharedArrayBuffer(length * data.BYTES_PER_ELEMENT));
    }
  }
  const shared = arrays.create(SharedData as unknown as Int8ArrayConstructor, data.length) as NumberArray;
  shared.set(data);
  return { ...volume, data: shared };
}

/** `trimesh.util.unique_name()`. */
export function uniqueName(start: string, contains: ReadonlySet<string>): string {
  if (start !== "" && !contains.has(start)) return start;
  let increment = 0n;
  let prefix = start === "" ? "geometry" : start;
  const split = start.lastIndexOf("_");
  if (split >= 0) {
    try {
      increment = pyInt(start.slice(split + 1), 10);
      prefix = start.slice(0, split);
    } catch (error) {
      // trimesh ignores every error here. Text can only raise this one.
      if (!(error instanceof ValueError)) throw error;
    }
  }
  for (let index = increment + 1n; index < 2n + increment + BigInt(contains.size); index++) {
    const name = `${prefix}_${index}`;
    if (!contains.has(name)) return name;
  }
  throw new ValueError("Unable to establish unique name!");
}

/**
 * `Trimesh.apply_transform()` for a matrix that only scales, in place. The other terms of upstream's
 * matrix product are zero, so it has the same rounding. An almost unchanged scale is ignored.
 */
function applyScale(vertices: Float64Array, scales: readonly [number, number, number]): void {
  const changes = scales.map((scale) => scale - 1);
  const range = Math.max(0, ...changes) - Math.min(0, ...changes);
  if (range < 1e-8 || Math.max(...changes.map(Math.abs)) < 1e-8) return;
  for (let index = 0; index < vertices.length; index += 3) {
    vertices[index] *= scales[0];
    vertices[index + 1] *= scales[1];
    vertices[index + 2] *= scales[2];
  }
}

/**
 * Generate multi-material 3D meshes, with optional parallel execution, and add them to the context.
 *
 * The available memory only limits the number of Workers. As in upstream, unknown memory means one
 * worker. Large arrays are registered with the task, also those from helper Workers. The caller releases
 * the arrays of the scene.
 */
export async function run(ctx: MeshContext, options: RunOptions = {}): Promise<MeshContext> {
  const { context } = options;
  const reserve = context?.reserve;
  const { full_matrix: volume, slot_names: slotNames, pixel_scale: pixelScale } = ctx;
  const layerHeightMm = resolveLayerHeightMm(ctx);
  const disableMaterialDilation = ctx.disable_material_dilation ?? true;
  if (ctx.piece_boundary_geometry_path) {
    throw new Error("Boundary geometry needs GEOS, which is not in main yet");
  }
  const start = performance.now();
  const mesher = options.mesher ?? getMesher(ctx.modeling_mode, disableMaterialDilation);
  const transform = new Float64Array(16);
  transform.set([pixelScale, 0, 0, 0, 0, pixelScale, 0, 0, 0, 0, layerHeightMm, 0, 0, 0, 0, 1]);
  log.debug(`Transform: XY=${pixelScale}mm/px, Z=${layerHeightMm}mm/layer`, {
    event: "s07_transform_resolved", pixel_scale: pixelScale, layer_height_mm: layerHeightMm,
  });
  log.debug(`Using mesher: ${mesher.name}`, { event: "s07_mesher_resolved", mesher: mesher.name });
  log.debug(`Generating meshes for ${slotNames.length} materials...`, {
    event: "s07_mesh_generation_started", count: slotNames.length,
  });

  const threads = options.mesher ? 1 : context?.threads ?? 1;
  const { workers, limit } = planWorkers(volume, slotNames.length, threads, context?.availableBytes ?? null);
  const arrays = new MeshArrays(reserve);
  const scene: SceneMesh[] = [];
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
      const shared = shareVolume(volume, arrays);
      const payloads = slotNames.map((_, materialId): MaterialPayload => ({
        ...common, volume: shared, materialId, mesher: { mode: ctx.modeling_mode, disableMaterialDilation },
      }));
      const results = await context!.map("raster.material_mesh", payloads, undefined, workers);
      results.forEach((result, materialId) => record(materialId, {
        ...result, error: result.error === null ? null : deserializeError(result.error),
      }));
      if (shared !== volume) arrays.release(shared.data);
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

    const names = new Set<string>();
    meshes.forEach((mesh, materialId) => {
      if (mesh === null) return;
      const applyStart = performance.now();
      const slotName = slotNames[materialId];
      applyScale(mesh.vertices, [pixelScale, pixelScale, layerHeightMm]);
      mesh.metadata.name = slotName;
      const name = uniqueName(slotName, names);
      names.add(name);
      const colors = ctx.preview_colors;
      const faceColor = colors instanceof Map ? colors.get(materialId) : (colors as Record<number, Rgba>)[materialId];
      scene.push({ name, mesh, faceColor: faceColor! });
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
    for (const { mesh } of scene) arrays.keep(mesh.vertices, mesh.faces, mesh.exportPartRanges);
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
  ctx.boundary_geometry = null;
  ctx.disable_material_dilation = disableMaterialDilation;
  return ctx;
}
