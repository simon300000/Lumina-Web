// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s02_image_processing.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// S02: loads the LUT metadata, then either reuses the arrays of the preview analysis or processes the image
// with LuminaImageProcessor. matched_rgb becomes an ImageArray, as the later steps (S06) take it; mask_solid
// and material_matrix stay { dtype, shape, data } with upstream's dtypes.
// Later steps read mask_solid in either form (toImage, toShaped in pipeline_context), as P03 hands on ImageArrays.
// - preview_analysis_reuse_is_required (core/preview_analysis_cache.py, converterapi) is one comparison and is
//   written here.
// - A material archive reuses the preview arrays or runs P03's material-archive branch (runMaterialArchiveBranch,
//   which throws NotPortedError for dynamic layer counts).
import { getLogger } from "../../api/structured_logging";
import { OSError, PyTypeError, ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import { loadNpy, type NpyArray } from "../../lib/npy";
import { pyBool } from "../../lib/py_builtins";
import { LUTManager } from "../../utils/lut_manager";
import { loadOpenCV, type OpenCV } from "../../wasm/opencv";
import { CachedPreviewAnalysisError, CloisonneBudgetError } from "../errors";
import { LuminaImageProcessor, type ModelingMode } from "../image_processing";
import { rethrowSiteErrors } from "../native_reference";
import type { TaskContext } from "../../engine/tasks";
import { runMaterialArchiveBranch } from "./p03_core_processing";
import { asUint8Image, toImage } from "./pipeline_context";
import { KeyError } from "../../engine/errors";

const log = getLogger("core.pipeline.s02_image_processing");
const SVG_PIXELS_PER_MM_DEFAULT = 10.0;

/** REQUIRED_PREVIEW_ANALYSIS_REUSE of core/preview_analysis_cache.py. */
const previewAnalysisReuseIsRequired = (value: unknown) => value === "required";

let openCV: Promise<OpenCV> | null = null;
const sharedOpenCV = () => (openCV ??= loadOpenCV());

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const typeName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

function required(ctx: Record<string, any>, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

/** `_reused_pixel_scale`. */
function reusedPixelScale(ctx: Record<string, any>, targetW: number): number {
  const cached = ctx.cached_raster_pixel_scale;
  if (cached !== null && cached !== undefined) return Number(cached);
  return targetW > 0 ? Number(required(ctx, "target_width_mm")) / targetW : 0.0;
}

const isInteger = (dtype: string) => /^u?int\d+$/.test(dtype);

/** `_load_reused_preview_analysis`. */
async function loadReusedPreviewAnalysis(ctx: Record<string, any>): Promise<[NpyArray, NpyArray, NpyArray] | null> {
  if (!ctx.reuse_preview_analysis) return null;
  const isRequired = previewAnalysisReuseIsRequired(ctx.reuse_preview_analysis);
  const { matched_rgb_path: rgbPath, mask_solid_path: maskPath, material_matrix_path: matrixPath } = ctx;
  if (!(rgbPath && maskPath && matrixPath)) {
    if (isRequired) throw new CachedPreviewAnalysisError("Required preview analysis artifacts are incomplete");
    return null;
  }
  let matchedRgb: NpyArray;
  let maskSolid: NpyArray;
  let materialMatrix: NpyArray;
  try {
    matchedRgb = loadNpy(await readFileBytes(rgbPath));
    maskSolid = loadNpy(await readFileBytes(maskPath));
    materialMatrix = loadNpy(await readFileBytes(matrixPath));
  } catch (error) {
    if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError)) throw error;
    if (isRequired) {
      throw new CachedPreviewAnalysisError("Required preview analysis artifact is unreadable");
    }
    log.warning("Preview analysis reuse failed; falling back to image processing", {
      event: "s02_preview_analysis_reuse_failed", error_type: error.name, error_message: error.message,
    });
    return null;
  }
  const same2 = (a: number[], b: number[]) => a[0] === b[0] && a[1] === b[1] && b.length === 2;
  const wellShaped = matchedRgb.shape.length === 3 && matchedRgb.shape[2] === 3
    && maskSolid.shape.length === 2 && materialMatrix.shape.length === 3 && materialMatrix.shape[2] > 0
    && same2(matchedRgb.shape, maskSolid.shape) && same2(materialMatrix.shape, maskSolid.shape);
  const validDtypes = matchedRgb.dtype === "uint8" && maskSolid.dtype === "bool" && isInteger(materialMatrix.dtype);
  if (!wellShaped || (isRequired && !validDtypes)) {
    if (isRequired) throw new CachedPreviewAnalysisError("Required preview analysis arrays are structurally incompatible");
    return null;
  }
  if (matchedRgb.dtype !== "uint8") {
    // astype(np.uint8), with NumPy's casts (asUint8Image, checked in casts.test.ts).
    matchedRgb = { dtype: "uint8", shape: matchedRgb.shape, data: asUint8Image(matchedRgb).data } as NpyArray;
  }
  if (maskSolid.dtype !== "bool") {
    // astype(bool): nonzero is True.
    const data = new Uint8Array(maskSolid.data.length);
    for (let i = 0; i < data.length; i++) data[i] = Number(maskSolid.data[i]) !== 0 ? 1 : 0;
    maskSolid = { dtype: "bool", shape: maskSolid.shape, data };
  }
  return [matchedRgb, maskSolid, materialMatrix];
}

