// SPDX-License-Identifier: AGPL-3.0-only

/** S06 and S07 for the browser tests (tests/e2e/raster.spec.ts). */
import type { LabelData, VoxelContext } from "../core/pipeline/s06_voxel_building";
import { run as runVoxels } from "../core/pipeline/s06_voxel_building";
import { type MeshContext, run as runMeshes } from "../core/pipeline/s07_mesh_generation";
import type { NumberArray } from "../lib/types";
import type { TaskContext } from "./tasks";

interface JsonArray {
  data: number[];
  shape: number[];
  dtype: string;
}

export interface RasterPayload {
  /** S06 input with JSON arrays. Without a processor, cloisonné uses OpenCV. */
  voxels?: Record<string, unknown> & { material_matrix: JsonArray; mask_solid: JsonArray; matched_rgb: JsonArray };
  /** S07 settings. With `noise` [layers, height, width], S07 gets generated voxels instead. */
  meshes?: Partial<MeshContext>;
  noise?: [number, number, number];
  /** Replaces the estimate, because only Chromium reports its memory. */
  availableBytes?: number;
  /** Fail in a helper Worker: a real failed allocation, or a Worker that stops. */
  failure?: "memory" | "crash";
}

export interface RasterResult {
  availableBytes: number | null;
  workers: number | null;
  volume: string | null;
  scene: { name: string; vertices: string; faces: string; metadata: Record<string, unknown> }[] | null;
}

async function digest(data: ArrayBufferView): Promise<string> {
  const bytes = new Uint8Array(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)); // not shared
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
}

function noiseVolume([layers, height, width]: [number, number, number]): MeshContext["full_matrix"] {
  const data = new Int8Array(layers * height * width);
  let state = 12345;
  for (let index = 0; index < data.length; index++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    data[index] = Math.floor(state / 2 ** 16) % 6 - 1;
  }
  return { data, shape: [layers, height, width], dtype: "int8" };
}

export async function runRaster(payload: RasterPayload, context: TaskContext): Promise<RasterResult> {
  const availableBytes = payload.availableBytes ?? context.availableBytes;
  const result: RasterResult = {
    availableBytes: context.availableBytes ?? null, workers: null, volume: null, scene: null,
  };
  let volume: MeshContext["full_matrix"] | undefined = payload.noise && noiseVolume(payload.noise);
  let zEdges: BigInt64Array | null = null;
  if (payload.voxels) {
    const { material_matrix: material, mask_solid: solid, matched_rgb: rgb } = payload.voxels;
    const ctx = await runVoxels({
      ...payload.voxels,
      material_matrix: { ...material, data: Int32Array.from(material.data) },
      mask_solid: { ...solid, data: Uint8Array.from(solid.data) },
      matched_rgb: { data: Uint8Array.from(rgb.data), height: rgb.shape[0], width: rgb.shape[1], channels: 3 },
    } as unknown as VoxelContext, { reserve: context.reserve });
    if (ctx.error) throw new Error(ctx.error);
    volume = ctx.full_matrix!;
    zEdges = ctx.voxel_z_edges ?? null;
    // NumPy's int64, like the recorded digests
    result.volume = await digest(BigInt64Array.from(volume.data as LabelData as ArrayLike<number>, BigInt));
  }
  if (!payload.meshes) return result;
  const taskContext = {
    threads: context.threads, availableBytes, reserve: context.reserve, map: context.map,
  };
  if (payload.failure === "memory") {
    // The helper Workers cannot create the 2**50 bytes for the mask of selected voxels.
    volume = { data: new Int8Array(100_000), shape: [1, 2 ** 25, 2 ** 25], dtype: "int8" } as typeof volume;
  } else if (payload.failure === "crash") {
    taskContext.map = (async () => context.map("e2e.crash", [undefined, undefined])) as unknown as TaskContext["map"];
  }
  const ctx = await runMeshes({
    ...payload.meshes, full_matrix: volume as { data: NumberArray; shape: number[]; dtype: string },
    voxel_z_edges: zEdges,
  } as MeshContext, { context: taskContext });
  result.workers = ctx._hifi_timings!.mesh_parallelism_workers as number;
  result.scene = [];
  for (const { name, mesh } of ctx.scene!) {
    result.scene.push({
      name, vertices: await digest(mesh.vertices), faces: await digest(mesh.faces), metadata: mesh.metadata,
    });
  }
  return result;
}
