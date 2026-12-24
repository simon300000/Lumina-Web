// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/responses.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material and registry classes first, then the converter route classes, in the order of the Python module.

import * as t from "../../engine/schema";
import { RecipeOverrideItem, SelectionDocumentResponse, VirtualMaterial } from "./converter";
import { DynamicMaterialResultResponse, validateBenefitCaps } from "./dynamic_material";
import { LutCoverageStatsResponse, LutHullPoint, LutPlotPoint, LutPlotPoint3D, PaletteEntrySchema } from "./lut";
import { LutCardLayoutResponse } from "./responses_lut";

const optionalStr = () => t.str().nullable().default(null);
const strList = () => t.list(t.str()).default(() => []);
const anyDict = () => t.dict(t.any()).default(() => ({}));

const MATERIAL_PATH_RESPONSE_KEYS = new Set(["archive_path", "stage_a_params_path", "cache_file_path"]);

/** Return a material response item without paths of saved files. */
export function publicMaterialResponseItem(item: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([key]) => !MATERIAL_PATH_RESPONSE_KEYS.has(key)));
}

export const AggregationRunScoreResponse = t.model("AggregationRunScoreResponse", {
  index: t.int(),
  is_fresh: t.bool().default(false),
  bias_flag_count: t.int().default(0),
  bias_flags: strList(),
  structural_flag_count: t.int().default(0),
  structural_flags: strList(),
  white_c0_avg: t.float().nullable().default(null),
  image_source: optionalStr(),
  cross_val_rmse: t.float().nullable().default(null),
});

export const AggregationExcludedRunResponse = t.model("AggregationExcludedRunResponse", {
  index: t.int(),
  reason: t.str(),
  bias_flags: strList(),
  structural_flags: strList(),
  cross_val_rmse: t.float().nullable().default(null),
});

export const AggregationSelectionResponse = t.model("AggregationSelectionResponse", {
  selected_indices: t.list(t.int()).default(() => []),
  excluded_runs: t.list(AggregationExcludedRunResponse).default(() => []),
  selection_strategy: t.str().default("bias_filter_v1"),
  run_scores: t.list(AggregationRunScoreResponse).default(() => []),
  fresh_index: t.int().nullable().default(null),
});

export const SavedMaterialSummaryResponse = t.model("SavedMaterialSummaryResponse", {
  material_name: t.str(),
  directory_name: t.str(),
  brand: optionalStr(),
  verification_count: t.int().default(1),
  created_at: optionalStr(),
  updated_at: optionalStr(),
  aggregation_method: optionalStr(),
  aggregation_selection: AggregationSelectionResponse.nullable().default(null),
});

/** Gradient-card material archive save response. */
export const GradientCardMaterialSaveResponse = t.model("GradientCardMaterialSaveResponse", {
  status: t.str(),
  message: t.str(),
  material_file_url: t.str(),
  stage_a_params_url: t.str(),
  material_summary: SavedMaterialSummaryResponse,
  contribution: t.dict(t.any()).nullable().default(null),
});

/** Gradient-card material archive delete response. */
export const GradientCardMaterialDeleteResponse = t.model("GradientCardMaterialDeleteResponse", {
  status: t.str(),
  message: t.str(),
  directory_name: t.str(),
  material_name: t.str(),
});

/** Summary row for a single saved material verification run. */
export const SavedMaterialVerificationHistoryItemResponse = t.model("SavedMaterialVerificationHistoryItemResponse", {
  verification_index: t.int(),
  captured_at: optionalStr(),
  mean_delta_e: t.float().nullable().default(null),
  rmse_linear: t.float().nullable().default(null),
  estimated_rgb: t.list(t.int()).default(() => []),
  estimated_k: t.list(t.float()).default(() => []),
  e_values: t.list(t.float()).default(() => []),
  k_values: t.list(t.float()).default(() => []),
  white_c0_values: t.list(t.float()).default(() => []),
  black_c0_values: t.list(t.float()).default(() => []),
  white_detected_orientation: optionalStr(),
  black_detected_orientation: optionalStr(),
});

const nonBlank = () => t.str().pattern(/\S/);

/** `core/single_stage/measurement.py: BackingVersion`. */
export const BackingVersion = t.model("BackingVersion", { id: nonBlank(), revision: nonBlank() });

/** `core/single_stage/measurement.py: BackingRef`: the measured backings that a calibration used. */
export const BackingRef = t.model("BackingRef", { white: BackingVersion, black: BackingVersion });
export type BackingRef = t.Infer<typeof BackingRef>;

