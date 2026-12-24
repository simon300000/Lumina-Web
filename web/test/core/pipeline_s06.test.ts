// SPDX-License-Identifier: AGPL-3.0-only
// S06 against upstream. The rules are in rastermesh.test.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type NdArray, buildLabeledSurfaceMesh } from "../../src/core/layered_meshing.ts";
import {
  type BackingMetadata, type LabelVolume, type Mask, type VoxelContext, buildReliefVoxelMatrix,
  coalesceCarvedPlanes, compactLabelDtype, resolveFridgeCavityZRange, run,
} from "../../src/core/pipeline/s06_voxel_building.ts";
import { TaskCancelled, taskCancellationScope } from "../../src/core/task_cancellation.ts";
import { MemoryError } from "../../src/engine/errors.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { Fixture, type Json, MemoryTracker, expectResult } from "./rastermesh_support.ts";

const voxels = new Fixture("s06");

// As in run_s06 of tools/oracle/gen_rastermesh.py: the wire of a case replaces the design. The real designs are in
// cloisonne_pipeline.test.ts.
const design = vi.hoisted(() => ({ wire: null as { data: Uint8Array } | null }));
vi.mock("../../src/core/cloisonne.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/core/cloisonne.ts")>(),
  printableSilhouette: (mask: unknown) => mask,
  sourceGuide: async () => null,
  buildDesign: async () => ({ wireMask: () => design.wire }),
}));

const image = ({ data, shape }: NdArray): ImageArray =>
  ({ data: data as Uint8Array, height: shape[0], width: shape[1], channels: shape[2] });

function context(input: Json): VoxelContext {
  const ctx = voxels.value(input);
  for (const key of ["matched_rgb", "height_identity_rgb"]) if (ctx[key]) ctx[key] = image(ctx[key]);
  design.wire = ctx.wire ?? null;
  delete ctx.wire;
  if (ctx.lut_metadata) ctx.lut_metadata.sourceKind = ctx.lut_metadata.source_kind ?? "legacy_lookup";
  return ctx;
}

function expectMetadata(metadata: BackingMetadata, entry: Json): void {
  const { backing_z_min_map: min, backing_z_max_map: max, voxel_z_edges: edges, ...values } = metadata;
  const { backing_z_min_map, backing_z_max_map, voxel_z_edges, ...expected } = entry;
  expect(values).toEqual(voxels.value(expected));
  voxels.expectArray(min.data, min.shape, backing_z_min_map, min.dtype);
  voxels.expectArray(max.data, max.shape, backing_z_max_map, max.dtype);
  expect(edges === undefined).toBe(voxel_z_edges === undefined);
  if (edges !== undefined) voxels.expectArray(edges, [edges.length], voxel_z_edges);
}

const expectVolume = ({ data, shape, dtype }: LabelVolume, entry: Json): void =>
  voxels.expectArray(data, shape, entry, dtype);

