// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/extractor.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Request models of the color extraction API: calibration board scanning and manual LUT cell correction.
import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
import { PaletteEntrySchema } from "./lut";

// ========== Enums ==========

/** Color mode for calibration and extraction. */
export const CalibrationColorMode = t.enumOf(
  "BW (Black & White)", "4-Color (CMYW)", "4-Color (RYBW)", "5-Color Extended (1444)", "6-Color (CMYWGK 1296)",
  "6-Color (RYBWGK 1296)", "8-Color Max",
);

/** Page selector for paged calibration workflows: "Page 1" to "Page 24". */
export const ExtractorPage = t.enumOf(
  ...(Array.from({ length: 24 }, (_, i) => `Page ${i + 1}`) as [string, ...string[]]),
);

// ========== Models ==========

/** Request model for extracting colors from a photographed calibration board. */
export const ExtractorExtractRequest = t.model("ExtractorExtractRequest", {
  color_mode: CalibrationColorMode.default("4-Color (RYBW)"),
  corner_points: t.list(t.tuple(t.int(), t.int())).minLength(4).maxLength(4),
  offset_x: t.int().ge(-30).le(30).default(0),
  offset_y: t.int().ge(-30).le(30).default(0),
  zoom: t.float().ge(0.8).le(1.2).default(1.0),
  distortion: t.float().ge(-0.2).le(0.2).default(0.0),
  vignette_correction: t.bool().default(false),
  page: ExtractorPage.default("Page 1"),
  eight_color_full_export: t.bool().default(false),
});
export type ExtractorExtractRequest = t.Infer<typeof ExtractorExtractRequest>;

/** Request model for merging extracted 8-color pages. */
export const ExtractorMergeEightColorRequest = t.model("ExtractorMergeEightColorRequest", {
  eight_color_full_export: t.bool().default(false),
});
export type ExtractorMergeEightColorRequest = t.Infer<typeof ExtractorMergeEightColorRequest>;

/** Request model for manually overriding a single LUT cell color. */
export const ExtractorManualFixRequest = t.model("ExtractorManualFixRequest", {
  lut_path: t.str().default(""),
  session_id: t.str().default(""),
  cell_coord: t.tuple(t.int(), t.int()).nullable().default(null),
  row_index: t.int().ge(0).nullable().default(null),
  override_color: t.str(),
}).after((self) => {
  if (self.row_index === null && self.cell_coord === null) throw new ValueError("row_index or cell_coord is required");
  return self;
});
export type ExtractorManualFixRequest = t.Infer<typeof ExtractorManualFixRequest>;

/** Request model for resolving a LUT preview click to a backend layout cell. */
export const ExtractorResolveCellRequest = t.model("ExtractorResolveCellRequest", {
  session_id: t.str(),
  x: t.float().ge(0.0).le(1.0),
  y: t.float().ge(0.0).le(1.0),
  card_index: t.int().ge(0).default(0),
});
export type ExtractorResolveCellRequest = t.Infer<typeof ExtractorResolveCellRequest>;

/** Request model for confirming the user palette after extraction. */
export const ConfirmPaletteRequest = t.model("ConfirmPaletteRequest", {
  session_id: t.str(),
  manufacturer: t.str().default(""),
  type: t.str().default(""),
  palette: t.list(PaletteEntrySchema).minLength(1),
});
export type ConfirmPaletteRequest = t.Infer<typeof ConfirmPaletteRequest>;
