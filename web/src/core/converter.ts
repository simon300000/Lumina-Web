// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/converter.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The entry points of the raster pipeline: convert_image_to_3d, generate_preview_cached and
// build_image_model_context. Parameters keep the Python names and defaults. The helpers that converter.py
// re-exports from the pipeline steps are imported from those steps directly.
// Not ported: the preview update helpers after generate_preview_cached (routes have their own), workshop_form_plan
// (workshop) and managed_download (the desktop print library).

import { getLogger } from "../api/structured_logging";
import { ColorSystem } from "../config/color_system";
import { readFileBytes } from "../engine/storage";
import { loadNpy } from "../lib/npy";
import { pyBool, pyIntNumber } from "../lib/py_builtins";
import { PyTypeError, ValueError } from "../engine/errors";
import { inferMaterialArchiveBaseChannelIdx, materialOutputNames } from "./material_lut_synthesis";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "./material_dynamic_errors";
import {
  type PipelineContext, type PipelineEnvironment, runPreviewPipeline, runRasterPipeline,
} from "./pipeline/coordinator";
// Registers the SVG vector branches with the coordinator (setVectorBranches), as upstream's coordinator imports
// core.pipeline.vector_branch.
import "./pipeline/vector_branch.ts";

const log = getLogger("core.converter");

/** Re-raises a typed dynamic-layer failure that a step kept in the context. */
function raiseDynamicMaterialPipelineError(ctx: PipelineContext): void {
  const failure = ctx.material_dynamic_layer_error?.exception;
  if (failure instanceof DynamicMaterialCandidateError || failure instanceof DynamicMaterialSolverError) throw failure;
}

/** _resolve_material_archive_backing_color_id: the backing slot of a material archive. */
export function resolveMaterialArchiveBackingColorId(
  selectedMaterials: readonly string[] | null,
  materialBackingMaterialIndex: unknown,
): number {
  if (materialBackingMaterialIndex === null || materialBackingMaterialIndex === undefined) {
    return inferMaterialArchiveBaseChannelIdx(Array.isArray(selectedMaterials) ? [...selectedMaterials] : [], [], {});
  }
  let backingColorId: number;
  try {
    backingColorId = pyIntNumber(materialBackingMaterialIndex);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) {
      throw new ValueError("material_backing_material_index must be an integer", { cause: error });
    }
    throw error;
  }
  if (backingColorId < 0) throw new ValueError("material_backing_material_index must be >= 0");
  const hasSelection = pyBool(selectedMaterials);
  if (hasSelection && backingColorId >= selectedMaterials!.length) {
    throw new ValueError("material_backing_material_index is outside selected_materials range");
  }
  if (!hasSelection && backingColorId !== 0) {
    throw new ValueError("material_backing_material_index requires selected_materials");
  }
  return backingColorId;
}

/**
 * _resolve_converter_backing_color_ids: the board and separate-backing slots. A material archive with an
 * explicit backing index overrides backing_color_id, and gives the separate backing slot when there is none.
 */
export function resolveConverterBackingColorIds(
  materialSource: string,
  selectedMaterials: readonly string[] | null,
  materialBackingMaterialIndex: number | null,
  backingColorId: number,
  separateBackingColorId: number | null,
): [number, number | null] {
  if (materialSource === "material_archive" && materialBackingMaterialIndex !== null) {
    backingColorId = resolveMaterialArchiveBackingColorId(selectedMaterials, materialBackingMaterialIndex);
  }
  if (materialSource === "material_archive" && separateBackingColorId === null) {
    separateBackingColorId = resolveMaterialArchiveBackingColorId(selectedMaterials, materialBackingMaterialIndex);
  }
  return [backingColorId, separateBackingColorId];
}