/** Public library row for a saved Stage A material archive. */
export const SavedMaterialLibraryItemResponse = t.model("SavedMaterialLibraryItemResponse", {
  material_name: t.str(),
  display: t.dict(t.any()).nullable().default(null),
  directory_name: t.str(),
  brand: optionalStr(),
  material_type: optionalStr(),
  material_type_source: t.literal("archive", "legacy_name").nullable().default(null),
  material_product_id: optionalStr(),
  material_profile_id: optionalStr(),
  contributor_name: optionalStr(),
  created_at: optionalStr(),
  updated_at: optionalStr(),
  material_file_url: optionalStr(),
  stage_a_params_url: optionalStr(),
  estimated_rgb: t.list(t.int()).default(() => []),
  layer_height_mm: t.float().nullable().default(null),
  mean_delta_e: t.float().nullable().default(null),
  verification_count: t.int().default(1),
  backing_ref: BackingRef.nullable().default(null),
  verification_history: t.list(SavedMaterialVerificationHistoryItemResponse).default(() => []),
  usage_total: t.int().default(0),
  usage_by_color_mode: t.dict(t.int()).default(() => ({})),
  usage_last_used_at: optionalStr(),
  usage_last_used_color_mode: optionalStr(),
  sync_material_id: optionalStr(),
  sync_revision_id: optionalStr(),
  sync_channel: optionalStr(),
  sync_official: t.bool().default(false),
});

/** Gradient-card material archive metadata update response. */
export const GradientCardMaterialUpdateResponse = t.model("GradientCardMaterialUpdateResponse", {
  status: t.str(),
  message: t.str(),
  material: SavedMaterialLibraryItemResponse,
});

/** Saved gradient-card material archive library response. */
export const GradientCardMaterialLibraryResponse = t.model("GradientCardMaterialLibraryResponse", {
  status: t.str(),
  message: t.str(),
  materials: t.list(SavedMaterialLibraryItemResponse).default(() => []),
});

/** Saved gradient-card material archive bulk export response. */
export const GradientCardMaterialBulkExportResponse = t.model("GradientCardMaterialBulkExportResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  filename: t.str(),
  exported_count: t.int(),
  exported_directory_names: t.list(t.str()).default(() => []),
});

/** Saved gradient-card material archive bulk import response. */
export const GradientCardMaterialBulkImportResponse = t.model("GradientCardMaterialBulkImportResponse", {
  status: t.str(),
  message: t.str(),
  imported_count: t.int(),
  imported_materials: t.list(SavedMaterialSummaryResponse).default(() => []),
});

export const MaterialSyncRevisionResponse = t.model("MaterialSyncRevisionResponse", {
  revision_id: t.str(),
  installed_at: optionalStr(),
});

export const MaterialSyncInstalledEntryResponse = t.model("MaterialSyncInstalledEntryResponse", {
  material_id: t.str(),
  revision_id: t.str(),
  content_hash: t.str(),
  channel: t.str(),
  source: t.str(),
  local_directory: t.str(),
  display_brand: t.str(),
  display_name: t.str(),
  installed_at: optionalStr(),
  updated_at: optionalStr(),
  local_exists: t.bool().default(false),
  material_file_exists: t.bool().default(false),
  available_revisions: strList(),
  revision_history: t.list(MaterialSyncRevisionResponse).default(() => []),
});

export const MaterialSyncStatusResponse = t.model("MaterialSyncStatusResponse", {
  status: t.str(),
  message: t.str(),
  source_scope: optionalStr(),
  schema_version: t.str(),
  index_state: t.literal("missing", "ready", "invalid"),
  last_sync_at: optionalStr(),
  registries: anyDict(),
  // Folders that Windows does not let the server read. Always empty here.
  restricted_directories: strList(),
  installed_count: t.int().default(0),
  installed: t.list(MaterialSyncInstalledEntryResponse).default(() => []),
  local_overrides_count: t.int().default(0),
});

export const MaterialSyncInstallResponse = t.model("MaterialSyncInstallResponse", {
  status: t.str(),
  message: t.str(),
  installed_count: t.int(),
  installed_materials: t.list(SavedMaterialSummaryResponse).default(() => []),
  activity_recorded: t.bool().nullable().default(null),
});

export const MaterialSyncRefreshFailureResponse = t.model("MaterialSyncRefreshFailureResponse", {
  material_id: t.str().default(""),
  revision_id: t.str().default(""),
  package_url: t.str().default(""),
  error: t.str(),
});

export const MaterialSyncRefreshResponse = t.model("MaterialSyncRefreshResponse", {
  status: t.str(),
  message: t.str(),
  registry_url: t.str(),
  channels: strList(),
  checked_count: t.int(),
  installed_count: t.int(),
  skipped_count: t.int(),
  failed_count: t.int(),
  installed_materials: t.list(SavedMaterialSummaryResponse).default(() => []),
  failures: t.list(MaterialSyncRefreshFailureResponse).default(() => []),
});

export const MaterialSyncRollbackResponse = t.model("MaterialSyncRollbackResponse", {
  status: t.str(),
  message: t.str(),
  material_id: t.str(),
  revision_id: t.str(),
  content_hash: t.str(),
  channel: t.str(),
  local_directory: t.str(),
});

export const MaterialRegistryCatalogEntryResponse = t.model("MaterialRegistryCatalogEntryResponse", {
  material_id: t.str(),
  revision_id: t.str(),
  content_hash: t.str(),
  channel: t.str(),
  visibility: t.str(),
  local_directory: t.str(),
  display: anyDict(),
  compatibility: anyDict(),
  package_url: t.str(),
  package_sha256: t.str(),
  package_bytes: t.int(),
  card_metadata: t.dict(t.any()).nullable().default(null),
  /** Calibrator display name, method and time. */
  calibration_provenance: t.dict(t.any()).nullable().default(null),
});

