// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p01_preview_validation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// P01: checks the preview inputs, normalises modeling_mode and quantize_colors, resolves the LUT path and
// takes slot names and preview colours from the LUT's palette when it has one (otherwise both are None).
// Not ported: the material archive and the opacity check of vector SVGs (see input_validation_common.ts).
import { getLogger } from "../../api/structured_logging";
import { ColorSystem } from "../../config/color_system";
import { KeyError, OSError, PyTypeError, ValueError } from "../../engine/errors";
import { pyRepr } from "../../lib/py_builtins";
import { LUTManager } from "../../utils/lut_manager";
import {
  applyMaterialArchiveBranch, clampQuantizeColors, resolveLutPathOrError, shouldUseOpacitySafeSvgRasterFallback,
  validateVectorSvgInput,
} from "./input_validation_common";
import { buildPalettePreviewColors } from "./preview_color_utils";
import { previewColorMap } from "./pipeline_context";

const log = getLogger("core.pipeline.p01_preview_validation");

const MODELING_MODES = ["high-fidelity", "pixel", "vector", "color-card"];

/** `ModelingMode(value)`. */
export function toModelingMode(value: unknown): string {
  if (typeof value === "string" && MODELING_MODES.includes(value)) return value;
  throw new ValueError(`${pyRepr(value)} is not a valid ModelingMode`);
}

function required(ctx: Record<string, any>, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

export async function run(ctx: Record<string, any>): Promise<Record<string, any>> {
  const t0 = performance.now();
  const imagePath = required(ctx, "image_path");
  required(ctx, "lut_path");
  let modelingMode: unknown = ctx.modeling_mode ?? null;
  let quantizeColors = "quantize_colors" in ctx ? ctx.quantize_colors : 64;
  const colorMode = "color_mode" in ctx ? ctx.color_mode : "4-Color";
  const materialSource = ctx.material_source ?? "lut";

  if (imagePath === null || imagePath === undefined) {
    ctx.error = "[ERROR] Please upload an image";
    return ctx;
  }

  if (modelingMode === null || modelingMode === "none") {
    modelingMode = "high-fidelity";
    log.warning("modeling_mode was None, using default HIGH_FIDELITY");
  } else {
    modelingMode = toModelingMode(modelingMode);
  }
  quantizeColors = clampQuantizeColors(quantizeColors);

  if (await shouldUseOpacitySafeSvgRasterFallback(imagePath, colorMode, modelingMode)) {
    modelingMode = "high-fidelity";
    ctx.modeling_mode = modelingMode;
    ctx.svg_vector_opacity_fallback = true;
  }

  validateVectorSvgInput(ctx, imagePath, modelingMode as string);
  if (ctx.error) return ctx;

  if (materialSource === "material_archive") {
    const outcome = await applyMaterialArchiveBranch(ctx, { log, eventPrefix: "p01" });
    if (outcome === "error") return ctx;
    // P01 finalises modeling_mode and quantize_colors, normalised above (the helper does not see them).
    ctx.modeling_mode = modelingMode;
    ctx.quantize_colors = quantizeColors;
    (ctx._preview_timings ??= {}).p01_s = (performance.now() - t0) / 1000;
    return ctx;
  }

  const [actualLutPath, lutError] = resolveLutPathOrError(ctx, "[WARNING] Please select or upload calibration file");
  if (lutError !== null) {
    ctx.error = lutError;
    return ctx;
  }

  const colorConf = ColorSystem.get(colorMode);
  let previewColors: unknown = null;
  let slotNames: string[] | null = null;
  if (!("color_layers" in ctx)) ctx.color_layers = null;
  if (!("layer_height_mm" in ctx)) ctx.layer_height_mm = null;

  if ([".json", ".msgpack", ".npy", ".npz"].some((ext) => actualLutPath!.endsWith(ext))) {
    try {
      const { metadata } = await LUTManager.loadLutWithMetadata(actualLutPath!);
      if (ctx.color_layers === null || ctx.color_layers === undefined) ctx.color_layers = Number(metadata.max_color_layers);
      if (ctx.layer_height_mm === null || ctx.layer_height_mm === undefined) ctx.layer_height_mm = metadata.layer_height_mm;
      if (metadata.palette.length) {
        [slotNames, previewColors] = buildPalettePreviewColors(metadata.palette, colorConf);
        log.debug(`LUT/source: Using palette order: ${JSON.stringify(slotNames)}`, {
          event: "p01_lut_palette_order_loaded", count: slotNames.length,
        });
      } else {
        log.warning("Merged LUT has no palette, using default color_conf");
      }
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError
        || error instanceof KeyError)) throw error;
      log.warning(`Failed to extract palette from Merged LUT: ${error.message}`);
    }
  }

  ctx.actual_lut_path = actualLutPath;
  ctx.modeling_mode = modelingMode;
  ctx.quantize_colors = quantizeColors;
  ctx.preview_colors = previewColorMap(previewColors);
  ctx.slot_names = slotNames;
  const elapsed = (performance.now() - t0) / 1000;
  (ctx._preview_timings ??= {}).p01_s = elapsed;
  log.debug(`validation done: ${elapsed.toFixed(3)}s`, {
    event: "p01_validation_done", duration_ms: Math.round(elapsed * 1e6) / 1e3, mode: String(colorMode),
    quantize_colors: quantizeColors,
  });
  return ctx;
}
