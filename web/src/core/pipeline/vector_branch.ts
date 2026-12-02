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
import {
  AttributeError, ImportError, IndexError, KeyError, MemoryError, ModuleNotFoundError, OSError, PyTypeError,
  RuntimeError, ValueError,
} from "../../engine/errors.ts";
import { fileExists, readFileBytes } from "../../engine/storage.ts";
import { rint } from "../../lib/np_round.ts";
import { encodePng } from "../../lib/pillow_png.ts";
import { Image } from "../../lib/pillow_image.ts";
import { formatGeneral } from "../../lib/py_builtins.ts";
import { basenameWithoutExtension } from "../../lib/python_path.ts";
import { exportSceneWithSlicerMetadata } from "../../utils/slicer_3mf_writer.ts";
import { Stats } from "../../utils/stats.ts";
import { initImageCodec } from "../../wasm/imagecodec.ts";
import { Cv2Error } from "../../wasm/opencv.ts";
import { normalizeNozzleSize } from "../../config/printers.ts";
import { parseHexColor } from "../color_similarity.ts";
import { CachedPreviewAnalysisError } from "../errors.ts";
import { generateModelFilename } from "../naming.ts";
import { previewAnalysisReuseIsRequired } from "../preview_analysis_cache.ts";
import { buildMesh, concatenateMeshesFast } from "../vector_engine/mesh.ts";
import { centerSceneOnPrinterBed } from "./s09_export_3mf.ts";
import { coercePreviewRgba } from "./s08_auxiliary_meshes.ts";
import { rasterizeSvg } from "./processing_ops/svg_rasterizer.ts";
import { toWkb } from "../../wasm/geos.ts";
import { initGeos } from "../../wasm/geos.ts";
import { initEarcut } from "../../wasm/earcut.ts";
import { type OpenCV, loadOpenCV } from "../../wasm/opencv.ts";
import { LuminaImageProcessor } from "../image_processing.ts";
import { type NativeSvgModule, loadNativeModule } from "../native_svg_adapter.ts";
import { resolveCoatingHeightMm, resolveLayerHeightMm } from "../print_layers.ts";
import { VectorAnalysis } from "../vector_engine/analysis.ts";
import { initLegacySvg } from "../vector_engine/legacy_entry.ts";
import { parseClipCacheProvenance, serializeParseClipCache } from "../vector_engine/parse_clip_cache.ts";
import {
  VectorNotPortedError, VectorProcessor, lutMatcher, peekParseClipCacheEntry, vectorParseClipCacheKey,
} from "../vector_engine/processor.ts";
import { buildPreviewCache } from "../vector_engine/preview_cache.ts";
import { resolveStructurePlan } from "../vector_structure.ts";
import { type PipelineContext, type PipelineEnvironment, setVectorBranches } from "./coordinator.ts";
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
  const [cv] = await Promise.all([loadOpenCV(), initGeos(), initEarcut(), initLegacySvg()]);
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

/** `COORDINATOR_HANDLED_ERRORS` of upstream's coordinator (the same list as coordinator.ts). */
const isCoordinatorHandledError = (error: unknown): boolean =>
  [ValueError, PyTypeError, KeyError, IndexError, AttributeError, OSError, RuntimeError, ModuleNotFoundError, Cv2Error]
    .some((type) => error instanceof type);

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