export const MaterialRegistryCatalogResponse = t.model("MaterialRegistryCatalogResponse", {
  schema_version: t.str(),
  source_scope: optionalStr(),
  cached: t.bool().default(false),
  fetched_at: optionalStr(),
  channels: strList(),
  count: t.int(),
  total_count: t.int().nullable().default(null),
  offset: t.int().default(0),
  limit: t.int().nullable().default(null),
  materials: t.list(MaterialRegistryCatalogEntryResponse).default(() => []),
});

// --- Converter route responses ---

/**
 * `_NoPublic3mfDiskPathMixin._redact_threemf_disk_path`: a server-local generated 3MF path is never public. The
 * mixin has no field; it adds this `before` validator to `threemf_disk_path` of the classes that have it.
 */
export const redactThreemfDiskPath = (_value: unknown): null => null;
const threemfDiskPath = () => t.str().nullable().before(redactThreemfDiskPath).default(null);

/** Recipe color prediction response. */
export const RecipePredictResponse = t.model("RecipePredictResponse", {
  status: t.str(),
  message: t.str(),
  rgb: t.list(t.int()).default(() => []),
  lab: t.list(t.float()).default(() => []),
  source: t.str(),
  runtime_mode_key: t.str().nullable().default(null),
});
export type RecipePredictResponse = t.Infer<typeof RecipePredictResponse>;

/** One suggested recipe ranked by CIEDE2000 distance. */
export const SimilarRecipeItem = t.model("SimilarRecipeItem", {
  hex: t.str(),
  rgb: t.list(t.int()),
  delta_e00: t.float(),
  recipe: t.list(t.int()),
  source: t.literal("lut", "predictive", "image"),
  in_image: t.bool().default(false),
});
export type SimilarRecipeItem = t.Infer<typeof SimilarRecipeItem>;

/** Similar-recipe suggestions for one target colour. */
export const SimilarRecipesResponse = t.model("SimilarRecipesResponse", {
  status: t.str().default("ok"),
  target_color: t.str(),
  layer_order: t.str().default("Top2Bottom"),
  predictive_available: t.bool().default(false),
  items: t.list(SimilarRecipeItem).default(() => []),
});
export type SimilarRecipesResponse = t.Infer<typeof SimilarRecipesResponse>;

/** Recipe override apply response. */
export const RecipeOverrideApplyResponse = DynamicMaterialResultResponse.extend("RecipeOverrideApplyResponse", {
  status: t.str(),
  message: t.str(),
  preview_url: t.str(),
  preview_glb_url: t.str().nullable().default(null),
  rgb: t.list(t.int()).default(() => []),
  lab: t.list(t.float()).default(() => []),
  source: t.str(),
  runtime_mode_key: t.str().nullable().default(null),
  override_count: t.int().default(0),
  recipe_overrides: t.list(RecipeOverrideItem).default(() => []),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  selection: SelectionDocumentResponse.nullable().default(null),
}).after(validateBenefitCaps);
export type RecipeOverrideApplyResponse = t.Infer<typeof RecipeOverrideApplyResponse>;

/** Per-region current recipe payload. */
export const RegionRecipeEntry = t.model("RegionRecipeEntry", {
  region_id: t.str(),
  recipe: t.list(t.int()).default(() => []),
  virtual_materials: t.list(VirtualMaterial).nullable().default(null),
  color_layers: t.int().default(0),
  layer_height_mm: t.float().default(0.08),
  layer_order: t.str().default("Top2Bottom"),
});
export type RegionRecipeEntry = t.Infer<typeof RegionRecipeEntry>;

/** Response for `POST /api/convert/region-recipe`. */
export const RegionRecipeResponse = t.model("RegionRecipeResponse", {
  status: t.str(),
  message: t.str(),
  recipes: t.list(RegionRecipeEntry).default(() => []),
});
export type RegionRecipeResponse = t.Infer<typeof RegionRecipeResponse>;

/** Endpoint performance timings in milliseconds. */
export const PerformanceTimingResponse = t.model("PerformanceTimingResponse", {
  total_ms: t.float().nullable().default(null),
  upload_ms: t.float().nullable().default(null),
  worker_ms: t.float().nullable().default(null),
  endpoint_to_enqueue_ms: t.float().nullable().default(null),
  queue_wait_ms: t.float().nullable().default(null),
  worker_execution_ms: t.float().nullable().default(null),
  result_delivery_ms: t.float().nullable().default(null),
  endpoint_post_worker_ms: t.float().nullable().default(null),
  pickle_load_ms: t.float().nullable().default(null),
  segmented_glb_ms: t.float().nullable().default(null),
  palette_ms: t.float().nullable().default(null),
  overhead_ms: t.float().nullable().default(null),
});
export type PerformanceTimingResponse = t.Infer<typeof PerformanceTimingResponse>;

