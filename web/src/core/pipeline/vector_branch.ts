// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/vector_branch.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The SVG branches of the coordinator: _run_vector_preview_branch (instead of P02-P06) and _run_vector_branch
// (instead of S02-S12). Loading this module registers them with setVectorBranches().
//
// Not ported yet (they raise): the dynamic layer count of the material-archive matcher (MaterialVectorMatcher), and
// in the generate branch everything for now. Diagnostics that only log (histograms, colour drift) are not ported.

import { getLogger } from "../../api/structured_logging.ts";
import { BedManager } from "../../config/bed_manager.ts";
import {
  AttributeError, EOFError, ImportError, IndexError, KeyError, MemoryError, ModuleNotFoundError, OSError, PyTypeError,
  RuntimeError, ValueError,
} from "../../engine/errors.ts";
import { fileExists, readFileBytes } from "../../engine/storage.ts";
import { encodePng } from "../../lib/pillow_cover_ops.ts";
import { pyFloatValue, pyInt } from "../../lib/py_builtins.ts";
import type { TaskContext } from "../../engine/tasks.ts";
import { DEFAULT_GRID_RESOLUTION } from "../material_cache.ts";
import type { MaterialParams } from "../material_color_solver.ts";
import { MaterialVectorMatcher } from "../vector_matchers.ts";
import { basenameWithoutExtension } from "../../lib/python_path.ts";
import { buildPreviewCoverImage, renderSvgCover } from "../../utils/bambu_3mf_cover.ts";
import { exportSceneWithSlicerMetadata } from "../../utils/slicer_3mf_writer.ts";
import { Stats } from "../../utils/stats.ts";
import { Cv2Error } from "../../wasm/opencv.ts";
import { parseHexColor } from "../color_similarity.ts";
import { CachedPreviewAnalysisError, KeychainPlacementError } from "../errors.ts";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../material_dynamic_errors.ts";
import { recordDynamicMaterialError } from "./material_dynamic_layers.ts";
import { planarMaterials } from "./input_validation_common.ts";
import { generateModelFilename } from "../naming.ts";
import { previewAnalysisReuseIsRequired } from "../preview_analysis_cache.ts";
import { buildMesh, concatenateMeshesFast } from "../vector_engine/mesh.ts";
import { centerSceneOnPrinterBed } from "./s09_export_3mf.ts";
import { coercePreviewRgba } from "./s08_auxiliary_meshes.ts";
import { type Geometry, getCoordinates, initGeos, pointOnSurface, toWkb } from "../../wasm/geos.ts";
import { initManifold } from "../../wasm/manifold.ts";
import { initEarcut } from "../../wasm/earcut.ts";
import { type OpenCV, loadOpenCV } from "../../wasm/opencv.ts";
import { LuminaImageProcessor } from "../image_processing.ts";
import { type NativeSvgModule, loadNativeModule } from "../native_svg_adapter.ts";
import { outlineWidths } from "../outline_geometry.ts";
import { resolveCoatingHeightMm, resolveExportPlan, resolveLayerHeightMm, resolveVectorLineWidthMm } from "../print_layers.ts";
import { VectorAnalysis } from "../vector_engine/analysis.ts";
import { initLegacySvg } from "../vector_engine/legacy_entry.ts";
import { parseClipCacheProvenance, serializeParseClipCache } from "../vector_engine/parse_clip_cache.ts";
import {
  VectorNotPortedError, VectorProcessor, lutMatcher, peekParseClipCacheEntry, vectorParseClipCacheKey,
} from "../vector_engine/processor.ts";
import { MASK_SUPERSAMPLE, buildPreviewCache } from "../vector_engine/preview_cache.ts";
import { applyRecipeOverridesToAnalysis } from "../vector_engine/recipe_overrides.ts";
import { applyMatchedRgbOverridesToAnalysis } from "../vector_engine/matched_rgb_overrides.ts";
import { loadRecipeOverrideMasks } from "../recipe_override_masks.ts";
import { type Bounds as Bounds3, Scene, Trimesh } from "../../lib/trimesh.ts";
import { applyTransform } from "../../lib/trimesh_ops.ts";
import { createKeychainLoop } from "../geometry_utils.ts";
import {
  LoopProfile, modelPlateZRange, solveVectorLoop, validateKeychainExport, vectorKeychainBody,
} from "../keychain_attachment.ts";
import { fitKeychainLoop } from "../keychain_fit.ts";
import { resolveStructurePlan } from "../vector_structure.ts";
import { type PipelineContext, type PipelineEnvironment, setVectorBranches } from "./coordinator.ts";
import { run as runP06 } from "./p06_bed_rendering.ts";
import { extractColorPalette } from "./pipeline_utils.ts";
import { toImage } from "./pipeline_context.ts";
import { type NpyArray, loadNpy } from "../../lib/npy.ts";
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

