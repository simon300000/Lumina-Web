// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/converter.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// ConvertPreviewRequest, ConvertGenerateRequest and LargeFormatConvertGenerateRequest inherit LutSourceSelection
// (api/schemas/lut.ts). `createLutSourceRequests` makes them and the classes that contain them.

import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
import { cloisonneWireWidthLimits } from "../../config/printer_config";
import { isFiveColorExtendedMode } from "../../core/color_modes";
import {
  FRIDGE_MAGNET_SHELL_THICKNESS_MM, MAX_COATING_HEIGHT_MM, MIN_COATING_HEIGHT_MM, minimumMagnetBackingMm,
  resolveLayerHeightMm,
} from "../../core/print_layers";
import { LutSourceSelection, validateSourceSelection } from "./lut";
import { pyFloatFromString, pyLower, pyStrip } from "../../lib/py_builtins";
import { floatRepr } from "../../lib/python_json";
import { normalizeDynamicMaterialSettings } from "../dynamic_material_settings";
import { DynamicMaterialResultResponse, validateBenefitCaps } from "./dynamic_material";

// ========== config.py ==========
// The values and the function below are copies of upstream config.py, until the shared Web config (owned by
// other modules) exists. Then import them from there.

export const PrinterConfig = {
  LAYER_HEIGHT: 0.08,
  MAX_BACKING_THICKNESS_MM: 10.0,
  BACKING_INFILL_DENSITY_MIN_PERCENT: 5,
  BACKING_INFILL_DENSITY_DEFAULT_PERCENT: 100,
  BACKING_INFILL_DENSITY_MAX_PERCENT: 100,
} as const;

export const SVG_PIXELS_PER_MM_DEFAULT = 10.0;
export const SVG_PIXELS_PER_MM_MIN = 2.0;
export const SVG_PIXELS_PER_MM_MAX = 50.0;

/**
 * `normalize_svg_pixels_per_mm` for a number or null (the only callers pass a validated float): a value in [2, 50]
 * with one decimal place. Strings (accepted by the original through `Decimal`) are not supported.
 */
export function normalizeSvgPixelsPerMm(value: number | null): number {
  const raw = value === null ? SVG_PIXELS_PER_MM_DEFAULT : value;
  if (!Number.isFinite(raw)) throw new ValueError("svg_pixels_per_mm must be a finite number");
  if (raw < SVG_PIXELS_PER_MM_MIN || raw > SVG_PIXELS_PER_MM_MAX) {
    throw new ValueError(
      `svg_pixels_per_mm must be between ${SVG_PIXELS_PER_MM_MIN} and ${SVG_PIXELS_PER_MM_MAX}`,
    );
  }
  // `Decimal(str(raw))` equals its rounding to 0.1 exactly when the shortest representation has one decimal.
  if (!/^\d+(\.\d)?$/.test(String(raw))) throw new ValueError("svg_pixels_per_mm must use 0.1 increments");
  return raw;
}

// ========== Constants ==========

export const MAX_BACKING_THICKNESS_MM = PrinterConfig.MAX_BACKING_THICKNESS_MM;
export const MAX_FRIDGE_MAGNET_THICKNESS_MM = MAX_BACKING_THICKNESS_MM - FRIDGE_MAGNET_SHELL_THICKNESS_MM;
export const MAX_FRIDGE_MAGNETS = 20;
/** Longest recipe accepted by recipe override, predict and generate requests. */
export const MAX_RECIPE_LAYER_COUNT = 30;
export const MAX_RELIEF_EXTRA_HEIGHT_MM = 15.0;
export const MAX_RELIEF_TOTAL_HEIGHT_MM = MAX_BACKING_THICKNESS_MM + MAX_RELIEF_EXTRA_HEIGHT_MM;
/** Minimum accepted by API handoff workflows; the ordinary converter UI keeps its 10 mm limit. */
export const MIN_TARGET_WIDTH_MM = 0.5;

// ========== Enums ==========

/** Color system mode for the converter. */
export const ColorMode = {
  BW: "BW (Black & White)",
  FOUR_COLOR_CMYW: "4-Color (CMYW)",
  FOUR_COLOR_RYBW: "4-Color (RYBW)",
  FIVE_COLOR_EXT: "5-Color Extended",
  SIX_COLOR: "6-Color (CMYWGK 1296)",
  SIX_COLOR_RYBW: "6-Color (RYBWGK 1296)",
  EIGHT_COLOR: "8-Color Max",
  MERGED: "Merged",
} as const;
export type ColorMode = (typeof ColorMode)[keyof typeof ColorMode];

function normalizeColorModeAlias(value: unknown): unknown {
  if (typeof value === "string" && isFiveColorExtendedMode(value)) return ColorMode.FIVE_COLOR_EXT;
  if (typeof value === "string" && pyStrip(value) === "8-Color") return ColorMode.EIGHT_COLOR;
  return value;
}

/** 3D modeling strategy mode. */
export const ModelingMode = {
  HIGH_FIDELITY: "high-fidelity",
  PIXEL: "pixel",
  VECTOR: "vector",
  COLOR_CARD: "color-card",
} as const;
export type ModelingMode = (typeof ModelingMode)[keyof typeof ModelingMode];

/** Print structure mode (single-sided or double-sided). */
export const StructureMode = {
  DOUBLE_SIDED: "Double-sided",
  SINGLE_SIDED: "Single-sided",
} as const;
export type StructureMode = (typeof StructureMode)[keyof typeof StructureMode];

/** Automatic height assignment mode for 2.5D relief. */
export const AutoHeightMode = {
  DARKER_HIGHER: "深色凸起",
  LIGHTER_HIGHER: "浅色凸起",
  USE_HEIGHTMAP: "根据高度图",
} as const;
export type AutoHeightMode = (typeof AutoHeightMode)[keyof typeof AutoHeightMode];

/** Supported fridge-magnet cavity presets. */
export const FridgeMagnetShape = { ROUND: "round", RECT: "rect" } as const;
export type FridgeMagnetShape = (typeof FridgeMagnetShape)[keyof typeof FridgeMagnetShape];

/** Puzzle layout style. */
export const PuzzleStyle = { REGULAR: "regular", IRREGULAR: "irregular" } as const;
export type PuzzleStyle = (typeof PuzzleStyle)[keyof typeof PuzzleStyle];

