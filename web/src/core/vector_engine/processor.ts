// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (VectorProcessor: __init__,
// _init_runtime_defaults, from_img_processor, analyze_svg, _with_near_fill_match_queries,
// _match_lut_index_for_rgb, _match_colors; _normalise_cached_stack_for_vector_recipe) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Fields keep Python's names, so that the same object is also a `LegacyProcessor` of the legacy parser
// (legacy_parse.ts reads sampling_precision, gradient_color_bands, _parse_* and parse_warnings and writes
// parse_warnings and _last_image_vectorizer_bounds). The mesh (block B) reads the fields marked "mesh". Tell the
// mesh owner before changing one of them.
//
// `_build_small_shape_match_overrides` has no caller upstream and is not ported.

import { ColorSystem } from "../../config/color_system.ts";
import { PrinterConfig } from "../../config/printer_config.ts";
import { getLogger } from "../../api/structured_logging.ts";
import { AttributeError, ImportError, ValueError } from "../../engine/errors.ts";
import { LUTManager } from "../../utils/lut_manager.ts";
import { buildPalettePreviewColors } from "../pipeline/preview_color_utils.ts";
import * as svgCore from "../../wasm/svg_core.ts";
import { CoreDependencyError } from "../errors.ts";
import { filterBackingHoles } from "../vector_structure.ts";
import {
  type HoleCompensationKernel, compensateSvgRegions, compensateSvgRegionsInDomain,
} from "../svg_hole_compensation.ts";
import type { KDTreeResult } from "../../lib/kdtree.ts";
import type { OpenCV } from "../../wasm/opencv.ts";
import type { Geometry, Polygon } from "../../wasm/geos.ts";
import {
  type NativeSvgModule, NativeSvgGeometry, analyzeNativeSvg, nativeBuildIdentity, nativeRuntimeIdentity,
} from "../native_svg_adapter.ts";
import { type LutColors, rgbToLab } from "../pipeline/processing_ops/lut_color_matcher.ts";
import type { MaterialMatrix } from "../recipe_order.ts";
import type { SvgCoordinateDomain } from "../svg_coordinate_domain.ts";
import {
  type ClippedRecord, type ColorConf, type MatchedShape, type PreviewColors, type Rgb, type ShapeRecord, type VectorBox,
  VectorAnalysis,
} from "./analysis.ts";
import {
  type ParseClipCacheEntry, copyParseClipCacheEntry, getParseClipCacheEntry, parseClipCacheKey,
  storeParseClipCacheEntry,
} from "./legacy_cache.ts";
import { splitDisconnectedShapes } from "./legacy_geometry.ts";
import { clipOcclusion, postprocessClippedShapes } from "./legacy_occlusion.ts";
import { type LegacyProcessor, parseSvg } from "./legacy_parse.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";
import { loadParseClipCacheArtifact } from "./parse_clip_cache.ts";
import {
  normaliseVectorReplacementInput, projectDynamicReplacementTargets, rematchStaticVectorReplacementRecords,
  replacementSourceColorsToSolve,
} from "./replacements.ts";
import { ColorReplacementManager } from "../color_replacement.ts";

/**
 * The colour matcher that analyze_svg and _match_colors use: the slice of LuminaImageProcessor (LUT) or of
 * MaterialVectorMatcher (material archive, core/vector_matchers.ts) that they read.
 */
export interface VectorColorMatcher {
  lut_rgb: LutColors;
  /** Only a LUT has it (the hue-aware matcher reads it). */
  lut_lab?: Float64Array;
  ref_stacks: MaterialMatrix;
  kdtree: { query(x: ArrayLike<number>, k?: number): KDTreeResult } | null;
  lut_path?: string;
  /** `LuminaImageProcessor._rgb_to_lab`: OpenCV's 8-bit Lab of (N, 3) uint8 RGB, as float64. */
  _rgb_to_lab(rgb: Uint8Array): Float64Array;
  /** Only with hue_weight > 0. */
  hue_matcher?: VectorHueMatcher | null;
  /** Only a material archive (MaterialVectorMatcher, core/vector_matchers.ts) has these. */
  color_conf?: Record<string, unknown>;
  slot_names?: string[];
  preview_colors?: Record<number, number[]>;
  layer_count?: number;
  dynamic_layer_count_enabled?: boolean;
  dynamic_layer_info?: Record<string, unknown> | null;
  material_solver_info?: Record<string, unknown> | null;
  exact_lut_index_for_rgb?(rgb: unknown): number | null;
  dynamic_metadata_for_fill?(rgb: unknown): Record<string, unknown> | null;
  solve_for_fills?(rgbs: Iterable<unknown>): Promise<void>;
  solve_for_clipped_shapes?(clippedShapes: Iterable<unknown> | null, options: { scaleFactor: unknown }): Promise<void>;
}