// ---------------------------------------------------------------- keychain loop and outline

/** `float(value)`, or null where Python raises. */
function pyFloatOrNull(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const text = value.trim().toLowerCase().replace(/_/g, "");
    if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(text)) return Number(text);
    if (/^[+-]?(inf|infinity)$/.test(text)) return text.startsWith("-") ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(text)) return NaN;
  }
  return null;
}

/** `int(value or 0)`, or null where Python raises. */
function pyIntOrNull(value: unknown): number | null {
  const v = value || 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === "boolean") return Number(v);
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return Number.parseInt(v, 10);
  return null;
}

/** `_coerce_finite_float` */
function coerceFiniteFloat(value: unknown, fallback: number): number {
  const result = pyFloatOrNull(value);
  return result === null || !Number.isFinite(result) ? fallback : result;
}

/** `_coerce_positive_float` */
function coercePositiveFloat(value: unknown, fallback: number): number {
  const result = coerceFiniteFloat(value, fallback);
  return result > 0 ? result : fallback;
}

/** `_finite_scene_bounds`: [min, max] of the scene, or null when not finite or flat on an axis. */
function finiteSceneBounds(scene: Scene): [number[], number[]] | null {
  const bounds = scene.bounds;
  if (bounds === null || !bounds.every(Number.isFinite)) return null;
  const [low, high] = [bounds.slice(0, 3), bounds.slice(3, 6)];
  if (high.some((value, axis) => value <= low[axis]!)) return null;
  return [low, high];
}

/** `_geometry_xy_distance` */
function geometryXyDistance(bounds: Bounds3, x: number, y: number): [number, number] {
  const [minX, minY, , maxX, maxY] = bounds;
  const dx = minX <= x && x <= maxX ? 0.0 : Math.min(Math.abs(x - minX), Math.abs(x - maxX));
  const dy = minY <= y && y <= maxY ? 0.0 : Math.min(Math.abs(y - minY), Math.abs(y - maxY));
  return [dx, dy];
}

/** Python's `<` on (dx, dy, order, name) tuples. */
function tupleLess(a: [number, number, number, string], b: [number, number, number, string]): boolean {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  return a[3] < b[3];
}

/** `_resolve_vector_loop_style`: the material of the nearest slot mesh, else the backing slot. */
function resolveVectorLoopStyle(
  ctx: PipelineContext, scene: Scene, attachX: number, attachY: number,
  previewColors: Map<number | string, unknown>, slotNames: readonly string[],
): [number, number[], string | null] {
  let fallbackIdx = 0;
  const candidate = pyIntOrNull(ctx.backing_color_id ?? 0) ?? 0;
  if (candidate >= 0 && candidate < slotNames.length) fallbackIdx = candidate;
  let best: [number, number, number, string] | null = null;
  let order = 0;
  for (const [name, geometry] of scene.geometry) {
    const geomOrder = order++;
    if (!slotNames.includes(name)) continue;
    const bounds = geometry.bounds;
    if (bounds === null || !bounds.every(Number.isFinite)) continue;
    const [dx, dy] = geometryXyDistance(bounds, attachX, attachY);
    const entry: [number, number, number, string] = [dx, dy, geomOrder, name];
    if (best === null || tupleLess(entry, best)) best = entry;
  }
  let materialName: string | null = null;
  let colorIdx = fallbackIdx;
  if (best !== null) {
    materialName = best[3];
    colorIdx = slotNames.indexOf(materialName);
  } else if (fallbackIdx >= 0 && fallbackIdx < slotNames.length) {
    materialName = String(slotNames[fallbackIdx]);
  }
  let color = materialName ? previewColors.get(materialName) : undefined;
  color ??= previewColors.get(colorIdx);
  color ??= previewColors.get(String(colorIdx));
  return [colorIdx, coercePreviewRgba(color ?? null), materialName];
}

