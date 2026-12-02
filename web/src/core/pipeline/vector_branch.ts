// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/vector_branch.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The SVG branches of the coordinator: _run_vector_preview_branch (instead of P02-P06) and _run_vector_branch
// (instead of S02-S12). Loading this module registers them with setVectorBranches().
//
// Not ported yet (they raise): the material-archive matcher (MaterialVectorMatcher), and in the generate branch
// everything for now. Diagnostics that only log (histograms, colour drift) are not ported.

import { getLogger } from "../../api/structured_logging.ts";
import { BedManager } from "../../config/bed_manager.ts";
import { MemoryError } from "../../engine/errors.ts";
import { readFileBytes } from "../../engine/storage.ts";
import { toWkb } from "../../wasm/geos.ts";
import { initGeos } from "../../wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../wasm/opencv.ts";
import { LuminaImageProcessor } from "../image_processing.ts";
import { type NativeSvgModule, loadNativeModule } from "../native_svg_adapter.ts";
import { resolveLayerHeightMm } from "../print_layers.ts";
import type { VectorAnalysis } from "../vector_engine/analysis.ts";
import { initLegacySvg } from "../vector_engine/legacy_entry.ts";
import { parseClipCacheProvenance, serializeParseClipCache } from "../vector_engine/parse_clip_cache.ts";
import {
  VectorNotPortedError, VectorProcessor, lutMatcher, peekParseClipCacheEntry, vectorParseClipCacheKey,
} from "../vector_engine/processor.ts";
import { buildPreviewCache } from "../vector_engine/preview_cache.ts";
import { resolveStructurePlan } from "../vector_structure.ts";
import { type PipelineContext, type PipelineEnvironment, NotPortedError, setVectorBranches } from "./coordinator.ts";
import { run as runP06 } from "./p06_bed_rendering.ts";
import { extractColorPalette } from "./pipeline_utils.ts";
import { toImage } from "./pipeline_context.ts";
import type { NpyArray } from "../../lib/npy.ts";
import type { ImageArray } from "../../lib/types.ts";

const log = getLogger("core.pipeline.vector_branch");

/** Python truthiness of a context value. */
const truthy = (value: unknown): boolean =>
  !(value === null || value === undefined || value === false || value === 0 || value === ""
    || (Array.isArray(value) && value.length === 0)
    || (value instanceof Map && value.size === 0)
    || (typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Map)
      && !ArrayBuffer.isView(value) && Object.keys(value).length === 0));

/** What the branches load once per run: OpenCV, svg-core, GEOS and the legacy parser's XML module. */
interface Engines {
  cv: OpenCV;
  native: NativeSvgModule | null;
}

async function loadEngines(env: PipelineEnvironment): Promise<Engines> {
  const [cv] = await Promise.all([loadOpenCV(), initGeos(), initLegacySvg()]);
  const native = await loadNativeModule(env.context?.threads ?? 1);
  return { cv, native };
}

/** `_resolve_vector_layer_height_mm` */
export const resolveVectorLayerHeightMm = (ctx: PipelineContext): number => resolveLayerHeightMm(ctx);

/** `_configure_svg_hole_compensation` */
function configureSvgHoleCompensation(processor: VectorProcessor, ctx: PipelineContext): void {
  processor.svg_hole_compensation_enabled = Boolean(ctx.svg_hole_compensation_enabled ?? false);
  processor.svg_hole_max_area_mm2 = Number(ctx.svg_hole_max_area_mm2 ?? 0.5);
  processor.svg_hole_max_width_mm = Number(ctx.svg_hole_max_width_mm ?? 0.1);
}

/** `_build_vector_processor(ctx, fallback_color_mode)`: a LUT-backed processor (material archives are not ported). */
export async function buildVectorProcessor(
  cv: OpenCV, ctx: PipelineContext, fallbackColorMode: string,
): Promise<VectorProcessor> {
  const layerHeightMm = resolveVectorLayerHeightMm(ctx);
  const hasHueSettings = "hue_weight" in ctx || "chroma_gate" in ctx;
  const hueWeight = Number(ctx.hue_weight || 0.0) || 0.0;
  const chromaGate = ctx.chroma_gate !== null && ctx.chroma_gate !== undefined ? Number(ctx.chroma_gate) : 15.0;
  if (String(ctx.material_source || "lut") === "material_archive") {
    throw new VectorNotPortedError("the material-archive vector matcher (MaterialVectorMatcher) is not ported yet");
  }
  const imageProcessor = await LuminaImageProcessor.create(cv, {
    lut_path: ctx.actual_lut_path,
    color_mode: fallbackColorMode,
    ...(hasHueSettings ? { hue_weight: Number.isNaN(hueWeight) ? 0.0 : hueWeight, chroma_gate: Number.isNaN(chromaGate) ? 15.0 : chromaGate } : {}),
  });
  const processor = VectorProcessor.fromImgProcessor(lutMatcher(imageProcessor), fallbackColorMode);
  processor.layer_height_mm = layerHeightMm;
  configureSvgHoleCompensation(processor, ctx);
  return processor;
}

