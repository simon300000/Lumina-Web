// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/responses.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the LUT response models of api/schemas/responses.py that api/routers/lut.py uses. They belong in
// `responses.ts`; they are separate until the branches that create that file are merged.
import * as t from "../../engine/schema";

/** 单个 LUT 预设信息。 */
export const LutInfo = t.model("LutInfo", {
  name: t.str(),
  color_mode: t.str(),
  path: t.str(),
});

/** LUT 列表响应。 */
export const LUTListResponse = t.model("LUTListResponse", {
  legacy_aliases: t.dict(t.str()).default(() => ({})),
  luts: t.list(LutInfo),
});

/** 单个 LUT 颜色条目。 */
export const LutColorEntry = t.model("LutColorEntry", {
  hex: t.str(),
  rgb: t.tuple(t.int(), t.int(), t.int()),
});
export type LutColorEntry = t.Infer<typeof LutColorEntry>;

/** Single LUT card/page layout descriptor. */
export const LutCardPageResponse = t.model("LutCardPageResponse", {
  page_index: t.int(),
  page_label: t.str(),
  card_index: t.int(),
  card_label: t.str(),
  start_index: t.int(),
  item_count: t.int(),
  data_rows: t.int(),
  data_cols: t.int(),
  padding: t.int(),
  physical_rows: t.int(),
  physical_cols: t.int(),
});

/** Resolved LUT card layout. */
export const LutCardLayoutResponse = t.model("LutCardLayoutResponse", {
  color_mode: t.str(),
  total_count: t.int(),
  pages: t.list(LutCardPageResponse),
});

/** LUT colors grouped by backend-resolved card/page. */
export const LutColorsCardResponse = t.model("LutColorsCardResponse", {
  page: LutCardPageResponse,
  colors: t.list(LutColorEntry),
});

/** LUT 颜色列表响应。 */
export const LutColorsResponse = t.model("LutColorsResponse", {
  lut_name: t.str(),
  total: t.int(),
  colors: t.list(LutColorEntry),
  layout: LutCardLayoutResponse.nullable().default(null),
  cards: t.list(LutColorsCardResponse).default(() => []),
});
