// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (VectorProcessor: __init__,
// _init_runtime_defaults, from_img_processor) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Fields keep Python's names, so that the same object is also a `LegacyProcessor` of the legacy parser
// (legacy_parse.ts reads sampling_precision, gradient_color_bands, _parse_* and parse_warnings and writes
// parse_warnings and _last_image_vectorizer_bounds). The mesh (block B) reads the fields marked "mesh". Tell the
// mesh owner before changing one of them.

import { PrinterConfig } from "../../config/printer_config.ts";
import type { MaterialMatrix } from "../recipe_order.ts";
import type { LutColors } from "../pipeline/processing_ops/lut_color_matcher.ts";
import type { Polygon } from "../../wasm/geos.ts";
import type { LegacyProcessor } from "./legacy_parse.ts";
import type { VectorAnalysis } from "./analysis.ts";

/**
 * The colour matcher that analyze_svg and _match_colors use: the slice of LuminaImageProcessor (LUT) or of
 * MaterialVectorMatcher (material archive, not ported yet) that they read.
 */
export interface VectorColorMatcher {
  lut_rgb: LutColors;
  lut_lab: Float64Array;
  ref_stacks: MaterialMatrix;
  kdtree: unknown;
  lut_path?: string;
  /** Only a material archive has these. */
  color_conf?: Record<string, unknown>;
  slot_names?: string[];
  preview_colors?: Record<number, number[]>;
  layer_count?: number;
  dynamic_layer_info?: Record<string, unknown> | null;
  material_solver_info?: Record<string, unknown> | null;
}

/** A not-yet-ported step. A plain Error on purpose: no Python-style handler may catch it and go on. */
export class VectorNotPortedError extends Error {}

export class VectorProcessor implements LegacyProcessor {
  color_mode: string;
  img_processor: VectorColorMatcher;

  // _init_runtime_defaults
  /** mm */
  sampling_precision = 0.02;
  last_stage_timings: Record<string, unknown> = {};
  parse_warnings: string[] = [];
  /** mesh */
  enable_fridge_magnet = false;
  /** mesh */
  fridge_magnets: unknown[] = [];
  /** mesh */
  enable_coating = false;
  /** mesh */
  coating_height_mm = 0.08;
  /** mesh */
  coating_material: unknown = null;
  /** mesh */
  enable_outline = false;
  /** mesh */
  outline_width_mm = 0.0;
  expand_stroke_to_fill = false;
  svg_hole_compensation_enabled = false;
  svg_hole_max_area_mm2 = 0.5;
  svg_hole_max_width_mm = 0.1;
  /** mesh */
  layer_height_mm: number = PrinterConfig.LAYER_HEIGHT;

  // Set later by the vector branch or by analyze_svg; absent until then, as with getattr(..., default).
  /** 16 to 32, only for a material archive. */
  gradient_color_bands?: unknown;
  _parse_expand_stroke_to_fill?: boolean;
  _parse_single_subpath_fast_path?: boolean;
  _parse_direct_top_level_paths_fast_path?: boolean;
  _last_image_vectorizer_bounds?: Polygon | null;
  /** The parse/clip cache file of this session (vector branch). */
  _parse_clip_cache_path?: string;
  /** mesh */
  _merge_backing_into_material?: boolean;
  /** mesh: the material slot of the backing. */
  backing_color_id?: number;
  auto_dynamic_range?: boolean;
  /** mesh: written by build_mesh. */
  last_vector_mesh_memory_profile?: Record<string, unknown>;

  /**
   * `VectorProcessor(lut_path, color_mode, hue_weight=…, chroma_gate=…)` builds a LuminaImageProcessor from a
   * LUT file. In the Web, the caller loads the LUT and passes the processor: use `fromImgProcessor`.
   */
  private constructor(colorMode: string, imgProcessor: VectorColorMatcher) {
    this.color_mode = colorMode;
    this.img_processor = imgProcessor;
  }

  /** `from_img_processor`: wraps a prepared colour matcher (LUT or material archive). */
  static fromImgProcessor(imgProcessor: VectorColorMatcher, colorMode: string): VectorProcessor {
    return new VectorProcessor(colorMode, imgProcessor);
  }

  /** `analyze_svg`. */
  analyzeSvg(_svg: Uint8Array, _targetWidthMm: number): Promise<VectorAnalysis> {
    throw new VectorNotPortedError("VectorProcessor.analyze_svg is not ported yet");
  }
}
