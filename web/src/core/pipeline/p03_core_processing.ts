// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p03_core_processing.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// P03: quantization and LUT matching of the preview, through LuminaImageProcessor. The ctx keeps upstream's
// key names; image_path is a path of engine/storage. Like the other steps take them, uint8 images and bool
// masks are ImageArrays (a mask is a Uint8Array of 0 and 1) and material matrices are { dtype, shape, data }.
// Not ported yet (they throw NotPortedError): the
// material archive (material_source == "material_archive", which needs material_cache,
// material_lut_provider, material_lut_synthesis and material_dynamic_*), SVG input (svg_rasterizer), and
// replacement records with a source_scope (color_replay_scope, see s03_color_replacement).
// Predictive matching (model packages) fails inside LuminaImageProcessor until it is ported there.

import { getLogger } from "../../api/structured_logging";
import { readFileBytes } from "../../engine/storage";
import { pyBool, pyGet, pyGetItem } from "../../lib/py_builtins";
import { loadOpenCV, type OpenCV } from "../../wasm/opencv";
import { LuminaImageProcessor, type ModelingMode } from "../image_processing";
import { NotPortedError } from "./not_ported";
import type { ImageArray } from "../../lib/types";
import { setDefault, setItem, toImage } from "./pipeline_context";
import { applyLutColorReplacements, resolveReplayedColorReplacementJobs } from "./s03_color_replacement";

const log = getLogger("core.pipeline.p03_core_processing");

/** config.SVG_PIXELS_PER_MM_DEFAULT of upstream ec3df716. */
const SVG_PIXELS_PER_MM_DEFAULT = 10.0;

/** The keyword arguments of LuminaImageProcessor in upstream's P03, with the Python names. */
export interface P03ProcessorSettings {
  lut_path: string;
  color_mode: string;
  hue_weight: number;
  chroma_gate: number;
  color_layers: number | null;
  layer_height_mm: number | null;
  model_enable: boolean;
  model_only: boolean;
  model_threshold: number | null;
  model_margin: number | null;
  use_lut_constrained: boolean;
  auto_dynamic_range: boolean;
  svg_pixels_per_mm: number | null;
}

export type ProcessorFactory = (cv: OpenCV, settings: P03ProcessorSettings) => Promise<LuminaImageProcessor>;

export interface P03Dependencies {
  /** OpenCV; loaded once when it is not given. */
  cv?: OpenCV;
  /** Makes the processor (and loads its LUT). LuminaImageProcessor.create by default. */
  createProcessor?: ProcessorFactory;
}

let openCV: Promise<OpenCV> | null = null;
const sharedOpenCV = (): Promise<OpenCV> => (openCV ??= loadOpenCV());

/** LuminaImageProcessor.create, which loads the LUT with load_lut. */
const defaultFactory: ProcessorFactory = (cv, settings) => LuminaImageProcessor.create(cv, settings);

/**
 * P03: puts matched_rgb, material_matrix, their original_* aliases, mask_solid, target_w, target_h,
 * pixel_scale, debug_data, quantized_image, original_quantized_image and lut_match_info in the ctx, which is
 * returned. Missing required keys are a KeyError.
 */
