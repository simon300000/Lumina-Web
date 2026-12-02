// SPDX-License-Identifier: AGPL-3.0-only
// The mesh generators, S07 and S06 -> S07 against upstream. The rules are in rastermesh.test.ts.
// These tests need build/wasm/geos.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MeshArrays, type NdArray, type SurfaceMesh } from "../../src/core/layered_meshing.ts";
import {
  BaseMesher, HighFidelityMesher, dilateMaskPreservingEnclosedVoids, mergeLayersWithDilation,
  normalizePolygonalGeometry, rasterizeBoundaryGeometry,
} from "../../src/core/mesh_generators.ts";
import { type VoxelContext, run as runVoxels } from "../../src/core/pipeline/s06_voxel_building.ts";
import {
  type MaterialPayload, type MeshContext, buildMaterialMesh, estimateMaterialMeshWorkingBytes,
  loadBoundaryGeometry, meshSurfaceRunUpperBound, planWorkers, run,
} from "../../src/core/pipeline/s07_mesh_generation.ts";
import { TaskCancelled, taskCancellationScope } from "../../src/core/task_cancellation.ts";
import { BrokenProcessPool } from "../../src/engine/compute_client.ts";
import * as errors from "../../src/engine/errors.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import type { TaskContext } from "../../src/engine/tasks.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { NumberArray } from "../../src/lib/types.ts";
import { initGeos, shape as toGeometry } from "../../src/wasm/geos.ts";
import { getMeshExportPartRanges } from "../../src/core/mesh_export_parts.ts";
import { uniqueName } from "../../src/lib/trimesh.ts";
import { Fixture, type Json, MemoryTracker, digest, expectResult, sceneBytes } from "./rastermesh_support.ts";

const s07 = new Fixture("s07");
const bounds = new Fixture("boundary");
await initGeos();

async function store(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const path = `boundaries/${name}.json`;
  const writer = await openFileWriter(path);
  writer.write(bytes);
  await writer.close();
  return path;
}
const storeJson = (name: string, value: Json) => store(name, new TextEncoder().encode(JSON.stringify(value)));

/** Labels are never large, so int64 arrays can be read as int32. */
function toVolume({ data, shape, dtype }: NdArray): NdArray<NumberArray> {
  return { data: data instanceof BigInt64Array ? Int32Array.from(data, Number) : data as NumberArray, shape, dtype };
}

const meshBytes = ({ vertices, faces, exportPartRanges }: SurfaceMesh): number =>
  vertices.byteLength + faces.byteLength + exportPartRanges.byteLength;

/** Copies data like Workers do, and finishes the materials in reverse order. */
function workers(
  threads: number, tracker: MemoryTracker, availableBytes?: number,
): Pick<TaskContext, "threads" | "map" | "reserve" | "availableBytes"> & { used: number[] } {
  const used: number[] = [];
  return {
    threads,
    availableBytes,
    reserve: tracker.reserve,
    used,
    map: (async (name: string, payloads: readonly MaterialPayload[], _transfer: unknown, maxWorkers: number) => {
      expect(name).toBe("raster.material_mesh");
      used.push(maxWorkers);
      const results = [];
      for (const payload of [...payloads].reverse()) {
        expect(payload.volume.data.buffer).toBeInstanceOf(SharedArrayBuffer);
        const result = buildMaterialMesh(structuredClone(payload), { reserve: tracker.reserve });
        results.unshift(structuredClone(result));
      }
      return results;
    }) as TaskContext["map"],
  };
}

function checkScene(ctx: MeshContext, entry: Json, fixture = s07): void {
  expect(ctx.valid_slot_names).toEqual(entry.valid_slot_names);
  fixture.expectArray(ctx.transform!, [4, 4], entry.transform);
  expect([...ctx.scene!.geometry.keys()]).toEqual(entry.scene.map((item: Json) => item.name));
  [...ctx.scene!.geometry.values()].forEach((mesh, index) =>
    fixture.expectTrimesh(mesh, entry.scene[index].mesh, entry.scene[index].face_color));
}