/** Puzzle sizing control mode. */
export const PuzzleSizingMode = { PIECE_SIZE: "piece_size", GRID: "grid", PIECE_COUNT: "piece_count" } as const;
export type PuzzleSizingMode = (typeof PuzzleSizingMode)[keyof typeof PuzzleSizingMode];

/** Puzzle connector style preset. */
export const PuzzleConnectorStyle = { CLASSIC: "classic", EASY_CUT: "easy_cut" } as const;
export type PuzzleConnectorStyle = (typeof PuzzleConnectorStyle)[keyof typeof PuzzleConnectorStyle];

const colorMode = () => t.enumOf(...Object.values(ColorMode)).before(normalizeColorModeAlias);
const modelingMode = () => t.enumOf(...Object.values(ModelingMode));
const structureMode = () => t.enumOf(...Object.values(StructureMode));
const fridgeMagnetShape = () => t.enumOf(...Object.values(FridgeMagnetShape));
const puzzleStyle = () => t.enumOf(...Object.values(PuzzleStyle));
const puzzleSizingMode = () => t.enumOf(...Object.values(PuzzleSizingMode));
const puzzleConnectorStyle = () => t.enumOf(...Object.values(PuzzleConnectorStyle));

// ========== Shared validators ==========

interface DynamicMaterialFields {
  material_dynamic_layer_count_enabled: boolean;
  material_min_layer_count: number;
  material_max_layer_count: number;
  material_delta_e00_tolerance: number;
  hue_weight: number;
}

/**
 * `_validate_dynamic_material_model`: normalize the dynamic-layer fields shared by preview and generate models.
 * The fields are assigned like `object.__setattr__`, so `model_fields_set` does not change: generate can tell an
 * omitted field (inherit the preview state) from an explicit one (must match it).
 */
export function validateDynamicMaterialSettings<T extends DynamicMaterialFields>(model: T): T {
  const [enabled, minimum, maximum, tolerance] = normalizeDynamicMaterialSettings({
    material_source: "material_archive",
    enabled: model.material_dynamic_layer_count_enabled,
    min_layer_count: model.material_min_layer_count,
    max_layer_count: model.material_max_layer_count,
    delta_e00_tolerance: model.material_delta_e00_tolerance,
    hue_weight: model.hue_weight,
  });
  model.material_dynamic_layer_count_enabled = enabled;
  model.material_min_layer_count = minimum;
  model.material_max_layer_count = maximum;
  model.material_delta_e00_tolerance = tolerance;
  return model;
}

// ========== Models ==========

/** A single color replacement record. */
export const ColorReplacementItem = t.model("ColorReplacementItem", {
  quantized_hex: t.str(),
  matched_hex: t.str(),
  replacement_hex: t.str(),
  source_scope: t.dict(t.any()).nullable().default(null),
});
export type ColorReplacementItem = t.Infer<typeof ColorReplacementItem>;

