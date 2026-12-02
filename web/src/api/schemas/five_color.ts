// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/five_color.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Five-Color Query: request and response models of the five-color combination query.
import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
import { pyInt, pyStrip } from "../../lib/py_builtins";

const rgbTuple = () => t.tuple(t.int(), t.int(), t.int());

/** 单个基础颜色条目。 */
export const BaseColorEntry = t.model("BaseColorEntry", {
  index: t.int(),
  rgb: rgbTuple(),
  name: t.str(),
  hex: t.str(),
});
export type BaseColorEntry = t.Infer<typeof BaseColorEntry>;

/** 基础颜色列表响应。null 表示不限制组合，空列表表示没有合法的五色组合。 */
export const BaseColorsResponse = t.model("BaseColorsResponse", {
  lut_name: t.str(),
  color_count: t.int(),
  colors: t.list(BaseColorEntry),
  combinations: t.list(t.list(t.int())).nullable().default(null),
});
export type BaseColorsResponse = t.Infer<typeof BaseColorsResponse>;

/** 五色组合查询请求。 */
export const FiveColorQueryRequest = t.model("FiveColorQueryRequest", {
  lut_name: t.str(),
  selected_indices: t.list(t.int()).minLength(5).maxLength(6),
});
export type FiveColorQueryRequest = t.Infer<typeof FiveColorQueryRequest>;

const fiveColorQueryResponseFields = {
  found: t.bool(),
  selected_indices: t.list(t.int()),
  result_rgb: rgbTuple().nullable().default(null),
  result_hex: t.str().nullable().default(null),
  row_index: t.int(),
  message: t.str(),
  source: t.str().default(""),
  reason: t.str().nullable().default(null),
};

/** 五色组合查询响应。 */
export const FiveColorQueryResponse = t.model("FiveColorQueryResponse", fiveColorQueryResponseFields);
export type FiveColorQueryResponse = t.Infer<typeof FiveColorQueryResponse>;

/** 匹配颜色在色卡布局中的坐标。 */
export const FiveColorCardCoordinate = t.model("FiveColorCardCoordinate", {
  card_index: t.int(),
  card_label: t.str(),
  page_index: t.int(),
  page_label: t.str(),
  grid_size: t.int(),
  data_rows: t.int(),
  data_cols: t.int(),
  row: t.int(),
  col: t.int(),
  data_row: t.int(),
  data_col: t.int(),
  display_row: t.int(),
  display_col: t.int(),
  physical_row: t.int(),
  physical_col: t.int(),
  row_index: t.int(),
});

const optionalInt = () => t.int().nullable().default(null);
const optionalStr = () => t.str().nullable().default(null);

/** 虚拟小色卡中的单个格子。 */
export const FiveColorNeighborhoodCell = t.model("FiveColorNeighborhoodCell", {
  card_index: optionalInt(),
  card_label: optionalStr(),
  page_index: optionalInt(),
  page_label: optionalStr(),
  grid_size: optionalInt(),
  data_rows: optionalInt(),
  data_cols: optionalInt(),
  row: optionalInt(),
  col: optionalInt(),
  data_row: optionalInt(),
  data_col: optionalInt(),
  display_row: optionalInt(),
  display_col: optionalInt(),
  physical_row: optionalInt(),
  physical_col: optionalInt(),
  row_index: optionalInt(),
  rgb: rgbTuple().nullable().default(null),
  hex: optionalStr(),
  is_match: t.bool().default(false),
});

/** `normalize_target_hex`: normalize and validate a #RRGGBB value. */
function normalizeTargetHex(value: string): string {
  let normalized = pyStrip(value).toUpperCase();
  if (!normalized.startsWith("#")) normalized = `#${normalized}`;
  if ([...normalized].length !== 7) throw new ValueError("target_hex must be #RRGGBB");
  try {
    pyInt([...normalized].slice(1).join(""), 16);
  } catch (error) {
    if (error instanceof ValueError) throw new ValueError("target_hex must be #RRGGBB");
    throw error;
  }
  return normalized;
}

/** 按目标色值反查五层配方请求。 */
export const FiveColorMatchRequest = t.model("FiveColorMatchRequest", {
  lut_name: t.str(),
  target_hex: t.str().after(normalizeTargetHex),
  neighborhood_radius: t.int().ge(0).le(4).default(2),
});
export type FiveColorMatchRequest = t.Infer<typeof FiveColorMatchRequest>;

/** 按目标色值反查五层配方响应。 */
export const FiveColorMatchResponse = FiveColorQueryResponse.extend("FiveColorMatchResponse", {
  target_rgb: rgbTuple(),
  target_hex: t.str(),
  matched_rgb: rgbTuple().nullable().default(null),
  matched_hex: t.str().nullable().default(null),
  delta_e: t.float().nullable().default(null),
  coordinate: FiveColorCardCoordinate,
  neighborhood: t.list(t.list(FiveColorNeighborhoodCell)),
});
export type FiveColorMatchResponse = t.Infer<typeof FiveColorMatchResponse>;

// ========== Recipe Swatch Models ==========

/** 单个配方色块请求。 */
export const RecipeSwatchItemRequest = t.model("RecipeSwatchItemRequest", {
  selected_indices: t.list(t.int()).minLength(5).maxLength(6),
  result_hex: t.str(),
  base_color_names: t.list(t.str()).default(() => []),
  base_color_hexes: t.list(t.str()).default(() => []),
});
export type RecipeSwatchItemRequest = t.Infer<typeof RecipeSwatchItemRequest>;

/** 配方色块 3MF 批量生成请求。 */
export const RecipeSwatchRequest = t.model("RecipeSwatchRequest", {
  lut_name: t.str(),
  recipes: t.list(RecipeSwatchItemRequest).minLength(1).maxLength(100),
  block_size_mm: t.float().ge(5.0).le(50.0).default(15.0),
  gap_mm: t.float().ge(0.5).le(10.0).default(2.0),
  cols: t.int().ge(0).le(20).default(0),
  structure_mode: t.str().default("Single-sided"),
  printer_id: t.str().default("bambu-h2d"),
  slicer: t.str().default("BambuStudio"),
  custom_3mf_template_id: t.str().nullable().default(null),
  nozzle_size: t.str().default("0.4"),
  device_profile_id: t.str().nullable().default(null),
  build_plate_id: t.str().nullable().default(null),
});
export type RecipeSwatchRequest = t.Infer<typeof RecipeSwatchRequest>;

/** 配方色块 3MF 生成响应。 */
export const RecipeSwatchResponse = t.model("RecipeSwatchResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  preview_url: t.str().nullable().default(null),
  recipe_count: t.int(),
});
export type RecipeSwatchResponse = t.Infer<typeof RecipeSwatchResponse>;