describe("S06", () => {
  it.each(Object.keys(voxels.index.cases))("builds %s", async (name) => {
    // The storage of the engine only accepts paths like "data/missing.png".
    const entry = JSON.parse(JSON.stringify(voxels.index.cases[name]).replaceAll("<data>", "data"));
    const ctx = context(entry.input);
    const tracker = new MemoryTracker();
    if (entry.error) {
      await expect(run(ctx, { reserve: tracker.reserve })).rejects.toMatchObject({
        name: entry.error, message: entry.message,
      });
      expect(tracker.used).toBe(0);
      return;
    }
    await run(ctx, { reserve: tracker.reserve });
    const { full_matrix, backing_metadata, voxel_z_edges, error, ...values } = entry.result;
    if (ctx.preview_colors instanceof Map) ctx.preview_colors = Object.fromEntries(ctx.preview_colors);
    expect(ctx.error ?? null).toBe(error ?? null);
    for (const [key, value] of Object.entries(values)) expect([key, (ctx as Json)[key]]).toEqual([key, voxels.value(value)]);
    if (error) {
      expect(ctx.full_matrix).toBeUndefined();
      expect(tracker.used).toBe(0);
      return;
    }
    expectVolume(ctx.full_matrix!, full_matrix);
    expectMetadata(ctx.backing_metadata!, backing_metadata);
    if (voxel_z_edges === null) expect(ctx.voxel_z_edges).toBeNull();
    else voxels.expectArray(ctx.voxel_z_edges!, [ctx.voxel_z_edges!.length], voxel_z_edges);
    const { backing_z_min_map: min, backing_z_max_map: max } = ctx.backing_metadata!;
    expect(tracker.used).toBe(ctx.full_matrix!.data.byteLength + min.data.byteLength + max.data.byteLength);
  });

  // Upstream's heights of this file are the input of the relief, which has its own references below.
  it("loads height maps", async () => {
    const images = new Fixture("images");
    const { process } = images.index.heightmaps.find((entry: Json) => entry.file === "gray.png");
    const { target: [width, height], max, base, result } = process[0];
    expect([width, height, max, base]).toEqual([24, 20, 5, 1.2]);
    const writer = await openFileWriter("heightmaps/s06.png");
    writer.write(new Uint8Array(readFileSync(
      new URL("../../../tests/fixtures/rastermesh/heightmaps/gray.png", import.meta.url),
    )));
    await writer.close();
    const ctx = context(voxels.index.cases.relief_missing_heightmap.input);
    ctx.heightmap_path = "heightmaps/s06.png";
    await run(ctx);
    expect(ctx.error ?? null).toBeNull();
    expect(ctx.heightmap_stats).toEqual(result.stats);
    const { volume, metadata } = buildReliefVoxelMatrix({
      matchedRgb: ctx.matched_rgb,
      material: ctx.material_matrix,
      solid: ctx.mask_solid as Mask,
      colorHeightMap: {},
      defaultHeight: base,
      backingColorId: ctx.backing_color_id!,
      heightMatrix: images.array(result.height_matrix).data as Float32Array,
      layerHeightMm: ctx.layer_height_mm as number,
    });
    expect(ctx.full_matrix).toEqual(volume);
    expect(ctx.backing_metadata).toEqual(metadata);
  });

  it("builds reliefs from height matrices", () => {
    for (const entry of voxels.index.relief_heights) {
      const input = voxels.value(entry.input);
      expectResult(entry, () => buildReliefVoxelMatrix({
        matchedRgb: image(input.matched_rgb),
        material: input.material_matrix,
        solid: input.mask_solid as Mask,
        colorHeightMap: input.color_height_map,
        defaultHeight: input.default_height,
        backingColorId: input.backing_color_id,
        heightMatrix: input.height_matrix.data as Float32Array,
        globalMaxHeight: input.global_max_height,
        backingMask: input.backing_mask,
        layerHeightMm: input.layer_height_mm,
        minimumBackingLayers: input.minimum_backing_layers,
      }), ({ volume, metadata }) => {
        expectVolume(volume, entry.result[0]);
        expectMetadata(metadata, entry.result[1]);
      });
    }
  });

  it("joins equal planes", () => {
    for (const entry of voxels.index.coalesce) {
      const source = voxels.array(entry.volume);
      const volume: LabelVolume = { ...source, data: Int32Array.from(source.data as ArrayLike<number | bigint>, Number) };
      const metadata = entry.edges === null ? {}
        : { voxel_z_edges: voxels.array(entry.edges).data as BigInt64Array };
      expectVolume(coalesceCarvedPlanes(volume, metadata), entry.result);
      if (entry.new_edges === null) expect(metadata).toEqual({});
      else voxels.expectArray(metadata.voxel_z_edges!, [metadata.voxel_z_edges!.length], entry.new_edges);
    }
  });

  it("finds cavity ranges and label types", () => {
    for (const { args: [range, shell, cavity], result } of voxels.index.cavity_range) {
      expect(resolveFridgeCavityZRange(range, shell, cavity)).toEqual(result);
    }
    for (const { dtype, backing, result } of voxels.index.label_dtype) {
      expect([dtype, backing, compactLabelDtype(dtype, voxels.value(backing))]).toEqual([dtype, backing, result]);
    }
  });

  it("is cancelled without a result or registered memory", async () => {
    const tracker = new MemoryTracker();
    const ctx = context(voxels.index.cases.color_mode_0.input);
    let checks = 0;
    await expect(taskCancellationScope(() => ++checks < 5, () => run(ctx, { reserve: tracker.reserve })))
      .rejects.toBeInstanceOf(TaskCancelled);
    expect([ctx.full_matrix, ctx.error, tracker.used]).toEqual([undefined, undefined, 0]);
  });

  it("passes on reserve() errors and releases everything", async () => {
    for (const name of ["magnet_flat_3", "magnet_relief_2", "backing_mask_wire"]) {
      const { input } = voxels.index.cases[name];
      let calls = 0;
      await run(context(input), { reserve: (bytes) => {
        if (bytes > 0) calls++;
      } });
      for (let failing = 1; failing <= calls; failing++) {
        const failure = new MemoryError("reserve");
        const ctx = context(input);
        let used = 0;
        let call = 0;
        await expect(run(ctx, { reserve: (bytes) => {
          if (bytes > 0 && ++call === failing) throw failure;
          used += bytes;
        } })).rejects.toBe(failure);
        expect([used, ctx.full_matrix, ctx.error]).toEqual([0, undefined, undefined]);
      }
    }
  });

  it("keeps labels exact when the type is larger than int32", () => {
    const entry = voxels.index.cases["backing_id_4294967296"];
    expect(entry.result.full_matrix.dtype).toBe("float64");
    const volume: LabelVolume = { data: Float64Array.of(2 ** 40, 2 ** 40 + 1), shape: [1, 1, 2], dtype: "int64" };
    const mesh = buildLabeledSurfaceMesh(volume, { materialId: 2 ** 40 + 1, heightPx: 1 });
    expect(Array.from(mesh!.vertices.slice(0, 3))).toEqual([1, 0, 0]);
  });
});