/** convert_image_to_3d's parameters and defaults, in the order of its context. */
export const CONVERT_DEFAULTS = {
  image_path: undefined as unknown as string,
  lut_path: undefined as unknown,
  target_width_mm: undefined as unknown as number,
  spacer_thick: undefined as unknown as number,
  structure_mode: undefined as unknown as string,
  color_mode: undefined as unknown as string,
  add_loop: undefined as unknown as boolean,
  loop_width: undefined as unknown as number,
  loop_length: undefined as unknown as number,
  loop_hole: undefined as unknown as number,
  loop_pos: undefined as unknown,
  modeling_mode: "vector" as string,
  color_layers: null as number | null,
  layer_height_mm: null as number | null,
  model_enable: false,
  model_only: false,
  model_threshold: null as number | null,
  model_margin: null as number | null,
  quantize_colors: 32,
  blur_kernel: 0,
  smooth_sigma: 10,
  color_replacements: null as unknown,
  replacement_regions: null as unknown,
  recipe_overrides: null as unknown,
  recipe_override_masks_path: null as string | null,
  backing_color_id: 0,
  separate_backing_color_id: null as number | null,
  separate_backing: false,
  enable_relief: false,
  color_height_map: null as unknown,
  height_mode: "color",
  heightmap_path: null as string | null,
  heightmap_max_height: null as number | null,
  enable_cleanup: true,
  enable_outline: false,
  outline_width: 2.0,
  enable_cloisonne: false,
  wire_width_mm: 0.4,
  wire_height_mm: 0.4,
  free_color_set: null as unknown,
  enable_coating: false,
  coating_height_mm: 0.08,
  coating_material: null as Record<string, string> | null,
  backing_output: "same_project",
  hue_weight: 0.0,
  chroma_gate: 15.0,
  matched_rgb_path: null as string | null,
  mask_solid_path: null as string | null,
  backing_mask_path: null as string | null,
  quantized_image_path: null as string | null,
  material_matrix_path: null as string | null,
  reuse_preview_analysis: false,
  cached_raster_pixel_scale: null as number | null,
  preview_glb_path: null as string | null,
  vector_parse_clip_cache_path: null as string | null,
  piece_boundary_geometry_path: null as string | null,
  disable_material_dilation: true,
  loop_angle: 0.0,
  loop_offset_x: 0.0,
  loop_offset_y: 0.0,
  loop_position_preset: "top-center" as string | null,
  printer_id: "bambu-h2d",
  slicer: "BambuStudio",
  nozzle_size: "0.4",
  device_profile_id: null as string | null,
  build_plate_id: null as string | null,
  external_spool_material: null as string | null,
  native_filament_profiles: null as Record<string, string> | ReadonlyMap<string, string> | null,
  custom_3mf_template_id: null as string | null,
  enable_base_layer_height_modifier: true,
  center_on_bed: true,
  relief_global_max_height: null as number | null,
  enable_fridge_magnet: false,
  fridge_magnets: null as unknown,
  material_source: "lut",
  selected_materials: null as string[] | null,
  materials_dir: null as string | null,
  material_layer_count: null as number | null,
  material_layer_height_mm: null as number | null,
  material_grid_resolution: null as number | null,
  material_backing_material_index: null as number | null,
  use_lut_constrained: false,
  auto_dynamic_range: false,
  high_precision_3d_preview: false,
  svg_pixels_per_mm: 10.0,
  backing_infill_density_percent: 100,
  enable_wipe_tower_auto_placement: true,
  height_identity_rgb_path: null as string | null,
  original_matched_rgb_path: null as string | null,
  original_material_matrix_path: null as string | null,
  edit_projection: null as Record<string, unknown> | null,
  final_material_matrix_is_authoritative: false,
  final_material_matrix_authority_mask_path: null as string | null,
  cover_source_path: null as string | null,
  export_transform_metadata: null as Record<string, unknown> | null,
  export_only_3mf_path: null as string | null,
  material_dynamic_layer_count_enabled: false,
  material_min_layer_count: 5,
  material_max_layer_count: 10,
  material_delta_e00_tolerance: 0.5,
  svg_hole_compensation_enabled: false,
  svg_hole_max_area_mm2: 0.5,
  svg_hole_max_width_mm: 0.1,
  batch_preview: false,
  face_orientation: null as "down" | "up" | null,
  /** null: like enable_outline, with the same width. */
  enable_inner_outline: null as boolean | null,
  inner_outline_width: 2.0,
  cloisonne_fill_mode: "printed" as string,
  cloisonne_wire_profile: "bevel" as string,
  cloisonne_wire_source: "palette" as string,
  cloisonne_wire_map_path: null as string | null,
  cloisonne_tiled_export: false,
  cloisonne_wire_map_box: null as readonly [number, number, number, number] | null,
  cloisonne_wire_map_invert: false,
  cloisonne_enamel_mode: "auto" as string,
  /** The outline also replaces the backing under it, even with a separate backing. */
  outline_through_backing: false,
  /** The part of the whole image that a tile or puzzle piece shows, for the outline. */
  frame_crop: null as Record<string, unknown> | null,
  target_height_mm: null as number | null,
  selected_material_revisions: null as readonly Record<string, unknown>[] | null,
  embed_lumina_materials_metadata: true,
  /** The material of a backing that is not one of the recipe materials; it gets the slot after them. */
  material_backing_material_dir_name: null as string | null,
};
const REQUIRED = ["image_path", "lut_path", "target_width_mm", "spacer_thick", "structure_mode", "color_mode",
  "add_loop", "loop_width", "loop_length", "loop_hole", "loop_pos"] as const;