/** The matcher of a LUT-backed LuminaImageProcessor (web/src/core/image_processing.ts). */
export function lutMatcher(processor: {
  cv: OpenCV; lut_rgb: LutColors; ref_stacks: MaterialMatrix; lut: { lut_lab: Float64Array; kdtree: VectorColorMatcher["kdtree"] };
  lut_path: string | undefined; hue_matcher: VectorHueMatcher | null | undefined;
}): VectorColorMatcher {
  return {
    lut_rgb: processor.lut_rgb,
    lut_lab: processor.lut.lut_lab,
    ref_stacks: processor.ref_stacks,
    kdtree: processor.lut.kdtree,
    lut_path: processor.lut_path,
    hue_matcher: processor.hue_matcher ?? undefined,
    _rgb_to_lab: (rgb) => rgbToLab(processor.cv, rgb),
  };
}

/** A not-yet-ported step. A plain Error on purpose: no Python-style handler may catch it and go on. */
export class VectorNotPortedError extends Error {}

/** The slice of HueAwareColorMatcher (core/color_matching_hue_aware.ts) that _match_lut_index_for_rgb uses. */
export interface VectorHueMatcher {
  matchColorsBatch(inputRgb: Uint8Array): ArrayLike<number>;
}

export interface AnalyzeSvgOptions {
  /** `loadNativeModule(threads)`; null when svg-core is unavailable (then the legacy parser is used). */
  native: NativeSvgModule | null;
  /** OpenCV, for gradients of the legacy parser. */
  cv?: OpenCV | null;
  /** Python's call depth where upstream calls `_parse_svg` (legacy parser's recursion limit). Default 1. */
  callerDepth?: number;
  /**
   * The bytes of the session's parse/clip cache file at `_parse_clip_cache_path`, read by the caller. Absent or
   * null: the file cannot be read, which upstream also treats as no cached entry.
   */
  parseClipCacheArtifact?: Uint8Array | null;
}

/** `VectorConfig.VECTOR_NEAR_FILL_QUERY_DELTA_E` */
const VECTOR_NEAR_FILL_QUERY_DELTA_E = 2.0;
const log = getLogger("core.vector_engine");
/** `getattr(VectorConfig, "MIN_COLOR_HOLE_AREA_MM2", 1.0)`: config.py has no such value. */
const MIN_COLOR_HOLE_AREA_MM2 = 1.0;

/** `_VECTOR_PARSE_CLIP_CACHE`, process-wide like upstream's (one per Worker here). */
const PARSE_CLIP_CACHE = new Map<string, ParseClipCacheEntry>();

/** `_vector_parse_clip_cache_key` for this processor; the vector branch stores it with its cache file. */
export function vectorParseClipCacheKey(
  processor: VectorProcessor, svg: Uint8Array, targetWidthMm: number, native: NativeSvgModule | null,
): string {
  return parseClipCacheKey(svg, {
    targetWidthMm,
    samplingPrecision: processor.sampling_precision,
    expandStrokeToFill: Boolean(processor.expand_stroke_to_fill),
    gradientColorBands: processor.gradient_color_bands,
    nativeBuildIdentity: nativeBuildIdentity(native),
    nativeRuntimeIdentity: nativeRuntimeIdentity(native),
  });
}

/** `_VECTOR_PARSE_CLIP_CACHE.get(key)`: a plain lookup, which does not make the entry the newest. */
export function peekParseClipCacheEntry(key: string): ParseClipCacheEntry | null {
  return PARSE_CLIP_CACHE.get(key) ?? null;
}

/** For tests: empties the in-memory parse/clip cache. */
export function clearParseClipCache(): void {
  PARSE_CLIP_CACHE.clear();
}

const toNumber = (value: number | bigint): number => (typeof value === "bigint" ? Number(value) : value);
const rgbKey = (rgb: readonly number[]): string => `${rgb[0]},${rgb[1]},${rgb[2]}`;

/** `(int(c[0]), int(c[1]), int(c[2]))`, or null where Python raises TypeError, IndexError or ValueError. */
function intRgb(color: unknown): Rgb | null {
  if (color === null || color === undefined || typeof color !== "object" || !("length" in color)) return null;
  const values = color as ArrayLike<unknown>;
  if (values.length < 3) return null;
  const result: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const value = values[i];
    if (typeof value === "bigint") result.push(Number(value));
    else if (typeof value === "number" && Number.isFinite(value)) result.push(Math.trunc(value));
    else return null;
  }
  return result as Rgb;
}


