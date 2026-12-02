// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/lut.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { JSONDecodeError, ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
import { pyStrip } from "../../lib/py_builtins";
import { type JsonValue, pyJsonLoads } from "../../lib/python_json";

/** Palette entry schema for API responses. */
export const PaletteEntrySchema = t.model("PaletteEntrySchema", {
  color: t.str(),
  material: t.str().default("PLA Basic"),
  hex_color: t.str().nullable().default(null),
  color_name: t.str().nullable().default(null),
});
export type PaletteEntrySchema = t.Infer<typeof PaletteEntrySchema>;

/** Single catalog item for legacy LUT sources. */
export const LutCatalogItem = t.model("LutCatalogItem", {
  name: t.str(),
  color_mode: t.str(),
  path: t.str(),
});

/** Grouped legacy LUT catalog entries. */
export const LutCatalogGroup = t.model("LutCatalogGroup", {
  group_name: t.str(),
  items: t.list(LutCatalogItem).default(() => []),
});

/** One native ColorDB option exposed in the source catalog. */
export const NativeDbOption = t.model("NativeDbOption", {
  name: t.str(),
  path: t.str(),
  color_mode: t.str(),
});

/** Native source catalog entry grouped by vendor/material. */
export const NativeBrandCatalogGroup = t.model("NativeBrandCatalogGroup", {
  brand_key: t.str(),
  material_type: t.str(),
  vendor: t.str(),
  display_name: t.str(),
  db_options: t.list(NativeDbOption).default(() => []),
  default_db_names: t.list(t.str()).default(() => []),
  package_name: t.str().nullable().default(null),
  model_name: t.str().nullable().default(null),
  supported_modes: t.list(t.dict(t.any())).default(() => []),
});

/** Source catalog response containing legacy and native selections. */
export const LutSourceCatalogResponse = t.model("LutSourceCatalogResponse", {
  legacy_groups: t.list(LutCatalogGroup).default(() => []),
  legacy_aliases: t.dict(t.str()).default(() => ({})),
  native_brand_groups: t.list(NativeBrandCatalogGroup).default(() => []),
});

export const LocalLutVersion = t.model("LocalLutVersion", {
  current: t.bool(),
  installed_at: t.str().nullable().default(null),
});

/** Indexed item for the LUT details catalog. */
export const LutDetailsCatalogItem = t.model("LutDetailsCatalogItem", {
  name: t.str(),
  display: t.dict(t.any()).nullable().default(null),
  path: t.str(),
  color_mode: t.str(),
  source_kind: t.str().default("legacy_lookup"),
  compatibility_key: t.str().default(""),
  manufacturer: t.str(),
  material_type: t.str().default(""),
  manufacturer_source: t.str(),
  material_source: t.str(),
  search_tokens: t.list(t.str()).default(() => []),
  revision: t.str().default(""),
  local_version: LocalLutVersion.nullable().default(null),
});

/** Manufacturer-grouped LUT details catalog bucket. */
export const LutDetailsCatalogGroup = t.model("LutDetailsCatalogGroup", {
  manufacturer: t.str(),
  items: t.list(LutDetailsCatalogItem).default(() => []),
});

/** Grouped LUT details catalog response. */
export const LutDetailsCatalogResponse = t.model("LutDetailsCatalogResponse", {
  groups: t.list(LutDetailsCatalogGroup).default(() => []),
});

/** Axis min/max pair for coverage stats. */
export const LutAxisRange = t.model("LutAxisRange", {
  min: t.float(),
  max: t.float(),
});

/** Coverage statistics for LUT detail visualizations. */
export const LutCoverageStatsResponse = t.model("LutCoverageStatsResponse", {
  entry_count: t.int().ge(0),
  plotted_point_count: t.int().ge(0),
  l_range: LutAxisRange,
  a_range: LutAxisRange,
  b_range: LutAxisRange,
  r_range: LutAxisRange,
  g_range: LutAxisRange,
  b_rgb_range: LutAxisRange,
});

