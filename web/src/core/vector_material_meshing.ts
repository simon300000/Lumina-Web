// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_material_meshing.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Bounded parallelism for independent vector material volumes.
 *
 * Upstream uses a process pool, lease files, a process monitor and temporary
 * files. Here the compute Worker pool limits the threads, `TaskContext.map`
 * dispatches in order, stops all helpers at the first failure and returns the
 * results in input order, and typed arrays are transferred between Workers.
 */

import { BrokenProcessPool } from "../engine/compute_client.ts";
import { RuntimeError } from "../engine/errors.ts";
import { type TaskContext, transferResult } from "../engine/tasks.ts";
import { Trimesh } from "../lib/trimesh.ts";
import { initEarcut } from "../wasm/earcut.ts";
import {
  BaseGeometry, type Geometry, type GeometryBatch, decodeGeometries, encodeGeometries, getNumCoordinates, initGeos,
} from "../wasm/geos.ts";
import { PRINT_GRID_KEY } from "./svg_coordinate_domain.ts";
import {
  type VectorLayerGeometryPolicy, type VectorSlab, buildVectorLayeredVolume,
} from "./vector_layer_geometry.ts";

export interface MaterialSlabs {
  mat_id: number;
  slabs: VectorSlab[];
  export_material?: unknown;
}

export interface MaterialMeshes {
  meshes: [Trimesh];
  mat_id: number;
  export_material?: unknown;
}

/** One material's input. Unlike WKB, the batch keeps precision models and SRIDs. */
export interface MaterialPayload {
  geometries: GeometryBatch;
  /** `height`, `z_offset` and the print grid of each slab. */
  slabs: VectorSlab[];
  scaleFactor: number;
  gridMm: number | null;
}

export interface MaterialResult {
  vertices: Float64Array;
  faces: Uint32Array;
  metadata: Record<string, unknown>;
}

type MaterialItem = [name: string, data: MaterialSlabs];
type MaterialBuilder = typeof buildVectorLayeredVolume;

export function writeMaterialInput(
  slabs: readonly VectorSlab[], scaleFactor: number, policy: VectorLayerGeometryPolicy | null,
): MaterialPayload {
  return {
    geometries: encodeGeometries(slabs.map((slab) => slab.geometry ?? null)),
    slabs: slabs.map((slab) => ({
      height: slab.height ?? 0,
      z_offset: slab.z_offset ?? 0,
      ...(PRINT_GRID_KEY in slab ? { [PRINT_GRID_KEY]: slab[PRINT_GRID_KEY] } : {}),
    })),
    scaleFactor,
    gridMm: policy === null ? null : policy.gridMm,
  };
}

export function readMaterialInput(payload: MaterialPayload): VectorSlab[] {
  const geometries = decodeGeometries(payload.geometries);
  return payload.slabs.map((slab, index) => ({ ...slab, geometry: geometries[index]! }));
}

/** The `vector.material` task: builds one material in a compute Worker. */
export async function buildMaterialMesh(payload: MaterialPayload): Promise<MaterialResult | null> {
  await Promise.all([initGeos(), initEarcut()]);
  const mesh = buildVectorLayeredVolume(readMaterialInput(payload), {
    scaleMmPerSvgUnit: payload.scaleFactor,
    policy: payload.gridMm === null ? null : { gridMm: payload.gridMm },
  });
  if (mesh === null) return null;
  return transferResult({
    vertices: mesh.vertices as Float64Array, faces: mesh.faces as Uint32Array, metadata: mesh.metadata,
  });
}

/** Coordinates of each material, or null when an input cannot be sent to a Worker. */
function coordinateCounts(items: readonly MaterialItem[]): number[] | null {
  const counts: number[] = [];
  for (const [, { slabs }] of items) {
    if (!Array.isArray(slabs)) return null;
    let count = 0;
    for (const slab of slabs) {
      if (typeof slab !== "object" || slab === null) return null;
      for (const value of [slab.height ?? null, slab.z_offset ?? null]) {
        if (value !== null && !["string", "number", "boolean"].includes(typeof value)) return null;
      }
      const geometry: unknown = slab.geometry ?? null;
      if (geometry !== null && !(geometry instanceof BaseGeometry)) return null;
      count += getNumCoordinates(geometry as Geometry | null);
    }
    counts.push(count);
  }
  return counts;
}

