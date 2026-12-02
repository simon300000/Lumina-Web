// SPDX-License-Identifier: AGPL-3.0-only
//
// The SVG preview and the SVG 3MF (web/src/core/pipeline/vector_branch.ts, vector_engine/preview_cache.ts) against
// core/pipeline/vector_branch.py through the original converter entry points. Rules fixed on 2026-12-02, before the
// reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_branch/ (tools/oracle/gen_vector_branch.py): generate_preview_cached and
// generate_final_model with the API defaults (60 mm, "4-Color (RYBW)", vector, quantize_colors 48, spacer 1.2,
// no loop, no outline), LUT rybw4.npy. The Web runs generatePreviewCached and generateFinalModel of
// web/src/core/converter.ts with the same parameters.
//
// Preview (each case):
//   E: the status; the keys of the cache and their order; every integer, boolean and uint8 array (display_image,
//      material_matrix, mask_solid, matched_rgb, quantized_image, preview_rgba, backing_mask, ...) with its
//      dtype and shape; target_w and target_h; color_palette and every other non-float value.
//      Exception for documents that the legacy parser draws (its geometry has the N limits below, not the same
//      bits): an array value may differ only at a pixel that is next to a pixel of another value in the reference
//      (a boundary pixel); the number of such pixels is reported.
//   N: floats (pixel_scale, keychain_vector_mm_per_unit, ...) within 1e-12, absolute or relative; geometries
//      within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 mm, area 1e-6 relative or 1e-6 mm²).
//   Not compared: the parse/clip cache blob, paths and provenances (local paths), and times.
//
// 3MF (each case):
//   E: the zip entries; the objects of every .model part in order, with id, type, name and components; the build
//      items; Metadata/model_settings.config (objects, parts and every metadata value); the selected values of
//      Metadata/project_settings.config; the status. For documents that svg-core draws, also the number of
//      vertices and triangles of every mesh and the number of painted triangles.
//   N: the bounding box of every mesh within 1e-4 mm, and its volume within 1e-6 relative or 1e-6 mm³. For
//      documents that the legacy parser draws, the number of vertices and triangles is not compared, the volume is
//      within 1e-4 relative and the bounding box within 1e-3 mm.
//   Not compared: the bytes of thumbnails (the cover is rendered by resvg in the Web), the GLB, and times. The time
//   in generated file names (`_YYYYMMDD_HHMMSS`, for example in source_file of model_settings.config) is replaced
//   by `_<timestamp>` on both sides. (Added after the first generation, whose summary had no mesh objects because
//   of a bug in the generator, and before any Web result existed.) `UUID` attributes of build items and
//   components are random for each file and are not compared (added after the second generation, also before any
//   Web result).
import { describe, it } from "vitest";

describe("vector branch", () => {
  it.todo("matches the preview and 3MF references");
});