/** User-declared extra material attached to a recipe override. */
export const VirtualMaterial = t.model("VirtualMaterial", {
  name: t.str().minLength(1).maxLength(64),
  hex: t.str().pattern(/^#[0-9A-Fa-f]{6}$/),
});
export type VirtualMaterial = t.Infer<typeof VirtualMaterial>;

export const FridgeMagnetItem = t.model("FridgeMagnetItem", {
  id: t.str(),
  shape: fridgeMagnetShape(),
  preset_key: t.str(),
  diameter_mm: t.float().gt(0).nullable().default(null),
  width_mm: t.float().gt(0).nullable().default(null),
  height_mm: t.float().gt(0).nullable().default(null),
  thickness_mm: t.float().gt(0).le(MAX_FRIDGE_MAGNET_THICKNESS_MM),
  center_x_mm: t.float(),
  center_y_mm: t.float(),
}, { allowNonFinite: false }).after((self) => {
  if (self.shape === FridgeMagnetShape.ROUND) {
    if (self.diameter_mm === null) throw new ValueError("Round fridge magnets require diameter_mm.");
    if (self.width_mm !== null || self.height_mm !== null) {
      throw new ValueError("Round fridge magnets reject width_mm and height_mm.");
    }
  }
  if (self.shape === FridgeMagnetShape.RECT) {
    if (self.width_mm === null || self.height_mm === null) {
      throw new ValueError("Rect fridge magnets require width_mm and height_mm.");
    }
    if (self.diameter_mm !== null) throw new ValueError("Rect fridge magnets reject diameter_mm.");
  }
  return self;
});
export type FridgeMagnetItem = t.Infer<typeof FridgeMagnetItem>;

/** Optional source-SVG 2D hole filling in physical units. */
export const SvgHoleCompensationOptions = t.model("SvgHoleCompensationOptions", {
  svg_hole_compensation_enabled: t.bool().default(false),
  svg_hole_max_area_mm2: t.float().ge(0).finite().default(0.5),
  svg_hole_max_width_mm: t.float().ge(0).finite().default(0.1),
});
export type SvgHoleCompensationOptions = t.Infer<typeof SvgHoleCompensationOptions>;

const svgPixelsPerMm = () =>
  t.float().ge(SVG_PIXELS_PER_MM_MIN).le(SVG_PIXELS_PER_MM_MAX).after(normalizeSvgPixelsPerMm)
    .default(SVG_PIXELS_PER_MM_DEFAULT);

/** The fields of ConvertPreviewRequest that are not in SvgHoleCompensationOptions or LutSourceSelection. */
export const convertPreviewFields = {
  target_width_mm: t.float().ge(MIN_TARGET_WIDTH_MM).le(9999).default(60.0),
  color_mode: colorMode().default(ColorMode.FOUR_COLOR_RYBW),
  modeling_mode: modelingMode().default(ModelingMode.HIGH_FIDELITY),
  color_layers: t.int().ge(1).le(30).nullable().default(null),
  layer_height_mm: t.float().gt(0).le(1).nullable().default(null),
  model_enable: t.bool().default(false),
  model_only: t.bool().default(false),
  model_threshold: t.float().nullable().default(null),
  model_margin: t.float().nullable().default(null),
  quantize_colors: t.int().ge(8).le(8192).default(48),
  enable_cleanup: t.bool().default(true),
  enable_outline: t.bool().default(false),
  outline_through_backing: t.bool().default(false),
  outline_width: t.float().ge(0.5).le(10.0).default(2.0),
  enable_inner_outline: t.bool().nullable().default(null),
  inner_outline_width: t.float().ge(0.5).le(10.0).finite().default(2.0),
  svg_pixels_per_mm: svgPixelsPerMm(),
  hue_weight: t.float().ge(0.0).le(1.0).default(0.0),
  chroma_gate: t.float().ge(0.0).le(50.0).default(15.0),
  material_backing_material_dir_name: t.str().nullable().default(null),
  material_backing_material_index: t.int().ge(0).nullable().default(null),
  material_dynamic_layer_count_enabled: t.bool().default(false),
  material_min_layer_count: t.int().ge(5).le(30).default(5),
  material_max_layer_count: t.int().ge(5).le(30).default(10),
  material_delta_e00_tolerance: t.float().ge(0.0).le(5.0).default(0.5),
  use_lut_constrained: t.bool().default(false),
  auto_dynamic_range: t.bool().default(false),
  high_precision_3d_preview: t.bool().default(false),
  surface_model_file_id: t.str().nullable().default(null),
  surface_selection_json: t.str().nullable().default(null),
  surface_footprint_json: t.str().nullable().default(null),
  surface_placement_json: t.str().nullable().default(null),
  surface_model_transform_json: t.str().nullable().default(null),
};

/** Region-level recipe override for predictive/custom recipe workflows. */
export const RecipeOverrideItem = t.model("RecipeOverrideItem", {
  region_id: t.str(),
  recipe: t.list(t.int()).minLength(1).maxLength(MAX_RECIPE_LAYER_COUNT),
  layer_order: t.str().default("Top2Bottom"),
  color_layers: t.int().ge(1).le(MAX_RECIPE_LAYER_COUNT).nullable().default(null),
  actual_recipe_top_to_bottom: t.list(t.int()).minLength(1).maxLength(MAX_RECIPE_LAYER_COUNT).nullable().default(null),
  print_recipe_top_to_bottom: t.list(t.int()).minLength(1).maxLength(MAX_RECIPE_LAYER_COUNT).nullable().default(null),
  actual_layer_count: t.int().ge(1).le(MAX_RECIPE_LAYER_COUNT).nullable().default(null),
  padding_layer_count: t.int().ge(0).le(MAX_RECIPE_LAYER_COUNT).nullable().default(null),
  virtual_materials: t.list(VirtualMaterial).nullable().default(null),
});
export type RecipeOverrideItem = t.Infer<typeof RecipeOverrideItem>;

/** Legacy request field; coating now follows the source material types. */
export const CoatingMaterialReference = t.model("CoatingMaterialReference", {
  source: t.literal("palette", "material_archive"),
  key: t.str().minLength(1),
}, { extra: "forbid" });
export type CoatingMaterialReference = t.Infer<typeof CoatingMaterialReference>;

/** With cloisonné on, the nozzle must be a diameter that can print the wire; the value becomes that number. */
function validateCloisonneNozzle(value: string, data: Record<string, unknown>): string {
  if (!data.enable_cloisonne) return value;
  const message = "Cloisonné nozzle_size must be a finite positive diameter in mm";
  let diameter: number;
  try {
    diameter = pyFloatFromString(pyLower(pyStrip(value)).replace(/mm$/, ""));
  } catch (error) {
    if (error instanceof ValueError) throw new ValueError(message);
    throw error;
  }
  if (!Number.isFinite(diameter) || diameter <= 0) throw new ValueError(message);
  if ("wire_width_mm" in data) cloisonneWireWidthLimits(data.wire_width_mm as number, diameter);
  return floatRepr(diameter);
}

const cloisonneFields = {
  enable_cloisonne: t.bool().default(false),
  cloisonne_fill_mode: t.literal("printed", "empty").default("printed"),
  cloisonne_wire_source: t.literal("palette", "structural", "lineart", "svg", "custom").default("palette"),
  cloisonne_wire_map_invert: t.bool().default(false),
  cloisonne_enamel_mode: t.literal("auto", "optical", "flat").default("auto"),
  cloisonne_wire_profile: t.literal("bevel", "flat").default("bevel"),
  wire_width_mm: t.float().ge(0.2).le(1.2).default(0.4),
  wire_height_mm: t.float().ge(0.04).le(1.0).default(0.4),
  nozzle_size: t.str().default("0.4").afterFields(validateCloisonneNozzle),
};

/** Cloisonné settings, shared by the generate and batch requests. */
export const CloisonneOptions = SvgHoleCompensationOptions.extend("CloisonneOptions", cloisonneFields);
export type CloisonneOptions = t.Infer<typeof CloisonneOptions>;

/** The fields of ConvertGenerateRequest that are not in CloisonneOptions or LutSourceSelection. */
export const convertGenerateFields = {
  project_revision_file_id: t.str().maxLength(128).nullable().default(null),
  workshop_form_plan: t.dict(t.any()).nullable().default(null),
  target_width_mm: t.float().ge(MIN_TARGET_WIDTH_MM).le(9999).default(60.0),
  spacer_thick: t.float().ge(0.2).le(MAX_BACKING_THICKNESS_MM).default(1.2),
  backing_infill_density_percent: t.int()
    .ge(PrinterConfig.BACKING_INFILL_DENSITY_MIN_PERCENT)
    .le(PrinterConfig.BACKING_INFILL_DENSITY_MAX_PERCENT)
    .default(PrinterConfig.BACKING_INFILL_DENSITY_DEFAULT_PERCENT),
  face_orientation: t.literal("down", "up").nullable().default(null),
  structure_mode: structureMode().default(StructureMode.DOUBLE_SIDED),
  color_mode: colorMode().default(ColorMode.FOUR_COLOR_RYBW),
  modeling_mode: modelingMode().default(ModelingMode.HIGH_FIDELITY),
  color_layers: t.int().ge(1).le(30).nullable().default(null),
  layer_height_mm: t.float().gt(0).le(1).nullable().default(null)
    .alias("layer_height_mm", "material_layer_height_mm"),
  model_enable: t.bool().default(false),
  model_only: t.bool().default(false),
  model_threshold: t.float().nullable().default(null),
  model_margin: t.float().nullable().default(null),
  quantize_colors: t.int().ge(8).le(8192).default(48),
  enable_cleanup: t.bool().default(true),
  svg_pixels_per_mm: svgPixelsPerMm(),
  hue_weight: t.float().ge(0.0).le(1.0).default(0.0),
  chroma_gate: t.float().ge(0.0).le(50.0).default(15.0),
  material_backing_material_dir_name: t.str().nullable().default(null),
  material_backing_material_index: t.int().ge(0).nullable().default(null),
  material_dynamic_layer_count_enabled: t.bool().default(false),
  material_min_layer_count: t.int().ge(5).le(30).default(5),
  material_max_layer_count: t.int().ge(5).le(30).default(10),
  material_delta_e00_tolerance: t.float().ge(0.0).le(5.0).default(0.5),
  use_lut_constrained: t.bool().default(false),
  auto_dynamic_range: t.bool().default(false),
  high_precision_3d_preview: t.bool().default(false),
  // The original declares recipe_overrides twice; the position is the first one, the type the same.
  recipe_overrides: t.list(RecipeOverrideItem).nullable().default(null),
  separate_backing: t.bool().default(false),
  backing_output: t.literal("same_project", "separate_project").default("same_project"),
  add_loop: t.bool().default(false),
  loop_width: t.float().ge(2).le(10).default(4.0),
  loop_length: t.float().ge(4).le(15).default(8.0),
  loop_hole: t.float().ge(1).le(5).default(2.5),
  loop_pos: t.tuple<[number, number]>(t.float(), t.float()).nullable().default(null),
  enable_fridge_magnet: t.bool().default(false),
  fridge_magnets: t.list(FridgeMagnetItem).maxLength(MAX_FRIDGE_MAGNETS).default(() => []),
  loop_angle: t.float().ge(-180).le(180).default(0.0),
  loop_offset_x: t.float().ge(-200).le(200).default(0.0),
  loop_offset_y: t.float().ge(-200).le(200).default(0.0),
  loop_position_preset: t.str().nullable().default("top-center"),
  enable_relief: t.bool().default(false),
  height_mode: t.str().nullable().default("color"),
  color_height_map: t.dict(t.float()).nullable().default(null),
  heightmap_max_height: t.float().ge(0.08).le(MAX_RELIEF_TOTAL_HEIGHT_MM).default(5.0),
  enable_outline: t.bool().default(false),
  outline_through_backing: t.bool().default(false),
  outline_width: t.float().ge(0.5).le(10.0).default(2.0),
  enable_inner_outline: t.bool().nullable().default(null),
  inner_outline_width: t.float().ge(0.5).le(10.0).finite().default(2.0),
  enable_coating: t.bool().default(false),
  coating_height_mm: t.float().ge(MIN_COATING_HEIGHT_MM).le(MAX_COATING_HEIGHT_MM).default(0.08),
  coating_material: CoatingMaterialReference.nullable().default(null),
  replacement_regions: t.list(ColorReplacementItem).nullable().default(null),
  free_color_set: t.set(t.str()).nullable().default(null),
  printer_id: t.str().default("bambu-h2d"),
  slicer: t.str().default("BambuStudio"),
  custom_3mf_template_id: t.str().nullable().default(null),
  external_spool_material: t.str().minLength(1).nullable().default(null),
  native_filament_profiles: t.dict(t.str()).default(() => ({})),
  device_profile_id: t.str().nullable().default(null),
  build_plate_id: t.str().nullable().default(null),
  enable_base_layer_height_modifier: t.bool().default(true),
  enable_wipe_tower_auto_placement: t.bool().default(true),
  use_cached_matched_rgb: t.bool().default(false),
  editor_content_revision: t.int().ge(0).nullable().default(null),
  selection_revision: t.int().ge(0).nullable().default(null),
  material_source: t.literal("lut", "material_archive").default("lut"),
};

interface SparseBackingFields {
  outline_through_backing: boolean;
  lut_name?: string | null;
  material_source: string;
  layer_height_mm: number | null;
  backing_output: string;
  separate_backing: boolean;
  structure_mode: string;
  enable_relief: boolean;
  color_mode: string;
  backing_infill_density_percent: number;
  enable_fridge_magnet: boolean;
  fridge_magnets: { thickness_mm: number }[];
  spacer_thick: number;
}

/**
 * ConvertGenerateRequest.validate_sparse_backing_contract: reject geometry whose variable surface cannot use one
 * safe Z range. Fridge magnets make the model single-sided and raise `spacer_thick` to hold the deepest cavity (both
 * are a setattr: they join `model_fields_set`).
 */
export function validateSparseBackingContract<T extends SparseBackingFields>(self: T): T {
  // model_fields_set is a real Set (see engine/schema.ts); Pydantic's __setattr__ adds the field to it.
  const fieldsSet = t.modelFieldsSet(self) as Set<string>;
  if (self.enable_fridge_magnet) {
    self.structure_mode = StructureMode.SINGLE_SIDED;
    fieldsSet.add("structure_mode");
  }
  if (self.backing_output === "separate_project" && self.outline_through_backing) {
    throw new ValueError(
      "外轮廓贯穿底板需要同一工程。请切换到同一工程或关闭贯穿。 " +
      "Use the same project or disable Extend Outline Through Backing.",
    );
  }
  const colorSource = self.lut_name === "__material_archive__" ? "material_archive" : self.material_source;
  if (self.backing_output === "separate_project" && (
    !self.separate_backing || self.structure_mode !== StructureMode.SINGLE_SIDED ||
    self.enable_relief || isFiveColorExtendedMode(self.color_mode, colorSource)
  )) {
    throw new ValueError(
      "Independent backing projects require a single-sided model with separated backing and no relief or " +
      "5-color extended structure",
    );
  }
  if (self.enable_relief && self.backing_infill_density_percent < 100) {
    throw new ValueError("Sparse backing infill is not supported with relief mode; use 100% backing infill.");
  }
  if (self.enable_fridge_magnet && self.fridge_magnets.length > 0) {
    const layerHeightMm = resolveLayerHeightMm({ layer_height_mm: self.layer_height_mm });
    self.spacer_thick = Math.max(self.spacer_thick, minimumMagnetBackingMm(self.fridge_magnets, { layerHeightMm }));
    fieldsSet.add("spacer_thick");
  }
  return self;
}

/** LargeFormatConvertGenerateRequest.validate_backing_output. */
export function validateLargeFormatBackingOutput<T extends { backing_output: string }>(self: T): T {
  if (self.backing_output !== "same_project") {
    throw new ValueError(
      "Independent backing projects are available for single-model generation; " +
      "large-format already has a tile output workflow",
    );
  }
  return self;
}

/** PuzzleGenerateRequest.validate_backing_output. */
export function validatePuzzleBackingOutput<T extends { params: { backing_output: string } }>(self: T): T {
  if (self.params.backing_output !== "same_project") {
    throw new ValueError(
      "Independent backing projects are available for single-model generation; " +
      "use the existing puzzle plate output for pieces",
    );
  }
  return self;
}

export const PuzzleLayoutPreviewRequest = t.model("PuzzleLayoutPreviewRequest", {
  target_height_mm: t.float().gt(0),
  puzzle_style: puzzleStyle().default(PuzzleStyle.REGULAR),
  sizing_mode: puzzleSizingMode().default(PuzzleSizingMode.PIECE_SIZE),
  piece_width_mm: t.float().gt(0).default(20.0),
  piece_height_mm: t.float().gt(0).default(20.0),
  rows: t.int().ge(1).default(3),
  cols: t.int().ge(1).default(3),
  target_piece_count: t.int().ge(1).default(12),
  seed: t.int().ge(0).le(999999).default(0),
  connector_style: puzzleConnectorStyle().default(PuzzleConnectorStyle.CLASSIC),
  labels_enabled: t.bool().default(false),
  engrave_back_labels: t.bool().default(false),
  irregularity_strength: t.float().ge(0.0).le(1.0).default(0.35),
  min_neck_width_mm: t.float().gt(0).le(10.0).default(1.2),
});
export type PuzzleLayoutPreviewRequest = t.Infer<typeof PuzzleLayoutPreviewRequest>;

/** What `createLutSourceRequests` needs from LutSourceSelection: its fields and its model validator. */
export interface LutSourceParts<F extends Record<string, t.Schema<any>>> {
  fields: F;
  validate: (value: any) => any;
}

type AnyValidator = (value: any) => any;

/**
 * The six classes that are or contain `LutSourceSelection`. Class order follows Pydantic: the fields of
 * SvgHoleCompensationOptions (and CloisonneOptions), then LutSourceSelection, then the class's own; the validators of
 * the parents run first, in the order they are defined.
 */
export function createLutSourceRequests<F extends Record<string, t.Schema<any>>>(lut: LutSourceParts<F>) {
  const ConvertPreviewRequest = t.model("ConvertPreviewRequest", {
    ...SvgHoleCompensationOptions.fields, ...lut.fields, ...convertPreviewFields,
  }, { extra: "ignore" })
    .after(lut.validate)
    .after(validateDynamicMaterialSettings as AnyValidator);

  const ConvertGenerateRequest = t.model("ConvertGenerateRequest", {
    ...CloisonneOptions.fields, ...lut.fields, ...convertGenerateFields,
  }, { extra: "ignore" })
    .after(lut.validate)
    .after(validateSparseBackingContract as AnyValidator)
    .after(validateDynamicMaterialSettings as AnyValidator);

  /** Large-format generate params where the target width may be derived. */
  const LargeFormatConvertGenerateRequest = t.model("LargeFormatConvertGenerateRequest", {
    ...CloisonneOptions.fields, ...lut.fields, ...convertGenerateFields,
    target_width_mm: t.float().ge(MIN_TARGET_WIDTH_MM).finite().nullable().default(null),
  }, { extra: "ignore" })
    .after(lut.validate)
    .after(validateSparseBackingContract as AnyValidator)
    .after(validateDynamicMaterialSettings as AnyValidator)
    .after(validateLargeFormatBackingOutput as AnyValidator);

  const LargeFormatGenerateRequest = t.model("LargeFormatGenerateRequest", {
    target_height_mm: t.float().gt(0).finite().nullable().default(null),
    tile_width_mm: t.float().gt(0).finite().default(250.0),
    tile_height_mm: t.float().gt(0).finite().default(250.0),
    params: LargeFormatConvertGenerateRequest,
  });

  const PuzzleGenerateRequest = PuzzleLayoutPreviewRequest.extend("PuzzleGenerateRequest", {
    params: ConvertGenerateRequest,
  }).after(validatePuzzleBackingOutput as AnyValidator);

  const ConvertBatchRequest = t.model("ConvertBatchRequest", { params: ConvertGenerateRequest });

  return {
    ConvertPreviewRequest, ConvertGenerateRequest, LargeFormatConvertGenerateRequest,
    LargeFormatGenerateRequest, PuzzleGenerateRequest, ConvertBatchRequest,
  };
}

export const ColorReplaceRequest = t.model("ColorReplaceRequest", {
  session_id: t.str(),
  selected_color: t.str(),
  replacement_color: t.str(),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type ColorReplaceRequest = t.Infer<typeof ColorReplaceRequest>;

/** A single `(selected_color, replacement_color)` swap entry. */
export const ColorReplacePair = t.model("ColorReplacePair", {
  selected_color: t.str(),
  replacement_color: t.str(),
});
export type ColorReplacePair = t.Infer<typeof ColorReplacePair>;

export const ColorReplaceBatchRequest = t.model("ColorReplaceBatchRequest", {
  session_id: t.str(),
  replacements: t.list(ColorReplacePair).default(() => []),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type ColorReplaceBatchRequest = t.Infer<typeof ColorReplaceBatchRequest>;

/** Set or clear free-colour flags as one undoable content action. */
export const FreeColorMutationRequest = t.model("FreeColorMutationRequest", {
  session_id: t.str(),
  action: t.literal("toggle", "clear", "replace"),
  color_hexes: t.list(t.str()).default(() => []),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type FreeColorMutationRequest = t.Infer<typeof FreeColorMutationRequest>;

export const FreeColorMutationResponse = t.model("FreeColorMutationResponse", {
  status: t.str().default("ok"),
  free_color_set: t.list(t.str()).default(() => []),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  operation_id: t.str().nullable().default(null),
  editor_content_revision: t.int().ge(0).nullable().default(null),
});
export type FreeColorMutationResponse = t.Infer<typeof FreeColorMutationResponse>;

// ========== Gradient group (banding) analysis ==========
// Defined here, before the classes that use them. The original defines them at the end of the module.

/** A material colour that contributes to a gradient group or region. */
export const GradientMaterialColour = t.model("GradientMaterialColour", {
  hex: t.str(),
  rgb: t.list(t.int()).minLength(3).maxLength(3),
  pixel_count: t.int().ge(0),
});
export type GradientMaterialColour = t.Infer<typeof GradientMaterialColour>;

/** A connected spatial region inside a gradient group. */
export const GradientRegionItem = t.model("GradientRegionItem", {
  region_index: t.int().ge(1),
  pixel_count: t.int().ge(0),
  bbox: t.list(t.int()).minLength(4).maxLength(4),
  centroid: t.list(t.float()).minLength(2).maxLength(2),
  material_breakdown: t.list(GradientMaterialColour),
});
export type GradientRegionItem = t.Infer<typeof GradientRegionItem>;

/** A gradient cluster of material colours caused by quantisation banding. */
export const GradientGroupItem = t.model("GradientGroupItem", {
  group_index: t.int().ge(1),
  total_pixel_count: t.int().ge(0),
  material_colour_count: t.int().ge(2),
  material_colours: t.list(GradientMaterialColour),
  representative_hex: t.str(),
  representative_rgb: t.list(t.int()).minLength(3).maxLength(3),
  boundary_pair_count: t.int().ge(0),
  regions: t.list(GradientRegionItem),
});
export type GradientGroupItem = t.Infer<typeof GradientGroupItem>;

/** Response model for the gradient-groups GET endpoint. */
export const GradientGroupsResponse = t.model("GradientGroupsResponse", {
  session_id: t.str(),
  status: t.str().default("ok"),
  groups: t.list(GradientGroupItem).default(() => []),
});
export type GradientGroupsResponse = t.Infer<typeof GradientGroupsResponse>;

// ========== Selection ==========

export const SelectionComponentItem = t.model("SelectionComponentItem", {
  label: t.int(),
  region_id: t.str(),
  color_hex: t.str(),
  pixel_count: t.int(),
  bbox: t.list(t.int()),
  anchor: t.list(t.int()),
});
export type SelectionComponentItem = t.Infer<typeof SelectionComponentItem>;

/** Authoritative shared selection summary and union boundary. */
export const SelectionDocumentResponse = t.model("SelectionDocumentResponse", {
  selection_revision: t.int(),
  content_revision: t.int(),
  selected_pixel_count: t.int(),
  selected_component_count: t.int(),
  selected_color_hexes: t.list(t.str()).default(() => []),
  region_ids: t.list(t.str()).default(() => []),
  components: t.list(SelectionComponentItem).default(() => []),
  contours: t.list(t.list(t.list(t.float()))).default(() => []),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  brush_hit_component_count: t.int().nullable().default(null),
  editor_content_revision: t.int().ge(0).nullable().default(null),
});
export type SelectionDocumentResponse = t.Infer<typeof SelectionDocumentResponse>;

/** Bounded business-state projection for a committed editor operation. */
export const EditorCommitResult = t.model("EditorCommitResult", {
  preview_url: t.str().nullable().default(null),
  preview_glb_url: t.str().nullable().default(null),
  replacement_regions: t.list(ColorReplacementItem).nullable().default(null),
  recipe_overrides: t.list(RecipeOverrideItem).nullable().default(null),
  recipe_override_count: t.int().ge(0).nullable().default(null),
  region_replacement_count: t.int().ge(0).nullable().default(null),
  color_layers: t.int().ge(1).nullable().default(null),
  layer_height_mm: t.float().gt(0.0).nullable().default(null),
  gradient_groups: t.list(GradientGroupItem).nullable().default(null),
  free_color_set: t.list(t.str()).nullable().default(null),
  can_undo: t.bool().nullable().default(null),
  can_redo: t.bool().nullable().default(null),
  material_dynamic_recipes: t.list(t.dict(t.any())).nullable().default(null),
  material_layer_benefit_curve: t.list(t.dict(t.any())).nullable().default(null),
  material_layer_benefit_scope: t.str().nullable().default(null),
  material_layer_benefit_pixel_count: t.int().ge(0).nullable().default(null),
});
export type EditorCommitResult = t.Infer<typeof EditorCommitResult>;

/** Confirmation for one editor operation after a lost response. */
export const EditorCommitStatusResponse = t.model("EditorCommitStatusResponse", {
  status: t.literal("pending", "committed", "failed", "unknown"),
  operation_id: t.str(),
  operation: t.str().nullable().default(null),
  editor_content_revision: t.int().ge(0).default(0),
  visible_content_revision: t.int().ge(0).default(0),
  selection_revision: t.int().ge(0).nullable().default(null),
  result: EditorCommitResult.nullable().default(null),
});
export type EditorCommitStatusResponse = t.Infer<typeof EditorCommitStatusResponse>;

/** Request model for resetting all color replacements in a session. */
export const ResetReplacementsRequest = t.model("ResetReplacementsRequest", {
  session_id: t.str(),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type ResetReplacementsRequest = t.Infer<typeof ResetReplacementsRequest>;

/** Request for predicting a custom recipe color. */
export const RecipePredictRequest = t.model("RecipePredictRequest", {
  session_id: t.str(),
  recipe: t.list(t.int()).minLength(1),
  layer_order: t.str().default("Top2Bottom"),
  color_layers: t.int().ge(1).le(MAX_RECIPE_LAYER_COUNT),
  layer_height_mm: t.float().gt(0.0).le(1.0),
  virtual_materials: t.list(VirtualMaterial).nullable().default(null),
});
export type RecipePredictRequest = t.Infer<typeof RecipePredictRequest>;

/** Request for printable recipes whose colour is close to a target. */
export const SimilarRecipesRequest = t.model("SimilarRecipesRequest", {
  session_id: t.str(),
  target_color: t.str().pattern(/^#?[0-9a-fA-F]{6}$/),
  limit: t.int().ge(1).le(48).default(12),
  include_predictive: t.bool().default(true),
});
export type SimilarRecipesRequest = t.Infer<typeof SimilarRecipesRequest>;

/** Request for applying a custom recipe to selected regions. */
export const RecipeOverrideApplyRequest = RecipePredictRequest.extend("RecipeOverrideApplyRequest", {
  region_ids: t.list(t.str()).default(() => []),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type RecipeOverrideApplyRequest = t.Infer<typeof RecipeOverrideApplyRequest>;

/** Request model for reading the current per-layer recipe of selected regions. */
export const RegionRecipeRequest = t.model("RegionRecipeRequest", {
  session_id: t.str(),
  region_ids: t.list(t.str()).default(() => []),
  layer_order: t.str().default("Top2Bottom"),
});
export type RegionRecipeRequest = t.Infer<typeof RegionRecipeRequest>;

/** Request model for previewing color merge results. */
export const ColorMergePreviewRequest = t.model("ColorMergePreviewRequest", {
  session_id: t.str(),
  merge_enable: t.bool().default(true),
  merge_threshold: t.float().ge(0.1).le(5.0).default(0.5),
  merge_max_distance: t.int().ge(5).le(50).default(20),
});
export type ColorMergePreviewRequest = t.Infer<typeof ColorMergePreviewRequest>;

/** Request model for highlighting all pixels of given colors in the preview. */
export const ColorHighlightRequest = t.model("ColorHighlightRequest", {
  session_id: t.str(),
  color_hexes: t.list(t.str()).minLength(1),
  gradient_group_index: t.int().ge(1).nullable().default(null),
  gradient_region_index: t.int().ge(1).nullable().default(null),
  region_bbox: t.list(t.int()).minLength(4).maxLength(4).nullable().default(null),
});
export type ColorHighlightRequest = t.Infer<typeof ColorHighlightRequest>;

export const ColorHighlightResponse = t.model("ColorHighlightResponse", {
  preview_url: t.str(),
});
export type ColorHighlightResponse = t.Infer<typeof ColorHighlightResponse>;

/** Request model for resolving a preview pixel's current matched color. */
export const SourceColorPickRequest = t.model("SourceColorPickRequest", {
  session_id: t.str(),
  x: t.int().ge(0),
  y: t.int().ge(0),
});
export type SourceColorPickRequest = t.Infer<typeof SourceColorPickRequest>;

export const SourceColorPickResponse = t.model("SourceColorPickResponse", {
  source_matched_hex: t.str(),
  quantized_hex: t.str(),
});
export type SourceColorPickResponse = t.Infer<typeof SourceColorPickResponse>;

/** One image-space point in a staged selection brush stroke. */
export const SelectionPoint = t.model("SelectionPoint", {
  x: t.float().ge(0),
  y: t.float().ge(0),
});
export type SelectionPoint = t.Infer<typeof SelectionPoint>;

/** Mutate the shared editor selection without changing preview content. */
export const SelectionMutationRequest = t.model("SelectionMutationRequest", {
  session_id: t.str(),
  operation: t.literal(
    "point-toggle", "point-remove", "same-color-toggle", "same-color-remove", "colors-set",
    "gradient-region-set", "color-range-toggle", "brush-add", "clear",
  ),
  base_selection_revision: t.int().ge(0),
  content_revision: t.int().ge(0),
  x: t.int().ge(0).nullable().default(null),
  y: t.int().ge(0).nullable().default(null),
  color_hex: t.str().nullable().default(null),
  color_hexes: t.list(t.str()).maxLength(10000).nullable().default(null),
  gradient_group_index: t.int().ge(1).nullable().default(null),
  gradient_region_index: t.int().ge(1).nullable().default(null),
  color_tolerance: t.float().ge(0).le(100).nullable().default(null),
  brush_radius: t.float().gt(0).le(4096).nullable().default(null),
  brush_points: t.list(SelectionPoint).maxLength(10000).default(() => []),
  brush_strokes: t.list(t.list(SelectionPoint)).maxLength(10000).nullable().default(null),
});
export type SelectionMutationRequest = t.Infer<typeof SelectionMutationRequest>;

/** Request model for detecting a connected region at a click position. */
export const RegionDetectRequest = t.model("RegionDetectRequest", {
  session_id: t.str(),
  x: t.int().ge(0),
  y: t.int().ge(0),
  include_preview: t.bool().default(false),
});
export type RegionDetectRequest = t.Infer<typeof RegionDetectRequest>;

/** Response model for connected region detection. */
export const RegionDetectResponse = t.model("RegionDetectResponse", {
  region_id: t.str(),
  color_hex: t.str(),
  pixel_count: t.int(),
  preview_url: t.str().nullable().default(null),
  contours: t.list(t.list(t.list(t.float()))).nullable().default(null),
  bbox: t.tuple<[number, number, number, number]>(t.int(), t.int(), t.int(), t.int()).nullable().default(null),
});
export type RegionDetectResponse = t.Infer<typeof RegionDetectResponse>;

/** Request model for replacing color in a selected connected region. */
export const RegionReplaceRequest = t.model("RegionReplaceRequest", {
  session_id: t.str(),
  replacement_color: t.str(),
  gradient_group_index: t.int().nullable().default(null),
  gradient_region_index: t.int().nullable().default(null),
  selection_revision: t.int().ge(0).nullable().default(null),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type RegionReplaceRequest = t.Infer<typeof RegionReplaceRequest>;

/** One region-replacement entry inside a batch request. */
export const RegionReplaceBatchItem = t.model("RegionReplaceBatchItem", {
  replacement_color: t.str(),
  click_x: t.int().nullable().default(null),
  click_y: t.int().nullable().default(null),
  gradient_group_index: t.int().nullable().default(null),
  gradient_region_index: t.int().nullable().default(null),
});
export type RegionReplaceBatchItem = t.Infer<typeof RegionReplaceBatchItem>;

/** Request model for batch region-replacement in a single round-trip. */
export const RegionReplaceBatchRequest = t.model("RegionReplaceBatchRequest", {
  session_id: t.str(),
  items: t.list(RegionReplaceBatchItem).minLength(1),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type RegionReplaceBatchRequest = t.Infer<typeof RegionReplaceBatchRequest>;

/** One gradient-region selector inside a re-quantise request. */
export const RegionRequantizeTarget = t.model("RegionRequantizeTarget", {
  gradient_group_index: t.int().ge(1),
  gradient_region_index: t.int().ge(1),
});
export type RegionRequantizeTarget = t.Infer<typeof RegionRequantizeTarget>;

/** Request model for per-region secondary re-quantisation. */
export const RegionRequantizeRequest = t.model("RegionRequantizeRequest", {
  session_id: t.str(),
  targets: t.list(RegionRequantizeTarget).minLength(1),
  local_quantize_colors: t.int().ge(12).le(256),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type RegionRequantizeRequest = t.Infer<typeof RegionRequantizeRequest>;

/** Request model for replacement undo/redo. */
export const ReplacementHistoryRequest = t.model("ReplacementHistoryRequest", {
  session_id: t.str(),
  action: t.literal("undo", "redo"),
  operation_id: t.str().maxLength(128).nullable().default(null),
});
export type ReplacementHistoryRequest = t.Infer<typeof ReplacementHistoryRequest>;

/** Response model for replacement undo/redo. */
export const ReplacementHistoryResponse = t.model("ReplacementHistoryResponse", {
  status: t.str().default("ok"),
  action: t.literal("undo", "redo"),
  label: t.str().nullable().default(null),
  entry_kind: t.literal("content", "selection").default("content"),
  selection: SelectionDocumentResponse.nullable().default(null),
  message: t.str().default("Replacement history restored"),
  preview_url: t.str(),
  preview_glb_url: t.str().nullable().default(null),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  replacement_regions: t.list(t.dict(t.any())).default(() => []),
  recipe_overrides: t.list(t.dict(t.any())).default(() => []),
  recipe_override_count: t.int().default(0),
  region_replacement_count: t.int().default(0),
  color_layers: t.int().nullable().default(null),
  layer_height_mm: t.float().nullable().default(null),
  gradient_groups: t.list(GradientGroupItem).nullable().default(null),
  free_color_set: t.list(t.str()).default(() => []),
  operation_id: t.str().nullable().default(null),
  editor_content_revision: t.int().ge(0).nullable().default(null),
});
export type ReplacementHistoryResponse = t.Infer<typeof ReplacementHistoryResponse>;

/** Response model for region color replacement. */
export const RegionReplaceResponse = DynamicMaterialResultResponse.extend("RegionReplaceResponse", {
  preview_url: t.str(),
  preview_glb_url: t.str().nullable().default(null),
  color_contours: t.dict(t.any()).nullable().default(null),
  message: t.str().default("Region replaced"),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  gradient_groups: t.list(GradientGroupItem).nullable().default(null),
  selection: SelectionDocumentResponse.nullable().default(null),
}).after(validateBenefitCaps);
export type RegionReplaceResponse = t.Infer<typeof RegionReplaceResponse>;

/** Request model for cleaning up intermediate files after download. */
export const CleanupSessionFilesRequest = t.model("CleanupSessionFilesRequest", {
  session_id: t.str(),
  keep_file_ids: t.list(t.str()).default(() => []),
});
export type CleanupSessionFilesRequest = t.Infer<typeof CleanupSessionFilesRequest>;

export const CleanupSessionFilesResponse = t.model("CleanupSessionFilesResponse", {
  status: t.str().default("success"),
  cleaned: t.int().default(0),
});
export type CleanupSessionFilesResponse = t.Infer<typeof CleanupSessionFilesResponse>;

/** Resolve a preview attachment against the active session's print geometry. */
export const KeychainAnchorRequest = t.model("KeychainAnchorRequest", {
  session_id: t.str().minLength(1),
  outline_width: t.float().ge(0).le(10).default(0),
  width: t.float().ge(2).le(10),
  length: t.float().ge(4).le(15),
  hole: t.float().ge(1).le(5),
  angle: t.float().ge(-180).le(180),
  preset: t.literal("top-center", "top-left", "top-right", "left-center", "right-center", "bottom-center"),
});
export type KeychainAnchorRequest = t.Infer<typeof KeychainAnchorRequest>;

/** The default foot position in display millimetres relative to the body centre. */
export const KeychainAnchorResponse = t.model("KeychainAnchorResponse", {
  x: t.float(),
  y: t.float(),
});
export type KeychainAnchorResponse = t.Infer<typeof KeychainAnchorResponse>;

/** Select the lightweight browser renderer for an active Vector session. */
export const VectorPreviewRendererRequest = t.model("VectorPreviewRendererRequest", {
  session_id: t.str().minLength(1),
  enable_smooth_vector_preview: t.bool().default(true),
});
export type VectorPreviewRendererRequest = t.Infer<typeof VectorPreviewRendererRequest>;

const previewGlbRenderer = () => t.literal("vector_analytic", "segmented");
export type PreviewGlbRenderer = "vector_analytic" | "segmented";

/** The submitted job's state. Only a published GLB has a renderer. */
export const VectorPreviewRendererResponse = t.model("VectorPreviewRendererResponse", {
  session_id: t.str(),
  status: t.literal("pending", "ready", "error").default("pending"),
  job_token: t.str(),
  requested_renderer: previewGlbRenderer(),
  glb_url: t.str().nullable().default(null),
  renderer: previewGlbRenderer().nullable().default(null),
  fallback_reason: t.str().nullable().default(null),
  error: t.str().nullable().default(null),
});
export type VectorPreviewRendererResponse = t.Infer<typeof VectorPreviewRendererResponse>;

/** The settings of the outline shown over the current preview. */
export const OutlineFrameRequest = t.model("OutlineFrameRequest", {
  editor_content_revision: t.int().ge(0),
  width: t.float().ge(0.5).le(10),
  enable_outline: t.bool().default(true),
  enable_inner_outline: t.bool().nullable().default(null),
  inner_outline_width: t.float().ge(0.5).le(10).finite().default(2.0),
  pitch: t.float().gt(0).le(1),
  backing: t.float().ge(0).le(500),
  optical: t.float().gt(0).le(500),
  face: t.literal("down", "up", "double"),
  scale_x: t.float().gt(0).le(1000),
  scale_y: t.float().gt(0).le(1000),
  heights: t.dict(t.float()).nullable().default(null),
  heightmap_max: t.float().gt(0).le(500).nullable().default(null),
  wire: t.float().gt(0).le(500).nullable().default(null),
});
export type OutlineFrameRequest = t.Infer<typeof OutlineFrameRequest>;

/** A single printer bed size option. */
export const BedSizeItem = t.model("BedSizeItem", {
  label: t.str(),
  width_mm: t.int(),
  height_mm: t.int(),
  is_default: t.bool().default(false),
  printer_id: t.str().nullable().default(null),
});
export type BedSizeItem = t.Infer<typeof BedSizeItem>;

/** Response model for the bed size list endpoint. */
export const BedSizeListResponse = t.model("BedSizeListResponse", {
  beds: t.list(BedSizeItem),
});
export type BedSizeListResponse = t.Infer<typeof BedSizeListResponse>;

const lutSourceRequests = createLutSourceRequests({ fields: LutSourceSelection.fields, validate: validateSourceSelection });
export const {
  ConvertPreviewRequest, ConvertGenerateRequest, LargeFormatConvertGenerateRequest,
  LargeFormatGenerateRequest, PuzzleGenerateRequest, ConvertBatchRequest,
} = lutSourceRequests;
export type ConvertPreviewRequest = t.Infer<typeof ConvertPreviewRequest>;
export type ConvertGenerateRequest = t.Infer<typeof ConvertGenerateRequest>;