/** Preview generation response. */
export const PreviewResponse = DynamicMaterialResultResponse.extend("PreviewResponse", {
  session_id: t.str(),
  status: t.str(),
  message: t.str(),
  preview_url: t.str(),
  preview_glb_url: t.str().nullable().default(null),
  svg_hole_compensation_enabled: t.bool().default(false),
  lut_match_mode: t.str().nullable().default(null),
  lut_match_info: t.dict(t.any()).nullable().default(null),
  palette: t.list(t.dict(t.any())),
  dimensions: t.dict(t.any()),
  contours: t.dict(t.list(t.list(t.list(t.float())))).nullable().default(null),
  warnings: t.list(t.str()).default(() => []),
  performance_timing: PerformanceTimingResponse.nullable().default(null),
}).after(validateBenefitCaps);
export type PreviewResponse = t.Infer<typeof PreviewResponse>;

/** Color replacement response. */
export const ColorReplaceResponse = DynamicMaterialResultResponse.extend("ColorReplaceResponse", {
  status: t.str(),
  message: t.str(),
  preview_url: t.str(),
  preview_3d_url: t.str().nullable().default(null),
  replacement_count: t.int(),
  replacement_regions: t.list(t.dict(t.any())).default(() => []),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  selection: SelectionDocumentResponse.nullable().default(null),
}).after(validateBenefitCaps);
export type ColorReplaceResponse = t.Infer<typeof ColorReplaceResponse>;

/** Color merge preview response. */
export const MergePreviewResponse = t.model("MergePreviewResponse", {
  status: t.str(),
  message: t.str(),
  preview_url: t.str(),
  merge_map: t.dict(t.str()),
  quality_metric: t.float(),
  colors_before: t.int(),
  colors_after: t.int(),
});
export type MergePreviewResponse = t.Infer<typeof MergePreviewResponse>;

/** 3MF generation response. */
export const GenerateResponse = t.model("GenerateResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  preview_3d_url: t.str().nullable().default(null),
  threemf_disk_path: threemfDiskPath(),
  warnings: t.list(t.str()).default(() => []),
  performance_timing: PerformanceTimingResponse.nullable().default(null),
  editor_content_revision: t.int().nullable().default(null),
  selection_revision: t.int().nullable().default(null),
});
export type GenerateResponse = t.Infer<typeof GenerateResponse>;

/** Puzzle layout preview response. */
export const PuzzleLayoutPreviewResponse = t.model("PuzzleLayoutPreviewResponse", {
  status: t.str(),
  message: t.str(),
  overlay_url: t.str(),
  piece_count: t.int(),
  grid_cols: t.int(),
  grid_rows: t.int(),
  derived_piece_width_mm: t.float().nullable().default(null),
  derived_piece_height_mm: t.float().nullable().default(null),
  warnings: t.list(t.str()).default(() => []),
  piece_areas_mm2: t.list(t.float()).default(() => []),
});
export type PuzzleLayoutPreviewResponse = t.Infer<typeof PuzzleLayoutPreviewResponse>;

/** Puzzle generation response. */
export const PuzzleGenerateResponse = t.model("PuzzleGenerateResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  threemf_disk_path: threemfDiskPath(),
  piece_count: t.int(),
  grid_cols: t.int(),
  grid_rows: t.int(),
  warnings: t.list(t.str()).default(() => []),
  editor_content_revision: t.int().nullable().default(null),
  selection_revision: t.int().nullable().default(null),
});
export type PuzzleGenerateResponse = t.Infer<typeof PuzzleGenerateResponse>;

/** Large-format tiled generation response. */
export const LargeFormatGenerateResponse = t.model("LargeFormatGenerateResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  tile_count: t.int(),
  failed_tiles: t.list(t.str()).default(() => []),
  grid_cols: t.int(),
  grid_rows: t.int(),
  warnings: t.list(t.str()).default(() => []),
  editor_content_revision: t.int().nullable().default(null),
  selection_revision: t.int().nullable().default(null),
});
export type LargeFormatGenerateResponse = t.Infer<typeof LargeFormatGenerateResponse>;

/** Result of one item of a batch conversion. */
export const BatchItemResult = t.model("BatchItemResult", {
  filename: t.str(),
  status: t.str(),
  error: t.str().nullable().default(null),
  download_url: t.str().nullable().default(null),
});
export type BatchItemResult = t.Infer<typeof BatchItemResult>;

/** Structured warning entry of a BatchResponse. `code` is stable and machine readable. */
export const WarningEntry = t.model("WarningEntry", {
  // Literal["plate-overflow"] | str
  code: t.union<[string, string]>(t.literal("plate-overflow"), t.str()),
  message: t.str(),
});
export type WarningEntry = t.Infer<typeof WarningEntry>;

/** One model of a batch preview, placed on the virtual plate by the layout coordinates. */
export const BatchPreviewItem = t.model("BatchPreviewItem", {
  url: t.str(),
  filename: t.str(),
  tx_mm: t.float(),
  ty_mm: t.float(),
  width_mm: t.float(),
  depth_mm: t.float(),
});
export type BatchPreviewItem = t.Infer<typeof BatchPreviewItem>;

