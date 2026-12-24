// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/system.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";

export const BuildPlateInfo = t.model("BuildPlateInfo", {
  id: t.str(),
  display_name: t.str(),
  display_name_zh: t.str().default(""),
  image_url: t.str(),
});

/** Slicer-scoped machine registry device profile metadata. */
export const DeviceProfileInfo = t.model("DeviceProfileInfo", {
  device_profile_id: t.str(),
  machine_profile_id: t.str(),
  slicer_id: t.str(),
  nozzle_size: t.str(),
  source_profile_name: t.str(),
  revision: t.str(),
  supported: t.bool().default(true),
  build_plates: t.list(BuildPlateInfo).default(() => []),
  default_build_plate_id: t.str().default(""),
});
export type DeviceProfileInfo = t.Infer<typeof DeviceProfileInfo>;

/** Printer metadata exposed to frontend. */
export const PrinterInfo = t.model("PrinterInfo", {
  id: t.str(),
  display_name: t.str(),
  brand: t.str(),
  bed_width: t.int(),
  bed_depth: t.int(),
  bed_height: t.int(),
  supported_nozzle_sizes: t.list(t.str()).default(() => ["0.2", "0.4"]),
  supported_slicers: t.list(t.str()).default(() => []),
  thumbnail: t.str().default(""),
  device_profiles: t.list(DeviceProfileInfo).default(() => []),
});
export type PrinterInfo = t.Infer<typeof PrinterInfo>;

export const PrinterListResponse = t.model("PrinterListResponse", {
  status: t.str(),
  printers: t.list(PrinterInfo),
});

export const CacheCleanupDetails = t.model("CacheCleanupDetails", {
  registry_cleaned: t.int(),
  sessions_cleaned: t.int(),
  output_files_cleaned: t.int(),
});

export const ClearCacheResponse = t.model("ClearCacheResponse", {
  status: t.str(),
  message: t.str(),
  deleted_files: t.int(),
  freed_bytes: t.int(),
  details: CacheCleanupDetails,
});

/** Internal aggregate result for performCacheCleanup. */
export interface ClearCacheResult {
  registry_cleaned: number;
  sessions_cleaned: number;
  output_files_cleaned: number;
  /** Not in the original: the files that were really deleted. */
  total_deleted_files: number;
  total_freed_bytes: number;
}

/** User settings persisted as `user_settings.json`. */
export const UserSettings = t.model("UserSettings", {
  language: t.literal("zh", "en").default("zh"),
  filament_market: t.literal("auto", "CN", "INTL").default("auto"),
  theme: t.literal("light", "dark").default("light"),
  last_lut: t.str().default(""),
  last_modeling_mode: t.str().default("high-fidelity"),
  last_color_mode: t.str().default("4-Color (RYBW)"),
  last_slicer: t.str().default(""),
  last_bed_label: t.str().default("256×256 mm"),
  palette_mode: t.str().default("swatch"),
  enable_crop_modal: t.bool().strict().default(true),
  enable_blur: t.bool().strict().default(true),
  enable_fancy_loading: t.bool().strict().default(true),
  enable_witty_loading: t.bool().strict().default(true),
  enable_completion_notifications: t.bool().strict().default(false),
  enable_smooth_vector_preview: t.bool().strict().default(true),
  enable_print_resolution_preview: t.bool().strict().default(true),
  preserve_upload_filename_for_3mf: t.bool().strict().default(false),
  printer_model: t.str().default("bambu-h2d"),
  slicer_software: t.str().default("BambuStudio"),
  custom_3mf_template_id: t.str().nullable().default(null),
  device_profile_id: t.str().default("BambuStudio:bbl:bambu-lab-h2d:0.4"),
  build_plate_id: t.str().default(""),
  external_spool_selections: t.dict(t.str()).default(() => ({})),
  build_plate_selections: t.dict(t.str()).default(() => ({})),
  custom_slicer_path: t.str().default(""),
  custom_slicer_id: t.str().default(""),
  nozzle_size: t.str().default("0.4"),
  enable_base_layer_height_modifier: t.bool().strict().default(true),
  enable_wipe_tower_auto_placement: t.bool().strict().default(true),
  enable_solver_cache_grid_selection: t.bool().strict().default(false),
  solver_cache_grid_resolution: t.literal(64, 128, 256, 512, 1024, 2048).default(64),
  svg_pixels_per_mm: t.float().ge(2.0).le(50.0).default(10.0),
  material_delta_e00_tolerance: t.float().ge(0.0).le(5.0).default(0.5),
  auto_replace_gradient_banding: t.bool().strict().default(false),
  generated_file_directory: t.str().maxLength(1024).default(""),
  header_nav_alignment: t.literal("center", "left").default("center"),
  conversion_preferences: t.dict(t.any()).nullable().default(null),
});
export type UserSettings = t.Infer<typeof UserSettings>;

export const UserSettingsResponse = t.model("UserSettingsResponse", {
  status: t.str(),
  settings: UserSettings,
});

export const SaveSettingsResponse = t.model("SaveSettingsResponse", {
  status: t.str(),
  message: t.str(),
});

export const StatsResponse = t.model("StatsResponse", {
  calibrations: t.int().default(0),
  extractions: t.int().default(0),
  conversions: t.int().default(0),
});

export const SlicerInfo = t.model("SlicerInfo", {
  id: t.str(),
  display_name: t.str(),
});

export const SlicerListResponse = t.model("SlicerListResponse", {
  status: t.str(),
  slicers: t.list(SlicerInfo),
});