describe("mesh generators", () => {
  it("dilates masks and keeps enclosed voids", () => {
    for (const entry of s07.index.dilate) {
      const { data, shape: [height, width] } = s07.array(entry.mask);
      const before = data.slice();
      expectResult(entry, () => dilateMaskPreservingEnclosedVoids(data as Uint8Array, height, width), (result) => {
        s07.expectArray(result, [height, width], entry.result);
      });
      expect(data).toEqual(before);
    }
  });

  it("merges dilated layers", () => {
    for (const entry of s07.index.merge_dilated) {
      const volume = s07.array(entry.volume);
      expectResult(entry, () => mergeLayersWithDilation(volume, entry.material), (groups) => {
        expect(groups.length).toBe(entry.result.length);
        groups.forEach(({ startZ, endZ, mask }: Json, index: number) => {
          const [start, end, expected] = entry.result[index];
          expect([startZ, endZ]).toEqual([start, end]);
          s07.expectArray(mask, volume.shape.slice(1), expected);
        });
      });
    }
  });

  it.each(Object.keys(bounds.index.geometries))("samples the boundary %s", (name) => {
    const { geometry: json, normalized, mask } = bounds.index.geometries[name];
    const geometry = json && toGeometry(json);
    expect(normalizePolygonalGeometry(geometry)?.geomType ?? null).toBe(normalized);
    const tracker = new MemoryTracker();
    const allocations = new MeshArrays(tracker.reserve);
    const result = rasterizeBoundaryGeometry(geometry, { heightPx: 20, widthPx: 24 }, allocations);
    bounds.expectArray(result, [20, 24], mask.result, "bool");
    expect(tracker.used).toBe(480);
    allocations.release(result);
    expect(tracker.used).toBe(0);
  });

  it("builds meshes with the boundary of the mesher or of the call", () => {
    const volume = toVolume(bounds.array(bounds.index.volume));
    const before = volume.data.slice();
    const geometry = (name: string | null) => name && toGeometry(bounds.index.geometries[name].geometry);
    for (const entry of bounds.index.meshes) {
      const tracker = new MemoryTracker();
      const mesher = new HighFidelityMesher(entry.disable, geometry(entry.own) || null, { boundaryShape: entry.shape });
      const mesh = mesher.generateMesh(volume, entry.material, 20, {
        boundaryGeometry: geometry(entry.call) || null,
        disableMaterialDilation: entry.override,
        zEdges: entry.z_edges && bounds.array(entry.z_edges).data as BigInt64Array,
        reserve: tracker.reserve,
      });
      bounds.expectMesh(mesh, entry.mesh);
      expect(tracker.used).toBe(mesh === null ? 0 : meshBytes(mesh));
    }
    expect(volume.data).toEqual(before);
  });

  it("loads boundary files", async () => {
    const size = { heightPx: 20, widthPx: 24 };
    for (const [name, entry] of Object.entries(s07.index.boundaries) as [string, Json][]) {
      const loaded = loadBoundaryGeometry(await storeJson(name, entry.spec));
      if (entry.error) await expect(loaded).rejects.toMatchObject({ name: entry.error, message: entry.message });
      else s07.expectArray(rasterizeBoundaryGeometry(await loaded, size), [20, 24], entry.result, "bool");
    }
    for (const entry of bounds.index.files) {
      if (entry.name === "bad_utf8") continue; // see below
      const loaded = loadBoundaryGeometry(await store(entry.name, Uint8Array.from(entry.bytes as number[])));
      if (entry.error) {
        await expect(loaded, entry.name).rejects.toMatchObject({ name: entry.error, message: entry.message });
        continue;
      }
      expect([entry.name, (await loaded)!.geomType]).toEqual([entry.name, entry.type]);
      bounds.expectArray(rasterizeBoundaryGeometry(await loaded, size), [20, 24], entry.mask.result, "bool");
    }
    for (const path of [null, undefined, ""]) expect(await loadBoundaryGeometry(path)).toBeNull();
    await expect(loadBoundaryGeometry("missing/boundary.json")).rejects.toBeInstanceOf(errors.FileNotFoundError);
    const [height, width] = s07.index.boundary_size;
    for (const [entry, heightPx, widthPx] of [[height, 0, 5], [width, 5, -1]]) {
      expect(() => rasterizeBoundaryGeometry(null, { heightPx, widthPx }))
        .toThrow(expect.objectContaining({ name: entry.error, message: entry.message }));
    }
  });
  it.todo("has Python's error for boundary files that are not UTF-8 (needs the shared decoder)");
});

