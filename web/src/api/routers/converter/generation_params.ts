// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/generation_params.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Translate generation requests into the existing worker parameter contract. Enum fields are already their
// values in the validated request; `model_dump` of nested models is a copy of the plain object.
//
// Workshop forms (`workshop_form_plan`) are not available in the browser: a request with one is refused, because
// ignoring it would export a flat model.
import { CloisonneHoleCompensationError, WireMapRequiredError } from "../../../core/errors";
import { HTTPException } from "../../../engine/http";
import { fileExists } from "../../../engine/storage";
import { toHttpException } from "../../errors";
import type { CloisonneOptions, ConvertGenerateRequest } from "../../schemas/converter";
import type { SessionData } from "../../session_store";

type GenerateParams = Pick<ConvertGenerateRequest, keyof ConvertGenerateRequest>;

type CloisonneParams = Pick<CloisonneOptions, keyof CloisonneOptions>;

export function buildCloisonneOptions(request: CloisonneParams): Record<string, unknown> {
  return {
    enable_cloisonne: request.enable_cloisonne,
    wire_width_mm: request.wire_width_mm,
    wire_height_mm: request.wire_height_mm,
    cloisonne_fill_mode: request.cloisonne_fill_mode,
    cloisonne_wire_source: request.cloisonne_wire_source,
    cloisonne_enamel_mode: request.cloisonne_enamel_mode,
    cloisonne_wire_profile: request.cloisonne_wire_profile,
    ...(request.cloisonne_wire_source === "custom"
      ? { cloisonne_wire_map_invert: request.cloisonne_wire_map_invert } : {}),
  };
}

/** `sources`: the paths or names of the input images. */
export function validateCloisonneOptions(request: CloisonneParams, sources: readonly string[] = []): void {
  if (!request.enable_cloisonne) return;
  if (request.svg_hole_compensation_enabled) throw toHttpException(new CloisonneHoleCompensationError(), "cloisonne");
  if (request.cloisonne_wire_source === "svg" && sources.some((path) => !path.toLowerCase().endsWith(".svg"))) {
    throw new HTTPException(422,
      "原生 SVG 金丝需要每张图都是 SVG。 / Native SVG wire source requires an SVG input for each item.");
  }
}

/** The session's uploaded wire map as a worker parameter, when the request uses one. */
export async function sessionWireMapParams(
  request: CloisonneParams, sessionData: SessionData,
): Promise<{ cloisonne_wire_map_path?: string }> {
  if (!request.enable_cloisonne || request.cloisonne_wire_source !== "custom") return {};
  const path: unknown = sessionData.cloisonne_wire_map_path;
  if (typeof path !== "string" || !path || !(await fileExists(path))) {
    throw toHttpException(new WireMapRequiredError(), "cloisonne");
  }
  return { cloisonne_wire_map_path: path };
}

export function validateTiledWireSource(request: GenerateParams): void {
  validateCloisonneOptions(request);
  if (request.enable_cloisonne && request.cloisonne_wire_source === "svg") {
    throw new HTTPException(422, {
      code: "cloisonne_svg_tiling_unsupported",
      message: "原生 SVG 金丝请使用单件生成，分块请改选结构线。 / " +
        "Generate a single piece for native SVG wire or select structural wire for tiles.",
      recoverable: true,
    });
  }
}

/** Refuse a request that carries a workshop form. An empty plan means no form, as upstream. */
export function rejectWorkshopForm(plan: Record<string, unknown> | null | undefined): void {
  if (!plan || Object.keys(plan).length === 0) return;
  throw new HTTPException(422, {
    code: "workshop_form_unsupported",
    message: "网页版暂不支持立体造型，请先关闭造型再继续。 / " +
      "Workshop forms are not available in the web version. Turn the form off and try again.",
    recoverable: true,
  });
}

/** Options shared by whole-image, tiled and puzzle generation. */
export function buildCommonGenerationParams(request: GenerateParams): Record<string, unknown> {
  rejectWorkshopForm(request.workshop_form_plan);
  return {
    spacer_thick: request.spacer_thick,
    backing_infill_density_percent: request.backing_infill_density_percent,
    face_orientation: request.face_orientation,
    structure_mode: request.structure_mode,
    color_mode: request.color_mode,
    loop_width: request.loop_width,
    loop_length: request.loop_length,
    loop_hole: request.loop_hole,
    enable_fridge_magnet: request.enable_fridge_magnet,
    fridge_magnets: request.fridge_magnets.map((item) => ({ ...item })),
    quantize_colors: request.quantize_colors,
    svg_pixels_per_mm: request.svg_pixels_per_mm,
    svg_hole_max_area_mm2: request.svg_hole_max_area_mm2,
    svg_hole_max_width_mm: request.svg_hole_max_width_mm,
    separate_backing: request.separate_backing,
    enable_relief: request.enable_relief,
    color_height_map: request.color_height_map,
    heightmap_max_height: request.heightmap_max_height,
    enable_cleanup: request.enable_cleanup,
    enable_outline: request.enable_outline,
    outline_width: request.outline_width,
    enable_inner_outline: request.enable_inner_outline,
    inner_outline_width: request.inner_outline_width,
    outline_through_backing: (request.enable_outline || request.enable_inner_outline === true) &&
      request.separate_backing && request.outline_through_backing,
    ...buildCloisonneOptions(request),
    enable_coating: request.enable_coating,
    coating_height_mm: request.coating_height_mm,
    coating_material: request.coating_material ? { ...request.coating_material } : null,
    backing_output: request.backing_output,
    hue_weight: request.hue_weight,
    chroma_gate: request.chroma_gate,
    printer_id: request.printer_id,
    slicer: request.slicer,
    nozzle_size: request.nozzle_size,
    device_profile_id: request.device_profile_id,
    build_plate_id: request.build_plate_id,
    external_spool_material: request.external_spool_material,
    native_filament_profiles: { ...request.native_filament_profiles },
    enable_base_layer_height_modifier: request.enable_base_layer_height_modifier,
    enable_wipe_tower_auto_placement: request.enable_wipe_tower_auto_placement,
  };
}

/** Add whole-image options; cache paths and per-tile policy stay with callers. */
export function buildGenerationWorkerParams(request: GenerateParams): Record<string, unknown> {
  return {
    ...buildCommonGenerationParams(request),
    color_layers: request.color_layers,
    layer_height_mm: request.layer_height_mm,
    model_enable: request.model_enable,
    model_only: request.model_only,
    model_threshold: request.model_threshold,
    model_margin: request.model_margin,
    add_loop: request.add_loop,
    loop_pos: request.loop_pos,
    loop_angle: request.loop_angle,
    loop_offset_x: request.loop_offset_x,
    loop_offset_y: request.loop_offset_y,
    loop_position_preset: request.loop_position_preset,
    svg_hole_compensation_enabled: request.svg_hole_compensation_enabled,
    use_lut_constrained: request.use_lut_constrained,
    auto_dynamic_range: request.auto_dynamic_range,
    high_precision_3d_preview: request.high_precision_3d_preview,
    custom_3mf_template_id: request.custom_3mf_template_id,
  };
}
