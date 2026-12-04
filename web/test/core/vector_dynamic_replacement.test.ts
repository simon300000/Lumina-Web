// SPDX-License-Identifier: AGPL-3.0-only
//
// The dynamic-material projection of replacement records in VectorProcessor.analyzeSvg
// (web/src/core/vector_engine/processor.ts, replacements.ts projectDynamicReplacementTargets) against
// core/vector_engine.py (analyze_svg :5093-5145, _project_dynamic_replacement_targets). Rules fixed on 2026-12-05,
// before the reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_dynamic_replacement/cases.json (tools/oracle/gen_vector_dynamic_replacement.py).
// The Web builds the dynamic MaterialVectorMatcher as vector_material_dynamic.test.ts does, analyses
// basic_shapes.svg at 60 mm with the case's records, and compares; the 3MF case runs generateFinalModel with the
// materials written to the user's library as "materials/".
//
//   E: the error type and message, if any; every integer, string, boolean and array value (matched_shapes'
//      recipes, colours, match colours and keys, slot names, preview colours, the matcher's lut_rgb and ref_stacks);
//      the keys and their order of every dict; the 3MF rules of vector_branch.test.ts.
//   N: floats (ΔE00 values and the other floats of the dynamic metadata) within 1e-12, absolute or relative;
//      geometries within the limits of tests/fixtures/tolerances.json.
//   Not compared: dict values whose key ends in _s, _ms or _seconds (times).
import { describe, it } from "vitest";

describe("vector dynamic replacement projection", () => {
  it.todo("matches the reference of every case");
});