export interface S02Dependencies {
  cv?: OpenCV;
  /** The compute task of a material archive's runtime build. */
  context?: TaskContext;
}

/**
 * The material-archive branch: the arrays of the preview analysis when they are reused, otherwise P03's
 * material-archive branch without replacements (S03 applies them after loading the confirmed arrays).
 */
async function runMaterialArchive(ctx: Record<string, any>, deps: S02Dependencies): Promise<Record<string, any>> {
  ctx.lut_metadata = null;
  const reuseStarted = performance.now();
  const reused = await loadReusedPreviewAnalysis(ctx);
  if (reused !== null) {
    const [matchedRgb, maskSolid, materialMatrix] = reused;
    const [targetH, targetW] = maskSolid.shape;
    const pixelScale = reusedPixelScale(ctx, targetW);
    ctx.matched_rgb = toImage(matchedRgb);
    ctx.material_matrix = materialMatrix;
    ctx.mask_solid = maskSolid;
    ctx.target_w = targetW;
    ctx.target_h = targetH;
    ctx.pixel_scale = pixelScale;
    ctx.mode_info = { mode: ctx.modeling_mode ?? null, lut_match_mode: "material_archive" };
    ctx.debug_data = null;
    ctx.lut_match_info = null;
    const elapsed = (performance.now() - reuseStarted) / 1000;
    (ctx._hifi_timings ??= {}).image_proc_s = elapsed;
    log.debug(
      `material archive preview analysis reused: ${elapsed.toFixed(3)}s, ${targetW}x${targetH}px, scale=${pixelScale}mm/px`,
      {
        event: "s02_preview_analysis_reused", duration_ms: Math.round(elapsed * 1e6) / 1e3, width: targetW,
        height: targetH, pixel_scale: pixelScale, mode: "material_archive",
      },
    );
    return ctx;
  }
  // Preview applies portable edits in P03; final generation owns them in S03.
  const analysis: Record<string, any> = await runMaterialArchiveBranch({ ...ctx, replacement_regions: null }, deps);
  analysis.replacement_regions = ctx.replacement_regions ?? null;
  // P03 keeps masks as ImageArrays; S02 hands mask_solid on as { dtype: "bool", shape, data }, like its LUT path
  // (S06 reads the shape).
  const mask = analysis.mask_solid;
  if (mask && typeof mask.dtype !== "string") {
    analysis.mask_solid = { dtype: "bool", shape: [mask.height, mask.width], data: mask.data };
  }
  return Object.assign(ctx, analysis);
}

