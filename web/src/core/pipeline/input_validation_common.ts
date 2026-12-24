// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/_input_validation_common.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Shared input checks of S01 (raster) and P01 (preview).
import type { Logger } from "../../api/structured_logging";
import { FileNotFoundError, PyTypeError, ValueError } from "../../engine/errors";
import { formatFixed, pyBool, pyFloatValue, pyInt, pyRepr, pyStr } from "../../lib/py_builtins";
import { ALLOWED_GRID_RESOLUTIONS, DEFAULT_GRID_RESOLUTION } from "../material_cache";
import type { MaterialParams } from "../material_color_solver";
import { loadMaterials } from "../material_lut_provider";
import {
  buildMaterialPreviewColors, buildMaterialSlotNames, captureLockedMaterialRevisions,
  inferMaterialArchiveBaseChannelIdx, materialOutputNames, verifyLockedMaterialRevisions, withIndependentBacking,
} from "../material_lut_synthesis";
import { svgVectorRequiresRasterCompositing } from "../native_svg_adapter";
import type { ExportPlan } from "../print_layers";
import { previewColorMap } from "./pipeline_context";

export const VECTOR_NATIVE_REQUIRES_SVG_DETAIL =
  "⚠️ Vector Native mode requires SVG files!\n\n" +
  "Your file is not an SVG. Please either:\n" +
  "• Upload an SVG file, or\n" +
  "• Switch to 'High-Fidelity' or 'Pixel Art' mode";

/**
 * `_resolve_svg_pipeline_mode`: high fidelity, without hole compensation, for an SVG in vector mode whose paint
 * effects only the rasterizer can draw. `threads` are those of the task.
 */
export async function resolveSvgPipelineMode(
  ctx: Record<string, any>, modelingMode: string, threads?: number,
): Promise<string> {
  if (await svgVectorRequiresRasterCompositing(ctx.image_path, modelingMode, { threads })) {
    ctx.svg_hole_compensation_enabled = false;
    return "high-fidelity";
  }
  return modelingMode;
}

/** `_validate_vector_svg_input`: sets ctx.is_svg_vector, and ctx.error for a non-SVG in vector mode. */
export function validateVectorSvgInput(ctx: Record<string, any>, imagePath: unknown, modelingMode: string): boolean {
  const isSvg = typeof imagePath === "string" && imagePath.toLowerCase().endsWith(".svg");
  const isSvgVector = modelingMode === "vector" && isSvg;
  ctx.is_svg_vector = isSvgVector;
  if (modelingMode === "vector" && !isSvgVector && typeof imagePath === "string" && !isSvg) {
    ctx.error = VECTOR_NATIVE_REQUIRES_SVG_DETAIL;
  }
  return isSvgVector;
}

/** `_clamp_quantize_colors`: [8, 8192]. */
export function clampQuantizeColors(value: number): number {
  return Math.max(8, Math.min(8192, Math.trunc(value)));
}

/** `_resolve_lut_path_or_error`: [path, null] or [null, error message]. */
export function resolveLutPathOrError(ctx: Record<string, any>, errorPrefix: string): [string | null, string | null] {
  const lutPath = ctx.lut_path;
  if (lutPath === null || lutPath === undefined) return [null, errorPrefix];
  if (typeof lutPath === "string") return [lutPath, null];
  if (typeof lutPath === "object" && "name" in lutPath) return [lutPath.name, null];
  return [null, "[ERROR] Invalid LUT file format"];
}

/**
 * `_apply_material_archive_branch`: the shared `material_source == "material_archive"` block of S01 and P01.
 * Updates ctx in place and returns "validated", or writes ctx.error and returns "error". `log` is the caller's
 * logger and `eventPrefix` is "s01" or "p01".
 */
