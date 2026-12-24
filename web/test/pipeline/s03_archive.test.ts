// SPDX-License-Identifier: AGPL-3.0-only
// Tests of region replacements of run() in core/pipeline/s03_color_replacement.ts for material archives against
// tests/fixtures/rasterpipe/s03_archive (tools/oracle/gen_rasterpipe_s03_archive.py, upstream e31d78c8).
//
// Level E, with no tolerance: matched_rgb, material_matrix and height_identity_rgb, and the calls of load_materials.
// loadMaterials is replaced as in the generator; it returns the synthetic materials of tests/fixtures/material_cache.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeEach, expect, test, vi } from "vitest";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import { run as runS03 } from "../../src/core/pipeline/s03_color_replacement.ts";
import { loadNpz } from "../../src/lib/npy.ts";

const loader = vi.hoisted(() => ({ calls: [] as unknown[], materials: [] as unknown[] }));
vi.mock("../../src/core/material_lut_provider.ts", async (original) => ({
  ...await original<typeof import("../../src/core/material_lut_provider.ts")>(),
  loadMaterials: async (names: string[], options: { materialsDir?: string } = {}) => {
    loader.calls.push([names, options.materialsDir === undefined ? {} : { materials_dir: options.materialsDir }]);
    return loader.materials;
  },
}));

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const reference = json("rasterpipe/s03_archive/cases.json");
const npz = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/s03_archive/arrays.npz", fixtures))));
const all = json("material_cache/expected.json").materials;
const materials: MaterialParams[] = reference.materials.map((i: number) => all[i]).map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));

const array = (ref: { array: string; dtype: string }) => {
  const { shape, data } = npz.get(ref.array) as any;
  return { dtype: ref.dtype, shape: [...shape], data: data.slice() } as any;
};
const image = (ref: { array: string; dtype: string }) => {
  const { data, shape } = array(ref);
  return { data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
};
const edits = (value: any): any =>
  Array.isArray(value) ? value.map(edits)
    : value === null || typeof value !== "object" ? value
    : typeof value.array === "string" ? image(value)
    : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, edits(v)]));

beforeEach(() => {
  loader.calls = [];
  loader.materials = materials;
});

test.each(reference.cases.map((c: any) => [c.name, c]) as [string, any][])("%s", async (_name, c) => {
  const matched = image(reference.matched);
  const ctx: Record<string, any> = {
    material_source: "material_archive", selected_materials: materials.map((m) => m.directory_name),
    matched_rgb: matched, quantized_image: image(reference.matched),
    material_matrix: {
      dtype: "int32", shape: [matched.height, matched.width, c.layers],
      data: new Int32Array(matched.height * matched.width * c.layers),
    },
    mask_solid: image(reference.solid), processor: null, color_layers: c.layers, layer_height_mm: 0.08,
    material_substrate: "white", ...edits(c.edits), ...(c.given ? { _material_params: materials } : {}),
  };
  await runS03(ctx);
  expect(ctx.material_dynamic_layer_error).toBeUndefined();
  expect(loader.calls).toEqual(c.loads);
  expect(ctx._material_params).toBe(materials);
  expect(ctx.matched_rgb).toEqual(image(c.result.matched_rgb));
  expect(ctx.material_matrix).toEqual(array(c.result.material_matrix));
  expect(ctx.height_identity_rgb).toEqual(image(c.result.height_identity_rgb));
});
