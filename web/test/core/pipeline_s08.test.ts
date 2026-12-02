// SPDX-License-Identifier: AGPL-3.0-only
// S08 against upstream. The rules are in rastermesh.test.ts. These tests need build/wasm/geos.
import { describe, expect, it } from "vitest";
import type { NdArray } from "../../src/core/layered_meshing.ts";
import {
  type AuxiliaryContext, coercePreviewRgba, dilateMaskWithOutlinePadding, generateOutlineMesh, parseOutlineSlot, run,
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

const SOURCES: Record<string, string> = {
  double: "structure_双面", single: "structure_单面", relief: "layers_5_relief", separate: "backing_separate_flat",
  wire: "cloisonne_bool", archive: "archive_height",
};
const LOOP = {
  width_mm: 2.0, length_mm: 3.0, hole_dia_mm: 0.8, attach_x_mm: 1.2, attach_y_mm: 0.4, angle_deg: 30.0, color_id: 1,
};
const OPTIONS: Record<string, Json> = {
  plain: {}, backing: { separate_backing: true }, backing_color: { separate_backing: true, separate_backing_color_id: 2 },
  archive: { material_source: "material_archive", material_base_channel_idx: 3, separate_backing: true },
  wire: { enable_cloisonne: true }, free: { free_color_set: new Set(["#112233", "#FF0000", "#abcdef", "", "#zz0000"]) },
  coating: { enable_coating: true, coating_height_mm: 0.09 },
  coating_up: { enable_coating: true, bambu_face_orientation: "up" },
  coating_double: { enable_coating: true, bambu_face_orientation: "double", enable_outline: true },
  coating_outline: { enable_coating: true, enable_outline: true, outline_width: 0.35 },
  coating_up_outline: { enable_coating: true, bambu_face_orientation: "up", enable_outline: true },
  outline: { enable_outline: true }, outline_batch: { enable_outline: true, outline_width: 0.25, batch_preview: true },
  loop: { add_loop: true, loop_info: LOOP },
  boundary_outline: { boundary: true, enable_outline: true, outline_width: 0.3, enable_coating: true },
  boundary_up: { boundary: true, enable_outline: true, enable_coating: true, bambu_face_orientation: "up" },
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

  it("dilates masks with padding", () => {
    for (const { mask: entry, width, result } of s08.index.dilate) {
      const { data, shape: [height, columns] } = s08.array(entry);
      const dilated = dilateMaskWithOutlinePadding(data as Uint8Array, height, columns, width);
      s08.expectArray(dilated.mask, [dilated.height, dilated.width], result[0], "bool");
      expect(dilated.pad).toBe(result[1]);
    }
  });

  it("builds outline meshes", () => {
    for (const { mask: entry, args: [scale, width, thickness, layer], result } of s08.index.outline) {
      const mask = s08.array(entry) as NdArray<Uint8Array>;
      const mesh = generateOutlineMesh(mask, scale, width, thickness, layer);
      if (result === null) expect(mesh).toBeNull();
      else s08.expectTrimesh(mesh!, result);
    }
  });
});

async function context(
  source: string, option: string, entry: Json, fixture = s08, changes: Json = {},
): Promise<AuxiliaryContext> {
  const input = { ...s06.value(s06.index.cases[SOURCES[source] ?? source].input), ...changes };
  const recorded = fixture.value(entry.input);
  const rgb = input.matched_rgb as NdArray;
  const { boundary, ...extra } = OPTIONS[option];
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
    slot_names: ["White", "Red", "Yellow", "Blue"],
    modeling_mode: "high-fidelity",
    preview_colors: Object.fromEntries([0, 1, 2, 3].map((id) => [id, [10 * id, 20, 30, 255]])),
    target_h: 20,
    target_w: 24,
    resolved_coating_material: { rgb: [12, 34, 56], name: "Clear Coat" },
    color_conf: {},
    piece_boundary_geometry_path: path,
  };
  await runMeshes(ctx);
  return Object.assign(ctx, extra);
}

/**
 * Known differences: the X and Y of the keychain loop's vertices. They are copies of the loop's footprint,
 * which uses sin, cos and a matrix product whose last digits can differ (level N, 1e-12, in
 * geometry_utils.test.ts). The reference is unchanged. These runs are skipped with names that start with
 * "known differences:". The last test runs them, requires that only those vertices differ and only by
 * 1e-12, absolute or relative, and that exactly these runs differ.
 */
const KNOWN_DIFFERENCES = ["double loop", "single loop"];

/** Runs S08 and compares it with the reference. Returns whether the loop's vertices are identical. */
async function checkRun(entry: Json, { loopTolerance = false } = {}): Promise<boolean> {
  const ctx = await context(entry.source, entry.option, entry);
  const before = ctx.scene!.geometry.size;
  const bytesBefore = sceneBytes(ctx.scene!);
  const tracker = new MemoryTracker();
  await run(ctx, { reserve: tracker.reserve });
  const expected = entry.result;
  const added = [...ctx.scene!.geometry].slice(before);
  expect(added.map(([name]) => name)).toEqual(expected.added.map(({ name }: Json) => name));
  let identical = true;
  added.forEach(([name, mesh], index) => {
    const reference = expected.added[index].mesh;
    if (loopTolerance && name === "Keychain_Loop") {
      const values = s08.array(reference.vertices).data as Float64Array;
      expect([mesh.vertexCount, 3]).toEqual(reference.vertices.shape);
      const wrong = Array.from(mesh.vertices, (value, i) => [i, value, values[i]] as const).filter(([i, value, upstream]) =>
        !Object.is(value, upstream) && (i % 3 === 2 || !(Math.abs(value - upstream) <= 1e-12 * Math.max(1, Math.abs(upstream)))));
      expect(wrong).toEqual([]);
      identical = mesh.vertices.every((value, i) => Object.is(value, values[i]));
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
    for (const entry of (s08.index.runs as Json[]).filter((item) => item.option === "loop")) {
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
