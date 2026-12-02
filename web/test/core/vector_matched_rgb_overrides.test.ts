// SPDX-License-Identifier: AGPL-3.0-only
//
// applyMatchedRgbOverridesToAnalysis (web/src/core/vector_engine/matched_rgb_overrides.ts) and its use in the vector
// branch (web/src/core/pipeline/vector_branch.ts) against apply_matched_rgb_overrides_to_analysis of
// core/vector_engine.py and core/pipeline/vector_branch.py: the legacy full-cache replay, without pristine artifacts
// and without source_grid_shape (block E2). Rules fixed on 2026-12-02, before the reference was generated and
// before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_matched_rgb_overrides/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_matched_rgb_overrides.py). The Web analyses the same SVG with analyzeSvg (rybw4 LUT, the
// width of the case), repeats the generator's changes to the analysis ("merged", "clear_shapes"), applies the
// function to the arrays of arrays.npz (a missing array is null) and compares.
//
// Function cases:
//   E: the error, if any; the return value; matched_rgb_override_metrics (keys, order and every value; the ratio is
//      an integer division in both, so it is compared as the other numbers of vector_analysis_compare.ts); the
//      number and order of matched_shapes and, for every shape, its keys and every value except the geometry
//      (recipe, matched_rgb, lut_idx, height_identity_rgb, original_recipe, ...); slot_names, preview_colors (keys,
//      order and values); num_layers and num_channels.
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
// 3MF case (generate_final_model with the arrays of "recolor_basic" as .npy files at matched_rgb_path,
//   mask_solid_path, material_matrix_path and height_identity_rgb_path): the 3MF rules of vector_branch.test.ts,
//   unchanged.
import { describe, it } from "vitest";

describe("vector matched RGB overrides", () => {
  it.todo("matches the reference of every case");
});
