// SPDX-License-Identifier: AGPL-3.0-only
//
// VectorProcessor.analyzeSvg (web/src/core/vector_engine/processor.ts) against VectorProcessor.analyze_svg of
// upstream core/vector_engine.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_analysis/cases.json (tools/oracle/gen_vector_analysis.py), with the API
// defaults: colour mode "4-Color (RYBW)", 60 mm, material_source "lut", LUT rybw4.npy, hue_weight 0, no hole
// compensation, no colour replacements.
//
// E (exact):
//   - the outcome of each case: success, or the error type and message;
//   - which parser made the geometry (native svg-core, or the legacy parser after a fallback), and every value
//     of stage_timings that is not a time;
//   - shape_data, clipped_shapes and matched_shapes: the number of records, their order, their keys and every
//     value that is not a geometry or a float (colours as integers, recipe, original_recipe, lut_idx,
//     matched_rgb, match_color, height_identity_rgb, draw orders, source kinds, native indices and ids);
//   - slot_names, num_channels, num_layers, color_conf, preview_colors (keys with their types, and order),
//     the colour mode after the analysis, and the parse warnings;
//   - which geometry is empty or missing, and the geometry type of each one.
//   A colour, recipe or LUT index is never accepted as a numerical error, however close.
//
// N (floating point), the limits of tests/fixtures/tolerances.json (geometry_defaults, float64 math):
//   - geometries (records, silhouette, image_vectorizer_bounds), in millimetres (SVG units × scale_factor of
//     the reference): Hausdorff distance at most 1e-4 mm, and area within 1e-6 relative or 1e-6 mm²;
//   - scale_factor, bbox and other floats (for example rgba_f64 and contributor weights): 1e-12, absolute or
//     relative;
//   - NaN only where the reference has NaN, infinities with the same sign.
//
// Not compared: the times in stage_timings, and three values of the runtime in it: native_extension_path (a local
// path, replaced by a placeholder in the reference), native_build_identity (the hash of the native module, which
// is another file in the Web) and native_replay_worker_count (the number of threads). This was added after the
// first generation stopped on the local path, before any Web result existed. svg_coordinate_domain is compared field by field under the same
// rules. Features that are not on the default path (hue_weight > 0, hole compensation, colour replacements,
// material archives) are not covered here; until they are ported they must raise, not be skipped.
import { describe, it } from "vitest";

describe("VectorProcessor.analyzeSvg", () => {
  it.todo("matches the reference of every case");
});