export interface MaterializeOptions {
  scaleFactor: number;
  geometryPolicy: VectorLayerGeometryPolicy | null;
  /** The running compute task. Without it, or with one thread, materials are built here one by one. */
  context?: Pick<TaskContext, "threads" | "map" | "checkCancelled">;
  /** A custom builder always runs serially. */
  serialBuilder?: MaterialBuilder;
  /** Optional scalar stage diagnostics. */
  timings?: Record<string, unknown> | null;
}

/**
 * Build ordered material volumes. Materials without a mesh are left out.
 *
 * The slab arrays are emptied to free memory: one by one when serial, and all
 * together after every material succeeded when parallel. A parallel failure
 * leaves all inputs unchanged.
 */
export async function materializeMaterialMeshes(
  slabsBySlot: ReadonlyMap<string, MaterialSlabs>, options: MaterializeOptions,
): Promise<Map<string, MaterialMeshes>> {
  const {
    scaleFactor, geometryPolicy, context, serialBuilder = buildVectorLayeredVolume, timings = null,
  } = options;
  const items = [...slabsBySlot].filter(([, data]) => data.slabs.length > 0);
  const counts = coordinateCounts(items);
  const isSerialInput = counts === null || serialBuilder !== buildVectorLayeredVolume
    || new Set(items.map(([, data]) => data.slabs)).size !== items.length;
  const workers = isSerialInput ? 1 : Math.max(1, Math.min(context?.threads ?? 1, items.length));
  if (timings !== null) {
    Object.assign(timings, {
      materialize_total_coordinates: isSerialInput ? null : counts.reduce((total, count) => total + count, 0),
      materialize_max_material_coordinates: isSerialInput ? null : Math.max(0, ...counts),
      materialize_parallelism_planned_workers: isSerialInput ? null : workers,
      materialize_parallelism_workers: workers,
      materialize_parallelism_limit: isSerialInput ? "serial_input"
        : items.length < 2 ? "insufficient_items"
        : workers === items.length ? "work_items" : "thread_budget",
      materialize_process_count: workers > 1 ? workers : 0,
    });
  }

  const result = new Map<string, MaterialMeshes>();
  if (workers <= 1) {
    for (const [name, data] of items) {
      context?.checkCancelled();
      const mesh = serialBuilder(data.slabs, { scaleMmPerSvgUnit: scaleFactor, policy: geometryPolicy });
      data.slabs.length = 0;
      recordMaterialResult(result, name, data, mesh);
    }
    return result;
  }

  let built: (MaterialResult | null)[];
  try {
    built = await context!.map(
      "vector.material",
      items.map(([, data]) => writeMaterialInput(data.slabs, scaleFactor, geometryPolicy)),
      ({ geometries }) => [geometries.ints.buffer, geometries.scales.buffer, geometries.coords.buffer] as ArrayBuffer[],
    );
  } catch (error) {
    if (!(error instanceof BrokenProcessPool)) throw error;
    throw new RuntimeError("Vector material worker exited unexpectedly", { cause: error });
  }
  items.forEach(([name, data], index) => {
    const mesh = built[index]!;
    recordMaterialResult(result, name, data, mesh && new Trimesh(mesh.vertices, mesh.faces, mesh.metadata));
  });
  for (const [, data] of items) data.slabs.length = 0;
  return result;
}

/** Commit one finished material into the ordered output mapping. */
function recordMaterialResult(
  result: Map<string, MaterialMeshes>, name: string, data: MaterialSlabs, mesh: Trimesh | null,
): void {
  if (mesh === null) return;
  const entry: MaterialMeshes = { meshes: [mesh], mat_id: Math.trunc(data.mat_id) };
  if (data.export_material !== undefined && data.export_material !== null) entry.export_material = data.export_material;
  result.set(name, entry);
}