function context(entry: Json): MeshContext {
  const volume = toVolume(s07.array(entry.volume));
  return {
    full_matrix: volume,
    voxel_z_edges: entry.z_edges ? s07.array(entry.z_edges).data as BigInt64Array : null,
    slot_names: ["White", "Red", "Yellow", "Blue", "Unused"],
    preview_colors: Object.fromEntries([0, 1, 2, 3, 4].map((id) => [id, [10 * id, 20, 30, 255]])),
    modeling_mode: entry.mode,
    target_h: volume.shape[1],
    pixel_scale: 0.1,
    disable_material_dilation: !entry.dilate,
  };
}

describe("S07", () => {
  it("builds every mode, with and without a boundary", async () => {
    let count = 0;
    for (const entry of s07.index.runs) {
      const tracker = new MemoryTracker();
      const path = entry.boundary && await storeJson("run", s07.index.boundaries[entry.boundary].spec);
      const ctx = await run({ ...context(entry), piece_boundary_geometry_path: path },
        { context: workers(1, tracker) });
      checkScene(ctx, entry);
      // Pixel mode ignores the boundary, but the context still gets it.
      const hasMask = entry.boundary !== null && entry.mode !== "pixel";
      const mask = ctx.mesher instanceof HighFidelityMesher ? ctx.mesher.boundaryMask : null;
      expect([mask !== null, ctx.boundary_geometry !== null]).toEqual([hasMask, entry.boundary !== null]);
      expect(tracker.used).toBe(
        sceneBytes(ctx.scene!) + (mask?.data.byteLength ?? 0),
      );
      count++;
    }
    expect(count).toBe(32);
  });

  it("keeps repeated names and scales like trimesh", async () => {
    const { volume, slot_names } = s07.index.repeated_names;
    const colors = Object.fromEntries([0, 1, 2, 3, 4].map((id) => [id, [id, id, id, 255]]));
    const ctx: MeshContext = {
      full_matrix: toVolume(s07.array(volume)), slot_names, preview_colors: colors, modeling_mode: "pixel",
      target_h: 20, pixel_scale: 0.42, layer_height_mm: 0.12,
    };
    checkScene(await run(ctx), s07.index.repeated_names);
    for (const entry of s07.index.scales.cases) {
      checkScene(await run({
        full_matrix: toVolume(s07.array(s07.index.scales.volume)),
        slot_names: ["a", "b"],
        preview_colors: new Map([[0, [1, 2, 3, 4]], [1, [5, 6, 7, 8]]]),
        modeling_mode: "pixel",
        target_h: s07.index.scales.target_h,
        pixel_scale: entry.pixel_scale,
        layer_height_mm: entry.layer_height_mm,
      }), entry);
    }
    expect(uniqueName("a_x", new Set(["a_x"]))).toBe("a_x_1");
    // rsplit("_", 1) only leaves "0 " as the number.
    expect(uniqueName("a_ 1_0 ", new Set(["a_ 1_0 "]))).toBe("a_ 1_1");
  });

  it("collects the errors of all materials and returns nothing partial", async () => {
    for (const entry of s07.index.failures) {
      if (entry.workers !== 1) continue; // Both give the same error. The parallel case is tested below.
      const type = { TypeError: errors.PyTypeError }[entry.thrown as string] ??
        (errors as unknown as Record<string, new (message: string) => Error>)[entry.thrown];
      const called: number[] = [];
      class FailingMesher extends BaseMesher {
        readonly name = "VoxelMesher";

        generateMesh(_volume: NdArray, materialId: number): null {
          called.push(materialId);
          if (entry.failing.includes(materialId)) throw new type(entry.thrown_message);
          return null;
        }
      }
      const ctx: MeshContext = {
        ...context(s07.index.runs[0]), slot_names: ["a", "b", "c", "d"], modeling_mode: "pixel",
      };
      const error = await run(ctx, { mesher: new FailingMesher() }).then(() => null, (caught: Error) => caught);
      expect([error!.name, error!.message]).toEqual([entry.error, entry.message]);
      const cause = error!.cause as Error | undefined;
      expect(cause === undefined ? null : [cause.name, cause.message]).toEqual(entry.cause);
      expect(called).toEqual(entry.called);
      expect(ctx.scene).toBeUndefined();
    }
    // JavaScript errors are bugs, not failed materials.
    class BrokenMesher extends BaseMesher {
      readonly name = "VoxelMesher";

      generateMesh(): null {
        throw new TypeError("bug");
      }
    }
    await expect(run(context(s07.index.runs[0]), { mesher: new BrokenMesher() })).rejects.toBeInstanceOf(TypeError);
  });

  it("chooses the same number of workers for the same memory", () => {
    for (const { volume: entry, estimate, run_bound, workers: rows } of s07.index.plans) {
      const volume = toVolume(s07.array(entry));
      s07.expectArray(estimateMaterialMeshWorkingBytes(volume, 4), [4], estimate);
      expect(meshSurfaceRunUpperBound(volume)).toBe(run_bound);
      for (const [available, count, limit] of rows) {
        const plan = planWorkers(volume, 4, 4, available, 1);
        expect([available, plan.workers]).toEqual([available, count]);
        expect(plan.limit === "memory_budget").toBe(limit === "memory_budget");
      }
    }
    const small: NdArray<NumberArray> = { data: new Int8Array(99_999), shape: [1, 1, 99_999], dtype: "int8" };
    const large: NdArray<NumberArray> = { data: new Int8Array(100_000), shape: [1, 1, 100_000], dtype: "int8" };
    expect(planWorkers(small, 4, 4, 2 ** 40)).toEqual({ workers: 1, limit: "insufficient_work_units" });
    expect(planWorkers(large, 1, 4, 2 ** 40)).toEqual({ workers: 1, limit: "insufficient_items" });
    expect(planWorkers(large, 4, 1, 2 ** 40)).toEqual({ workers: 1, limit: "cpu_fair_share" });
    expect(planWorkers(large, 3, 8, 2 ** 40)).toEqual({ workers: 3, limit: "work_items" });
    expect(planWorkers(large, 4, 4, null)).toEqual({ workers: 1, limit: "memory_budget" });
    expect(planWorkers(large, 4, 4, 0)).toEqual({ workers: 1, limit: "memory_budget" });
  });
});

