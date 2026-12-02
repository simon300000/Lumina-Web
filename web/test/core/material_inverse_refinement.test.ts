// SPDX-License-Identifier: AGPL-3.0-only
// core/material_inverse_refinement.py against upstream (tests/fixtures/material_inverse, gen_material_inverse.py).
//
// Rules, written before the port: matched colours, recipes, ΔE, improved rows, required bottom colours (also
// inf and NaN), their mask, material subsets, defaults and error texts are E. Lab uses the shared rgbToLab
// (OpenCV float32), so these tests need build/wasm/opencv. Groups run one after the other here; upstream
// collects its parallel results in the same order, so `parallelism` must not change anything.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import {
  DEFAULT_INVERSE_REFINEMENT_CONFIG, computeRequiredBottomColors, refineMaterialMatches, requiredBottomColorMask,
  selectMaterialSubset,
} from "../../src/core/material_inverse_refinement.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

type Json = any;

const root = new URL("../../../tests/fixtures/material_inverse/", import.meta.url);
const index: Json = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const cv = await loadOpenCV();

const array = (key: string): Json => (arrays.get(key) as Json).data;

const toMaterials = (entries: Json[]): MaterialParams[] => entries.map((entry) => ({
  name: entry.name, directory_name: entry.directory_name, E: Float64Array.from(entry.E), k: Float64Array.from(entry.k),
  C0_white: Float64Array.from(entry.C0_white), estimated_rgb: Uint8Array.from(entry.estimated_rgb), material_type: null,
}));

describe("inverse refinement", () => {
  it("has upstream's defaults", () => {
    expect(DEFAULT_INVERSE_REFINEMENT_CONFIG).toEqual(index.defaults);
  });

  const rows = index.cases.map((entry: Json, number: number) =>
    [`${number}: ${entry.materials.length} materials, ${entry.layer_count} layers, ${entry.substrate}`, entry]) as [string, Json][];
  it.each(rows)("refines %s", (_, entry) => {
    const run = () => refineMaterialMatches(cv, {
      targetSrgb: array(entry.targets), baselineMatchedSrgb: array(entry.baseline_srgb),
      baselineRecipes: Int32Array.from(array(entry.baseline_recipes)), baselineDeltaE: array(entry.baseline_delta_e),
      materials: toMaterials(entry.materials), layerCount: entry.layer_count, layerHeightMm: entry.layer_height_mm,
      substrate: entry.substrate, config: { ...DEFAULT_INVERSE_REFINEMENT_CONFIG, ...entry.config },
      parallelism: entry.parallelism,
    });
    if (entry.error) {
      expect(run).toThrow(expect.objectContaining({ name: entry.error.type, message: entry.error.message }));
      return;
    }
    const result = run();
    expect(Array.from(result.matchedSrgb)).toEqual(Array.from(array(entry.out_matched_srgb)));
    expect(Array.from(result.recipes)).toEqual(Array.from(array(entry.out_recipes)));
    expect(Array.from(result.deltaE)).toEqual(Array.from(array(entry.out_delta_e)));
    expect(Array.from(result.improvedMask, Boolean)).toEqual(Array.from(array(entry.out_improved_mask), Boolean));
  });

  it("inverts top suffixes, with inf and NaN", () => {
    const { alpha, beta, result, mask } = index.helpers.required;
    const required = computeRequiredBottomColors(Float64Array.of(0.4, 0.3, 0.2), Float64Array.from(alpha.flat()), Float64Array.from(beta.flat()));
    const repr = (value: number) => (Number.isNaN(value) ? "nan" : value === Infinity ? "inf" : value === -Infinity ? "-inf" : value);
    expect(Array.from(required, repr)).toEqual(result.flat().map((text: string) => (Number.isFinite(Number(text)) ? Number(text) : text)));
    expect(Array.from(requiredBottomColorMask(required, 0.03), Boolean)).toEqual(mask);
  });

  it("selects material subsets", () => {
    const materials = toMaterials(index.helpers.subset.materials);
    for (const { target, baseline, limit, result } of index.helpers.subset.rows) {
      expect(Array.from(selectMaterialSubset(cv, Uint8Array.from(target), Int32Array.from(baseline), materials, limit))).toEqual(result);
    }
  });
});