/** Batch conversion response. */
export const BatchResponse = t.model("BatchResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str().nullable().default(null),
  threemf_disk_path: threemfDiskPath(),
  preview_3d_url: t.str().nullable().default(null),
  preview_items: t.list(BatchPreviewItem).default(() => []),
  results: t.list(BatchItemResult),
  warnings: t.list(WarningEntry).default(() => []),
});
export type BatchResponse = t.Infer<typeof BatchResponse>;

/** 颜色提取响应。 */
export const ExtractResponse = t.model("ExtractResponse", {
  session_id: t.str(),
  workspace_session_id: t.str().nullable().default(null),
  status: t.str(),
  message: t.str(),
  lut_download_url: t.str(),
  warp_view_url: t.str(),
  lut_preview_url: t.str(),
  default_palette: t.list(PaletteEntrySchema).default(() => []),
  lut_layout: LutCardLayoutResponse.nullable().default(null),
});
export type ExtractResponse = t.Infer<typeof ExtractResponse>;

/** 手动修正响应。 */
export const ManualFixResponse = t.model("ManualFixResponse", {
  status: t.str(),
  message: t.str(),
  lut_preview_url: t.str(),
  lut_layout: LutCardLayoutResponse.nullable().default(null),
});
export type ManualFixResponse = t.Infer<typeof ManualFixResponse>;

/** Custom cloisonné wire map upload response. */
export const WireMapUploadResponse = t.model("WireMapUploadResponse", {
  thumbnail_url: t.str(),
  original_size: t.tuple<[number, number]>(t.int(), t.int()),
  kind: t.literal("raster", "svg"),
  warnings: t.list(t.str()),
});
export type WireMapUploadResponse = t.Infer<typeof WireMapUploadResponse>;

/** Heightmap upload response. */
export const HeightmapUploadResponse = t.model("HeightmapUploadResponse", {
  status: t.str(),
  message: t.str(),
  thumbnail_url: t.str(),
  original_size: t.tuple<[number, number]>(t.int(), t.int()),
  color_height_map: t.dict(t.float()),
  warnings: t.list(t.str()),
});
export type HeightmapUploadResponse = t.Infer<typeof HeightmapUploadResponse>;

/** Crop response. */
export const CropResponse = t.model("CropResponse", {
  status: t.str(),
  message: t.str(),
  cropped_url: t.str(),
  width: t.int(),
  height: t.int(),
});
export type CropResponse = t.Infer<typeof CropResponse>;

/** Recommended quantization colour count. */
export const AutoDetectColorsResponse = t.model("AutoDetectColorsResponse", {
  recommended: t.int(),
  max_safe: t.int(),
  unique_colors: t.int(),
  complexity_score: t.int(),
});
export type AutoDetectColorsResponse = t.Infer<typeof AutoDetectColorsResponse>;