/** `_normalise_cached_stack_for_vector_recipe` */
export function normaliseCachedStackForVectorRecipe(
  stack: ArrayLike<number | bigint>, targetLayers: number, numChannels: number,
): number[] {
  if (targetLayers <= 0 || numChannels <= 0) return [];
  // np.asarray(stack, dtype=np.int32): integers wrap to 32 bits.
  const flat = Array.from(stack, (value) => (typeof value === "bigint" ? Number(BigInt.asIntN(32, value)) : value | 0));
  const head = flat.slice(0, targetLayers);
  const clamped = head.filter((value) => value >= 0).map((value) => Math.min(value, numChannels - 1));
  const filler = clamped.length ? clamped[clamped.length - 1]! : 0;
  const fillAirPadding = new Set(clamped).size === 1;
  const recipe = head.map((value) => (value < 0 ? (fillAirPadding ? filler : value) : Math.min(value, numChannels - 1)));
  while (recipe.length < targetLayers) recipe.push(filler);
  return recipe;
}

/** `math.isclose` */
const isClose = (a: number, b: number, relTol: number, absTol: number): boolean =>
  a === b || Math.abs(a - b) <= Math.max(relTol * Math.max(Math.abs(a), Math.abs(b)), absTol);

/** Python's ordering of int tuples. */
function compareTuples(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
}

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
  /** mesh: the outline width in holes. null: the same as outline_width_mm. */
  inner_outline_width_mm: number | null = null;
  /** mesh: "lut" or "material_archive". */
  material_source: string;
  /** mesh: "up" prints a single-sided model with its face up. */
  face_orientation: string | null = null;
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
   * LUT file. In the Web, the caller loads the LUT and passes its matcher (`lutMatcher`): use `fromImgProcessor`.
   */
  private constructor(colorMode: string, imgProcessor: VectorColorMatcher) {
    this.color_mode = colorMode;
    this.img_processor = imgProcessor;
    // Only the matcher of a material archive brings its own colour system.
    this.material_source = (imgProcessor.color_conf ?? null) !== null ? "material_archive" : "lut";
  }

  /** `from_img_processor`: wraps a prepared colour matcher (LUT or material archive). */
  static fromImgProcessor(imgProcessor: VectorColorMatcher, colorMode: string): VectorProcessor {
    return new VectorProcessor(colorMode, imgProcessor);
  }

  /**
   * `analyze_svg(svg_path, target_width_mm, color_replacements)`: parse, clip and colour-match an SVG. `svg` is
   * the file contents. Requires `initGeos()`, and `initLegacySvg()` for documents that svg-core does not support.
   */
  async analyzeSvg(
    svg: Uint8Array, targetWidthMm: number, colorReplacements: unknown = null, options: AnalyzeSvgOptions,
  ): Promise<VectorAnalysis> {
    const stageTimings: Record<string, unknown> = {};
    let svgCoordinateDomain: SvgCoordinateDomain | null = null;
    const expandStrokeToFill = Boolean(this.expand_stroke_to_fill);
    const { native } = options;

    // === Stage 1+2: parse and occlusion clip, with the cache ===
    // The key cannot fail here: upstream only fails when the file cannot be read.
    const cacheKey = vectorParseClipCacheKey(this, svg, targetWidthMm, native);
    let cachedEntry = getParseClipCacheEntry(PARSE_CLIP_CACHE, cacheKey);
    if (cachedEntry === null && this._parse_clip_cache_path) {
      cachedEntry = loadParseClipCacheArtifact(options.parseClipCacheArtifact, cacheKey, native);
      if (cachedEntry !== null) storeParseClipCacheEntry(PARSE_CLIP_CACHE, cacheKey, cachedEntry);
    }

    let shapeData: ShapeRecord[];
    let clippedShapes: ClippedRecord[];
    let silhouette: Geometry | null;
    let imageVectorizerBounds: Polygon | null;
    let scaleFactor: number;
    let bbox: VectorBox;
    const now = () => performance.now() / 1000;

    if (cachedEntry !== null) {
      const working = copyParseClipCacheEntry(cachedEntry);
      shapeData = working.shape_data as ShapeRecord[];
      clippedShapes = working.clipped_shapes as ClippedRecord[];
      silhouette = cachedEntry.silhouette;
      imageVectorizerBounds = cachedEntry.image_vectorizer_bounds as Polygon | null;
      scaleFactor = cachedEntry.scale_factor;
      bbox = cachedEntry.bbox as unknown as VectorBox;
      svgCoordinateDomain = working.svg_coordinate_domain;
      this.parse_warnings = [...(working.parse_warnings ?? [])];
      Object.assign(stageTimings, working.geometry_stage_timings ?? {});
      for (const key of [
        "parse_s", "occlusion_s", "contour_normalize_s", "native_svg_s", "native_result_conversion_s",
        "native_recorder_s", "native_kernel_s", "native_bounds_s", "native_replay_s", "native_topology_s",
        "native_normalize_raw_s", "native_composite_s", "native_normalize_visible_s", "native_export_s",
        "native_binding_conversion_s", "native_adapter_s",
      ]) stageTimings[key] = 0.0;
      stageTimings.native_cache_hit = stageTimings.geometry_backend === "native";
      if (!("geometry_backend" in stageTimings)) stageTimings.geometry_backend = "legacy";
      if (!("native_fallback_reason" in stageTimings)) stageTimings.native_fallback_reason = "";
    } else {
      const nativeStarted = now();
      const outcome = analyzeNativeSvg(svg, targetWidthMm, this.sampling_precision, { native, expandStrokeToFill });
      const nativeSeconds = now() - nativeStarted;
      if (outcome instanceof NativeSvgGeometry) {
        shapeData = outcome.shapeData as unknown as ShapeRecord[];
        clippedShapes = outcome.clippedShapes as unknown as ClippedRecord[];
        silhouette = outcome.silhouette;
        imageVectorizerBounds = outcome.imageVectorizerBounds;
        scaleFactor = outcome.scaleFactor;
        bbox = outcome.bbox as unknown as VectorBox;
        svgCoordinateDomain = outcome.svgCoordinateDomain;
        this.parse_warnings = [];
        Object.assign(stageTimings, outcome.stageTimings);
        stageTimings.native_svg_s = nativeSeconds;
        stageTimings.parse_s = stageTimings.native_recorder_s ?? 0.0;
        stageTimings.occlusion_s = stageTimings.native_kernel_s ?? 0.0;
        stageTimings.contour_normalize_s = 0.0;
        stageTimings.native_cache_hit = false;
      } else {
        Object.assign(stageTimings, {
          geometry_backend: "legacy",
          native_svg_s: nativeSeconds,
          native_result_conversion_s: 0.0,
          native_fallback_reason: outcome.reasonCode,
          native_version: outcome.nativeVersion,
          native_cache_hit: false,
        });
        let started = now();
        const hadPolicy = "_parse_expand_stroke_to_fill" in this;
        const previousPolicy = this._parse_expand_stroke_to_fill;
        this._parse_expand_stroke_to_fill = expandStrokeToFill;
        let parsed;
        try {
          parsed = parseSvg(this as LegacyProcessor, svg, targetWidthMm, {
            cv: options.cv ?? null, callerDepth: options.callerDepth ?? 1,
          });
          imageVectorizerBounds = this._last_image_vectorizer_bounds ?? null;
        } finally {
          if (hadPolicy) this._parse_expand_stroke_to_fill = previousPolicy;
          else delete this._parse_expand_stroke_to_fill;
        }
        shapeData = parsed[0] as unknown as ShapeRecord[];
        scaleFactor = parsed[1];
        bbox = parsed[2];
        if (!shapeData.length) throw new ValueError("No valid filled shapes found in SVG.");
        stageTimings.parse_s = now() - started;

        started = now();
        const occlusion = clipOcclusion(shapeData, true);
        silhouette = occlusion.silhouette;
        const normalizeStarted = now();
        const postClip = postprocessClippedShapes(occlusion.clipped);
        stageTimings.contour_normalize_s = now() - normalizeStarted;
        const split = splitDisconnectedShapes(postClip.map((item) => ({ poly: item.geometry, color: item.color })));
        clippedShapes = split.map((item, index) => ({
          geometry: item.poly as Geometry, color: item.color as Rgb, draw_order: index,
        }));
        stageTimings.occlusion_s = now() - started;
      }

      storeParseClipCacheEntry(PARSE_CLIP_CACHE, cacheKey, copyParseClipCacheEntry({
        shape_data: shapeData,
        clipped_shapes: clippedShapes,
        silhouette,
        image_vectorizer_bounds: imageVectorizerBounds,
        scale_factor: scaleFactor,
        bbox,
        svg_coordinate_domain: svgCoordinateDomain,
        parse_warnings: [...(this.parse_warnings ?? [])],
        geometry_stage_timings: { ...stageTimings },
      }));
    }

    // The native compositor starts on a transparent canvas: regions that still have alpha get the white of the
    // source canvas behind them. The cache above keeps the original colours.
    clippedShapes = clippedShapes.map((region) => {
      const rgba = region.rgba_f64 as readonly number[] | undefined;
      if (!rgba || !(rgba[3]! > 0 && rgba[3]! < 1)) return region;
      const alpha = rgba[3]!;
      const color = rgba.slice(0, 3).map((channel) => Math.trunc(255 * (channel * alpha + 1 - alpha) + 0.5));
      return { ...region, color: color as unknown as Rgb };
    });

    // Hole compensation is applied after the cache (which keeps the source geometry), before colour matching.
    if (this.svg_hole_compensation_enabled) {
      const kernel = native === null ? null : (svgCore as unknown as HoleCompensationKernel);
      const limits = { maxHoleAreaMm2: this.svg_hole_max_area_mm2, maxHoleWidthMm: this.svg_hole_max_width_mm };
      let compensated;
      try {
        compensated = svgCoordinateDomain !== null
          ? compensateSvgRegionsInDomain(clippedShapes, {
            native: kernel, silhouette: silhouette as Geometry, domain: svgCoordinateDomain, ...limits,
          })
          : compensateSvgRegions(clippedShapes, {
            native: kernel, silhouette: silhouette as Geometry, scaleFactor, ...limits,
          });
      } catch (error) {
        if (error instanceof ImportError) throw new CoreDependencyError(error.message);
        throw error;
      }
      clippedShapes = compensated.regions as ClippedRecord[];
      silhouette = compensated.silhouette;
      stageTimings.svg_hole_compensation_s = compensated.elapsedSeconds;
      stageTimings.svg_holes_filled = compensated.filledHoles;
      stageTimings.svg_hole_added_area_mm2 = compensated.addedAreaMm2;
    }

    // === Stage 3: colour system ===
    const matcher = this.img_processor;
    let colorConf: ColorConf;
    let slotNames: string[];
    let previewColors: PreviewColors;
    let numChannels: number;
    let numLayers: number;
    if (matcher.color_conf !== undefined && matcher.color_conf !== null) {
      // A material archive: the matcher's colour system, and its recipe length instead of the printer default.
      colorConf = { ...matcher.color_conf } as ColorConf;
      previewColors = new Map(Object.entries(matcher.preview_colors ?? colorConf.preview ?? {})
        .map(([key, value]) => [Number(key), value]));
      slotNames = [...(matcher.slot_names ?? colorConf.slots ?? [])];
      numChannels = slotNames.length;
      numLayers = Math.trunc(matcher.layer_count ?? PrinterConfig.COLOR_LAYERS);
    } else {
      const lutRows = matcher.lut_rgb.shape[0] ?? 0;
      if (lutRows === 1296) {
        colorConf = ColorSystem.SIX_COLOR as unknown as ColorConf;
        this.color_mode = "6-Color";
      } else {
        colorConf = ColorSystem.get(this.color_mode) as unknown as ColorConf;
      }
      slotNames = colorConf.slots as string[];
      previewColors = new Map(
        Object.entries(colorConf.preview as Record<number, number[]>).map(([key, value]) => [Number(key), value]));
      numChannels = slotNames.length;
      numLayers = (colorConf.layer_count as number | undefined) ?? PrinterConfig.COLOR_LAYERS;
    }
    // A LUT with palette metadata replaces the slots and preview colours of the colour system (as S01 does).
    const lutPath = matcher.lut_path ?? "";
    if ([".json", ".msgpack", ".npz"].some((suffix) => lutPath.endsWith(suffix))) {
      try {
        const { metadata } = await LUTManager.loadLutWithMetadata(lutPath);
        const palette = metadata.palette as readonly unknown[] | null | undefined;
        if (palette && palette.length) {
          const [paletteSlots, palettePreview] = buildPalettePreviewColors(
            palette as Parameters<typeof buildPalettePreviewColors>[0], colorConf);
          slotNames = paletteSlots;
          previewColors = new Map(palettePreview);
          numChannels = slotNames.length;
          colorConf = { ...colorConf, slots: slotNames, preview: previewColors as unknown as Record<number, number[]> };
        }
      } catch (error) {
        // Upstream catches every Exception here and only logs a warning. A step that is not ported is not hidden.
        if (error instanceof VectorNotPortedError || (error instanceof Error && /NotPorted/.test(error.constructor.name))) {
          throw error;
        }
        log.warning("Failed to extract vector LUT palette", {
          event: "vector_lut_palette_extract_failed",
          error_type: error instanceof Error ? error.name : typeof error,
          error_message: error instanceof Error ? error.message : String(error),
          path: lutPath,
        });
      }
    }

    // A material-archive matcher solves every fill before _match_colors queries its KDTree (opt-in hooks).
    stageTimings.fill_dedup_s = 0.0;
    stageTimings.material_solve_s = 0.0;
    const matchStarted = now();
    const replacementSources = replacementSourceColorsToSolve(colorReplacements, this);
    if (replacementSources.length) await matcher.solve_for_fills!(replacementSources);
    const rematched = rematchStaticVectorReplacementRecords(colorReplacements, this);
    const { byMatched, bySource, legacy } = normaliseVectorReplacementInput(rematched);
    const dynamicReplacementProjection = Boolean((byMatched.size || bySource.size)
      && matcher.solve_for_clipped_shapes !== undefined && matcher.dynamic_layer_count_enabled);
    let matchedShapes: MatchedShape[];
    if (dynamicReplacementProjection && clippedShapes.length) {
      // A replacement names a palette match: establish it from the original geometry, project every matching
      // shape to its target, then solve the final table (which owns the metadata and the KDTree).
      let solveStarted = now();
      await matcher.solve_for_clipped_shapes!(clippedShapes, { scaleFactor });
      stageTimings.material_solve_s = (stageTimings.material_solve_s as number) + (now() - solveStarted);
      const preflightInput = this.withNearFillMatchQueries(clippedShapes);
      const preflightMatched = this.matchColors(preflightInput, null, numChannels, numLayers);
      const [matchInputShapes, projectedCount] = projectDynamicReplacementTargets(
        preflightInput, preflightMatched, byMatched, bySource);
      if (projectedCount) {
        solveStarted = now();
        await matcher.solve_for_clipped_shapes!(matchInputShapes, { scaleFactor });
        stageTimings.material_solve_s = (stageTimings.material_solve_s as number) + (now() - solveStarted);
        // The final match_color already is the exact target: no palette remap after the final lookup.
        matchedShapes = this.matchColors(matchInputShapes, null, numChannels, numLayers);
      } else {
        matchedShapes = preflightMatched;
      }
    } else {
    let replacementManager: ColorReplacementManager | null = null;
    if (legacy.size) {
      try {
        replacementManager = ColorReplacementManager.fromDict(legacy);
      } catch (error) {
        if (!isVectorHandledError(error)) throw error;
        log.warning("Failed to load vector color replacements", {
          event: "vector_color_replacements_load_failed",
          error_type: error.name,
          error_message: error.message,
          replacement_count: Array.isArray(rematched) ? rematched.length
            : rematched instanceof Map ? rematched.size : Object.keys(rematched ?? {}).length,
        });
      }
    }
    if (matcher.solve_for_clipped_shapes !== undefined && clippedShapes.length) {
      const solveStarted = now();
      await matcher.solve_for_clipped_shapes(clippedShapes, { scaleFactor });
      stageTimings.material_solve_s = (stageTimings.material_solve_s as number) + (now() - solveStarted);
    } else if (matcher.solve_for_fills !== undefined && clippedShapes.length) {
      const dedupStarted = now();
      const uniqueFills = new Map<string, Rgb>();
      for (const item of clippedShapes) {
        const rgb = intRgb(item.color);
        if (rgb !== null) uniqueFills.set(rgbKey(rgb), rgb);
      }
      stageTimings.fill_dedup_s = (stageTimings.fill_dedup_s as number) + (now() - dedupStarted);
      if (uniqueFills.size) {
        const solveStarted = now();
        await matcher.solve_for_fills([...uniqueFills.values()].sort(compareTuples));
        stageTimings.material_solve_s = (stageTimings.material_solve_s as number) + (now() - solveStarted);
      }
    }
    const matchInput = this.withNearFillMatchQueries(clippedShapes);
    matchedShapes = this.matchColors(matchInput, replacementManager, numChannels, numLayers);
    }

    if (stageTimings.geometry_backend !== "native" && !this.svg_hole_compensation_enabled) {
      clippedShapes.forEach((item, index) => {
        // VectorProcessor._filter_backing_holes -> vector_structure._filter_backing_holes (legacysvg).
        const filtered = filterBackingHoles(item.geometry, MIN_COLOR_HOLE_AREA_MM2) as Geometry;
        item.geometry = filtered;
        if (index < matchedShapes.length) matchedShapes[index]!.geometry = filtered;
      });
    }
    stageTimings.color_match_s = Math.max(
      0.0, now() - matchStarted - (stageTimings.fill_dedup_s as number) - (stageTimings.material_solve_s as number));

    return new VectorAnalysis({
      shape_data: shapeData,
      clipped_shapes: clippedShapes,
      matched_shapes: matchedShapes,
      silhouette,
      scale_factor: scaleFactor,
      bbox,
      color_conf: colorConf,
      slot_names: slotNames,
      num_channels: numChannels,
      num_layers: numLayers,
      preview_colors: previewColors,
      stage_timings: stageTimings,
      image_vectorizer_bounds: imageVectorizerBounds,
      svg_coordinate_domain: svgCoordinateDomain,
      material_dynamic_layer_info: matcher.dynamic_layer_info ?? null,
      material_solver_info: matcher.material_solver_info ?? null,
    });
  }

  /** `_with_near_fill_match_queries`: near-identical fills share one query colour (shallow copies). */
  withNearFillMatchQueries(clippedShapes: ClippedRecord[]): ClippedRecord[] {
    if (this.img_processor.solve_for_fills !== undefined) return clippedShapes;
    const threshold = VECTOR_NEAR_FILL_QUERY_DELTA_E;
    if (!clippedShapes.length || threshold <= 0.0) return clippedShapes;

    const stats = new Map<string, { rgb: Rgb; area: number; first_index: number }>();
    clippedShapes.forEach((item, index) => {
      if (item.match_color !== undefined && item.match_color !== null) return;
      const rgb = intRgb(item.color);
      if (rgb === null) return;
      const geometry = item.geometry;
      const area = geometry !== null && geometry !== undefined ? Math.max(0.0, geometry.area) : 0.0;
      let entry = stats.get(rgbKey(rgb));
      if (!entry) stats.set(rgbKey(rgb), (entry = { rgb, area: 0.0, first_index: index }));
      entry.area += area;
    });
    if (stats.size < 2) return clippedShapes;

    const colors = [...stats.values()];
    let lab: Float64Array;
    try {
      lab = this.img_processor._rgb_to_lab(Uint8Array.from(colors.flatMap((entry) => entry.rgb)));
    } catch (error) {
      if (error instanceof Error && !(error instanceof VectorNotPortedError)) return clippedShapes;
      throw error;
    }
    const labOf = new Map(colors.map((entry, index) => [rgbKey(entry.rgb), lab.subarray(3 * index, 3 * index + 3)]));
    const ordered = colors.slice().sort((a, b) =>
      -a.area - -b.area || a.first_index - b.first_index || compareTuples(a.rgb, b.rgb));

    const representatives: Rgb[] = [];
    const members: Rgb[][] = [];
    const groupsByBucket = new Map<string, number[]>();
    const bucketOf = (value: Float64Array): number[] | null =>
      value.every(Number.isFinite) ? Array.from(value, (v) => Math.floor(v / threshold)) : null;
    // np.linalg.norm of a 3-vector: sqrt of the sum of squares, in order.
    const distance = (a: Float64Array, b: Float64Array) => {
      const [x, y, z] = [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
      return Math.sqrt(x * x + y * y + z * z);
    };

    for (const entry of ordered) {
      const ownLab = labOf.get(rgbKey(entry.rgb))!;
      const bucket = bucketOf(ownLab);
      let candidates: number[];
      if (bucket === null) {
        candidates = representatives.map((_, index) => index);
      } else {
        const nearby = new Set<number>();
        for (let r = -2; r <= 2; r += 1) for (let g = -2; g <= 2; g += 1) for (let b = -2; b <= 2; b += 1) {
          for (const index of groupsByBucket.get(`${bucket[0]! + r},${bucket[1]! + g},${bucket[2]! + b}`) ?? []) {
            nearby.add(index);
          }
        }
        candidates = [...nearby].sort((a, b) => a - b);
      }
      let chosen = false;
      for (const index of candidates) {
        if (members[index]!.every((member) => distance(ownLab, labOf.get(rgbKey(member))!) <= threshold)) {
          members[index]!.push(entry.rgb);
          chosen = true;
          break;
        }
      }
      if (!chosen) {
        representatives.push(entry.rgb);
        members.push([entry.rgb]);
        if (bucket !== null) {
          const key = bucket.join();
          const list = groupsByBucket.get(key) ?? [];
          list.push(representatives.length - 1);
          groupsByBucket.set(key, list);
        }
      }
    }

    // Native grid noise must not choose a later fill as the canonical query of a group.
    const representativeOf = new Map<string, Rgb>();
    for (const group of members) {
      const maxArea = Math.max(...group.map((member) => stats.get(rgbKey(member))!.area));
      const dominant = group.filter((member) => isClose(stats.get(rgbKey(member))!.area, maxArea, 1e-9, 1e-12));
      const canonical = dominant.reduce((best, member) => {
        const a = stats.get(rgbKey(member))!.first_index;
        const b = stats.get(rgbKey(best))!.first_index;
        return a < b || (a === b && compareTuples(member, best) < 0) ? member : best;
      });
      for (const member of group) representativeOf.set(rgbKey(member), canonical);
    }
    if ([...representativeOf].every(([key, rgb]) => rgbKey(rgb) === key)) return clippedShapes;

    let changed = false;
    const updated = clippedShapes.map((item) => {
      const rgb = intRgb(item.color);
      if (rgb === null) return item;
      const representative = representativeOf.get(rgbKey(rgb)) ?? rgb;
      if (rgbKey(representative) !== rgbKey(rgb) && (item.match_color === undefined || item.match_color === null)) {
        changed = true;
        return { ...item, match_color: representative };
      }
      return item;
    });
    return changed ? updated : clippedShapes;
  }

  /** `_match_lut_index_for_rgb`: the LUT index and the Lab distance of one RGB query. */
  matchLutIndexForRgb(queryRgb: Rgb): [index: number, labDistance: number] {
    const matcher = this.img_processor;
    if (matcher.exact_lut_index_for_rgb !== undefined) {
      const exactIndex = matcher.exact_lut_index_for_rgb(queryRgb);
      if (exactIndex !== null) return [Math.trunc(exactIndex), 0.0];
    }
    const queryLab = matcher._rgb_to_lab(Uint8Array.from(queryRgb));
    const hueMatcher = matcher.hue_matcher;
    if (hueMatcher !== undefined && hueMatcher !== null) {
      const lutIdx = Math.trunc(Number(hueMatcher.matchColorsBatch(Uint8Array.from(queryRgb))[0]));
      const lutLab = matcher.lut_lab;
      if (lutLab === undefined) throw new AttributeError("object has no attribute 'lut_lab'");
      // np.linalg.norm of the 3-vector: sqrt of the sum of squares, summed in order.
      let sum = 0;
      for (let i = 0; i < 3; i += 1) {
        const d = queryLab[i]! - lutLab[3 * lutIdx + i]!;
        sum += d * d;
      }
      return [lutIdx, Math.sqrt(sum)];
    }
    // The original calls self.img_processor.kdtree.query: None has no attribute 'query'.
    if (matcher.kdtree === null) throw new AttributeError("'NoneType' object has no attribute 'query'");
    const { distances, indices } = matcher.kdtree.query(queryLab);
    return [indices[0]!, distances[0]!];
  }

  /** `_match_colors(clipped_shapes, replacement_manager, num_channels, num_layers)`: one LUT recipe per shape. */
  matchColors(
    clippedShapes: ClippedRecord[], replacementManager: ColorReplacementManager | null, numChannels: number,
    numLayers: number | null = null,
  ): MatchedShape[] {
    const layers = numLayers ?? PrinterConfig.COLOR_LAYERS;
    const matcher = this.img_processor;
    const lutRgb = matcher.lut_rgb.data as ArrayLike<number | bigint>;
    const stacks = matcher.ref_stacks;
    const stackWidth = stacks.shape[1] ?? 0;
    const stackOf = (index: number) =>
      (stacks.data as ArrayLike<number | bigint> & { subarray(a: number, b: number): ArrayLike<number | bigint> })
        .subarray(index * stackWidth, (index + 1) * stackWidth);
    const lutColor = (index: number): Rgb =>
      [toNumber(lutRgb[3 * index]!), toNumber(lutRgb[3 * index + 1]!), toNumber(lutRgb[3 * index + 2]!)];

    interface Cached { recipe: number[]; matched_rgb: Rgb; lut_idx: number; height_identity_rgb: Rgb; original_recipe: number[] }
    const cache = new Map<string, Cached>();
    const matched: MatchedShape[] = [];
    for (const item of clippedShapes) {
      const rgb = item.color;
      const queryRgb = intRgb(item.match_color ?? rgb) ?? rgb;
      let cached = cache.get(rgbKey(queryRgb));
      if (cached === undefined) {
        const [identityIndex] = this.matchLutIndexForRgb(queryRgb);
        const heightIdentityRgb = lutColor(identityIndex);
        const originalStack = stackOf(identityIndex);
        const originalRecipe = normaliseCachedStackForVectorRecipe(
          originalStack, Math.min(Math.trunc(layers), originalStack.length), numChannels);
        let lutIdx = identityIndex;
        let matchedRgb = heightIdentityRgb;
        if (replacementManager !== null) {
          const replacement = replacementManager.getReplacement(matchedRgb);
          if (replacement !== null) {
            [lutIdx] = this.matchLutIndexForRgb(replacement);
            matchedRgb = lutColor(lutIdx);
          }
        }
        const stack = stackOf(lutIdx);
        const recipe = normaliseCachedStackForVectorRecipe(stack, Math.min(Math.trunc(layers), stack.length), numChannels);
        cached = {
          recipe, matched_rgb: matchedRgb, lut_idx: lutIdx,
          height_identity_rgb: heightIdentityRgb, original_recipe: originalRecipe,
        };
        cache.set(rgbKey(queryRgb), cached);
      }
      const matchedShape: MatchedShape = {
        ...item,
        geometry: item.geometry,
        recipe: cached.recipe,
        color: rgb,
        match_color: queryRgb,
        matched_rgb: cached.matched_rgb,
        lut_idx: cached.lut_idx,
        height_identity_rgb: cached.height_identity_rgb,
        original_recipe: [...cached.original_recipe],
      };
      if (matcher.dynamic_metadata_for_fill !== undefined) {
        // The effective-depth recipe of a dynamic material fill, next to the padded physical recipe.
        const dynamicRecipe = matcher.dynamic_metadata_for_fill(queryRgb);
        if (dynamicRecipe !== null) matchedShape.material_dynamic_recipe = dynamicRecipe;
      }
      matched.push(matchedShape);
    }
    return matched;
  }
}