/** `_update_bambu_base_layer_ctx_for_vector`: base-layer modifier values of the vector export. */
export function updateBambuBaseLayerCtxForVector(
  ctx: PipelineContext,
  { colorMode, structureMode, numLayers, thicknessMm, layerHeightMm = null }: {
    colorMode: string; structureMode: string; numLayers: number; thicknessMm: number; layerHeightMm?: number | null;
  },
): void {
  const layerH = resolveLayerHeightMm(layerHeightMm === null ? ctx : { layer_height_mm: layerHeightMm });
  const backingLayerCount = Math.max(1, rint(Number(thicknessMm) / layerH));
  const baseHeightMm = backingLayerCount * layerH;
  let colorHeightMm = Math.max(0, Math.trunc(numLayers)) * layerH;
  if (truthy(ctx.enable_coating)) colorHeightMm += resolveCoatingHeightMm(ctx.coating_height_mm);
  const structureText = String(structureMode ?? "");
  const colorText = String(colorMode ?? "");
  const isDouble = structureText.includes("双面") || structureText.includes("Double");
  const isFiveColor = colorText.includes("5-Color Extended");
  let faceOrientation: string;
  if (isFiveColor) faceOrientation = "up";
  else if (isDouble) faceOrientation = "double";
  else if (truthy(ctx.enable_relief)) faceOrientation = "up";
  else faceOrientation = "down";
  ctx.bambu_base_height_mm = baseHeightMm;
  ctx.bambu_color_height_mm = colorHeightMm;
  ctx.bambu_face_orientation = faceOrientation;
  ctx.enable_base_layer_height_modifier = Boolean(ctx.enable_base_layer_height_modifier ?? true)
    && !truthy(ctx.enable_relief);
}

/** `_resolve_vector_line_width_mm` */
export function resolveVectorLineWidthMm(nozzleSize: unknown): string {
  const normalized = normalizeNozzleSize(nozzleSize) || "0.4";
  let nozzleMm = Number(normalized);
  if (!Number.isFinite(nozzleMm)) nozzleMm = 0.4;
  return (nozzleMm <= 0.25 ? 0.22 : 0.42).toFixed(2);
}

/** `rgb_to_hex`: lowercase #rrggbb, each channel clipped to 0..255. */
const rgbToHex = (rgb: readonly number[]): string =>
  `#${rgb.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.trunc(v))).toString(16).padStart(2, "0")).join("")}`;

/** `_prepare_vector_free_colors`: marked optical regions get their own mesh channel for this export. */
export function prepareVectorFreeColors(analysis: VectorAnalysis, freeColors: unknown): VectorAnalysis {
  const values = freeColors instanceof Set ? [...freeColors] : Array.isArray(freeColors) ? freeColors : null;
  if (!values || values.length === 0) return analysis;
  const marked = new Set(values.map((value) => parseHexColor(String(value)).join()));
  const present = new Map<string, number[]>();
  for (const item of analysis.matched_shapes) {
    if (item.matched_rgb && marked.has(item.matched_rgb.join())) present.set(item.matched_rgb.join(), [...item.matched_rgb]);
  }
  if (!present.size) return analysis;
  const slots = [...analysis.slot_names];
  const colors = new Map(analysis.preview_colors);
  const channels = new Map<string, number>();
  const sorted = [...present.values()].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);
  for (const rgb of sorted) {
    const index = slots.length;
    const name = `Free_${rgbToHex(rgb).slice(1)}`;
    slots.push(name);
    colors.set(index, [...rgb, 255]);
    colors.set(name, [...rgb, 255]);
    channels.set(rgb.join(), index);
  }
  const shapes = analysis.matched_shapes.map((item) => {
    const key = item.matched_rgb ? item.matched_rgb.join() : null;
    if (key === null || !channels.has(key)) return item;
    return { ...item, recipe: item.recipe.map((channel) => (Math.trunc(channel) >= 0 ? channels.get(key)! : channel)) };
  });
  return new VectorAnalysis({ ...analysis, matched_shapes: shapes, slot_names: slots, num_channels: slots.length, preview_colors: colors });
}

const VECTOR_FAILURE_SUGGESTIONS = "\n\nSuggestions:\n"
  + "- Ensure SVG has filled paths (not just strokes)\n"
  + "- Try opening in Inkscape and re-saving as 'Plain SVG'\n"
  + "- Convert text to paths (Path -> Object to Path)\n"
  + "- Or switch to 'High-Fidelity' mode for rasterization";

