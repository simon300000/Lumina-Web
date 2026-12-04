// SPDX-License-Identifier: AGPL-3.0-only
//
// The hue-aware matcher of VectorProcessor.analyzeSvg (web/src/core/vector_engine/processor.ts matchLutIndexForRgb,
// hue_weight > 0) and a LUT without a KDTree, against core/vector_engine.py _match_lut_index_for_rgb :6888-6927.
// Rules fixed on 2026-12-05, before the reference was generated and before the implementation. Do not loosen them
// to make a test pass.
//
// Reference: tests/fixtures/vector_hue_matcher/cases.json (tools/oracle/gen_vector_hue_matcher.py). The Web builds
// the rybw4 LUT matcher of vector_analysis.test.ts with a HueAwareColorMatcher of the case's hue_weight and
// chroma_gate (as LuminaImageProcessor._init_hue_matcher does), and analyses the SVG at 60 mm.
//
// Function cases: the rules of vector_analysis.test.ts (E: outcome, error type and message, every non-float value,
// recipes, lut_idx, matched_rgb; N: floats 1e-12, geometries by tests/fixtures/tolerances.json). kdtree_none:
// the error type and message. At least one case must have a lut_idx that differs from plain_lut_idx (otherwise the
// reference does not exercise the hue matcher).
// 3MF case: generateFinalModel with hue_weight 0.5 and chroma_gate 15; the 3MF rules of vector_branch.test.ts.
import { describe, it } from "vitest";

describe("vector hue-aware matcher", () => {
  it.todo("hue050, hue100 and hue050_gate0 analyses");
  it.todo("kdtree_none raises the original's AttributeError");
  it.todo("3mf_hue050/gradient");
});
