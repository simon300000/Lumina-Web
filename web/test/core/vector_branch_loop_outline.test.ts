// SPDX-License-Identifier: AGPL-3.0-only
//
// The keychain loop and the outline of the vector branch (web/src/core/pipeline/vector_branch.ts:
// _inject_vector_keychain_loop, _resolve_vector_outline_base_aux_style, _generate_vector_outline_mesh and
// validate_keychain_export) through generateFinalModel, against core/pipeline/vector_branch.py. Rules fixed on
// 2026-12-02, before the reference was generated and before the implementation. Do not loosen them to make a test
// pass.
//
// Reference: tests/fixtures/vector_branch_loop_outline/cases.json (tools/oracle/gen_vector_branch_loop_outline.py):
// generate_final_model in vector mode (60 mm, "4-Color (RYBW)", quantize_colors 48, spacer 1.2, LUT rybw4.npy)
// with a loop (preset, angle, offsets or an explicit position), an outline (1 or 2 mm), or both, in single- and
// double-sided mode. The Web runs generateFinalModel of web/src/core/converter.ts with the same parameters.
//
// The 3MF rules of vector_branch.test.ts apply unchanged to every case:
//   E: the status or the error; the zip entries; the objects of every .model part in order, with id, type, name and
//      components; the build items; Metadata/model_settings.config (objects, parts and every metadata value); the
//      selected values of Metadata/project_settings.config. For documents that svg-core draws, also the number of
//      vertices and triangles of every mesh and the number of painted triangles.
//   N: the bounding box of every mesh within 1e-4 mm, and its volume within 1e-6 relative or 1e-6 mm³. For
//      documents that the legacy parser draws (mask_pattern), the number of vertices and triangles is not compared,
//      the volume is within 1e-4 relative and the bounding box within 1e-3 mm.
//   Not compared: thumbnails, the GLB, times (`_YYYYMMDD_HHMMSS` in file names becomes `_<timestamp>` on both
//   sides), and the random `UUID` attributes of build items and components.
import { describe, it } from "vitest";

describe("vector keychain loop and outline", () => {
  it.todo("matches the reference of every case");
});
