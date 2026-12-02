// SPDX-License-Identifier: AGPL-3.0-only
// core/material_layer_dp.py against upstream (tests/fixtures/material_layer_dp, gen_material_layer_dp.py).
//
// Rules, written before the port: recipes (and their dtype), exact linear colours, switch counts, metadata
// (the final cell and the states of each layer), progress calls and error texts are E, also for the
// continuation of the memo. Lab uses OpenCV's float32 cvtColor, so these tests need build/wasm/opencv.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { MaterialParams } from "../../src/core/material_color_solver.ts";
import {
  DEFAULT_MAX_STATES, DEFAULT_STATE_CELL_LAB, type LayerDpResult, clearLayerDpMemo, generateLayerDpRecipes,
  generateLayerDpRecipesCached, layerDpMetadata,
} from "../../src/core/material_layer_dp.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";
import { digest } from "./rastermesh_support.ts";

type Json = any;

const root = new URL("../../../tests/fixtures/material_layer_dp/", import.meta.url);
const index: Json = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const cv = await loadOpenCV();

const toMaterials = (entries: Json[]): MaterialParams[] => entries.map((entry) => ({
  name: entry.name, directory_name: entry.name, E: Float64Array.from(entry.E), k: Float64Array.from(entry.k),
  C0_white: Float64Array.from(entry.C0_white), estimated_rgb: Uint8Array.from(entry.estimated_rgb), material_type: null,
}));

function expectArray(data: ArrayLike<number>, dtype: string, shape: number[], entry: Json): void {
  expect([dtype, shape]).toEqual([entry.dtype, entry.shape]);
  if (entry.array) expect(Array.from(data)).toEqual(Array.from((arrays.get(entry.array) as Json).data as ArrayLike<number>));
  expect(digest(data, entry.shape, entry.dtype)).toBe(entry.sha256);
}

function expectResult(result: LayerDpResult, entry: Json): void {
  const rows = result.switchCounts.length;
  expectArray(result.recipes, result.recipeDtype, [rows, rows === 0 ? 0 : result.recipes.length / rows], entry.recipes);
  expectArray(result.linearRgb, "float64", [rows, 3], entry.linear_rgb);
  expectArray(result.switchCounts, "int16", [rows], entry.switch_counts);
  expect(layerDpMetadata(result)).toEqual(entry.metadata);
}

describe("layer DP", () => {
  it("has upstream's defaults", () => {
    expect({ state_cell_lab: DEFAULT_STATE_CELL_LAB, max_states: DEFAULT_MAX_STATES }).toEqual(index.defaults);
  });

  const rows = index.cases.map((entry: Json, number: number) =>
    [`${number}: ${entry.materials.length} materials, ${entry.layer_count} layers, ${entry.substrate} ${JSON.stringify(entry.options)}`, entry]) as [string, Json][];
  it.each(rows)("builds %s", (_, entry) => {
    const progress: Json[] = [];
    const run = () => generateLayerDpRecipes(cv, toMaterials(entry.materials), entry.layer_count, entry.layer_height_mm, entry.substrate, {
      stateCellLab: entry.options.state_cell_lab, maxStates: entry.options.max_states, recipeDtype: entry.options.recipe_dtype,
      progressCallback: (fraction, info) => progress.push([fraction, info]),
    });
    if (entry.error) {
      expect(run).toThrow(expect.objectContaining({ name: entry.error.type, message: entry.error.message }));
      return;
    }
    expectResult(run(), entry.result);
    expect(progress).toEqual(entry.progress);
  }, 60_000);

  it("continues from shallower results in its memo", () => {
    clearLayerDpMemo();
    const materials = toMaterials(index.cached.materials);
    for (const { depth, result } of index.cached.runs) {
      expectResult(generateLayerDpRecipesCached(cv, materials, depth, 0.08, "white"), result);
    }
  }, 60_000);
});