/**
 * `_build_vector_parse_cache_artifacts`: the session's parse/clip cache file (source geometry, never compensated
 * geometry) and its provenance.
 */
function buildVectorParseCacheArtifacts(
  svg: Uint8Array, targetWidthMm: number, processor: VectorProcessor, analysis: VectorAnalysis,
  native: NativeSvgModule | null,
): Record<string, unknown> | null {
  const key = vectorParseClipCacheKey(processor, svg, targetWidthMm, native);
  let entry = peekParseClipCacheEntry(key);
  if (entry === null) {
    if (processor.svg_hole_compensation_enabled) return null;
    entry = {
      shape_data: analysis.shape_data,
      clipped_shapes: analysis.clipped_shapes,
      silhouette: analysis.silhouette,
      image_vectorizer_bounds: analysis.image_vectorizer_bounds,
      scale_factor: analysis.scale_factor,
      bbox: analysis.bbox as unknown as number[],
      svg_coordinate_domain: analysis.svg_coordinate_domain,
      parse_warnings: [...(processor.parse_warnings ?? [])],
      geometry_stage_timings: { ...(analysis.stage_timings ?? {}) },
    };
  }
  return {
    vector_parse_clip_cache_blob: serializeParseClipCache(key, entry),
    vector_parse_clip_cache_provenance: parseClipCacheProvenance(key),
  };
}

/** The errors that upstream's coordinator handles (`COORDINATOR_HANDLED_ERRORS`), for the optional parse cache. */
const isCoordinatorHandledError = (error: unknown): boolean =>
  error instanceof Error && !(error instanceof VectorNotPortedError) && error.name !== "Error";

