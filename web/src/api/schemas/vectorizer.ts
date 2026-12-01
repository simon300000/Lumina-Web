// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/vectorizer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";

/** Parameters for image vectorization. */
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
});

/** Response model returning default vectorization parameters. */
export const VectorizeDefaultsResponse = t.model("VectorizeDefaultsResponse", {
  defaults: VectorizeParams.default(() => VectorizeParams.create({})),
});
