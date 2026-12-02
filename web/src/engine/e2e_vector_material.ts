// SPDX-License-Identifier: AGPL-3.0-only

/** Vector material meshing for the browser tests (tests/e2e/thread_count.spec.ts). */
import { materializeMaterialMeshes, type MaterialSlabs } from "../core/vector_material_meshing";
import { initEarcut } from "../wasm/earcut";
import { buffer, box, difference, initGeos, points, unionAll } from "../wasm/geos";
import type { TaskContext } from "./tasks";

export interface VectorMaterialResult {
  threads: number;
  timings: Record<string, unknown>;
  /** The `map` calls of `materializeMaterialMeshes`: task name, number of payloads and helper limit. */
  maps: { name: string; payloads: number; maxWorkers: number | null }[];
  materials: { name: string; mat_id: number; vertices: number; faces: number }[];
  hash: string;
}

/** `count` materials of overlapping buffered points with a hole, each with three slabs. */
function materials(count: number): Map<string, MaterialSlabs> {
  const result = new Map<string, MaterialSlabs>();
  for (let index = 0; index < count; index++) {
    const centers: number[] = [];
    for (let k = 0; k < 12; k++) centers.push(index * 40 + (k % 4) * 7, (k >> 2) * 7 + index);
    const shape = difference(
      unionAll(points(centers).map((point) => buffer(point, 5 + index))),
      box(index * 40 + 8, 6, index * 40 + 12, 9),
    );
    result.set(`M${index}`, {
      mat_id: index + 1,
      slabs: [0, 1, 2].map((layer) => ({ geometry: shape, height: 0.08 * (layer + 1), z_offset: 0.4 * layer })),
    });
  }
  return result;
}

export async function runVectorMaterial(
  payload: { materials: number }, context: TaskContext,
): Promise<VectorMaterialResult> {
  await Promise.all([initGeos(), initEarcut()]);
  const timings: Record<string, unknown> = {};
  const maps: VectorMaterialResult["maps"] = [];
  const map = ((name: string, payloads: unknown[], transfer?: never, maxWorkers?: number) => {
    maps.push({ name, payloads: payloads.length, maxWorkers: maxWorkers ?? null });
    return context.map(name as "vector.material", payloads as never, transfer, maxWorkers);
  }) as TaskContext["map"];
  const meshes = await materializeMaterialMeshes(materials(payload.materials), {
    scaleFactor: 0.1, geometryPolicy: null, timings,
    context: { threads: context.threads, checkCancelled: context.checkCancelled, map },
  });
  const parts: Uint8Array[] = [];
  const summary: VectorMaterialResult["materials"] = [];
  for (const [name, entry] of meshes) {
    const mesh = entry.meshes[0];
    const vertices = mesh.vertices as Float64Array;
    const faces = mesh.faces as Uint32Array;
    summary.push({ name, mat_id: entry.mat_id, vertices: vertices.length / 3, faces: faces.length / 3 });
    parts.push(new TextEncoder().encode(`${name}:${entry.mat_id}:${JSON.stringify(mesh.metadata)}`));
    for (const array of [vertices, faces]) parts.push(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
  }
  const digest = await crypto.subtle.digest("SHA-256", await new Blob(parts as BlobPart[]).arrayBuffer());
  return {
    threads: context.threads, timings, maps, materials: summary,
    hash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
  };
}
