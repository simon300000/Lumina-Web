// SPDX-License-Identifier: AGPL-3.0-only
//
// The vector analysis with a material-archive matcher (fixed layer count): structured replacement records, whose
// source colours the matcher solves before they are re-matched (rematchStaticVectorReplacementRecords and
// VectorProcessor.analyzeSvg), and applyMatchedRgbOverridesToAnalysis on that matcher's palette, against
// core/vector_engine.py with core.vector_matchers.MaterialVectorMatcher (block E3). Rules fixed on 2026-12-02,
// before the reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_material_overrides/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_material_overrides.py). The Web builds MaterialVectorMatcher.fromMaterials with the
// materials and solver cache of tests/fixtures/vector_matchers (as vector_matchers.test.ts does), wraps it in
// VectorProcessor.fromImgProcessor(matcher, "Material Archive"), analyses basic_shapes.svg at 60 mm, and for the
// region cases applies the function to the arrays of arrays.npz (a missing array is null).
//
//   E: the error type and message, if any; the return value and matched_rgb_override_metrics (region cases);
//      the number and order of matched_shapes and, for every shape, its keys and every value except the geometry;
//      slot_names, preview_colors (keys, order and values); num_layers and num_channels; the matcher's lut_rgb and
//      ref_stacks after the case (shape, dtype and values).
//   N: geometries within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 in SVG units, area 1e-6
//      relative), as in vector_analysis.test.ts.
import { describe, it } from "vitest";

describe("vector material overrides", () => {
  it.todo("matches the reference of every case");
});
