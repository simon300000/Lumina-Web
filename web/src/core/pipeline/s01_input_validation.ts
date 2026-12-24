// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s01_input_validation.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// S01: checks the inputs, resolves the LUT path, the colour system, the slot names and preview colours (from the
// LUT's palette when it has one), the backing ids and the coating material, and detects SVG vector input.
// SVG files whose paint effects only the rasterizer can draw, and cloisonné from SVG files, use high fidelity.
import { getLogger } from "../../api/structured_logging";
import { ColorSystem } from "../../config/color_system";
import type { LUTMetadata } from "../../config/lut_metadata";
import {
  AttributeError, KeyError, OSError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors";
import type { TaskContext } from "../../engine/tasks";
import { pyBool } from "../../lib/py_builtins";
import { LUTManager } from "../../utils/lut_manager";
import { CloisonneHoleCompensationError } from "../errors";
import { configureCoatingMaterial } from "../export_materials";
import {
  applyMaterialArchiveBranch, resolveLutPathOrError, resolveSvgPipelineMode, validateVectorSvgInput,
} from "./input_validation_common";
import { buildLutMaterialTypes, buildPalettePreviewColors } from "./preview_color_utils";
import { previewColorMap } from "./pipeline_context";

const log = getLogger("core.pipeline.s01_input_validation");

/** S01_HANDLED_ERRORS. */
export const isS01HandledError = (error: unknown): error is Error =>
  [ValueError, PyTypeError, KeyError, AttributeError, OSError, RuntimeError].some((type) => error instanceof type);

const DISPLAY_NAMES: Record<string, string> = {
  "high-fidelity": "High-Fidelity", pixel: "Pixel Art", vector: "Vector", "color-card": "Color Card",
};

function required(ctx: Record<string, any>, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

export interface LutPaletteResult {
  colorConf: ReturnType<typeof ColorSystem.get>;
  slotNames: string[];
  previewColors: unknown;
  metadata: LUTMetadata | null;
}

/**
 * The colour system, slot names and preview colours of a LUT, as S01 (and P02) resolve them: from the LUT's
 * palette when it has one. Also fills color_layers and layer_height_mm from the metadata when they are None.
 */
export async function resolveLutPalette(
  ctx: Record<string, any>, actualLutPath: string, colorMode: string, eventPrefix: string,
): Promise<LutPaletteResult> {
  const colorConf = ColorSystem.get(colorMode);
  let metadata: LUTMetadata | null = null;
  let slotNames: string[] = colorConf.slots;
  let previewColors: unknown = colorConf.preview;
  if ([".json", ".msgpack", ".npy", ".npz"].some((ext) => actualLutPath.endsWith(ext))) {
    try {
      ({ metadata } = await LUTManager.loadLutWithMetadata(actualLutPath));
      if (ctx.color_layers === null || ctx.color_layers === undefined) ctx.color_layers = Number(metadata.max_color_layers);
      if (ctx.layer_height_mm === null || ctx.layer_height_mm === undefined) ctx.layer_height_mm = metadata.layer_height_mm;
      if (metadata.palette.length) {
        const [names, colors] = buildPalettePreviewColors(metadata.palette, colorConf);
        slotNames = names;
        previewColors = colors;
        log.debug(`Source palette order: ${JSON.stringify(names)}`, {
          event: `${eventPrefix}_lut_palette_order_loaded`, count: names.length,
        });
      }
    } catch (error) {
      if (!isS01HandledError(error)) throw error;
      log.warning(`Failed to extract palette from Merged LUT: ${error.message}`);
      slotNames = colorConf.slots;
      previewColors = colorConf.preview;
    }
  }
  return { colorConf, slotNames, previewColors, metadata };
}

export async function run(
  ctx: Record<string, any>, deps: { context?: Pick<TaskContext, "threads"> } = {},
): Promise<Record<string, any>> {
  const t0 = performance.now();
  const imagePath = required(ctx, "image_path");
  required(ctx, "lut_path");
  const colorMode = required(ctx, "color_mode");
  let modelingMode = required(ctx, "modeling_mode");
  const materialSource = ctx.material_source ?? "lut";

  if (pyBool(ctx.enable_cloisonne) && pyBool(ctx.svg_hole_compensation_enabled)) {
    throw new CloisonneHoleCompensationError();
  }
  if (pyBool(ctx.enable_cloisonne) && modelingMode === "vector" && String(imagePath).toLowerCase().endsWith(".svg")) {
    modelingMode = "high-fidelity";
  }
  modelingMode = await resolveSvgPipelineMode(ctx, modelingMode, deps.context?.threads);
  ctx.modeling_mode = modelingMode;

  if (imagePath === null || imagePath === undefined) {
    ctx.error = "[ERROR] Please upload an image";
    return ctx;
  }

  validateVectorSvgInput(ctx, imagePath, modelingMode);
  if (ctx.error) return ctx;

  if (materialSource === "material_archive") {
    const outcome = await applyMaterialArchiveBranch(ctx, { log, eventPrefix: "s01" });
    if (outcome === "error") return ctx;
    // Fall through to the common backing and vector checks below.
  } else {
    const [actualLutPath, lutError] = resolveLutPathOrError(
      ctx, "[WARNING] Please select or upload a .npy calibration file!",
    );
    if (lutError !== null) {
      ctx.error = lutError;
      return ctx;
    }
    ctx.actual_lut_path = actualLutPath;
    if (!("color_layers" in ctx)) ctx.color_layers = null;
    if (!("layer_height_mm" in ctx)) ctx.layer_height_mm = null;
  }

  const rawSeparate = ctx.separate_backing ?? false;
  const separateBacking = rawSeparate === null ? false : pyBool(rawSeparate);
  let backingColorId = ctx.backing_color_id ?? 0;
  if (materialSource === "material_archive" && (ctx.material_backing_material_index ?? null) === null) {
    backingColorId = "material_base_channel_idx" in ctx ? ctx.material_base_channel_idx : backingColorId;
  }
  let separateBackingColorId = "separate_backing_color_id" in ctx ? ctx.separate_backing_color_id : backingColorId;
  if (separateBackingColorId === null || separateBackingColorId === undefined) separateBackingColorId = backingColorId;
  if (separateBacking) {
    backingColorId = -2;
    log.debug("Backing separation enabled: backing will be a separate object", {
      event: "s01_backing_separation_resolved", separate_backing: true, separate_backing_color_id: separateBackingColorId,
    });
  } else {
    log.debug(`Backing separation disabled: backing merged with first layer (backing_color_id=${backingColorId})`, {
      event: "s01_backing_separation_resolved", separate_backing: false, backing_color_id: backingColorId,
    });
  }
  ctx.separate_backing = separateBacking;
  ctx.backing_color_id = backingColorId;
  ctx.separate_backing_color_id = separateBackingColorId;

  log.debug("conversion parameters resolved", {
    event: "s01_conversion_parameters_resolved",
    mode: DISPLAY_NAMES[modelingMode] ?? modelingMode,
    quantize_colors: Math.trunc(ctx.quantize_colors ?? 32),
    blur_kernel: Math.trunc(ctx.blur_kernel ?? 0),
    smooth_sigma: Math.trunc(ctx.smooth_sigma ?? 10),
  });

  // Colour system (LUT branch only).
  if (materialSource !== "material_archive") {
    const actualLutPath = String(ctx.actual_lut_path);
    log.debug(`LUT: ${actualLutPath}`, { event: "s01_lut_path_resolved", path: actualLutPath });
    const { colorConf, slotNames, previewColors, metadata } = await resolveLutPalette(ctx, actualLutPath, colorMode, "s01");
    ctx.color_conf = colorConf;
    ctx.slot_names = slotNames;
    ctx.preview_colors = previewColorMap(previewColors);
    ctx.material_types = buildLutMaterialTypes(metadata, slotNames);
  }

  configureCoatingMaterial(ctx);
  const finalSlots = ctx.slot_names as string[];
  const finalPreview = ctx.preview_colors;
  const previewCount = finalPreview instanceof Map ? finalPreview.size : Object.keys(finalPreview ?? {}).length;
  log.debug("final palette resolved", {
    event: "s01_palette_resolved", slot_count: finalSlots.length, preview_color_count: previewCount,
  });

  const numMaterials = finalSlots.length;
  if (backingColorId !== -2 && (backingColorId < 0 || backingColorId >= numMaterials)) {
    log.warning(`Invalid backing_color_id=${backingColorId}, using default (0)`);
    ctx.backing_color_id = 0;
  }

  const elapsed = (performance.now() - t0) / 1000;
  const timings = ctx._hifi_timings ?? {};
  timings.input_val_s = elapsed;
  ctx._hifi_timings = timings;
  log.debug(`done: ${elapsed.toFixed(3)}s`, {
    event: "s01_done", duration_ms: Math.round(elapsed * 1e6) / 1e3, mode: DISPLAY_NAMES[modelingMode] ?? modelingMode,
    slot_count: finalSlots.length,
  });
  return ctx;
}