export async function run(ctx: Record<string, any>, deps: S02Dependencies = {}): Promise<Record<string, any>> {
  if (ctx.material_source === "material_archive") return runMaterialArchive(ctx, deps);
  const actualLutPath = required(ctx, "actual_lut_path");
  const colorMode = required(ctx, "color_mode");
  const imagePath = required(ctx, "image_path");
  const targetWidthMm = required(ctx, "target_width_mm");
  let modelingMode = required(ctx, "modeling_mode") as ModelingMode;
  const settings = {
    lut_path: actualLutPath,
    color_mode: colorMode,
    hue_weight: ctx.hue_weight ?? 0.0,
    chroma_gate: ctx.chroma_gate ?? 15.0,
    color_layers: ctx.color_layers ?? null,
    layer_height_mm: ctx.layer_height_mm ?? null,
    model_enable: ctx.model_enable ?? false,
    model_only: ctx.model_only ?? false,
    model_threshold: ctx.model_threshold ?? null,
    model_margin: ctx.model_margin ?? null,
    use_lut_constrained: ctx.use_lut_constrained ?? false,
    auto_dynamic_range: ctx.auto_dynamic_range ?? false,
    svg_pixels_per_mm: "svg_pixels_per_mm" in ctx ? ctx.svg_pixels_per_mm : SVG_PIXELS_PER_MM_DEFAULT,
  };
  const quantizeColors = ctx.quantize_colors ?? 32;
  const blurKernel = ctx.blur_kernel ?? 0;
  const smoothSigma = ctx.smooth_sigma ?? 10;
  const enableCleanup = ctx.enable_cleanup ?? true;

  let lutMetadata = null;
  try {
    ({ metadata: lutMetadata } = await LUTManager.loadLutWithMetadata(actualLutPath));
  } catch (error) {
    // except Exception, but a site file that could not be loaded is not a damaged LUT (lutcore's rule).
    rethrowSiteErrors(error);
    log.warning(`Warning: Failed to load LUT metadata: ${message(error)}`, {
      event: "s02_lut_metadata_load_failed", error_type: typeName(error), error_message: message(error),
    });
  }
  ctx.lut_metadata = lutMetadata;

  const cv = deps.cv ?? await sharedOpenCV();
  const reuseStarted = performance.now();
  const reused = await loadReusedPreviewAnalysis(ctx);
  if (reused !== null) {
    const [matchedRgb, maskSolid, materialMatrix] = reused;
    const [targetH, targetW] = maskSolid.shape;
    const pixelScale = reusedPixelScale(ctx, targetW);
    let processor: LuminaImageProcessor;
    try {
      processor = await LuminaImageProcessor.create(cv, settings);
      processor.enable_cleanup = enableCleanup;
    } catch (error) {
      ctx.error = `[ERROR] Image processing failed: ${message(error)}`;
      return ctx;
    }
    ctx.matched_rgb = toImage(matchedRgb);
    ctx.material_matrix = materialMatrix;
    ctx.mask_solid = maskSolid;
    ctx.target_w = targetW;
    ctx.target_h = targetH;
    ctx.pixel_scale = pixelScale;
    ctx.mode_info = { mode: modelingMode };
    ctx.debug_data = null;
    ctx.processor = processor;
    ctx.lut_match_info = processor.last_match_info;
    const elapsed = (performance.now() - reuseStarted) / 1000;
    (ctx._hifi_timings ??= {}).image_proc_s = elapsed;
    log.debug(`preview analysis reused: ${elapsed.toFixed(3)}s, ${targetW}x${targetH}px, scale=${pixelScale}mm/px`, {
      event: "s02_preview_analysis_reused", duration_ms: Math.round(elapsed * 1e6) / 1e3, width: targetW,
      height: targetH, pixel_scale: pixelScale, mode: String(modelingMode),
    });
    return ctx;
  }

  const started = performance.now();
  let processor: LuminaImageProcessor;
  let result;
  try {
    processor = await LuminaImageProcessor.create(cv, settings);
    processor.enable_cleanup = enableCleanup;
    processor.enable_cloisonne = pyBool(ctx.enable_cloisonne);
    const filename = String(imagePath);
    result = await processor.processImage(
      { bytes: await readFileBytes(filename), filename }, targetWidthMm, modelingMode, quantizeColors, blurKernel,
      smoothSigma, ctx.target_height_mm ?? null,
    );
  } catch (error) {
    if (error instanceof CloisonneBudgetError) throw error;
    // except Exception, as upstream: an unported part is reported the same way.
    ctx.error = `[ERROR] Image processing failed: ${message(error)}`;
    return ctx;
  }
  const elapsed = (performance.now() - started) / 1000;
  (ctx._hifi_timings ??= {}).image_proc_s = elapsed;

  const [targetW, targetH] = result.dimensions;
  ctx.matched_rgb = toImage(result.matched_rgb);
  ctx.material_matrix = result.material_matrix;
  ctx.mask_solid = result.mask_solid;
  ctx.target_w = targetW;
  ctx.target_h = targetH;
  ctx.pixel_scale = result.pixel_scale;
  ctx.mode_info = result.mode_info;
  ctx.debug_data = result.debug_data ?? null;
  ctx.processor = processor;
  ctx.lut_match_info = processor.last_match_info;
  modelingMode = result.mode_info.mode;
  log.debug(`image_proc done: ${elapsed.toFixed(3)}s, ${targetW}x${targetH}px, scale=${result.pixel_scale}mm/px`, {
    event: "s02_image_proc_done", duration_ms: Math.round(elapsed * 1e6) / 1e3, width: targetW, height: targetH,
    pixel_scale: result.pixel_scale, mode: String(modelingMode),
  });
  return ctx;
}
