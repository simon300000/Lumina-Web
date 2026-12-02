// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/single_stage.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID } from "../../config/printers";
import { pyStrip } from "../../core/single_stage/python_support";
import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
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
