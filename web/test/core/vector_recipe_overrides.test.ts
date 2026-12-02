// SPDX-License-Identifier: AGPL-3.0-only
//
// applyRecipeOverridesToAnalysis (web/src/core/vector_engine/recipe_overrides.ts) and its use in the vector branch
// (web/src/core/pipeline/vector_branch.ts) against apply_recipe_overrides_to_analysis of core/vector_engine.py and
// core/pipeline/vector_branch.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_recipe_overrides/{cases.json,masks.npz}
// (tools/oracle/gen_vector_recipe_overrides.py). The Web analyses the same SVG with analyzeSvg (rybw4 LUT, 60 mm),
// applies the same overrides with the masks of masks.npz, and compares.
//
// Function cases:
//   E: the error, if any; the number and order of matched_shapes and, for every shape, its keys and every value
//      except the geometry (recipe, colours, ids, ...); slot_names, preview_colors and color_conf (keys, order and
//      values); num_layers and num_channels.
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
// 3MF case (generate_final_model with the overrides of "halves_boxes" and its masks; the Web writes the masks in its
//   own file format, recipe_override_masks.ts, because upstream's file is a pickle): the 3MF rules of
//   vector_branch.test.ts, unchanged.
import { describe, it } from "vitest";

describe("vector recipe overrides", () => {
  it.todo("matches the reference of every case");
});