/** Plot point for LUT details charts. */
export const LutPlotPoint = t.model("LutPlotPoint", {
  x: t.float(),
  y: t.float(),
  hex_color: t.str(),
  rgb: t.list(t.int()).minLength(3).maxLength(3),
  label: t.str(),
});

/** 3D plot point for LUT details charts. */
export const LutPlotPoint3D = t.model("LutPlotPoint3D", {
  l: t.float(),
  a: t.float(),
  b: t.float(),
  hex_color: t.str(),
  rgb: t.list(t.int()).minLength(3).maxLength(3),
  label: t.str(),
});

/** Hull polygon point for Lab coverage region. */
export const LutHullPoint = t.model("LutHullPoint", {
  x: t.float(),
  y: t.float(),
});

/** Detailed LUT metadata and visualization payload. */
export const LutDetailsResponse = t.model("LutDetailsResponse", {
  name: t.str(),
  path: t.str(),
  manufacturer: t.str(),
  manufacturer_source: t.str(),
  material_type: t.str().default(""),
  material_source: t.str(),
  color_mode: t.str(),
  color_count: t.int().ge(0),
  source_kind: t.str().default("legacy_lookup"),
  schema_version: t.str().default("1.0"),
  capabilities: t.list(t.str()).default(() => []),
  supported_modes: t.list(t.dict(t.any())).default(() => []),
  raw_metadata: t.dict(t.any()).default(() => ({})),
  palette: t.list(PaletteEntrySchema).default(() => []),
  coverage_stats: LutCoverageStatsResponse,
  lab_points: t.list(LutPlotPoint).default(() => []),
  lab_points_3d: t.list(LutPlotPoint3D).default(() => []),
  lab_hull: t.list(LutHullPoint).default(() => []),
  rgb_points: t.list(LutPlotPoint).default(() => []),
  max_color_layers: t.int().default(5),
  layer_height_mm: t.float().default(0.08),
  line_width_mm: t.float().default(0.42),
  base_layers: t.int().default(10),
  base_channel_idx: t.int().default(0),
  layer_order: t.str().default("Top2Bottom"),
});

const LUT_NAMES_ERROR = "lut_names must be a list of strings, JSON array string, or comma-separated string";

function normalizeLutNames(input: unknown): string[] {
  let value = input;
  if (value === null) return [];
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    if (stripped === "") return [];
    if (stripped.startsWith("[") && stripped.endsWith("]")) {
      let parsed: JsonValue;
      try {
        parsed = pyJsonLoads(stripped);
      } catch (error) {
        if (error instanceof JSONDecodeError) throw new ValueError(LUT_NAMES_ERROR);
        throw error;
      }
      if (!Array.isArray(parsed)) throw new ValueError(LUT_NAMES_ERROR);
      value = parsed;
    } else {
      return stripped.split(",").map((item) => pyStrip(item)).filter((item) => item !== "");
    }
  }
  if (Array.isArray(value)) {
    const normalized: string[] = [];
    for (const item of value as unknown[]) {
      if (typeof item !== "string") throw new ValueError("lut_names entries must be strings");
      const strippedItem = pyStrip(item);
      if (strippedItem !== "") normalized.push(strippedItem);
    }
    return normalized;
  }
  throw new ValueError(LUT_NAMES_ERROR);
}

const LutSourceSelectionFields = t.model("LutSourceSelection", {
  source_kind: t.literal("legacy_single", "legacy_multi", "native_bundle").default("legacy_single"),
  lut_name: t.str().nullable().default(null),
  lut_names: t.list(t.str()).before(normalizeLutNames).default(() => []),
  material_type: t.str().nullable().default(null),
  vendor: t.str().nullable().default(null),
  db_names: t.list(t.str()).default(() => []),
});

/**
 * `LutSourceSelection.validate_source_selection`. `extend()` does not copy model validators, so a model that
 * extends LutSourceSelection must add it again with `.after(validateSourceSelection)`.
 */
