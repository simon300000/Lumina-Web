// SPDX-License-Identifier: AGPL-3.0-only
//
// The dynamic layer count of MaterialVectorMatcher (web/src/core/vector_matchers.ts, _solve_dynamic_for_coverage),
// the prefer_cached_material_state branch of applyMatchedRgbOverridesToAnalysis, and the SVG preview and 3MF with
// material_dynamic_layer_count_enabled, against core/vector_matchers.py, core/vector_engine.py and
// core/pipeline/vector_branch.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_material_dynamic/{cases.json,arrays.npz}
// (tools/oracle/gen_vector_material_dynamic.py). The Web builds MaterialVectorMatcher.fromMaterials with the same
// materials (tests/fixtures/vector_matchers/expected.json) and dynamic settings, or, for the pipeline cases, writes
// the archives of tests/fixtures/material_solver/materials to the user's library as "materials/" and runs
// generatePreviewCached / generateFinalModel with the same parameters.
//
//   E: the error type and message, if any; every integer, string, boolean and array value (lut_rgb, ref_stacks,
//      exact rows, recipes, matched colours, the return value and metrics, slot names, the preview arrays, the 3MF
//      rules of vector_branch.test.ts); the keys and their order of every dict.
//   N: floats (ΔE00 values, weighted means of the benefit curve, mean/max ΔE of material_solver_info) within 1e-12,
//      absolute or relative (closeNumber), as material-dynamic's accepted ulp differences of ΔE00 need;
//      geometries within the limits of tests/fixtures/tolerances.json, as in vector_analysis.test.ts.
//   Not compared: dict values whose key ends in _s, _ms or _seconds (times).
import { describe, it } from "vitest";

describe("vector material dynamic", () => {
  it.todo("matches the reference of every case");
});