export type ConvertParams = Partial<typeof CONVERT_DEFAULTS> & { progress?: PipelineContext["progress"] };
export type ConvertResult = [
  threemfPath: string | null, glbPath: string | null, preview: unknown, statusMessage: string, recipePath: string | null,
];

/** Runs the raster pipeline for callers that need the scene, possibly stopping after a step. */
export async function buildImageModelContext(
  params: PipelineContext,
  stopAfterStep: string | null = null,
  env: PipelineEnvironment = {},
): Promise<PipelineContext> {
  const ctx: PipelineContext = { ...params, progress: params.progress ?? null };
  // The API makes its own GLB preview, so the vector branch does not need a 2D preview.
  ctx.need_2d_preview = false;
  ctx.cover_source_path = ctx.cover_source_path || ctx.image_path;
  if (stopAfterStep) ctx.stop_after_step = stopAfterStep;
  return runRasterPipeline(ctx, undefined, undefined, env);
}

/**
 * Converts an image to a 3D model: [3mf path, glb path, preview image, status message, recipe path].
 * `env.context` is the running compute task, if there is one.
 */
export async function convertImageTo3d(params: ConvertParams, env: PipelineEnvironment = {}): Promise<ConvertResult> {
  for (const name of REQUIRED) {
    if (!(name in params)) throw new TypeError(`convertImageTo3d() is missing the parameter ${name}`);
  }
  const unknown = Object.keys(params).filter((key) => !(key in CONVERT_DEFAULTS) && key !== "progress");
  if (unknown.length) throw new TypeError(`convertImageTo3d() got unknown parameters: ${unknown.join(", ")}`);
  const args = { ...CONVERT_DEFAULTS, ...params };
  const [backingColorId, separateBackingColorId] = resolveConverterBackingColorIds(
    args.material_source,
    args.material_source === "material_archive"
      ? materialOutputNames(args.selected_materials, args.material_backing_material_dir_name)
      : args.selected_materials,
    args.material_backing_material_index, args.backing_color_id,
    args.separate_backing_color_id,
  );

  const ctx: PipelineContext = {};
  for (const key of Object.keys(CONVERT_DEFAULTS) as (keyof typeof CONVERT_DEFAULTS)[]) {
    if (key === "backing_mask_path") {
      // np.load(backing_mask_path, mmap_mode="r", allow_pickle=False)
      ctx.backing_mask = args.backing_mask_path === null ? null : loadNpy(await readFileBytes(args.backing_mask_path));
    } else {
      ctx[key] = args[key];
    }
  }
  ctx.backing_color_id = backingColorId;
  ctx.separate_backing_color_id = separateBackingColorId;
  // dict(native_filament_profiles or {}); S09 takes a Map.
  const profiles = args.native_filament_profiles;
  ctx.native_filament_profiles = new Map(profiles instanceof Map ? profiles : Object.entries(profiles ?? {}));

  const result = await buildImageModelContext({ ...ctx, progress: params.progress ?? null }, null, env);
  if (env.output) env.output.out_filename = typeof result.out_filename === "string" ? result.out_filename : null;
  raiseDynamicMaterialPipelineError(result);
  if (result.error) return [null, null, null, result.error, null];
  return result.result_tuple ?? [null, null, null, "[ERROR] No result", null];
}

/**
 * generate_final_model's parameters and defaults: convert_image_to_3d's, without blur_kernel, smooth_sigma
 * (always 0 and 10), backing_color_id and batch_preview, with backing_color_name, and with 64 colours.
 */
const { blur_kernel: _blur, smooth_sigma: _sigma, backing_color_id: _backing, batch_preview: _batch, ...FINAL_BASE } =
  CONVERT_DEFAULTS;
export const FINAL_MODEL_DEFAULTS = { ...FINAL_BASE, quantize_colors: 64, backing_color_name: "White" as string };
export type FinalModelParams = Partial<typeof FINAL_MODEL_DEFAULTS> & { progress?: PipelineContext["progress"] };

/**
 * generate_final_model: the wrapper that the generate worker calls. Resolves the backing colour (-2 for a
 * separate backing), then calls convert_image_to_3d with blur_kernel=0 and smooth_sigma=10. S09 writes
 * x_mirrored and mirror_span_mm into `params.export_transform_metadata` (the same object).
 */