export function validateSourceSelection<T extends t.Infer<typeof LutSourceSelectionFields>>(value: T): T {
  if (value.source_kind === "legacy_single") {
    if (!value.lut_name) throw new ValueError("legacy_single requires lut_name");
    return value;
  }
  if (value.source_kind === "legacy_multi") {
    const normalized: string[] = [];
    for (const name of [...(value.lut_name ? [value.lut_name] : []), ...value.lut_names]) {
      const cleanName = pyStrip(name);
      if (cleanName !== "" && !normalized.includes(cleanName)) normalized.push(cleanName);
    }
    if (normalized.length === 0) throw new ValueError("legacy_multi requires lut_names or lut_name");
    value.lut_names = normalized;
    value.lut_name = normalized[0]!;
    t.markFieldsSet(value as t.Infer<typeof LutSourceSelectionFields>, "lut_names", "lut_name");
    return value;
  }
  if (!value.material_type || !value.vendor) throw new ValueError("native_bundle requires material_type and vendor");
  if (value.db_names.length === 0) throw new ValueError("native_bundle requires at least one db_names entry");
  return value;
}

/** Shared by the LUT, preview and generate requests. */
export const LutSourceSelection = LutSourceSelectionFields.after(validateSourceSelection);
export type LutSourceSelection = t.Infer<typeof LutSourceSelection>;

/** Statistics from a LUT merge operation. */
export const MergeStats = t.model("MergeStats", {
  total_before: t.int(),
  total_after: t.int(),
  exact_dupes: t.int(),
  similar_removed: t.int(),
});

/** Request model for merging multiple LUTs. */
export const MergeRequest = t.model("MergeRequest", {
  primary_name: t.str(),
  secondary_names: t.list(t.str()),
  dedup_threshold: t.float().ge(0).le(20).default(3.0),
});
export type MergeRequest = t.Infer<typeof MergeRequest>;

/** Response model for a completed LUT merge operation. */
export const MergeResponse = t.model("MergeResponse", {
  status: t.str(),
  message: t.str(),
  filename: t.str(),
  stats: MergeStats,
  palette: t.list(PaletteEntrySchema).default(() => []),
  warnings: t.list(t.str()).default(() => []),
});

/** Single same-recipe comparison item. */
export const CompareDiffItem = t.model("CompareDiffItem", {
  recipe: t.list(t.str()),
  rgb_a: t.list(t.int()).minLength(3).maxLength(3),
  rgb_b: t.list(t.int()).minLength(3).maxLength(3),
  hex_a: t.str(),
  hex_b: t.str(),
  delta_e00: t.float().ge(0),
});

/** Statistics from same-recipe LUT comparison. */
export const CompareStats = t.model("CompareStats", {
  matched_recipe_count: t.int().ge(0),
  recipe_coverage_a: t.float().ge(0).le(1),
  recipe_coverage_b: t.float().ge(0).le(1),
  mean_delta_e00: t.float().ge(0),
  median_delta_e00: t.float().ge(0),
  p95_delta_e00: t.float().ge(0),
  max_delta_e00: t.float().ge(0),
  identical_rgb_count: t.int().ge(0),
  recipes_only_in_a: t.int().ge(0),
  recipes_only_in_b: t.int().ge(0),
});

/** Request model for comparing two LUTs by shared recipe. */
export const CompareRequest = t.model("CompareRequest", {
  lut_a_name: t.str(),
  lut_b_name: t.str(),
  top_n: t.int().ge(1).le(20).default(10),
});
export type CompareRequest = t.Infer<typeof CompareRequest>;

/** Response model for same-recipe LUT comparison. */
export const CompareResponse = t.model("CompareResponse", {
  status: t.str(),
  message: t.str(),
  lut_a_name: t.str(),
  lut_b_name: t.str(),
  lut_a_mode: t.str(),
  lut_b_mode: t.str(),
  stats: CompareStats,
  warnings: t.list(t.str()).default(() => []),
  worst_diffs: t.list(CompareDiffItem).default(() => []),
});

