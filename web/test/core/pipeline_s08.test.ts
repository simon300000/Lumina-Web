// SPDX-License-Identifier: AGPL-3.0-only
// S08 against upstream. The rules are in rastermesh.test.ts. These tests need build/wasm/geos.
import { describe, expect, it } from "vitest";
import type { NdArray } from "../../src/core/layered_meshing.ts";
import {
  type AuxiliaryContext, coercePreviewRgba, generateOutlineMesh, parseOutlineSlot, run,
} from "../../src/core/pipeline/s08_auxiliary_meshes.ts";
import { run as runMeshes } from "../../src/core/pipeline/s07_mesh_generation.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { Trimesh } from "../../src/lib/trimesh.ts";
import type { NumberArray } from "../../src/lib/types.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { Fixture, type Json, MemoryTracker, sceneBytes } from "./rastermesh_support.ts";

const s08 = new Fixture("s08");
const s06 = new Fixture("s06");
const s07 = new Fixture("s07");
await initGeos();

const OPTIONS: Record<string, Json> = {
  ...s08.index.options,
  // negative_scale.json
  scales: {
    separate_backing: true, enable_coating: true, bambu_face_orientation: "double", enable_outline: true, outline_width: 0.3,
  },
};

describe("S08 helpers", () => {
  it("parses outline slots and colors", () => {
    for (const { value, result } of s08.index.outline_slots) expect([value, parseOutlineSlot(value, 4)]).toEqual([value, result]);
    for (const { value, result } of s08.index.rgba) {
      const input = value !== null && typeof value === "object" && "sha256" in value
        ? s08.array(value).data : s08.value(value);
      expect(coercePreviewRgba(input)).toEqual(result);
    }
  });

  it("builds outline meshes", () => {
    for (const { mask: entry, args: [scale, width, thickness, layer, inner], result } of s08.index.outline) {
      const mask = s08.array(entry) as NdArray<Uint8Array>;
      const mesh = generateOutlineMesh(mask, scale, width, thickness, layer, { innerWidthMm: inner });
      if (result === null) expect(mesh).toBeNull();
      else s08.expectTrimesh(mesh!, result);
    }
  });
});

async function context(
  source: string, option: string, entry: Json, fixture = s08, changes: Json = {},
): Promise<AuxiliaryContext> {
  const input = { ...s06.value(s06.index.cases[s08.index.sources[source] ?? source].input), ...changes };
  const recorded = fixture.value(entry.input);
  const rgb = input.matched_rgb as NdArray;
  // S08 writes to loop_info.
  const { boundary, outline_ring: ring, ...extra } = structuredClone(OPTIONS[option]);
  if (extra.free_color_set) extra.free_color_set = new Set(extra.free_color_set);
  if (input.free_color_set) input.free_color_set = new Set(input.free_color_set);
  let path: string | null = null;
  if (boundary) {
    path = "s08/boundary.json";
    const writer = await openFileWriter(path);
    writer.write(new TextEncoder().encode(JSON.stringify(s07.index.boundaries.hole.spec)));
    await writer.close();
  }
  const ctx: Json = {
    ...input,
    full_matrix: { ...recorded.full_matrix, data: Int32Array.from(recorded.full_matrix.data as BigInt64Array, Number) },
    voxel_z_edges: recorded.voxel_z_edges?.data ?? null,
    backing_metadata: recorded.backing_metadata,
    total_layers: recorded.total_layers,
    layer_height_mm: recorded.layer_height_mm,
    bambu_face_orientation: recorded.bambu_face_orientation,
    structure_mode: recorded.structure_mode,
    mask_solid: input.mask_solid,
    matched_rgb: { data: rgb.data, height: rgb.shape[0], width: rgb.shape[1], channels: 3 },
    slot_names: recorded.slot_names,
    free_colors_in_optical_stack: recorded.free_colors_in_optical_stack ?? undefined,
    modeling_mode: "high-fidelity",
    preview_colors: Object.fromEntries((recorded.slot_names as string[]).map((_, id) => [id, [10 * id, 20, 30, 255]])),
    target_h: 20,
    target_w: 24,
    resolved_coating_material: { rgb: [12, 34, 56], name: "Clear Coat" },
    color_conf: {},
    piece_boundary_geometry_path: path,
  };
  // S07 also reads the outline, except in negative_scale.json, where S08 prepares the frame itself.
  if (option !== "scales") Object.assign(ctx, extra);
  if (ring) {
    const { data: solid, shape: [height, width] } = input.mask_solid as NdArray;
    const data = new Uint8Array((height + 8) * (width + 8));
    for (let y = 1; y < height + 7; y++) data.fill(1, y * (width + 8) + 1, (y + 1) * (width + 8) - 1);
    solid.forEach((value, at) => {
      if (value) data[(Math.floor(at / width) + 4) * (width + 8) + (at % width) + 4] = 0;
    });
    ctx.outline_ring = { data, height: height + 8, width: width + 8 };
  }
  await runMeshes(ctx);
  return Object.assign(ctx, option === "scales" ? extra : {});
}

/**
 * Known differences: the X and Y of the keychain loop's vertices. They are copies of the loop's footprint,
 * which uses sin, cos and a matrix product whose last digits can differ (level N, 1e-12, in
 * geometry_utils.test.ts). The reference is unchanged. These runs are skipped with names that start with
 * "known differences:". The last test runs them, requires that only those vertices differ and only by
 * 1e-12, absolute or relative, and that exactly these runs differ.
 */
const KNOWN_DIFFERENCES = ["double", "single"].flatMap((source) =>
  ["loop", "loop_coating", "loop_wide_hole"].map((option) => `${source} ${option}`));