/** Replace a scene geometry by name (`del scene.geometry[name]`, then `add_geometry(node_name=name, geom_name=name)`). */
function setSceneGeometry(scene: Scene, name: string, mesh: Trimesh): void {
  if (scene.geometry.has(name)) {
    scene.geometry.delete(name);
    for (const [node, geometryName] of [...scene.nodes]) if (geometryName === name) scene.nodes.delete(node);
  }
  scene.addGeometry(mesh, name, name);
}

/**
 * `_inject_vector_keychain_loop`: adds the keychain loop to the export scene when requested. Next to an outline its
 * foot is cut to the outer wall; call initManifold() first.
 */
function injectVectorKeychainLoop(
  ctx: PipelineContext, scene: Scene, previewColors: Map<number | string, unknown>, slotNames: readonly string[],
  body: Geometry, { xMirrored = false }: { xMirrored?: boolean } = {},
): boolean {
  if (!truthy(ctx.add_loop)) return false;
  const bounds = finiteSceneBounds(scene);
  if (bounds === null) throw KeychainPlacementError.detached();
  const profile = new LoopProfile(
    coercePositiveFloat(ctx.loop_width, 4.0), coercePositiveFloat(ctx.loop_length, 8.0),
    coercePositiveFloat(ctx.loop_hole, 2.5), coerceFiniteFloat(ctx.loop_angle, 0.0),
  );
  const pos = ctx.loop_pos;
  let [anchorX, anchorY] = solveVectorLoop(body, profile, String(ctx.loop_position_preset || "top-center"));
  if (Array.isArray(pos) && pos.length >= 2) {
    anchorX = coerceFiniteFloat(pos[0], anchorX);
    anchorY = coerceFiniteFloat(pos[1], anchorY);
  }
  const attachX = anchorX + coerceFiniteFloat(ctx.loop_offset_x, 0.0);
  const attachY = anchorY + coerceFiniteFloat(ctx.loop_offset_y, 0.0);
  const [, rgba, materialName] = resolveVectorLoopStyle(
    ctx, scene, xMirrored ? -attachX : attachX, attachY, previewColors, slotNames,
  );
  let zOffset: number;
  let thicknessMm: number;
  if (ctx.backing_output === "separate_project") {
    const [bottom, top] = modelPlateZRange(scene);
    zOffset = bottom;
    thicknessMm = top - bottom;
  } else {
    zOffset = bounds[0][2]!;
    thicknessMm = Math.max(resolveLayerHeightMm(ctx), bounds[1][2]! - zOffset);
  }
  let loopMesh: Trimesh | null = createKeychainLoop(
    profile.width, profile.length, profile.hole, thicknessMm, attachX, attachY, profile.angle,
  );
  if (loopMesh === null || loopMesh.vertexCount === 0 || loopMesh.faceCount === 0) {
    throw KeychainPlacementError.blocked();
  }
  // The body is already in print space: mirror the loop built in artwork space with the same transform.
  if (xMirrored) loopMesh = applyTransform(loopMesh, [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  if (zOffset !== 0.0) {
    const vertices = Float64Array.from(loopMesh.vertices);
    for (let i = 2; i < vertices.length; i += 3) vertices[i] = vertices[i]! + zOffset;
    loopMesh = new Trimesh(vertices, loopMesh.faces, loopMesh.metadata);
  }
  loopMesh.visual.faceColors = rgba;
  loopMesh.metadata.name = "Keychain_Loop";
  if (materialName) loopMesh.metadata.bambu_material_name = materialName;
  setSceneGeometry(scene, "Keychain_Loop", loopMesh);
  if (scene.geometry.has("Outline")) scene.geometry.set("Keychain_Loop", fitKeychainLoop(scene));
  previewColors.set("Keychain_Loop", rgba);
  ctx.loop_added = true;
  return true;
}

/** `_resolve_vector_outline_base_aux_style`: the outline colour and material of the backing slot. */
function resolveVectorOutlineBaseAuxStyle(
  ctx: PipelineContext, previewColors: Map<number | string, unknown>, slotNames: readonly string[],
): [number[], string | null] {
  let baseIdx: number;
  if (String(ctx.material_source || "lut") === "material_archive") {
    baseIdx = pyIntOrNull(ctx.material_base_channel_idx ?? 0) ?? 0;
  } else {
    baseIdx = pyIntOrNull(ctx.backing_color_id ?? 0) ?? 0;
    // separate_backing sets backing_color_id to -2; use the explicit separate backing slot.
    if (baseIdx < 0) baseIdx = pyIntOrNull(ctx.separate_backing_color_id ?? 0) ?? 0;
  }
  const clampedIdx = slotNames.length === 0 ? 0 : Math.max(0, Math.min(baseIdx, slotNames.length - 1));
  let color = previewColors.get(clampedIdx);
  color ??= previewColors.get(String(clampedIdx));
  if (color === undefined && slotNames.length) color = previewColors.get(slotNames[clampedIdx]!);
  const rgba = coercePreviewRgba(color ?? null);
  const materialName = clampedIdx >= 0 && clampedIdx < slotNames.length ? String(slotNames[clampedIdx]) : null;
  return [rgba, materialName];
}

/** `style_vector_outline`: colours the outline of buildMesh and names its material, without a palette slot. */
export function styleVectorOutline(
  scene: Scene, ctx: PipelineContext, previewColors: Map<number | string, unknown>, slotNames: readonly string[],
): void {
  const mesh = scene.geometry.get("Outline");
  if (mesh === undefined) return;
  const [color, material] = resolveVectorOutlineBaseAuxStyle(ctx, previewColors, slotNames);
  mesh.visual.faceColors = color;
  if (material) mesh.metadata.bambu_material_name = material;
  previewColors.set("Outline", color);
}

/** `_configure_svg_hole_compensation` */
function configureSvgHoleCompensation(processor: VectorProcessor, ctx: PipelineContext): void {
  processor.svg_hole_compensation_enabled = Boolean(ctx.svg_hole_compensation_enabled ?? false);
  processor.svg_hole_max_area_mm2 = Number(ctx.svg_hole_max_area_mm2 ?? 0.5);
  processor.svg_hole_max_width_mm = Number(ctx.svg_hole_max_width_mm ?? 0.1);
}

/** `int(value)`, or `fallback()` where Python raises TypeError or ValueError. */
function intOr(value: unknown, fallback: () => number): number {
  try {
    return Number(pyInt(value));
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback();
    throw error;
  }
}

/** `float(value)`, or `fallback` where Python raises TypeError or ValueError. */
function floatOr(value: unknown, fallback: number): number {
  try {
    return pyFloatValue(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback;
    throw error;
  }
}

/** Python's `a or b`. */
const or = (a: unknown, b: unknown): unknown => (truthy(a) ? a : b);

/**
 * `_build_vector_processor(ctx, fallback_color_mode)`: a LUT-backed processor, or a MaterialVectorMatcher for
 * material_source == "material_archive". `context` lets a candidate runtime build use helper Workers.
 */
export async function buildVectorProcessor(
  cv: OpenCV, ctx: PipelineContext, fallbackColorMode: string, context?: TaskContext,
): Promise<VectorProcessor> {
  const layerHeightMm = resolveVectorLayerHeightMm(ctx);
  const hasHueSettings = "hue_weight" in ctx || "chroma_gate" in ctx;
  const hueWeight = Number(ctx.hue_weight || 0.0) || 0.0;
  const chromaGate = ctx.chroma_gate !== null && ctx.chroma_gate !== undefined ? Number(ctx.chroma_gate) : 15.0;
  if (String(ctx.material_source || "lut") === "material_archive") {
    const materials = (or(ctx._material_params, []) as MaterialParams[]);
    if (!truthy(materials)) {
      throw new ValueError("material_archive vector branch requires non-empty _material_params; did P01 / S01 validation run?");
    }
    const dynamicLayerCountEnabled = truthy(ctx.material_dynamic_layer_count_enabled ?? false);
    const dynamicMaxLayerCount = intOr(or(or(ctx.material_max_layer_count, ctx.color_layers), 5),
      () => Number(pyInt(or(ctx.color_layers, 5))));
    const dynamicMinLayerCount = intOr(or(ctx.material_min_layer_count, 5), () => 5);
    const dynamicDeltaE00Tolerance = floatOr(
      ctx.material_delta_e00_tolerance !== null && ctx.material_delta_e00_tolerance !== undefined
        ? ctx.material_delta_e00_tolerance : 0.5, 0.5);
    let rawBackingMaterialIndex = ctx.material_backing_material_index ?? null;
    if (rawBackingMaterialIndex === null) rawBackingMaterialIndex = "material_base_channel_idx" in ctx ? ctx.material_base_channel_idx : 0;
    const backingMaterialIndex = intOr(or(rawBackingMaterialIndex, 0), () => 0);
    const layerCount = dynamicLayerCountEnabled ? dynamicMaxLayerCount : Number(pyInt(or(ctx.color_layers, 5)));
    const substrate = String(or(ctx.material_substrate, "white"));
    const slotNames = [...(or(ctx.slot_names, []) as string[])];
    // dict(ctx.get("preview_colors") or {}): S01/P01 give a Map (number keys); the matcher takes a plain object.
    const rawPreviewColors = or(ctx.preview_colors, {});
    const previewColors = (rawPreviewColors instanceof Map
      ? Object.fromEntries(rawPreviewColors) : { ...(rawPreviewColors as object) }) as Record<number, number[]>;
    const colorConf = { ...(or(ctx.color_conf, {}) as Record<string, unknown>) };
    const gridResolution = Number(pyInt(or(ctx.grid_resolution, DEFAULT_GRID_RESOLUTION)));

    const matcher = await MaterialVectorMatcher.fromMaterials(cv, {
      materials, layerCount, layerHeightMm, substrate, slotNames, previewColors, colorConf, gridResolution,
      hueWeight: Number.isNaN(hueWeight) ? 0.0 : hueWeight, dynamicLayerCountEnabled, dynamicMinLayerCount,
      dynamicMaxLayerCount, dynamicDeltaE00Tolerance, backingMaterialIndex, context,
    });
    log.debug("vector diag", {
      event: "vector_diag_solver_cache_layer_order", stage: "material_vector_matcher_init", layer_count: layerCount,
      grid_resolution: matcher.actual_grid_resolution, slot_count: slotNames.length, material_count: materials.length,
      recipe_order: "top_to_bottom", dynamic_layer_count_enabled: dynamicLayerCountEnabled,
    });
    const processor = VectorProcessor.fromImgProcessor(matcher, "Material Archive");
    processor.gradient_color_bands = Math.max(16, Math.min(32, intOr(or(ctx.quantize_colors, 16), () => 16)));
    processor.layer_height_mm = layerHeightMm;
    configureSvgHoleCompensation(processor, ctx);
    return processor;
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
    const processor = await buildVectorProcessor(cv, ctx, colorMode, env.context);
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
    // One location per visible shape, as the exporter samples a height map: the pixels between them must not add
    // relief heights to the preview of the frame.
    const shapes = analysis.matched_shapes.map((item) => item.geometry).filter((geometry) => geometry != null);
    if (shapes.length > 0) {
      const { bbox } = analysis;
      const points = getCoordinates(pointOnSurface(shapes));
      cache.vector_relief_points = {
        dtype: "float64", shape: [points.length / 2, 2],
        data: points.map((value, i) => (value - bbox[i % 2]!) / bbox[2 + (i % 2)]!),
      };
    }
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
    if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
      return recordDynamicMaterialError(ctx, error);
    }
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
  Object.assign(ctx, resolveExportPlan({
    ...ctx, structure_mode: structureMode, color_mode: colorMode, color_layers: numLayers, spacer_thick: thicknessMm,
    ...(layerHeightMm === null ? {} : { layer_height_mm: layerHeightMm }),
  }).meshMetadata());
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

/** Keeps the 2D preview that the pipeline already has as the cover, unless it has no usable picture. */
function usePreviewAsCover(ctx: PipelineContext, matchedRgb: unknown, maskSolid: unknown): void {
  const image = truthy(matchedRgb) ? buildPreviewCoverImage(toImage(matchedRgb), maskSolid) : null;
  if (image === null) return;
  ctx.svg_raster_preview_bytes = encodePng(image, { optimize: false });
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
    const processor = await buildVectorProcessor(cv, ctx, colorMode, env.context);
    const printPlan = resolveExportPlan({ ...ctx, color_mode: processor.color_mode });
    const structureMode = printPlan.structure.mode;
    processor.face_orientation = printPlan.structure.face;
    processor.enable_fridge_magnet = Boolean(enableFridgeMagnet);
    processor.fridge_magnets = [...fridgeMagnets];
    processor.enable_coating = coatingHeightMm > 0;
    processor.coating_height_mm = coatingHeightMm;
    processor.coating_material = ctx.resolved_coating_material ?? null;
    const [outlineWidthMm, innerWidthMm] = outlineWidths(ctx);
    const enableOutline = Boolean(outlineWidthMm || innerWidthMm);
    processor.inner_outline_width_mm = innerWidthMm;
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

    // The 2D preview is the cover, unless the user chose another one or this run only makes an extra 3MF.
    const previewIsCover = !truthy(ctx.export_only_3mf_path)
      && !(truthy(ctx.cover_source_path) && ctx.cover_source_path !== imagePath);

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
      const matchedRgbOverrideStarted = performance.now();
      // np.load(path, allow_pickle=False, mmap_mode="r"); the mask is coerced to bool by the projection itself.
      const loadArray = async (path: unknown): Promise<NpyArray | null> =>
        truthy(path) ? loadNpy(await readFileBytes(String(path))) : null;
      try {
        const cachedMatchedRgb = await loadArray(ctx.matched_rgb_path);
        const cachedMaskSolid = await loadArray(ctx.mask_solid_path);
        const cachedMaterialMatrix = await loadArray(ctx.material_matrix_path);
        const cachedHeightIdentityRgb = await loadArray(ctx.height_identity_rgb_path);
        const cachedOriginalMatchedRgb = await loadArray(ctx.original_matched_rgb_path);
        const cachedOriginalMaterialMatrix = await loadArray(ctx.original_material_matrix_path);
        if (editProjectionSourceShape !== null && (cachedOriginalMatchedRgb === null || cachedOriginalMaterialMatrix === null)) {
          throw new CachedPreviewAnalysisError("Required vector pristine edit artifacts are incomplete");
        }
        const rewritten = applyMatchedRgbOverridesToAnalysis(cv, analysis, {
          matchedRgb: cachedMatchedRgb, originalMatchedRgb: cachedOriginalMatchedRgb,
          heightIdentityRgb: cachedHeightIdentityRgb, materialMatrix: cachedMaterialMatrix,
          originalMaterialMatrix: cachedOriginalMaterialMatrix, maskSolid: cachedMaskSolid,
          imgProcessor: processor.img_processor, pixelsPerMm: 10.0, sourceGridShape: editProjectionSourceShape,
          strict: cachedAnalysisRequired,
          preferCachedMaterialState: Boolean(ctx.material_dynamic_layer_count_enabled ?? false)
            && String(ctx.material_source || "lut") === "material_archive",
          maskSupersample: MASK_SUPERSAMPLE,
        });
        const metrics = analysis.matched_rgb_override_metrics;
        if (metrics !== null && typeof metrics === "object") {
          ctx.matched_rgb_override_metrics = { ...metrics };
          const metricTypes: [string, "int" | "float"][] = [
            ["component_count", "int"], ["full_canvas_pixel_work", "int"], ["roi_pixel_work", "int"],
            ["max_roi_pixels", "int"], ["effective_pixel_count", "int"], ["pixel_work_reduction_ratio", "float"],
          ];
          for (const [name, type] of metricTypes) {
            const value = metrics[name];
            if (value === null || value === undefined) continue;
            vectorTiming[`matched_rgb_override_${name}`] = type === "int" ? Math.trunc(Number(value)) : Number(value);
          }
        }
        if (previewIsCover && !truthy(ctx.svg_raster_preview_bytes)) {
          usePreviewAsCover(ctx, cachedMatchedRgb, cachedMaskSolid);
        }
        if (rewritten) {
          log.info("Vector matched RGB overrides applied", {
            event: "vector_matched_rgb_overrides_applied", shapes_rewritten: rewritten,
            matched_rgb_path: String(ctx.matched_rgb_path), height_identity_rgb_path: String(ctx.height_identity_rgb_path || ""),
            mask_solid_path: String(ctx.mask_solid_path),
          });
        }
      } catch (error) {
        if (!isCoordinatorHandledError(error)) throw error;
        if (cachedAnalysisRequired) {
          throw new CachedPreviewAnalysisError("Required vector preview analysis could not be projected");
        }
        log.warning("Failed to apply vector matched RGB overrides", {
          event: "vector_matched_rgb_overrides_failed", error_type: (error as Error).name,
          error_message: (error as Error).message, matched_rgb_path: String(ctx.matched_rgb_path),
          height_identity_rgb_path: String(ctx.height_identity_rgb_path || ""), mask_solid_path: String(ctx.mask_solid_path),
        });
      } finally {
        vectorTiming.matched_rgb_override_s = (performance.now() - matchedRgbOverrideStarted) / 1000;
      }
    }
    // 1a. Per-region recipe overrides (custom recipe dialog and appended layers) before meshing.
    if (truthy(recipeOverrides) && truthy(ctx.recipe_override_masks_path)) {
      const recipeOverrideStarted = performance.now();
      let regionMasks: Map<string, NpyArray> | null = null;
      try {
        regionMasks = loadRecipeOverrideMasks(await readFileBytes(String(ctx.recipe_override_masks_path)));
      } catch (error) {
        if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError
          || error instanceof EOFError)) throw error;
        log.warning("Failed to load vector recipe override masks", {
          event: "vector_recipe_overrides_load_failed", error_type: (error as Error).name,
          error_message: (error as Error).message, path: String(ctx.recipe_override_masks_path),
        });
      }
      if (regionMasks !== null && regionMasks.size > 0) {
        // Material archives have no LUT metadata: the base channel comes from S01's material_base_channel_idx.
        const lutMetadata = ctx.lut_metadata ?? null;
        const baseChannelIdx = lutMetadata !== null
          ? Math.trunc(Number((lutMetadata as Record<string, unknown>).base_channel_idx ?? 0) || 0)
          : Math.trunc(Number(ctx.material_base_channel_idx ?? 0) || 0);
        try {
          applyRecipeOverridesToAnalysis(cv, analysis, {
            recipeOverrides, regionMasks, targetLayers: ctx.color_layers ?? null, baseChannelIdx,
            recipeChannels: ctx.material_source === "material_archive" && truthy(ctx.selected_materials)
              ? (ctx.selected_materials as unknown[]).length : null,
            lutRgb: processor.img_processor.lut_rgb, pixelsPerMm: 10.0, sourceGridShape: editProjectionSourceShape,
          });
        } catch (error) {
          if (!isCoordinatorHandledError(error)) throw error;
          log.warning("Vector recipe override application failed", {
            event: "vector_recipe_overrides_apply_failed", error_type: (error as Error).name,
            error_message: (error as Error).message, region_count: regionMasks.size, override_count: recipeOverrides.length,
          });
        }
      }
      vectorTiming.recipe_override_s = (performance.now() - recipeOverrideStarted) / 1000;
    }
    analysis = prepareVectorFreeColors(analysis, ctx.free_color_set);
    if (truthy(ctx.add_loop) || enableOutline) {
      analysis.structure_plan = resolveStructurePlan(analysis, outlineWidthMm, innerWidthMm);
    }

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
      separateBacking: truthy(separateBacking),
      outlineThroughBacking: truthy(ctx.outline_through_backing),
      splitBacking: printPlan.splitBacking,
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

    if (truthy(ctx.add_loop)) {
      await initManifold();
      injectVectorKeychainLoop(ctx, scene, previewColors, [...slotList], vectorKeychainBody(analysis), {
        xMirrored: printPlan.mirrorSingleSided,
      });
    }
    // "Outline" is not added to slotList: it sizes the project's filament arrays.
    styleVectorOutline(scene, ctx, previewColors, [...slotList]);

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
    const plan = resolveExportPlan(ctx);
    const printSettings = plan.layerSettings({ vectorLineWidth: resolveVectorLineWidthMm(ctx.nozzle_size) });

    // The cover: the 2D preview if there is one, else the source SVG.
    if (previewIsCover && !truthy(ctx.svg_raster_preview_bytes)) {
      usePreviewAsCover(ctx, ctx.matched_rgb, ctx.mask_solid);
      if (!truthy(ctx.svg_raster_preview_bytes) && truthy(ctx.matched_rgb_path)) {
        try {
          const load = async (path: unknown) => loadNpy(await readFileBytes(String(path)));
          usePreviewAsCover(
            ctx, await load(ctx.matched_rgb_path), truthy(ctx.mask_solid_path) ? await load(ctx.mask_solid_path) : null,
          );
        } catch (error) {
          if (error instanceof MemoryError) throw error;
          // An unreadable preview is no cover, as upstream's.
        }
      }
    }
    if (!truthy(ctx.svg_raster_preview_bytes)) {
      try {
        const cover = await renderSvgCover(imagePath, svg, targetWidthMm);
        ctx.svg_raster_preview_bytes = encodePng(cover, { optimize: false });
      } catch (error) {
        if (!isCoordinatorHandledError(error) && !(error instanceof ImportError)) throw error;
        log.warning("Vector cover thumbnail render failed; will fall back to cover_source_path or image_path", {
          event: "vector_cover_render_failed",
          error_type: (error as Error).name,
          error_message: (error as Error).message,
        });
      }
    }
    if (truthy(ctx.add_loop)) validateKeychainExport(scene, { separateBacking: plan.splitBacking });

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
      // S01 stores the material-archive dict as a plain object; the writer takes a Map.
      materialTypes: ctx.material_types === null || ctx.material_types === undefined || ctx.material_types instanceof Map
        ? ctx.material_types ?? null
        : new Map(Object.entries(ctx.material_types as Record<string, string | null>)),
      backingOutput: plan.splitBacking ? "separate_project" : "same_project",
      externalSpoolMaterial: ctx.external_spool_material ?? null,
      nativeFilamentProfiles: ctx.native_filament_profiles ?? null,
      selectedMaterials: planarMaterials(ctx, plan),
      enableBaseLayerHeightModifier: plan.backing.layerModifier,
      enableWipeTowerAutoPlacement: Boolean(ctx.enable_wipe_tower_auto_placement ?? true),
      enableRelief: plan.relief,
      baseHeightMm: plan.baseHeightMm,
      colorHeightMm: plan.colorHeightMm,
      faceOrientation: plan.structure.face,
      backingPlanesMm: plan.backingPlanesMm,
      backingInfillDensityPercent: plan.backing.requestedDensity,
      coverSource,
      coatingHeightMm,
      deviceProfileId: ctx.device_profile_id || null,
      custom3mfTemplateId: ctx.custom_3mf_template_id || null,
      buildPlateId: ctx.build_plate_id || null,
      preserveTemplateFilamentSlots: String(ctx.material_source || "lut") === "material_archive" ? false : null,
    });
    const outPath = exportedPath;
    // Web only: the name the file has in Python (os.path.basename(out_path)), for the download; the storage path is
    // random. A separate backing project is a .zip, as the exported path says.
    const exportedSuffix = /\.[^./]+$/.exec(String(exportedPath))?.[0] ?? "";
    ctx.out_filename = exportedSuffix && !outputName.endsWith(exportedSuffix)
      ? outputName.replace(/(?<=[^/])\.[^./]+$/, "") + exportedSuffix
      : outputName;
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
