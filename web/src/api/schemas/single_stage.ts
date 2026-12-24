// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/single_stage.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID } from "../../config/printers";
import { pyStrip } from "../../core/single_stage/python_support";
import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
import { pyLower } from "../../lib/py_builtins";
import { PaletteEntrySchema } from "./lut";

const nonEmpty = () =>
  t.str().after((value) => {
    const cleaned = pyStrip(value);
    if (!cleaned) throw new ValueError("value cannot be blank");
    return cleaned;
  });

export const MaterialSyncRollbackRequest = t.model("MaterialSyncRollbackRequest", {
  material_id: nonEmpty(),
  revision_id: nonEmpty(),
});
export type MaterialSyncRollbackRequest = t.Infer<typeof MaterialSyncRollbackRequest>;

export const MaterialRegistryInstallRequest = t.model("MaterialRegistryInstallRequest", {
  package_url: nonEmpty(),
  package_sha256: nonEmpty(),
  material_id: nonEmpty(),
  revision_id: nonEmpty(),
  account_id: t.str().maxLength(200).nullable().default(null),
});
export type MaterialRegistryInstallRequest = t.Infer<typeof MaterialRegistryInstallRequest>;

/** Request model for updating saved material metadata. */
export const GradientCardMaterialUpdateRequest = t.model("GradientCardMaterialUpdateRequest", {
  material_name: t.str().after((value) => {
    const cleaned = pyStrip(value);
    if (!cleaned) throw new ValueError("material_name is required");
    return cleaned;
  }),
  brand: t.str().nullable().default(null).after((value) => (value === null ? null : pyStrip(value) || null)),
  estimated_rgb: t.list(t.int()).nullable().default(null).after((value) => {
    if (value === null) return null;
    if (value.length !== 3) throw new ValueError("estimated_rgb must contain exactly 3 channels");
    for (const channel of value) {
      if (!(Number(channel) >= 0 && Number(channel) <= 255)) {
        throw new ValueError("estimated_rgb channels must be integers in [0, 255]");
      }
    }
    return value;
  }),
});
export type GradientCardMaterialUpdateRequest = t.Infer<typeof GradientCardMaterialUpdateRequest>;

/** Request model for exporting multiple saved material archives. */
export const MaterialLibraryBulkExportRequest = t.model("MaterialLibraryBulkExportRequest", {
  directory_names: t.list(t.str()).minLength(1).after((value) => {
    const cleaned = value.filter((name) => typeof name === "string" && pyStrip(name)).map((name) => pyStrip(name));
    if (cleaned.length !== value.length || cleaned.length === 0) {
      throw new ValueError("directory_names must contain non-empty strings");
    }
    return cleaned;
  }),
});
export type MaterialLibraryBulkExportRequest = t.Infer<typeof MaterialLibraryBulkExportRequest>;
/** Request of `POST /api/calibration/generate-single-stage-kit`. */
export const SingleStageKitGenerateRequest = t.model("SingleStageKitGenerateRequest", {
  palette: t.list(PaletteEntrySchema).minLength(1),
  substrate_id: t.str().default("white"),
  substrate_display_name: t.str().default("White"),
  material_default: t.str().default("PLA Basic"),
  layer_height_mm: t.float().ge(0.04).le(0.3).default(0.04),
  printer_id: t.str().default(DEFAULT_PRINTER_ID),
  slicer: t.str().default(DEFAULT_SLICER_ID),
  custom_3mf_template_id: t.str().nullable().default(null),
  nozzle_size: t.str().default("0.4"),
  device_profile_id: t.str().nullable().default(null),
  build_plate_id: t.str().nullable().default(null),
});
export type SingleStageKitGenerateRequest = t.Infer<typeof SingleStageKitGenerateRequest>;

// ---- material recipe preview and swatch (material-workbench routes) ----

/** Forward-simulate the predicted color of a stacked-material recipe. */
export const MaterialRecipePreviewRequest = t.model("MaterialRecipePreviewRequest", {
  directory_names: t.list(t.str()).minLength(1).maxLength(64).after((value) => {
    const cleaned = value.filter((name) => typeof name === "string" && pyStrip(name)).map((name) => pyStrip(name));
    if (cleaned.length !== value.length || cleaned.length === 0) {
      throw new ValueError("directory_names must contain non-empty strings");
    }
    return cleaned;
  }),
  layer_height_mm: t.float().gt(0.0).le(1.0).default(0.08),
  substrate: t.str().default("white").after((value) => {
    const cleaned = pyLower(pyStrip(value));
    if (cleaned !== "white" && cleaned !== "black") throw new ValueError("substrate must be 'white' or 'black'");
    return cleaned;
  }),
});
export type MaterialRecipePreviewRequest = t.Infer<typeof MaterialRecipePreviewRequest>;

/** Single material-archive recipe for swatch generation. */
export const MaterialRecipeSwatchItemRequest = t.model("MaterialRecipeSwatchItemRequest", {
  directory_names: t.list(t.str()).minLength(1).maxLength(64),
  result_hex: t.str(),
  layer_height_mm: t.float().gt(0.0).le(1.0).default(0.08),
  substrate: t.str().default("white"),
});

/** Batch request for generating a 3MF swatch file from material-archive recipes. */
export const MaterialRecipeSwatchRequest = t.model("MaterialRecipeSwatchRequest", {
  recipes: t.list(MaterialRecipeSwatchItemRequest).minLength(1).maxLength(100),
  block_size_mm: t.float().ge(5.0).le(50.0).default(15.0),
  gap_mm: t.float().ge(0.5).le(10.0).default(2.0),
  cols: t.int().ge(0).le(20).default(0),
  face_orientation: t.literal("down", "up").nullable().default(null),
  structure_mode: t.str().default("Single-sided"),
  printer_id: t.str().default("bambu-h2d"),
  slicer: t.str().default("BambuStudio"),
  custom_3mf_template_id: t.str().nullable().default(null),
  nozzle_size: t.str().default("0.4"),
  device_profile_id: t.str().nullable().default(null),
  build_plate_id: t.str().nullable().default(null),
});
export type MaterialRecipeSwatchRequest = t.Infer<typeof MaterialRecipeSwatchRequest>;

/** Response for material-archive swatch generation. */
export const MaterialRecipeSwatchResponse = t.model("MaterialRecipeSwatchResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  preview_url: t.str().nullable().default(null),
  recipe_count: t.int(),
});
export type MaterialRecipeSwatchResponse = t.Infer<typeof MaterialRecipeSwatchResponse>;