/** Extended LUT info response with LUT V2 capability fields. */
export const LutInfoResponseV2 = t.model("LutInfoResponseV2", {
  name: t.str(),
  color_mode: t.str(),
  color_count: t.int().ge(0),
  palette: t.list(PaletteEntrySchema).default(() => []),
  max_color_layers: t.int().default(5),
  layer_height_mm: t.float().default(0.08),
  line_width_mm: t.float().default(0.42),
  base_layers: t.int().default(10),
  base_channel_idx: t.int().default(0),
  layer_order: t.str().default("Top2Bottom"),
  schema_version: t.str().default("1.0"),
  capabilities: t.list(t.str()).default(() => []),
  supports_predictive_match: t.bool().default(false),
  supports_dynamic_layer_height: t.bool().default(false),
  supports_dynamic_layer_count: t.bool().default(false),
  supports_custom_recipe: t.bool().default(false),
  source_kind: t.str().default("legacy_lookup"),
  supported_modes: t.list(t.dict(t.any())).default(() => []),
});
export type LutInfoResponseV2 = t.Infer<typeof LutInfoResponseV2>;

/** Response model for LUT information queries (`GET /api/lut/{lut_name}/info` before LUT V2). */
export const LutInfoResponse = t.model("LutInfoResponse", {
  name: t.str(),
  color_mode: t.str(),
  color_count: t.int().ge(0),
  palette: t.list(PaletteEntrySchema).default(() => []),
  max_color_layers: t.int().default(5),
  layer_height_mm: t.float().default(0.08),
  line_width_mm: t.float().default(0.42),
  base_layers: t.int().default(10),
  base_channel_idx: t.int().default(0),
  layer_order: t.str().default("Top2Bottom"),
});

/** Predictive source custom recipe color request. */
export const RecipeColorPredictRequest = t.model("RecipeColorPredictRequest", {
  recipe: t.list(t.int()).minLength(1).maxLength(20),
  color_layers: t.int().ge(1).le(20),
  layer_height_mm: t.float().gt(0).le(1),
  layer_order: t.str().default("Top2Bottom"),
});

/** Predicted color response for a custom recipe. */
export const RecipeColorPredictResponse = t.model("RecipeColorPredictResponse", {
  status: t.str(),
  rgb: t.list(t.int()).minLength(3).maxLength(3),
  lab: t.list(t.float()).minLength(3).maxLength(3),
  runtime_mode_key: t.str(),
  source: t.str(),
});

/** Search candidate recipes by a layer pattern. */
export const RecipeSearchRequest = t.model("RecipeSearchRequest", {
  pattern: t.str(),
  color_layers: t.int().ge(1).le(20),
  layer_height_mm: t.float().gt(0).le(1),
  layer_order: t.str().default("Top2Bottom"),
  limit: t.int().ge(1).le(128).default(32),
});

export const RecipeSearchItem = t.model("RecipeSearchItem", {
  recipe: t.list(t.int()),
  rgb: t.list(t.int()),
  lab: t.list(t.float()),
});
export type RecipeSearchItem = t.Infer<typeof RecipeSearchItem>;

export const RecipeSearchResponse = t.model("RecipeSearchResponse", {
  status: t.str(),
  runtime_mode_key: t.str(),
  items: t.list(RecipeSearchItem).default(() => []),
  schema_version: t.str().default("1.0"),
  capabilities: t.list(t.str()).default(() => []),
  source_kind: t.str().default("legacy_lookup"),
  supported_modes: t.list(t.dict(t.any())).default(() => []),
  supports_predictive_match: t.bool().default(false),
  supports_dynamic_layer_height: t.bool().default(false),
  supports_dynamic_layer_count: t.bool().default(false),
  supports_custom_recipe: t.bool().default(false),
});