export async function generateFinalModel(params: FinalModelParams, env: PipelineEnvironment = {}): Promise<ConvertResult> {
  for (const name of REQUIRED) {
    if (!(name in params)) throw new TypeError(`generateFinalModel() is missing the parameter ${name}`);
  }
  const unknown = Object.keys(params).filter((key) => !(key in FINAL_MODEL_DEFAULTS) && key !== "progress");
  if (unknown.length) throw new TypeError(`generateFinalModel() got unknown parameters: ${unknown.join(", ")}`);
  const { backing_color_name: backingColorName, ...args } = { ...FINAL_MODEL_DEFAULTS, ...params };

  const separateBacking = args.separate_backing === null || args.separate_backing === undefined
    ? false : pyBool(args.separate_backing);
  let resolvedBackingColorId: number;
  if (args.material_source === "material_archive") {
    resolvedBackingColorId = resolveMaterialArchiveBackingColorId(
      materialOutputNames(args.selected_materials, args.material_backing_material_dir_name),
      args.material_backing_material_index,
    );
  } else {
    const map = ColorSystem.get(args.color_mode).map;
    resolvedBackingColorId = Object.hasOwn(map, backingColorName) ? map[backingColorName] : 0;
  }
  const separateBackingColorId = args.separate_backing_color_id ?? resolvedBackingColorId;
  let backingColorId: number;
  if (separateBacking) {
    backingColorId = -2;
    log.info("Backing will be separated as individual object", {
      event: "core_converter_backing_separated", separate_backing_color_id: separateBackingColorId || 0,
    });
  } else {
    backingColorId = resolvedBackingColorId;
    log.info("Resolved backing color", {
      event: "core_converter_backing_color_resolved", backing_color_name: backingColorName, backing_color_id: backingColorId,
    });
  }
  return convertImageTo3d({
    ...args,
    color_height_map: args.color_height_map ?? {},
    blur_kernel: 0,
    smooth_sigma: 10,
    backing_color_id: backingColorId,
    separate_backing_color_id: separateBackingColorId,
    separate_backing: separateBacking,
  }, env);
}

/** generate_preview_cached's parameters and defaults, in the order of its context. */
export const PREVIEW_DEFAULTS = {
  materials_dir: null as string | null,
  image_path: undefined as unknown as string,
  lut_path: undefined as unknown,
  target_width_mm: undefined as unknown as number,
  color_mode: undefined as unknown as string,
  modeling_mode: "high-fidelity" as string,
  color_layers: null as number | null,
  layer_height_mm: null as number | null,
  model_enable: false,
  model_only: false,
  model_threshold: null as number | null,
  model_margin: null as number | null,
  quantize_colors: 64,
  backing_color_id: 0,
  enable_cleanup: true,
  enable_outline: false,
  outline_width: 2.0,
  is_dark: true,
  hue_weight: 0.0,
  chroma_gate: 15.0,
  material_source: "lut",
  selected_materials: null as string[] | null,
  material_layer_count: null as number | null,
  material_layer_height_mm: null as number | null,
  material_grid_resolution: null as number | null,
  use_lut_constrained: false,
  auto_dynamic_range: false,
  high_precision_3d_preview: false,
  svg_pixels_per_mm: 10.0,
  replacement_regions: null as unknown,
  material_backing_material_index: null as number | null,
  material_dynamic_layer_count_enabled: false,
  material_min_layer_count: 5,
  material_max_layer_count: 10,
  material_delta_e00_tolerance: 0.5,
  svg_hole_compensation_enabled: false,
  svg_hole_max_area_mm2: 0.5,
  svg_hole_max_width_mm: 0.1,
  material_backing_material_dir_name: null as string | null,
  enable_inner_outline: null as boolean | null,
  inner_outline_width: 2.0,
};
export type PreviewParams = Partial<typeof PREVIEW_DEFAULTS>;

/** The preview: [display image, cache, status message], or [null, null, error]. */
export async function generatePreviewCached(
  params: PreviewParams,
  env: PipelineEnvironment = {},
): Promise<[unknown, unknown, string]> {
  for (const name of ["image_path", "lut_path", "target_width_mm", "color_mode"] as const) {
    if (!(name in params)) throw new TypeError(`generatePreviewCached() is missing the parameter ${name}`);
  }
  const unknown = Object.keys(params).filter((key) => !(key in PREVIEW_DEFAULTS));
  if (unknown.length) throw new TypeError(`generatePreviewCached() got unknown parameters: ${unknown.join(", ")}`);
  const ctx = await runPreviewPipeline({ ...PREVIEW_DEFAULTS, ...params }, undefined, undefined, env);
  raiseDynamicMaterialPipelineError(ctx);
  if (ctx.error) return [null, null, ctx.error];
  const cache = ctx.cache ?? null;
  if (cache !== null && ctx.selected_material_revisions_captured != null) {
    cache.selected_material_revisions = ctx.selected_material_revisions_captured;
  }
  return [ctx.display_image ?? null, cache, ctx.status_msg ?? "[OK]"];
}