export async function run<T extends Record<string, any>>(ctx: T, deps: P03Dependencies = {}): Promise<T> {
  // ---- Material-archive branch ----
  if (pyGet(ctx, "material_source") === "material_archive") {
    throw new NotPortedError(
      "P03 for a material archive is not ported yet: it needs material_cache, material_lut_provider, " +
        "material_lut_synthesis and material_dynamic_*",
    );
  }
  const t0 = performance.now();

  // ---- Required inputs ----
  const actualLutPath = pyGetItem(ctx, "actual_lut_path");
  const colorMode = pyGetItem(ctx, "color_mode");
  const hueWeight = pyGet(ctx, "hue_weight", 0.0);
  const chromaGate = pyGet(ctx, "chroma_gate", 15.0);
  const imagePath = pyGetItem(ctx, "image_path");
  const targetWidthMm = pyGetItem(ctx, "target_width_mm");
  const modelingMode = pyGetItem(ctx, "modeling_mode") as ModelingMode;
  const quantizeColors = pyGetItem(ctx, "quantize_colors");
  const enableCleanup = pyGet(ctx, "enable_cleanup", true);

  // ---- Core processing ----
  const cv = deps.cv ?? await sharedOpenCV();
  const processor = await (deps.createProcessor ?? defaultFactory)(cv, {
    lut_path: actualLutPath,
    color_mode: colorMode,
    hue_weight: hueWeight,
    chroma_gate: chromaGate,
    color_layers: pyGet(ctx, "color_layers"),
    layer_height_mm: pyGet(ctx, "layer_height_mm"),
    model_enable: pyGet(ctx, "model_enable", false),
    model_only: pyGet(ctx, "model_only", false),
    model_threshold: pyGet(ctx, "model_threshold"),
    model_margin: pyGet(ctx, "model_margin"),
    use_lut_constrained: pyGet(ctx, "use_lut_constrained", false),
    auto_dynamic_range: pyGet(ctx, "auto_dynamic_range", false),
    svg_pixels_per_mm: pyGet(ctx, "svg_pixels_per_mm", SVG_PIXELS_PER_MM_DEFAULT),
  });
  processor.enable_cleanup = enableCleanup;

  const filename = String(imagePath);
  if (filename.toLowerCase().endsWith(".svg")) {
    throw new NotPortedError("P03 for an SVG image is not ported yet: it needs svg_rasterizer");
  }
  const result = await processor.processImage(
    { bytes: await readFileBytes(filename), filename },
    targetWidthMm,
    modelingMode,
    quantizeColors,
    0,
    10,
  );

  // ---- Results ----
  // Images and masks become ImageArrays, as the other steps take them; arrays that were the same stay the same.
  const images = new Map<object, ImageArray<any>>();
  const image = (value: { dtype: string; shape: number[]; data: any }): ImageArray<any> => {
    if (!images.has(value)) images.set(value, toImage(value));
    return images.get(value)!;
  };
  let matchedRgb = image(result.matched_rgb);
  const materialMatrix = result.material_matrix;
  const maskSolid = image(result.mask_solid);
  const [targetW, targetH] = result.dimensions;
  const quantizedImage = result.quantized_image ? image(result.quantized_image) : null;
  const debugData = result.debug_data
    ? {
      ...result.debug_data,
      quantized_image: image(result.debug_data.quantized_image),
      bilateral_filtered: image(result.debug_data.bilateral_filtered),
      sharpened: image(result.debug_data.sharpened),
    }
    : null;

  // The pristine arrays are the same arrays unless replacements are replayed (np.asarray does not copy).
  // Then they are copies, and only portable whole-image mappings are replayed into the current preview.
  const hasPortableReplacements = pyBool(pyGet(ctx, "replacement_regions")) && quantizedImage !== null;
  const originalMatchedRgb = hasPortableReplacements ? { ...matchedRgb, data: matchedRgb.data.slice() } : matchedRgb;
  const originalMaterialMatrix = hasPortableReplacements
    ? { ...materialMatrix, shape: [...materialMatrix.shape], data: materialMatrix.data.slice() } as typeof materialMatrix
    : materialMatrix;
  if (hasPortableReplacements) {
    const replacements = resolveReplayedColorReplacementJobs(
      pyGet(ctx, "replacement_regions"), matchedRgb, quantizedImage, maskSolid,
    );
    if (replacements.length > 0) {
      matchedRgb = applyLutColorReplacements(processor, matchedRgb, materialMatrix, replacements);
    }
  }

  // ---- Output ----
  setItem(ctx, "matched_rgb", matchedRgb);
  setItem(ctx, "material_matrix", materialMatrix);
  setItem(ctx, "original_matched_rgb", originalMatchedRgb);
  setItem(ctx, "height_identity_rgb", originalMatchedRgb);
  setItem(ctx, "original_material_matrix", originalMaterialMatrix);
  setItem(ctx, "mask_solid", maskSolid);
  setItem(ctx, "target_w", targetW);
  setItem(ctx, "target_h", targetH);
  setItem(ctx, "pixel_scale", result.pixel_scale ?? null);
  setItem(ctx, "debug_data", debugData);
  setItem(ctx, "quantized_image", quantizedImage);
  if (quantizedImage !== null) setItem(ctx, "original_quantized_image", quantizedImage);
  setItem(ctx, "lut_match_info", processor.last_match_info ?? null);
  const elapsed = (performance.now() - t0) / 1000;
  setItem(setDefault(ctx, "_preview_timings", {}), "p03_s", elapsed);
  log.debug(`core_processing done: ${elapsed.toFixed(3)}s`, {
    event: "p03_core_processing_done",
    duration_ms: Math.round(elapsed * 1000 * 1000) / 1000,
  });
  return ctx;
}