/** Resolved coordinate for one LUT row. */
export const LutCardCellCoordinateResponse = t.model("LutCardCellCoordinateResponse", {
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

/** Resolved LUT preview click target. */
export const LutPreviewResolvedCell = t.model("LutPreviewResolvedCell", {
  cell: LutCardCellCoordinateResponse,
  rgb: t.tuple<[number, number, number]>(t.int(), t.int(), t.int()),
  hex: t.str(),
  overlay_bbox: t.dict(t.float()),
});
export type LutPreviewResolvedCell = t.Infer<typeof LutPreviewResolvedCell>;

/** Color replacement reset response. */
export const ResetReplacementsResponse = DynamicMaterialResultResponse.extend("ResetReplacementsResponse", {
  status: t.str(),
  message: t.str(),
  preview_url: t.str(),
  preview_glb_url: t.str().nullable().default(null),
  can_undo: t.bool().default(false),
  can_redo: t.bool().default(false),
  selection: SelectionDocumentResponse.nullable().default(null),
}).after(validateBenefitCaps);
export type ResetReplacementsResponse = t.Infer<typeof ResetReplacementsResponse>;

// ---- Gradient card Stage A extraction (material-calibration)

/** Summary of a completed Stage A fit. */
export const StageAFitSummaryResponse = t.model("StageAFitSummaryResponse", {
  substrate_count: t.int(),
  channel_count: t.int(),
  substrates: strList(),
  colors: strList(),
  overall_validation: anyDict(),
  warnings: strList(),
});

/** Warped sample ROI geometry for gradient-card extraction. */
export const GradientCardSampleBoxResponse = t.model("GradientCardSampleBoxResponse", {
  row: t.int(),
  col: t.int(),
  x: t.int(),
  y: t.int(),
  width: t.int(),
  height: t.int(),
  thickness_layers: t.int(),
});

/** Summary of extracted gradient-card material data. */
export const GradientCardMaterialSummaryResponse = t.model("GradientCardMaterialSummaryResponse", {
  sample_count: t.int(),
  per_substrate_sample_count: t.int(),
  grid_rows: t.int(),
  grid_cols: t.int(),
  layer_height_mm: t.float(),
  warp_width_px: t.int().nullable().default(null),
  warp_height_px: t.int().nullable().default(null),
  thickness_layers: t.list(t.int()).default(() => []),
  sample_boxes: t.list(GradientCardSampleBoxResponse).default(() => []),
  white_zero_rgb: t.list(t.int()).default(() => []),
  black_zero_rgb: t.list(t.int()).default(() => []),
  estimated_rgb: t.list(t.int()).default(() => []),
  estimated_k: t.list(t.float()).default(() => []),
});

/** One orientation candidate in the ranking. */
export const OrientationCandidateResponse = t.model("OrientationCandidateResponse", {
  white_orientation: t.str(),
  black_orientation: t.str(),
  anchor_penalty: t.float().default(0.0),
  mean_delta_e: t.float(),
  rmse_linear: t.float(),
  max_delta_e: t.float(),
});

/** Per-substrate orientation diagnostics. */
export const SubstrateOrientationInfoResponse = t.model("SubstrateOrientationInfoResponse", {
  signal_strength: t.float().default(0.0),
  flat: t.bool().default(false),
  manual_override: optionalStr(),
  locked_to: optionalStr(),
});

/** Orientation detection reliability ranking. */
export const OrientationRankingResponse = t.model("OrientationRankingResponse", {
  orientation_reliable: t.bool(),
  delta_e_gap: t.float(),
  top_candidates: t.list(OrientationCandidateResponse).default(() => []),
  white_signal_strength: t.float().nullable().default(null),
  black_signal_strength: t.float().nullable().default(null),
  white_orientation_info: SubstrateOrientationInfoResponse.nullable().default(null),
  black_orientation_info: SubstrateOrientationInfoResponse.nullable().default(null),
});

/** Gradient-card Stage A extraction response. */
export const GradientCardStageAExtractResponse = t.model("GradientCardStageAExtractResponse", {
  session_id: t.str(),
  status: t.str(),
  message: t.str(),
  stage_a_params_url: t.str(),
  white_warp_preview_url: optionalStr(),
  black_warp_preview_url: optionalStr(),
  fit_summary: StageAFitSummaryResponse,
  material_summary: GradientCardMaterialSummaryResponse,
  orientation_ranking: OrientationRankingResponse.nullable().default(null),
  warnings: strList(),
});
// --- Calibration route responses (api/routers/calibration.py) ---

/** Calibration board generation response. */
export const CalibrationResponse = t.model("CalibrationResponse", {
  status: t.str(),
  message: t.str(),
  download_url: t.str(),
  preview_url: optionalStr(),
  layer_urls: t.list(t.str()).nullable().default(null),
  threemf_disk_path: threemfDiskPath(),
  warnings: strList(),
});
export type CalibrationResponse = t.Infer<typeof CalibrationResponse>;

/** Single-stage job summary. */
export const SingleStageJobResponse = t.model("SingleStageJobResponse", {
  color: t.str(),
  color_name: t.str(),
  material: t.str(),
  substrate_id: t.str(),
  substrate_display_name: t.str(),
  filename: t.str(),
});
export type SingleStageJobResponse = t.Infer<typeof SingleStageJobResponse>;

/** Single-stage kit generation response. */
export const SingleStageKitResponse = t.model("SingleStageKitResponse", {
  status: t.str(),
  message: t.str(),
  kit_download_url: t.str(),
  preview_url: optionalStr(),
  manifest_url: t.str(),
  jobs: t.list(SingleStageJobResponse).default(() => []),
});
export type SingleStageKitResponse = t.Infer<typeof SingleStageKitResponse>;

// ---- material solver caches, runtimes, suggestions, gamut and cache overview (material-workbench routes) ----

const intList = () => t.list(t.int()).default(() => []);

/** Metadata for a single persisted material-solver cache entry. */
export const MaterialSolverCacheEntryResponse = t.model("MaterialSolverCacheEntryResponse", {
  palette_hash: t.str(),
  material_directory_names: strList(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  grid_resolution: t.int(),
  total_combinations: t.int(),
  valid_cell_count: t.int(),
  total_cell_count: t.int(),
  mean_delta_e: t.float(),
  max_delta_e: t.float(),
  build_time_seconds: t.float(),
  built_at: optionalStr(),
  cache_file_size_bytes: t.int().default(0),
});

export const MaterialSolverCacheBuildPolicy = t.model("MaterialSolverCacheBuildPolicy", {
  supported: t.bool(),
  max_layers: t.int(),
  max_combinations: t.int(),
  total_combinations: t.int(),
  estimated_peak_bytes: t.int(),
  max_build_bytes: t.int(),
});

/** Status check for a specific (palette, N, t, substrate) combination. */
export const MaterialSolverCacheStatusResponse = t.model("MaterialSolverCacheStatusResponse", {
  status: t.str(),
  message: t.str(),
  cached: t.bool(),
  palette_hash: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  build_policy: MaterialSolverCacheBuildPolicy,
  entry: MaterialSolverCacheEntryResponse.nullable().default(null),
});

/** Response after an explicit cache build. */
export const MaterialSolverCacheBuildResponse = t.model("MaterialSolverCacheBuildResponse", {
  status: t.str(),
  message: t.str(),
  entry: MaterialSolverCacheEntryResponse,
});

/** Listing response for all persisted solver caches. */
export const MaterialSolverCacheListResponse = t.model("MaterialSolverCacheListResponse", {
  status: t.str(),
  message: t.str(),
  entries: t.list(MaterialSolverCacheEntryResponse).default(() => []),
});

/** One layer in a forward-simulated material recipe. */
export const MaterialRecipeLayerResponse = t.model("MaterialRecipeLayerResponse", {
  layer_index: t.int(),
  directory_name: t.str(),
  material_name: t.str(),
  estimated_rgb: t.list(t.int()),
  estimated_hex: t.str(),
});

/** Forward-model prediction of a stacked-material recipe. */
export const MaterialRecipePreviewResponse = t.model("MaterialRecipePreviewResponse", {
  status: t.str().default("ok"),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  predicted_rgb: t.list(t.int()),
  predicted_hex: t.str(),
  layers: t.list(MaterialRecipeLayerResponse).default(() => []),
});

/** One achievable-color candidate returned by the suggester. */
export const MaterialColorSuggestionItem = t.model("MaterialColorSuggestionItem", {
  hex: t.str(),
  rgb: t.list(t.int()),
  delta_e: t.float(),
  recipe: t.list(t.int()),
  recipe_display: t.str(),
});

/** Response for the "suggest achievable colors near target" endpoint. */
export const MaterialColorSuggestionsResponse = t.model("MaterialColorSuggestionsResponse", {
  status: t.str(),
  message: t.str(),
  source: t.str(),
  palette_hash: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  target_hex: t.str(),
  target_rgb: t.list(t.int()),
  suggestions: t.list(MaterialColorSuggestionItem).default(() => []),
});

/** Delete response for a solver cache entry. */
export const MaterialSolverCacheDeleteResponse = t.model("MaterialSolverCacheDeleteResponse", {
  status: t.str(),
  message: t.str(),
  deleted: t.bool(),
  palette_hash: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
});

/** Metadata for one persisted hybrid material runtime. */
export const MaterialSolverRuntimeEntryResponse = t.model("MaterialSolverRuntimeEntryResponse", {
  palette_hash: t.str(),
  material_directory_names: strList(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  mode: t.str(),
  candidate_budget: t.int(),
  candidate_count: t.int(),
  candidate_pool_multiplier: t.int(),
  batch_recipe_count: t.int(),
  lab_grid_resolution: t.int(),
  seed: t.int(),
  inverse_refinement_enabled: t.bool(),
  built_at: optionalStr(),
  cache_file_size_bytes: t.int().default(0),
});

/** Status for a hybrid material runtime combination. */
export const MaterialSolverRuntimeStatusResponse = t.model("MaterialSolverRuntimeStatusResponse", {
  status: t.str(),
  message: t.str(),
  cached: t.bool(),
  palette_hash: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  candidate_budget: t.int(),
  entry: MaterialSolverRuntimeEntryResponse.nullable().default(null),
});

/** Response after explicit hybrid runtime build. */
export const MaterialSolverRuntimeBuildResponse = t.model("MaterialSolverRuntimeBuildResponse", {
  status: t.str(),
  message: t.str(),
  entry: MaterialSolverRuntimeEntryResponse,
});

/** Delete response for a hybrid runtime entry. */
export const MaterialSolverRuntimeDeleteResponse = t.model("MaterialSolverRuntimeDeleteResponse", {
  status: t.str(),
  message: t.str(),
  deleted: t.bool(),
  palette_hash: t.str(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  candidate_budget: t.int(),
});

const chartFields = () => ({
  coverage_stats: LutCoverageStatsResponse,
  lab_points: t.list(LutPlotPoint).default(() => []),
  lab_points_3d: t.list(LutPlotPoint3D).default(() => []),
  lab_hull: t.list(LutHullPoint).default(() => []),
  rgb_points: t.list(LutPlotPoint).default(() => []),
});

/** Visualization payload for a hybrid runtime entry. */
export const MaterialSolverRuntimeDetailsResponse = t.model("MaterialSolverRuntimeDetailsResponse", {
  status: t.str(),
  message: t.str(),
  palette_hash: t.str(),
  material_directory_names: strList(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  grid_resolution: t.int(),
  valid_cell_count: t.int(),
  total_cell_count: t.int(),
  candidate_budget: t.int(),
  candidate_count: t.int(),
  ...chartFields(),
});

/** Visualization payload for a single solver-cache entry. */
export const MaterialSolverCacheDetailsResponse = t.model("MaterialSolverCacheDetailsResponse", {
  status: t.str(),
  message: t.str(),
  palette_hash: t.str(),
  material_directory_names: strList(),
  layer_count: t.int(),
  layer_height_mm: t.float(),
  substrate: t.str(),
  grid_resolution: t.int(),
  valid_cell_count: t.int(),
  total_cell_count: t.int(),
  ...chartFields(),
});

/** Reached and total sRGB reference cells. */
export const MaterialGamutCoverageValue = t.model("MaterialGamutCoverageValue", {
  reached_cell_count: t.int(),
  reference_cell_count: t.int(),
  percent: t.float(),
});

/** Mean estimated CIEDE2000 error over the eight nearest Lab candidates. */
export const MaterialGamutGroupAccuracy = t.model("MaterialGamutGroupAccuracy", {
  group: t.literal("all", "neutral", "dark", "skin", "vivid"),
  target_count: t.int(),
  mean_delta_e: t.float().nullable().default(null),
});

/** Per-group match accuracy and the printable lightness range. */
export const MaterialGamutAccuracy = t.model("MaterialGamutAccuracy", {
  groups: t.list(MaterialGamutGroupAccuracy).default(() => []),
  darkest_lightness: t.float().nullable().default(null),
  lightest_lightness: t.float().nullable().default(null),
});

/** Where the evaluated colors came from. */
export const MaterialGamutSourceResponse = t.model("MaterialGamutSourceResponse", {
  kind: t.literal("exhaustive_cache", "saved_smart_cache", "quick_sample", "dynamic_catalog"),
  candidate_budget: t.int().nullable().default(null),
  is_complete: t.bool(),
  was_cached: t.bool(),
});

/** Coverage when recipes use at most `layer_count` color layers. */
export const MaterialGamutLayerCapResponse = t.model("MaterialGamutLayerCapResponse", {
  layer_count: t.int(),
  coverage: MaterialGamutCoverageValue,
});

/** sRGB coverage, provenance, and charts for one material combination. */
export const MaterialGamutCoverageResponse = t.model("MaterialGamutCoverageResponse", {
  status: t.str(),
  message: t.str(),
  material_directory_names: strList(),
  layer_mode: t.literal("fixed", "dynamic"),
  layer_count: t.int(),
  min_layer_count: t.int().nullable().default(null),
  layer_height_mm: t.float(),
  substrate: t.str(),
  backing_material_directory_name: optionalStr(),
  cell_size_delta_e: t.float(),
  coverage: MaterialGamutCoverageValue,
  accuracy: MaterialGamutAccuracy,
  color_count: t.int(),
  source: MaterialGamutSourceResponse,
  layer_cap_coverage: t.list(MaterialGamutLayerCapResponse).default(() => []),
  ...chartFields(),
});

/** Coverage and accuracy lost when one material is removed. */
export const MaterialGamutContributionItem = t.model("MaterialGamutContributionItem", {
  directory_name: t.str(),
  material_name: t.str(),
  coverage_without: MaterialGamutCoverageValue,
  drop_percent: t.float(),
  accuracy_without: MaterialGamutAccuracy,
  largest_loss_group: t.literal("neutral", "dark", "skin", "vivid").nullable().default(null),
  largest_loss_delta_e: t.float().nullable().default(null),
});

/** Per-material coverage contributions measured with one method. */
export const MaterialGamutContributionsResponse = t.model("MaterialGamutContributionsResponse", {
  status: t.str(),
  message: t.str(),
  layer_count: t.int(),
  cell_size_delta_e: t.float(),
  baseline: MaterialGamutCoverageValue,
  baseline_accuracy: MaterialGamutAccuracy,
  is_complete: t.bool(),
  items: t.list(MaterialGamutContributionItem).default(() => []),
});

/** Size and modification time of one saved cache file. */
export const MaterialSavedFileResponse = t.model("MaterialSavedFileResponse", {
  size_bytes: t.int(),
  modified_at: optionalStr(),
});

/** Saved caches a fixed-layer conversion can use. */
export const MaterialFixedCacheOverviewResponse = t.model("MaterialFixedCacheOverviewResponse", {
  exhaustive_grid_resolutions: intList(),
  saved_runtime_budgets: intList(),
});

/** Saved data a dynamic-layer conversion can use. */
export const MaterialDynamicCacheOverviewResponse = t.model("MaterialDynamicCacheOverviewResponse", {
  candidate_budget: t.int(),
  is_ready: t.bool(),
  catalog: MaterialSavedFileResponse.nullable().default(null),
  saved_layer_counts: intList(),
  missing_layer_counts: intList(),
  prepared_layer_counts: intList(),
});

/** Cache readiness for one combination in fixed or dynamic layer mode. */
export const MaterialCacheOverviewResponse = t.model("MaterialCacheOverviewResponse", {
  status: t.str(),
  message: t.str(),
  layer_mode: t.literal("fixed", "dynamic"),
  fixed: MaterialFixedCacheOverviewResponse.nullable().default(null),
  dynamic: MaterialDynamicCacheOverviewResponse.nullable().default(null),
});

/** Result of preparing the dynamic-layer cache ahead of conversion. */
export const MaterialDynamicCachePrepareResponse = t.model("MaterialDynamicCachePrepareResponse", {
  status: t.str(),
  message: t.str(),
  built: t.bool(),
  elapsed_seconds: t.float(),
  dynamic: MaterialDynamicCacheOverviewResponse,
});

/** Result of deleting a saved dynamic-layer catalog. */
export const MaterialDynamicCacheDeleteResponse = t.model("MaterialDynamicCacheDeleteResponse", {
  status: t.str(),
  message: t.str(),
  deleted: t.bool(),
});
