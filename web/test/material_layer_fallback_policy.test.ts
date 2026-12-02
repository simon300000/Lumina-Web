// SPDX-License-Identifier: AGPL-3.0-only
// Tests of core/material_layer_fallback_policy.ts against tests/fixtures/rasterpipe/fallback_policy
// (tools/oracle/gen_material_layer_fallback_policy.py, upstream ec3df716). Stand-in runtimes have `mode` and
// `validCellCount` (upstream: valid_cell_count). Level E. Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  recipeSpaceSize, runtimeCoversFullRecipeSpace, shouldRunCrossNFallback,
} from "../src/core/material_layer_fallback_policy.ts";

const reference = JSON.parse(readFileSync(new URL("../../tests/fixtures/rasterpipe/fallback_policy/cases.json", import.meta.url), "utf8"));
const runtime = (spec: any) => (spec === null ? null : { mode: spec.mode, validCellCount: spec.valid_cell_count });

test("recipeSpaceSize", () => {
  for (const [m, n, size] of reference.sizes) expect([m, n, String(recipeSpaceSize(m, n))]).toEqual([m, n, size]);
});

test("runtimeCoversFullRecipeSpace", () => {
  for (const [spec, m, n, value] of reference.covers) {
    expect([spec, m, n, runtimeCoversFullRecipeSpace(runtime(spec), { materialCount: m, layerCount: n })])
      .toEqual([spec, m, n, value]);
  }
});

test("shouldRunCrossNFallback", () => {
  for (const [path, spec, u, m, n, value] of reference.should) {
    const result = shouldRunCrossNFallback({
      solverPath: path, runtime: runtime(spec), uniqueColorCount: u, materialCount: m, layerCount: n,
    });
    expect([path, spec, u, m, n, result]).toEqual([path, spec, u, m, n, value]);
  }
});