/** Runs S08 and compares it with the reference. Returns whether the loop's vertices are identical. */
async function checkRun(entry: Json, { loopTolerance = false } = {}): Promise<boolean> {
  const ctx = await context(entry.source, entry.option, entry);
  const before = ctx.scene!.geometry.size;
  const bytesBefore = sceneBytes(ctx.scene!);
  const tracker = new MemoryTracker();
  if (entry.error) {
    await expect(run(ctx, { reserve: tracker.reserve })).rejects.toMatchObject({ name: entry.error, message: entry.message });
    expect(tracker.used).toBe(0);
    return true;
  }
  await run(ctx, { reserve: tracker.reserve });
  const expected = entry.result;
  const added = [...ctx.scene!.geometry].slice(before);
  expect(added.map(([name]) => name)).toEqual(expected.added.map(({ name }: Json) => name));
  let identical = true;
  added.forEach(([name, mesh], index) => {
    const reference = expected.added[index].mesh;
    // A fitted loop is a result of Manifold, which works in float32 (see keychain_fit.test.ts).
    const isFitted = mesh.metadata.lumina_print_role === "fitted_keychain_loop";
    if ((loopTolerance || isFitted) && name === "Keychain_Loop") {
      const tolerance = isFitted ? 2e-8 : 1e-12;
      const values = s08.array(reference.vertices).data as Float64Array;
      expect([mesh.vertexCount, 3]).toEqual(reference.vertices.shape);
      const wrong = Array.from(mesh.vertices, (value, i) => [i, value, values[i]] as const).filter(([i, value, upstream]) =>
        !Object.is(value, upstream) && ((i % 3 === 2 && !isFitted) || !(Math.abs(value - upstream) <= tolerance * Math.max(1, Math.abs(upstream)))));
      expect(wrong).toEqual([]);
      identical = isFitted || mesh.vertices.every((value, i) => Object.is(value, values[i]));
      const copy = new Trimesh(Float64Array.from(values), mesh.faces, mesh.metadata);
      copy.visual.copyFrom(mesh.visual);
      s08.expectTrimesh(copy, reference, expected.added[index].face_color);
    } else {
      s08.expectTrimesh(mesh, reference, expected.added[index].face_color);
    }
  });
  expect(ctx.valid_slot_names).toEqual(expected.valid_slot_names);
  expect(Object.fromEntries(Object.entries(ctx.preview_colors).map(([key, value]) => [key, [...value as NumberArray]])))
    .toEqual(expected.preview_colors);
  expect([ctx.loop_added, ctx.outline_added]).toEqual([expected.loop_added, expected.outline_added]);
  if (expected.preview_outline === null) expect(ctx.preview_outline_mesh).toBeUndefined();
  else s08.expectTrimesh(ctx.preview_outline_mesh!, expected.preview_outline);
  if (expected.preview_backing === null) expect(ctx.preview_backing_mesh).toBeUndefined();
  else s08.expectTrimesh(ctx.preview_backing_mesh!, expected.preview_backing);
  expect(tracker.used).toBe(sceneBytes(ctx.scene!) - bytesBefore);
  return identical;
}

describe("S08", () => {
  for (const entry of s08.index.runs as Json[]) {
    const name = `${entry.source} ${entry.option}`;
    if (KNOWN_DIFFERENCES.includes(name)) it.skip(`known differences: adds the meshes of ${name}`, () => checkRun(entry));
    else it(`adds the meshes of ${name}`, () => checkRun(entry));
  }

  it("the known differences are exactly the runs that differ", async () => {
    const differ: string[] = [];
    for (const entry of (s08.index.runs as Json[]).filter((item) => OPTIONS[item.option].add_loop)) {
      if (!await checkRun(entry, { loopTolerance: true })) differ.push(`${entry.source} ${entry.option}`);
    }
    // The other runs have no loop and are compared exactly above.
    expect(differ).toEqual(KNOWN_DIFFERENCES);
  });
});

describe("negative and zero pixel scales", () => {
  const scales = new Fixture("negative_scale");
  const rows = scales.index.runs.map((entry: Json) => [`${entry.case} ${entry.pixel_scale}`, entry]) as [string, Json][];
  it.each(rows)("builds the meshes of %s", async (_, entry) => {
    const ctx = await context(entry.case, "scales", entry, scales, { pixel_scale: entry.pixel_scale });
    expect([...ctx.scene!.geometry.keys()]).toEqual(entry.s07.scene.map((item: Json) => item.name));
    [...ctx.scene!.geometry.values()].forEach((mesh, index) =>
      scales.expectTrimesh(mesh, entry.s07.scene[index].mesh, entry.s07.scene[index].face_color));
    const before = ctx.scene!.geometry.size;
    const bytesBefore = sceneBytes(ctx.scene!);
    const tracker = new MemoryTracker();
    const outcome = await run(ctx, { reserve: tracker.reserve }).then(() => null, (error: Error) => error);
    if (entry.error) {
      expect([outcome?.name, outcome?.message]).toEqual([entry.error, entry.message]);
      expect(tracker.used).toBe(0);
      return;
    }
    expect(outcome).toBeNull();
    const added = [...ctx.scene!.geometry].slice(before);
    expect(added.map(([name]) => name)).toEqual(entry.s08.map(({ name }: Json) => name));
    added.forEach(([, mesh], index) => scales.expectTrimesh(mesh, entry.s08[index].mesh));
    expect(tracker.used).toBe(sceneBytes(ctx.scene!) - bytesBefore);
  });
});