/** `_run_vector_branch(ctx)`: SVG -> 3MF on the native vector path. */
export async function runVectorBranch(ctx: PipelineContext, env: PipelineEnvironment = {}): Promise<PipelineContext> {
  const imagePath = ctx.image_path as string;
  const colorMode = ctx.color_mode as string;
  const modelingMode = ctx.modeling_mode as string;
  const targetWidthMm = ctx.target_width_mm as number;
  const spacerThick = ctx.spacer_thick as number;
  const structureMode = ctx.structure_mode as string;
  const colorReplacements = ctx.color_replacements ?? null;
  const replacementRegions = ctx.replacement_regions ?? null;
  const enableFridgeMagnet = ctx.enable_fridge_magnet ?? false;
  const fridgeMagnets = truthy(ctx.fridge_magnets) ? ctx.fridge_magnets : [];
  const recipeOverrides = truthy(ctx.recipe_overrides) ? ctx.recipe_overrides : [];
  const editProjection = ctx.edit_projection;
  let editProjectionMode: string | null = null;
  let editProjectionSourceShape: [number, number] | null = null;
  if (editProjection !== null && typeof editProjection === "object" && !Array.isArray(editProjection)) {
    editProjectionMode = String(editProjection.mode || "");
    const sourceShape = editProjection.source_shape;
    if (Array.isArray(sourceShape) && sourceShape.length === 2) {
      editProjectionSourceShape = [Math.trunc(sourceShape[0]), Math.trunc(sourceShape[1])];
    }
  }
  const intOr = (value: unknown, fallback: number): number => {
    const n = Number(value || 0);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  };
  const backingColorId = intOr(ctx.backing_color_id ?? 0, 0);
  let separateBacking = ctx.separate_backing ?? false;
  const separateBackingColorId = intOr(ctx.separate_backing_color_id ?? backingColorId, 0);
  const backingChannelIdx = Math.max(0, backingColorId);
  const vectorTiming: Record<string, unknown> = { matched_rgb_override_s: 0.0, recipe_override_s: 0.0, build_mesh_s: 0.0 };
  const totalStart = performance.now();

  let vectorReplacements = replacementRegions;
  if (!truthy(vectorReplacements)) vectorReplacements = colorReplacements;
  const coatingHeightMm = truthy(ctx.enable_coating) ? resolveCoatingHeightMm(ctx.coating_height_mm) : 0.0;

  try {
    const { cv, native } = await loadEngines(env);
    const processor = await buildVectorProcessor(cv, ctx, colorMode);
    processor.enable_fridge_magnet = Boolean(enableFridgeMagnet);
    processor.fridge_magnets = [...fridgeMagnets];
    processor.enable_coating = coatingHeightMm > 0;
    processor.coating_height_mm = coatingHeightMm;
    processor.coating_material = ctx.resolved_coating_material ?? null;
    const enableOutline = Boolean(ctx.enable_outline ?? false);
    let outlineWidthMm = Number(ctx.outline_width ?? 2.0) || 2.0;
    if (!Number.isFinite(outlineWidthMm)) outlineWidthMm = 2.0;
    processor.enable_outline = enableOutline;
    processor.outline_width_mm = outlineWidthMm;
    processor.auto_dynamic_range = Boolean(ctx.auto_dynamic_range ?? false);
    processor.backing_color_id = backingChannelIdx;
    let parseClipCacheArtifact: Uint8Array | null = null;
    if (truthy(ctx.vector_parse_clip_cache_path)) {
      processor._parse_clip_cache_path = String(ctx.vector_parse_clip_cache_path);
      try {
        parseClipCacheArtifact = await readFileBytes(processor._parse_clip_cache_path);
      } catch {
        // An unreadable file is no cached entry, as upstream's read.
        parseClipCacheArtifact = null;
      }
    }

    // 1. Unified analysis: parse -> clip -> match
    const meshStarted = performance.now();
    const svg = await readFileBytes(imagePath);
    let analysis = await processor.analyzeSvg(svg, targetWidthMm, vectorReplacements, { native, cv, parseClipCacheArtifact });
    vectorTiming.analyze_svg_s = (performance.now() - meshStarted) / 1000;

    // 1.1 Region edits of the colour workstation, projected back into the analysis.
    const cachedAnalysisRequired = previewAnalysisReuseIsRequired(ctx.reuse_preview_analysis)
      || (editProjectionMode === "delta" && editProjectionSourceShape !== null);
    if (cachedAnalysisRequired && !(truthy(ctx.matched_rgb_path) && truthy(ctx.mask_solid_path) && truthy(ctx.material_matrix_path))) {
      throw new CachedPreviewAnalysisError("Required vector preview analysis artifacts are incomplete");
    }
    if (truthy(ctx.matched_rgb_path) && truthy(ctx.mask_solid_path) && editProjectionMode !== "recipe_masks") {
      throw new VectorNotPortedError("apply_matched_rgb_overrides_to_analysis (region edits) is not ported yet");
    }
    if (truthy(recipeOverrides) && truthy(ctx.recipe_override_masks_path)) {
      throw new VectorNotPortedError("apply_recipe_overrides_to_analysis (recipe edits) is not ported yet");
    }
    analysis = prepareVectorFreeColors(analysis, ctx.free_color_set);
    if (truthy(ctx.add_loop)) throw new VectorNotPortedError("the keychain loop of the vector branch is not ported yet");
    if (enableOutline) throw new VectorNotPortedError("the outline of the vector branch is not ported yet");

    processor._merge_backing_into_material = !truthy(separateBacking) && ctx.stop_after_step !== "S08";
    const buildStarted = performance.now();
    const scene = await buildMesh(processor, analysis, spacerThick, {
      structureMode,
      backingColorId: truthy(separateBacking) ? separateBackingColorId : backingChannelIdx,
      enableRelief: ctx.enable_relief ?? null,
      heightMode: ctx.height_mode ?? null,
      colorHeightMap: ctx.color_height_map ?? null,
      heightmapPath: ctx.heightmap_path ?? null,
      heightmapMaxHeight: ctx.heightmap_max_height ?? null,
      context: env.context,
    });
    vectorTiming.mesh_total_s = (performance.now() - meshStarted) / 1000;
    Object.assign(vectorTiming, processor.last_stage_timings ?? {});
    vectorTiming.build_mesh_s = (performance.now() - buildStarted) / 1000;
    updateBambuBaseLayerCtxForVector(ctx, {
      colorMode: processor.color_mode, structureMode, numLayers: analysis.num_layers, thicknessMm: spacerThick,
      layerHeightMm: resolveVectorLayerHeightMm(ctx),
    });
    if (scene.geometry.size === 0) {
      ctx.error = "[ERROR] Vector mesh generation failed: no valid geometry generated";
      log.error("Vector branch failed", { event: "vector_branch_failed", error_type: "ValueError", error_message: ctx.error, stage: "build_mesh" });
      return ctx;
    }
    const vecColorMode = processor.color_mode;
    const previewColors: Map<number | string, number[]> = new Map(analysis.preview_colors);
    const coatingMaterial = ctx.resolved_coating_material;
    if (truthy(coatingMaterial)) previewColors.set(coatingMaterial.name, [...coatingMaterial.rgb, 255]);
    const slotList = analysis.slot_names;
    const parseWarnings = [...(processor.parse_warnings ?? [])];
    for (const [id, rgba] of [...previewColors]) {
      if (typeof id === "number" && id < slotList.length) previewColors.set(slotList[id]!, rgba);
    }
    if (ctx.stop_after_step === "S08") {
      ctx.scene = scene;
      ctx.valid_slot_names = slotList.map(String).filter((name) => scene.geometry.get(name) !== undefined);
      ctx.preview_colors = previewColors;
      ctx.vector_analysis = analysis;
      ctx._pipeline_stopped_after = "S08";
      ctx.vector_timing = { ...vectorTiming };
      return ctx;
    }

    // The backing ("Board") is merged into its material, or kept as a separate backing.
    separateBacking = ctx.separate_backing ?? false;
    const board = scene.geometry.get("Board");
    let backingSlotIndex = 0;
    const effectiveBackingColorId = truthy(separateBacking) ? separateBackingColorId : backingColorId;
    if (slotList.length) {
      const candidate = Number.isFinite(Number(effectiveBackingColorId)) ? Math.trunc(Number(effectiveBackingColorId)) : 0;
      if (candidate >= 0 && candidate < slotList.length) backingSlotIndex = candidate;
    }
    const targetSlot = slotList.length ? slotList[backingSlotIndex]! : null;
    if (board !== undefined && !truthy(separateBacking)) {
      const target = targetSlot !== null ? scene.geometry.get(targetSlot) : undefined;
      if (target !== undefined) {
        const merged = concatenateMeshesFast([target, board]);
        let targetColor = previewColors.get(targetSlot!);
        if (targetColor === undefined) {
          const existing = target.visual.faceColors;
          if (existing.length) targetColor = Array.from(existing.subarray(0, 4));
        }
        merged.visual.faceColors = coercePreviewRgba(targetColor) as unknown as Uint8Array;
        merged.metadata.name = targetSlot;
        scene.geometry.set(targetSlot!, merged);
        scene.geometry.delete("Board");
      }
    } else if (board !== undefined && truthy(separateBacking)) {
      board.metadata.lumina_print_role = "backing";
      previewColors.set("Board", previewColors.get(separateBackingColorId) ?? [255, 255, 255, 255]);
      if (targetSlot) board.metadata.bambu_material_name = targetSlot;
    }

    // need_2d_preview: the converter always sets it to false (the API makes its own GLB preview).
    const need2dPreview = Boolean(ctx.need_2d_preview ?? true);

    const baseName = basenameWithoutExtension(imagePath);
    const outputName = generateModelFilename(baseName, modelingMode, colorMode);
    const slotNames: string[] = [];
    for (const [name, mesh] of scene.geometry) {
      if (mesh.vertexCount === 0 || mesh.faceCount === 0) continue;
      slotNames.push(name);
    }
    if (!slotNames.length) {
      ctx.error = "[ERROR] Vector export aborted: all generated geometries are empty";
      return ctx;
    }
    const lineWidth = resolveVectorLineWidthMm(ctx.nozzle_size ?? "0.4");
    const layerHeightSetting = formatGeneral(resolveVectorLayerHeightMm(ctx));
    const printSettings = {
      layer_height: layerHeightSetting, initial_layer_height: layerHeightSetting,
      line_width: lineWidth, initial_layer_line_width: lineWidth,
    };

    // The cover is the source SVG rasterised, not the material preview.
    if (!truthy(ctx.svg_raster_preview_bytes)) {
      try {
        const cover = await rasterizeSvg(imagePath, targetWidthMm, 2.0, {
          cropToContent: false, _minQualityPx: 1, _maxLongestPx: 512, _cacheResult: false,
        });
        await initImageCodec();
        ctx.svg_raster_preview_bytes = encodePng(Image.fromArray(cover), { optimize: false });
      } catch (error) {
        if (!isCoordinatorHandledError(error) && !(error instanceof ImportError)) throw error;
        log.warning("Vector cover thumbnail render failed; will fall back to cover_source_path or image_path", {
          event: "vector_cover_render_failed",
          error_type: (error as Error).name,
          error_message: (error as Error).message,
        });
      }
    }
    if (truthy(ctx.add_loop)) throw new VectorNotPortedError("validate_keychain_export of the vector branch is not ported yet");

    const exportStarted = performance.now();
    const coverSource = truthy(ctx.svg_raster_preview_bytes) ? ctx.svg_raster_preview_bytes
      : truthy(ctx.cover_source_path) ? ctx.cover_source_path : ctx.image_path;
    const exportedPath = await exportSceneWithSlicerMetadata({
      scene,
      outputPath: outputName,
      slotNames,
      previewColors,
      settings: printSettings,
      colorMode: vecColorMode,
      printerId: ctx.printer_id ?? "bambu-h2d",
      slicer: ctx.slicer ?? "BambuStudio",
      nozzleSize: ctx.nozzle_size ?? "0.4",
      projectSlotNames: slotList,
      materialTypes: ctx.material_types ?? null,
      backingOutput: ctx.backing_output ?? "same_project",
      externalSpoolMaterial: ctx.external_spool_material ?? null,
      nativeFilamentProfiles: ctx.native_filament_profiles ?? null,
      enableBaseLayerHeightModifier: Boolean(ctx.enable_base_layer_height_modifier ?? true) && !truthy(ctx.enable_relief),
      enableWipeTowerAutoPlacement: Boolean(ctx.enable_wipe_tower_auto_placement ?? true),
      enableRelief: truthy(ctx.enable_relief),
      baseHeightMm: Number(ctx.bambu_base_height_mm ?? 0.0),
      colorHeightMm: Number(ctx.bambu_color_height_mm ?? 0.0),
      faceOrientation: String(ctx.bambu_face_orientation ?? "down"),
      backingInfillDensityPercent: Math.trunc(Number(ctx.backing_infill_density_percent ?? 100)),
      coverSource,
      coatingHeightMm,
      deviceProfileId: ctx.device_profile_id || null,
      custom3mfTemplateId: ctx.custom_3mf_template_id || null,
      buildPlateId: ctx.build_plate_id || null,
      preserveTemplateFilamentSlots: String(ctx.material_source || "lut") === "material_archive" ? false : null,
    });
    const outPath = exportedPath;
    vectorTiming.export_3mf_s = (performance.now() - exportStarted) / 1000;
    if (Boolean(ctx.center_on_bed ?? true)) centerSceneOnPrinterBed(scene, ctx.printer_id ?? "bambu-h2d");

    // 3. Reuse an already validated lightweight GLB when there is one.
    let glbPath: string | null = null;
    if (typeof ctx.preview_glb_path === "string" && (await fileExists(ctx.preview_glb_path))) glbPath = ctx.preview_glb_path;

    let previewImage: unknown = null;
    const skipHeavyPreview = typeof process !== "undefined" && process.env?.LUMINA_VECTOR_SKIP_2D_PREVIEW === "1";
    if (need2dPreview && !skipHeavyPreview) {
      throw new VectorNotPortedError("render_preview (the 2D preview of the vector branch) is not ported yet");
    }
    await Stats.increment("conversions");
    vectorTiming.vector_branch_total_s = (performance.now() - totalStart) / 1000;
    ctx.vector_timing = { ...vectorTiming };
    if (truthy(ctx.retain_scene_for_profile)) ctx.scene = scene;
    let message = "Vector conversion complete! Objects merged by material.";
    if (parseWarnings.length) message += " ⚠ " + parseWarnings.join("; ");
    ctx.result_tuple = [outPath, glbPath, previewImage, message, null];
    return ctx;
  } catch (error) {
    if (error instanceof CachedPreviewAnalysisError) throw error;
    if (error instanceof ModuleNotFoundError) {
      ctx.error = `Vector processing failed: ${error.message}`;
      return ctx;
    }
    if (isCoordinatorHandledError(error)) {
      ctx.error = `Vector processing failed: ${(error as Error).message}${VECTOR_FAILURE_SUGGESTIONS}`;
      log.error("Vector branch failed", {
        event: "vector_branch_failed", error_type: (error as Error).name, error_message: (error as Error).message,
        stage: "vector_processing",
      });
      return ctx;
    }
    throw error;
  }
}

setVectorBranches({ runVectorBranch, runVectorPreviewBranch });
