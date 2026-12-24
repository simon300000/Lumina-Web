// SPDX-License-Identifier: AGPL-3.0-only
// planar_materials (core/pipeline/_input_validation_common.py @ e31d78c8): each condition of upstream on its own.
import { expect, it } from "vitest";
import { planarMaterials } from "../../src/core/pipeline/input_validation_common";

const materials = [{ name: "White" }, { name: "Cyan" }];
const plan = { splitBacking: false, relief: false, surface: false };
const ctx = { material_source: "material_archive", modeling_mode: "high-fidelity", _material_params: materials };

it("returns the selected archives of a planar project", () => {
  expect(planarMaterials(ctx, plan)).toBe(materials);
  expect(planarMaterials({ ...ctx, embed_lumina_materials_metadata: true, enable_relief: false }, plan, "")).toBe(materials);
  expect(planarMaterials({ ...ctx, modeling_mode: undefined }, plan)).toBe(materials);
  expect(planarMaterials({ ...ctx, _material_params: undefined }, plan)).toBeNull();
});

it.each<[Record<string, unknown>]>([
  [{ embed_lumina_materials_metadata: false }], [{ embed_lumina_materials_metadata: null }],
  [{ material_source: "lut" }], [{ material_source: undefined }], [{ is_color_card: true }],
  [{ modeling_mode: "color-card" }], [{ modeling_mode: "COLOR_CARD" }], [{ export_only_3mf_path: "a.3mf" }],
  [{ batch_preview: true }], [{ separate_backing: true }], [{ material_backing_material_dir_name: "white" }],
  [{ enable_relief: true }],
])("returns nothing for %j", (change) => {
  expect(planarMaterials({ ...ctx, ...change }, plan)).toBeNull();
});

it("returns nothing for puzzle pieces and for plans that are not planar", () => {
  expect(planarMaterials(ctx, plan, "piece.wkb")).toBeNull();
  for (const key of ["splitBacking", "relief", "surface"]) {
    expect(planarMaterials(ctx, { ...plan, [key]: true })).toBeNull();
  }
});
