// SPDX-License-Identifier: AGPL-3.0-only
// S06 -> S07 of a 1600 x 1600 image against upstream (large.json). The rules are in rastermesh.test.ts.
// The input is made with the same integer formulas as large_inputs() in gen_rastermesh.py, so it is not in Git.
import { describe, expect, it } from "vitest";
import { type VoxelContext, run as runVoxels } from "../../src/core/pipeline/s06_voxel_building.ts";
import { type MeshContext, run as runMeshes } from "../../src/core/pipeline/s07_mesh_generation.ts";
import { Fixture, type Json } from "./rastermesh_support.ts";

const large = new Fixture("large");
const RELIEF = { enable_relief: true, color_height_map: { "#ff0000": 2.0, "112233": 1.0, "#0000FF": 0.3 } };

function largeInputs(size = 1600, layers = 5): VoxelContext {
  const material = new Int8Array(size * size * layers);
  const solid = new Uint8Array(size * size);
  const rgb = new Uint8Array(size * size * 3);
  const palette = [[255, 0, 0], [17, 34, 51], [0, 0, 255], [250, 251, 252]];
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cell = y * size + x;
      const isHole = y >= Math.floor(size / 3) && y < Math.floor(size / 2) && x >= Math.floor(size / 3) &&
        x < Math.floor(size / 2);
      const isSolid = !isHole && (x - half + 0.5) ** 2 / half ** 2 + (y - half + 0.5) ** 2 / half ** 2 <= 1;
      solid[cell] = isSolid ? 1 : 0;
      rgb.set(palette[(Math.floor(x / 53) + Math.floor(y / 41)) % 4], cell * 3);
      const [column, row] = [Math.floor(x / 37), Math.floor(y / 29)];
      for (let z = 0; z < layers; z++) {
        material[cell * layers + z] = isSolid ? (column * 3 + row * 5 + z + ((column * row) % 7)) % 4 : -1;
      }
    }
  }
  return {
    material_matrix: { data: material, shape: [size, size, layers], dtype: "int64" },
    mask_solid: { data: solid, shape: [size, size], dtype: "bool" },
    matched_rgb: { data: rgb, height: size, width: size, channels: 3 },
    pixel_scale: 0.1, spacer_thick: 1.2, structure_mode: "双面", backing_color_id: 0, color_mode: "4-Color (RYBW)",
  } as unknown as VoxelContext;
}

/** Compare values with an entry that has only digests of arrays. */
function expectEntry(value: Json, entry: Json, path: string): void {
  if (entry !== null && typeof entry === "object" && "sha256" in entry) {
    const data = value?.data ?? value;
    large.expectArray(data, value?.shape ?? [data.length], entry, value?.dtype ?? entry.dtype);
  } else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    for (const [key, item] of Object.entries(entry)) expectEntry(value?.[key], item, `${path}.${key}`);
  } else {
    expect([path, value]).toEqual([path, large.value(entry)]);
  }
}

// It needs about 2 GB, so it only runs on request.
const isEnabled = process.env.LUMINA_LARGE_TESTS === "1";

describe.skipIf(!isEnabled)("large: run with LUMINA_LARGE_TESTS=1 — a 1600 x 1600 image", () => {
  it.each(Object.keys(large.index.cases))("builds the voxels and meshes of %s", async (name) => {
    const entry = large.index.cases[name];
    const ctx = await runVoxels({ ...largeInputs(), ...(name === "relief" ? RELIEF : {}) });
    expect(ctx.error ?? null).toBe(entry.s06.error ?? null);
    for (const [key, item] of Object.entries(entry.s06)) expectEntry((ctx as Json)[key], item, key);
    const meshes = await runMeshes({
      ...ctx, slot_names: ["White", "Red", "Yellow", "Blue"], modeling_mode: "high-fidelity", target_h: 1600,
      preview_colors: Object.fromEntries([0, 1, 2, 3].map((id) => [id, [10 * id, 20, 30, 255]])),
    } as unknown as MeshContext);
    expect([...meshes.scene!.geometry.keys()]).toEqual(entry.s07.scene.map((item: Json) => item.name));
    [...meshes.scene!.geometry.values()].forEach((mesh, index) =>
      large.expectTrimesh(mesh, entry.s07.scene[index].mesh, entry.s07.scene[index].face_color));
  }, 600_000);
});
