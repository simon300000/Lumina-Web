// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/vectorizer.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";

/** Parameters for image vectorization, with the names and defaults of version 0.2. The interface sends some of them. */
export const VectorizeParams = t.model("VectorizeParams", {
  // Core
  num_colors: t.int().ge(0).le(256).default(0),
  smoothness: t.float().ge(0).le(1).default(0.5),
  detail_level: t.float().ge(-1).le(1).default(-1),

  // Output enhancement
  svg_enable_stroke: t.bool().default(true),
  svg_stroke_width: t.float().ge(0).le(20).default(0.5),
  thin_line_max_radius: t.float().ge(0.5).le(10).default(2.5),
  enable_coverage_fix: t.bool().default(true),
  min_coverage_ratio: t.float().ge(0).le(1).default(0.998),

  // Preprocessing
  smoothing_spatial: t.float().ge(0).le(50).default(15),
  smoothing_color: t.float().ge(0).le(80).default(25),
  max_working_pixels: t.int().ge(100000).le(100000000).default(3000000),

  // Segmentation
  slic_region_size: t.int().ge(5).le(100).default(20),
  edge_sensitivity: t.float().ge(0).le(1).default(0.8),
  refine_passes: t.int().ge(0).le(20).default(6),
  enable_antialias_detect: t.bool().default(false),
  aa_tolerance: t.float().ge(1).le(50).default(10),

  // Curve fitting
  curve_fit_error: t.float().ge(0.1).le(5).default(0.8),
  contour_simplify: t.float().ge(0).le(2).default(0.45),
  merge_segment_tolerance: t.float().ge(0).le(0.5).default(0.05),

  // Filtering
  min_region_area: t.int().ge(0).le(1000000).default(50),
  max_merge_color_dist: t.float().ge(0).le(2000).default(200),
  min_contour_area: t.float().ge(0).le(1000000).default(10),
  min_hole_area: t.float().ge(0).le(100000).default(4),
});
export type VectorizeParams = t.Infer<typeof VectorizeParams>;

const NATIVE_INT_MAX = 2 ** 31 - 1;
const traceMode = () =>
  t.literal("auto", "flat_graphic", "illustration", "photo", "grayscale", "black_and_white", "line_art");
const traceMethod = () => t.literal("auto", "abutting", "overlapping");

/** Optional native V3 overrides for POST /api/vectorize. */
export const VectorizeV3Params = t.model("VectorizeV3Params", {
  mode: traceMode().nullable().default(null),
  method: traceMethod().nullable().default(null),
  seam_strategy: t.literal("none", "clipped_seam_strokes", "micro_overlap").nullable().default(null),
  palette: t.literal("auto", "limited", "full_tone").nullable().default(null),
  max_colors: t.int().ge(2).le(256).nullable().default(null),
  color_detail: t.float().ge(0).le(100).nullable().default(null),
  threshold: t.int().ge(0).le(255).nullable().default(null),
  path_fidelity: t.float().ge(0).le(100).nullable().default(null),
  corners: t.float().ge(0).le(100).nullable().default(null),
  noise_min_area: t.int().ge(0).le(NATIVE_INT_MAX).nullable().default(null),
  detect_gradients: t.bool().nullable().default(null),
  detect_shapes: t.bool().nullable().default(null),
  snap_curves_to_lines: t.bool().nullable().default(null),
  create_fills: t.bool().nullable().default(null),
  create_strokes: t.bool().nullable().default(null),
  max_stroke_width: t.float().ge(0).finite().nullable().default(null),
  preserve_alpha: t.bool().nullable().default(null),
  ignore_background: t.bool().nullable().default(null),
  auto_grouping: t.bool().nullable().default(null),
  analytic_polish: t.bool().nullable().default(null),
  refine_face_colors: t.bool().nullable().default(null),
  max_working_dim: t.int().ge(-(2 ** 31)).le(NATIVE_INT_MAX).nullable().default(null),
  max_threads: t.int().ge(0).le(NATIVE_INT_MAX).nullable().default(null),
  compute_quality: t.bool().nullable().default(null),
  max_anchors: t.int().ge(1).le(NATIVE_INT_MAX).nullable().default(null),
});
export type VectorizeV3Params = t.Infer<typeof VectorizeV3Params>;

/**
 * Accept both generations of settings while keeping legacy defaults intact. The V3 fields come first, as in
 * Pydantic, which collects the fields of the last base class first. That is the order of the validation errors.
 */
export const VectorizeRequest = t.model("VectorizeRequest", {
  ...VectorizeV3Params.fields, ...VectorizeParams.fields,
}).after((values) => {
  if (values.create_fills === false && values.create_strokes !== true) {
    throw new ValueError("At least one of create_fills or create_strokes must be enabled");
  }
  return values;
});
export type VectorizeRequest = t.Infer<typeof VectorizeRequest>;

/** V3 trace statistics and notices about legacy options. `quality` is never set here: this build cannot compute it. */
export const VectorizeMetadata = t.model("VectorizeMetadata", {
  resolved_mode: traceMode(),
  resolved_method: traceMethod(),
  num_regions: t.int(),
  elapsed_ms: t.float(),
  num_gradients: t.int().nullable().default(null),
  num_anchors: t.int().nullable().default(null),
  quality: t.dict(t.union<[boolean, number]>(t.bool(), t.float())).nullable().default(null),
  warnings: t.list(t.str()).default(() => []),
});
export type VectorizeMetadata = t.Infer<typeof VectorizeMetadata>;

/** Response model for vectorization result. */
export const VectorizeResponse = t.model("VectorizeResponse", {
  status: t.str().default("ok"),
  message: t.str().default(""),
  svg_url: t.str(),
  width: t.int(),
  height: t.int(),
  num_shapes: t.int(),
  num_colors: t.int(),
  palette: t.list(t.str()).default(() => []),
  metadata: VectorizeMetadata.nullable().default(null),
});

/** Response model returning default vectorization parameters. */
export const VectorizeDefaultsResponse = t.model("VectorizeDefaultsResponse", {
  defaults: VectorizeParams.default(() => VectorizeParams.create({})),
});
