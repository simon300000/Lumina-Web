// SPDX-License-Identifier: AGPL-3.0-only
//
// The SVG 3MF of the vector branch with a material archive (fixed layer count): one structured replacement record,
// and one region edit of the preview cache replayed with reuse_preview_analysis="required", through generateFinalModel
// (web/src/core/converter.ts) against generate_final_model of core/converter.py (block E). Rules fixed on 2026-12-02,
// before the reference was generated and before any Web result. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_material_3mf/{cases.json,arrays.npz} (tools/oracle/gen_vector_material_3mf.py).
// The Web writes the archives of tests/fixtures/material_solver/materials to the user's library as "materials/"
// (as material_archive_validation.test.ts does) and publishes the solver cache of tests/fixtures/vector_matchers (as
// vector_matchers.test.ts does), writes the region case's arrays as .npy files, and runs generateFinalModel with the
// same parameters.
//
// Each case: the error type and message when the original raised; otherwise the status and the 3MF rules of
// vector_branch.test.ts, unchanged.
import { describe, it } from "vitest";

describe("vector material 3MF", () => {
  it.todo("matches the reference of every case");
});