/** `_run_vector_preview_branch(ctx)`: SVG preview cache for vector mode. */
export async function runVectorPreviewBranch(ctx: PipelineContext, env: PipelineEnvironment = {}): Promise<PipelineContext> {
  const imagePath = ctx.image_path as string;
  const colorMode = ctx.color_mode as string;
  const targetWidthMm = ctx.target_width_mm as number;
  const isDark = ctx.is_dark ?? true;
  const quantizeColors = ctx.quantize_colors ?? 64;
  const backingColorId = ctx.backing_color_id ?? 0;
  const lutMetadata = ctx.lut_metadata ?? null;
  const previewTiming: Record<string, unknown> = {};
  const started = performance.now();
  let replacements = ctx.replacement_regions;
  if (!truthy(replacements)) replacements = ctx.color_replacements ?? null;

  try {
    const { cv, native } = await loadEngines(env);
    let t0 = performance.now();
    const processor = await buildVectorProcessor(cv, ctx, colorMode);
    previewTiming.processor_init_s = (performance.now() - t0) / 1000;
    t0 = performance.now();
    const svg = await readFileBytes(imagePath);
    const analysis = await processor.analyzeSvg(svg, targetWidthMm, replacements, { native, cv });
    previewTiming.analyze_svg_s = (performance.now() - t0) / 1000;

    t0 = performance.now();
    const structure = resolveStructurePlan(analysis);
    analysis.structure_plan = structure;
    const built = buildPreviewCache(cv, analysis, 10.0);
    // Images are ImageArrays in the pipeline context, as P03 makes them; one object per source array, so that
    // aliases stay aliases. The material matrices stay NumPy-like.
    const images = new Map<object, ImageArray<any>>();
    const image = (value: NpyArray): ImageArray<any> => {
      if (!images.has(value)) images.set(value, toImage(value));
      return images.get(value)!;
    };
    const raster = {
      ...built,
      matched_rgb: image(built.matched_rgb),
      original_matched_rgb: image(built.original_matched_rgb),
      height_identity_rgb: image(built.height_identity_rgb),
      quantized_image: image(built.quantized_image),
      mask_solid: image(built.mask_solid),
      backing_mask: image(built.backing_mask),
      preview_rgba: image(built.preview_rgba),
    };
    previewTiming.build_preview_cache_s = (performance.now() - t0) / 1000;

    const dynamicInfo = analysis.material_dynamic_layer_info;
    const solverInfo = analysis.material_solver_info;
    const dynamicActive = dynamicInfo !== null && typeof dynamicInfo === "object" && Boolean(dynamicInfo.enabled);
    const effectiveColorLayers = dynamicActive ? Math.trunc(analysis.num_layers || 0) : ctx.color_layers;
    const cache: Record<string, unknown> = {
      target_w: raster.target_w,
      target_h: raster.target_h,
      target_width_mm: targetWidthMm,
      pixel_scale: raster.pixel_scale,
      mask_solid: raster.mask_solid,
      backing_mask: raster.backing_mask ?? null,
      material_matrix: raster.material_matrix,
      matched_rgb: raster.matched_rgb,
      original_matched_rgb: raster.original_matched_rgb,
      height_identity_rgb: raster.height_identity_rgb,
      original_material_matrix: raster.original_material_matrix,
      preview_rgba: { ...raster.preview_rgba, data: (raster.preview_rgba.data as Uint8Array).slice() },
      color_conf: analysis.color_conf,
      color_mode: colorMode,
      color_layers: truthy(effectiveColorLayers) ? effectiveColorLayers : ctx.color_layers ?? null,
      layer_height_mm: ctx.layer_height_mm ?? null,
      model_enable: Boolean(ctx.model_enable ?? false),
      model_only: Boolean(ctx.model_only ?? false),
      model_threshold: ctx.model_threshold ?? null,
      model_margin: ctx.model_margin ?? null,
      material_source: ctx.material_source ?? "lut",
      modeling_mode: ctx.modeling_mode ?? null,
      quantize_colors: quantizeColors,
      enable_cleanup: Boolean(ctx.enable_cleanup ?? true),
      svg_pixels_per_mm: ctx.svg_pixels_per_mm ?? null,
      svg_hole_compensation_enabled: Boolean(ctx.svg_hole_compensation_enabled ?? false),
      svg_hole_max_area_mm2: ctx.svg_hole_max_area_mm2 ?? 0.5,
      svg_hole_max_width_mm: ctx.svg_hole_max_width_mm ?? 0.1,
      hue_weight: ctx.hue_weight ?? 0.0,
      chroma_gate: ctx.chroma_gate ?? 15.0,
      use_lut_constrained: Boolean(ctx.use_lut_constrained ?? false),
      auto_dynamic_range: Boolean(ctx.auto_dynamic_range ?? false),
      backing_color_id: backingColorId,
      spacer_thick: ctx.spacer_thick ?? 1.6,
      is_dark: isDark,
      bed_label: BedManager.DEFAULT_BED,
      lut_metadata: lutMetadata,
      preview_colors: new Map(analysis.preview_colors),
      slot_names: [...analysis.slot_names],
      debug_data: null,
      quantized_image: raster.quantized_image,
    };
    // The prepared print outline, for posing a keychain ring without parsing the SVG again.
    const body = toWkb(structure.body);
    cache.keychain_vector_body = { dtype: "uint8", shape: [body.length], data: body };
    cache.keychain_vector_mm_per_unit = structure.mmPerUnit;
    if (dynamicActive) {
      cache.material_dynamic_layer_info = structuredClone(dynamicInfo);
      cache.original_material_dynamic_layer_info = structuredClone(dynamicInfo);
    }
    if (solverInfo !== null && typeof solverInfo === "object") {
      cache.material_solver_info = structuredClone(solverInfo);
      if (dynamicActive) cache.original_material_solver_info = structuredClone(solverInfo);
    }
    try {
      const sourceCache = buildVectorParseCacheArtifacts(svg, targetWidthMm, processor, analysis, native);
      if (sourceCache !== null) Object.assign(cache, sourceCache);
    } catch (error) {
      if (!isCoordinatorHandledError(error)) throw error;
      log.debug("Vector parse/clip cache artifact build skipped", {
        event: "vector_parse_clip_cache_artifact_skipped",
        error_type: (error as Error).name,
        error_message: (error as Error).message,
      });
    }
    cache.color_palette = extractColorPalette(cache);

    ctx.matched_rgb = raster.matched_rgb;
    ctx.original_matched_rgb = raster.original_matched_rgb;
    ctx.height_identity_rgb = raster.height_identity_rgb;
    ctx.material_matrix = raster.material_matrix;
    ctx.original_material_matrix = raster.original_material_matrix;
    ctx.mask_solid = raster.mask_solid;
    ctx.backing_mask = raster.backing_mask ?? null;
    ctx.target_w = raster.target_w;
    ctx.target_h = raster.target_h;
    ctx.quantized_image = raster.quantized_image;
    ctx.preview_rgba = raster.preview_rgba;
    ctx.cache = cache;
    ctx.color_conf = analysis.color_conf;
    ctx.preview_colors = new Map(analysis.preview_colors);
    ctx.slot_names = [...analysis.slot_names];
    if (dynamicActive && truthy(effectiveColorLayers)) ctx.color_layers = effectiveColorLayers;
    if ("material_dynamic_layer_info" in cache) {
      ctx.material_dynamic_layer_info = cache.material_dynamic_layer_info;
      ctx.original_material_dynamic_layer_info = cache.original_material_dynamic_layer_info;
    }
    if ("material_solver_info" in cache) ctx.material_solver_info = cache.material_solver_info;
    if ("original_material_solver_info" in cache) ctx.original_material_solver_info = cache.original_material_solver_info;

    t0 = performance.now();
    ctx = await runP06(ctx);
    previewTiming.bed_rendering_s = (performance.now() - t0) / 1000;
    previewTiming.vector_preview_total_s = (performance.now() - started) / 1000;
    ctx.vector_timing = { ...previewTiming };
    return ctx;
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    // Upstream records every other exception, including steps that are not implemented.
    const message = error instanceof Error ? error.message : String(error);
    ctx.error = `[VECTOR_PREVIEW] ${message}`;
    log.error(`Vector preview branch failed: ${message}`, { event: "vector_preview_branch_failed" });
    return ctx;
  }
}

/** `_run_vector_branch(ctx)`: not ported yet. */
export function runVectorBranch(): PipelineContext {
  throw new NotPortedError("The vector generate branch is not ported yet");
}

setVectorBranches({ runVectorBranch, runVectorPreviewBranch });