// The recordings of the raster pipeline (gen_raster.py).
const rasterRoot = new URL("../../../tests/fixtures/raster/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, rasterRoot));
const rasterCases = Object.keys(JSON.parse(read("manifest.json").toString()).files)
  .filter((name) => name.endsWith(".npz")).map((name) => name.slice(0, -4));
const DTYPES: Record<string, string> = {
  "<i8": "int64", "<i4": "int32", "<i2": "int16", "|i1": "int8", "|u1": "uint8", "|b1": "bool", "<f8": "float64",
};

describe("S06 -> S07 of the recorded images", () => {
  it.each(rasterCases)("builds %s", async (name) => {
    const { generate } = JSON.parse(read(`${name}.json`).toString());
    const npz = loadNpz(new Uint8Array(read(`${name}.npz`)));
    const array = (entry: Json): NdArray => {
      const { data, shape } = npz.get(entry.array) as Json;
      return { data, shape, dtype: DTYPES[entry.dtype] };
    };
    const expectSame = (data: ArrayLike<number | bigint>, shape: readonly number[], entry: Json): void => {
      expect([...shape]).toEqual(entry.shape);
      expect(digest(data, shape, DTYPES[entry.dtype])).toBe(entry.sha256);
    };
    const before: Json = {};
    for (const { step, changed } of generate.steps) {
      if (step === "S06") break;
      Object.assign(before, changed);
    }
    const after = (wanted: string): Json => generate.steps.find(({ step }: Json) => step === wanted).changed;
    const [voxels, meshes] = [after("S06"), after("S07")];

    // S06 from its recorded input
    const rgb = array(before.matched_rgb);
    const ctx = {
      ...before,
      material_matrix: array(before.material_matrix),
      mask_solid: array(before.mask_solid),
      matched_rgb: { data: rgb.data, height: rgb.shape[0], width: rgb.shape[1], channels: 3 },
      height_identity_rgb: null,
      backing_mask: before.backing_mask ? array(before.backing_mask) : null,
      lut_metadata: before.lut_metadata && {
        ...before.lut_metadata,
        sourceKind: before.lut_metadata.extensions?.source_kind ?? before.lut_metadata.source_kind ?? "legacy_lookup",
      },
    } as VoxelContext;
    await runVoxels(ctx);
    expect(ctx.error ?? null).toBeNull();
    const volume = ctx.full_matrix!;
    expect(volume.dtype).toBe(DTYPES[voxels.full_matrix.dtype]);
    expectSame(volume.data, volume.shape, voxels.full_matrix);
    expectSame(ctx.voxel_z_edges!, [ctx.voxel_z_edges!.length], voxels.voxel_z_edges);
    const { backing_z_min_map: min, backing_z_max_map: max, voxel_z_edges: _edges, ...metadata } = ctx.backing_metadata!;
    expectSame(min.data, min.shape, voxels.backing_metadata.backing_z_min_map);
    expectSame(max.data, max.shape, voxels.backing_metadata.backing_z_max_map);
    expect(voxels.backing_metadata).toMatchObject(metadata);
    for (const key of ["total_layers", "bambu_base_height_mm", "bambu_color_height_mm", "bambu_face_orientation"]) {
      expect([key, (ctx as Json)[key]]).toEqual([key, voxels[key]]);
    }

    // S07 from the recorded voxels, then from the voxels above, and with Workers
    const meshContext: Json = {
      ...before, full_matrix: toVolume(array(voxels.full_matrix)), voxel_z_edges: array(voxels.voxel_z_edges).data,
      target_h: before.target_h, piece_boundary_geometry_path: null,
    };
    const tracker = new MemoryTracker();
    const parallel = workers(4, tracker, 2 ** 40);
    for (const [input, options] of [
      [meshContext, {}],
      [{ ...meshContext, full_matrix: volume, voxel_z_edges: ctx.voxel_z_edges }, {}],
      [{ ...meshContext, full_matrix: volume, voxel_z_edges: ctx.voxel_z_edges }, { context: parallel }],
    ] as const) {
      const result = await run({ ...input });
      const { scene } = options === undefined || !("context" in options) ? result : await run({ ...input }, options);
      expect(result.valid_slot_names).toEqual(meshes.valid_slot_names);
      expectSame(result.transform!, [4, 4], meshes.transform);
      expect([...scene!.geometry.keys()]).toEqual(meshes.scene.scene.map((item: Json) => item.name));
      [...scene!.geometry.values()].forEach((mesh, index) => {
        const expected = meshes.scene.scene[index].mesh;
        expectSame(mesh.vertices, [mesh.vertices.length / 3, 3], expected.vertices);
        expectSame(mesh.faces, [mesh.faces.length / 3, 3], expected.faces);
        expect(mesh.metadata).toEqual(expected.metadata);
        expect([[...mesh.visual.faceColors.subarray(0, 4)]]).toEqual(expected.face_color);
      });
    }
    expect(parallel.used.length).toBe(volume.data.length >= 100_000 ? 1 : 0);
  });
  it.todo("builds hifi_large, whose arrays are not in Git");
});

describe("S07 in Workers", () => {
  // Large enough for parallel materials. The smaller runs above always use one Worker.
  function largeContext(): MeshContext {
    const shape = [8, 100, 140];
    const data = new Int8Array(8 * 100 * 140);
    let state = 12345;
    for (let index = 0; index < data.length; index++) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      data[index] = Math.floor(state / 2 ** 16) % 6 - 1;
    }
    return {
      full_matrix: { data, shape, dtype: "int8" }, voxel_z_edges: null, slot_names: ["a", "b", "c", "d", "e"],
      preview_colors: Object.fromEntries([0, 1, 2, 3, 4].map((id) => [id, [id, 0, 0, 255]])),
      modeling_mode: "high-fidelity", target_h: 100, pixel_scale: 0.1,
    };
  }
  const summary = (ctx: MeshContext): string => {
    const hash = createHash("sha256");
    for (const [name, mesh] of ctx.scene!.geometry) {
      hash.update(name).update(mesh.vertices).update(mesh.faces).update(JSON.stringify(getMeshExportPartRanges(mesh)))
        .update(JSON.stringify(mesh.metadata));
    }
    return hash.digest("hex");
  };

  it("gives the same result for any number of Workers and memory", async () => {
    const expected = summary(await run(largeContext()));
    for (const [threads, memory, count] of [
      [1, 2 ** 40, null], [4, undefined, null], [4, 0, null], [2, 2 ** 40, 2], [3, 2 ** 40, 3], [8, 2 ** 40, 5],
    ] as const) {
      const tracker = new MemoryTracker();
      const context = workers(threads, tracker, memory);
      const ctx = await run(largeContext(), { context });
      expect(summary(ctx)).toBe(expected);
      expect(context.used).toEqual(count === null ? [] : [count]);
      expect(ctx._hifi_timings!.mesh_parallelism_workers).toBe(count ?? 1);
      // The shared copy is released, and the returned arrays are registered only once.
      expect(tracker.used).toBe(sceneBytes(ctx.scene!));
      expect(tracker.peak).toBeGreaterThan(tracker.used);
    }
  }, 60_000);

  it("shares one boundary mask with the Workers, and releases the copy", async () => {
    const path = await storeJson("large", {
      polygon_px: [[5.5, 3.25], [130, 10], [120, 95.5], [12, 80]], holes_px: [[[40, 30], [70, 35], [50, 60]]],
    });
    for (const disable_material_dilation of [true, false]) {
      const input = () => ({ ...largeContext(), piece_boundary_geometry_path: path, disable_material_dilation });
      const alone = await run(input());
      expect(summary(alone)).not.toBe(summary(await run({ ...input(), piece_boundary_geometry_path: null })));
      const tracker = new MemoryTracker();
      const context = workers(4, tracker, 2 ** 40);
      const { map } = context;
      context.map = ((name: string, payloads: readonly MaterialPayload[], ...rest: unknown[]) => {
        const masks = new Set(payloads.map(({ mesher }) => mesher.boundaryMask!.data));
        expect([masks.size, [...masks][0].buffer instanceof SharedArrayBuffer]).toEqual([1, true]);
        return (map as (...args: unknown[]) => unknown)(name, payloads, ...rest);
      }) as typeof map;
      const ctx = await run(input(), { context });
      expect(context.used).toEqual([4]);
      expect(summary(ctx)).toBe(summary(alone));
      expect(tracker.used).toBe(sceneBytes(ctx.scene!) + 100 * 140);

      const failing = new MemoryTracker();
      const failure = new BrokenProcessPool();
      await expect(run(input(), { context: { ...workers(4, failing, 2 ** 40), map: () => Promise.reject(failure) } }))
        .rejects.toBe(failure);
      expect(failing.used).toBe(0);
    }
  }, 60_000);

  it("releases its arrays and keeps the original error when Workers fail", async () => {
    for (const failure of [new errors.MemoryError("memory"), new BrokenProcessPool(), new TaskCancelled()]) {
      const tracker = new MemoryTracker();
      const ctx = largeContext();
      const context = { ...workers(4, tracker, 2 ** 40), map: () => Promise.reject(failure) };
      await expect(run(ctx, { context })).rejects.toBe(failure);
      expect([ctx.scene, tracker.used]).toEqual([undefined, 0]);
    }
  });

  it("collects errors from Workers after releasing the other meshes", async () => {
    const tracker = new MemoryTracker();
    const context = workers(4, tracker, 2 ** 40);
    const { map } = context;
    context.map = (async (...args: Parameters<typeof map>) => {
      const results = await map(...args) as Json[];
      for (const materialId of [1, 3]) {
        const { mesh } = results[materialId];
        tracker.reserve(-meshBytes(mesh));
        results[materialId] = {
          mesh: null, seconds: 0, error: errors.serializeError(new errors.OSError(`disk ${materialId}`)),
        };
      }
      return results;
    }) as typeof map;
    const ctx = largeContext();
    const error = await run(ctx, { context }).then(() => null, (caught: Error) => caught);
    expect(error).toBeInstanceOf(errors.ValueError);
    expect(error!.message).toBe("Material mesh generation failed; refusing partial model export");
    expect(error!.cause).toBeInstanceOf(errors.OSError);
    expect((error!.cause as Error).message).toBe("disk 1");
    expect([ctx.scene, tracker.used]).toEqual([undefined, 0]);
  });

  it("stops when it is cancelled, without a result or registered memory", async () => {
    for (const stopAfter of [1, 20, 200, 1000]) {
      const tracker = new MemoryTracker();
      const ctx = largeContext();
      let checks = 0;
      await expect(taskCancellationScope(
        () => ++checks <= stopAfter, () => run(ctx, { context: workers(1, tracker) }),
      )).rejects.toBeInstanceOf(TaskCancelled);
      expect([ctx.scene, tracker.used]).toEqual([undefined, 0]);
    }
  });
});