export async function applyMaterialArchiveBranch(
  ctx: Record<string, any>,
  { log, eventPrefix, defaultLayerCount = 5, defaultLayerHeightMm = 0.08 }: {
    log: Logger; eventPrefix: string; defaultLayerCount?: number; defaultLayerHeightMm?: number;
  },
): Promise<"error" | "validated"> {
  const selectedMaterials = (pyBool(ctx.selected_materials) ? ctx.selected_materials : []) as string[];
  if (!pyBool(selectedMaterials)) {
    ctx.error = "[ERROR] No materials selected for material-archive mode";
    return "error";
  }

  const backing = ctx.material_backing_material_dir_name;
  let outputNames: string[];
  let materials: readonly MaterialParams[];
  try {
    outputNames = materialOutputNames(selectedMaterials, backing);
    materials = await loadMaterials(outputNames, pyBool(ctx.materials_dir) ? { materialsDir: ctx.materials_dir } : {});
  } catch (error) {
    if (error instanceof FileNotFoundError || error instanceof ValueError) {
      ctx.error = `[ERROR] Failed to load materials: ${pyStr(error)}`;
      return "error";
    }
    throw error;
  }

  ctx.selected_material_revisions_captured = captureLockedMaterialRevisions(materials);
  const lockedRevisions = ctx.selected_material_revisions;
  if (Array.isArray(lockedRevisions) && lockedRevisions.length > 0) {
    const mismatch = verifyLockedMaterialRevisions(lockedRevisions, materials);
    if (mismatch !== null) {
      ctx.error = `[ERROR] ${mismatch}`;
      return "error";
    }
  }

  const slotNames = buildMaterialSlotNames(materials);
  const previewColors = buildMaterialPreviewColors(materials);
  const baseChannelIdx = inferMaterialArchiveBaseChannelIdx(selectedMaterials, slotNames, previewColors);
  const colorConf = {
    name: "Material",
    slots: slotNames,
    preview: previewColors,
    map: Object.fromEntries(slotNames.map((name, index) => [name, index])),
  };
  const fixedMaterialLayerCount = Number(pyInt(pyBool(ctx.material_layer_count) ? ctx.material_layer_count : defaultLayerCount));
  const materialLayerCount = pyBool(ctx.material_dynamic_layer_count_enabled ?? false)
    ? Number(pyInt(pyBool(ctx.material_max_layer_count) ? ctx.material_max_layer_count : 10))
    : fixedMaterialLayerCount;
  const materialLayerHeight = pyFloatValue(pyBool(ctx.material_layer_height_mm) ? ctx.material_layer_height_mm : defaultLayerHeightMm);

  ctx.actual_lut_path = "__material_archive__";
  ctx.color_conf = colorConf;
  ctx.slot_names = slotNames;
  // A dict, like every material_types: S09 and the 3MF writer take a Map.
  ctx.material_types = new Map(slotNames.map((name, index) => [name, materials[index]!.material_type]));
  ctx.preview_colors = previewColorMap(previewColors);
  ctx.color_layers = materialLayerCount;
  ctx.layer_height_mm = materialLayerHeight;
  ctx.material_base_channel_idx = baseChannelIdx;
  if (outputNames.length > selectedMaterials.length) {
    // The backing has its own slot after the materials of the recipes, and takes no part in the colour matching.
    ctx.material_base_channel_idx = selectedMaterials.length;
    materials = pyBool(ctx.material_dynamic_layer_count_enabled)
      ? withIndependentBacking(materials, backing) : materials.slice(0, -1);
  }
  ctx._material_params = materials;
  ctx.material_source = "material_archive";

  // Normalise the opt-in exhaustive-cache grid_resolution: None or an unsupported value falls back to the default.
  const requestedGrid = ctx.material_grid_resolution ?? null;
  let resolvedGrid: number;
  if (requestedGrid === null) {
    resolvedGrid = DEFAULT_GRID_RESOLUTION;
  } else {
    let requestedGridInt: number | null;
    try {
      requestedGridInt = Number(pyInt(requestedGrid));
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      requestedGridInt = null;
    }
    if (requestedGridInt !== null && ALLOWED_GRID_RESOLUTIONS.includes(requestedGridInt)) {
      resolvedGrid = requestedGridInt;
    } else {
      log.warning(
        "material_archive mode: ignoring unsupported " +
        `material_grid_resolution=${pyRepr(requestedGrid)}, falling back to default=${DEFAULT_GRID_RESOLUTION}`,
      );
      resolvedGrid = DEFAULT_GRID_RESOLUTION;
    }
  }
  ctx.grid_resolution = resolvedGrid;

  log.debug(
    `material_archive mode: ${materials.length} materials, ${materialLayerCount} layers, ` +
    `${formatFixed(materialLayerHeight, 2)} mm/layer, grid=${resolvedGrid}`,
    {
      event: `${eventPrefix}_material_archive_validated`,
      count: materials.length,
      layer_count: materialLayerCount,
      layer_height_mm: materialLayerHeight,
      grid_resolution: resolvedGrid,
    },
  );
  return "validated";
}

/**
 * `planar_materials()`: the selected archives of a single planar project, including unused slots, for the
 * material list of the 3MF; null for every other project.
 */
export function planarMaterials(
  ctx: Record<string, any>, plan: Pick<ExportPlan, "splitBacking" | "relief" | "surface">,
  piecePath: string | null = null,
): readonly MaterialParams[] | null {
  const mode = pyStr(ctx.modeling_mode ?? null).toLowerCase().replaceAll("_", "-");
  if (
    (ctx.embed_lumina_materials_metadata !== undefined && !pyBool(ctx.embed_lumina_materials_metadata))
    || ctx.material_source !== "material_archive"
    || pyBool(ctx.is_color_card)
    || mode === "color-card"
    || piecePath || pyBool(ctx.export_only_3mf_path) || pyBool(ctx.batch_preview)
    || plan.splitBacking || pyBool(ctx.separate_backing) || pyBool(ctx.material_backing_material_dir_name)
    || plan.relief || plan.surface || pyBool(ctx.enable_relief)
  ) {
    return null;
  }
  return ctx._material_params ?? null;
}
