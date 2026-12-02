// SPDX-License-Identifier: AGPL-3.0-only
//
// applyMatchedRgbOverridesToAnalysis (web/src/core/vector_engine/matched_rgb_overrides.ts) with pristine artifacts
// (the edit delta), source_grid_shape (the edit grid after a size change) and strict mode, and the vector branch's
// edit_projection / reuse_preview_analysis handling (web/src/core/pipeline/vector_branch.ts), against
// apply_matched_rgb_overrides_to_analysis of core/vector_engine.py and core/pipeline/vector_branch.py (block E3).
// Rules fixed on 2026-12-02, before the reference was generated and before the implementation of these paths was
// tested. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_edit_projection/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_edit_projection.py). The Web analyses the same SVG with analyzeSvg (rybw4 LUT, the
// width of the case), repeats the generator's changes to the analysis ("merged", "clear_shapes"), applies the
// function with the case's arrays (a missing array is null), strict flag and source_grid_shape, and compares.
//
// Function cases:
//   E: the error type and message, if any; the return value; matched_rgb_override_metrics (keys, order and every
//      value, as vector_matched_rgb_overrides.test.ts); the number and order of matched_shapes and, for every shape,
//      its keys and every value except the geometry; slot_names, preview_colors (keys, order and values);
//      num_layers and num_channels.
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
// 3MF cases (generate_final_model at the case's width with the arrays as .npy files and the case's
//   reuse_preview_analysis and edit_projection): the error type and message when the original raised; otherwise
//   the status and the 3MF rules of vector_branch.test.ts, unchanged.
import { describe, it } from "vitest";

describe("vector edit projection", () => {
  it.todo("matches the reference of every case");
});
