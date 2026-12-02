// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/responses.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material and registry classes first, then the converter route classes, in the order of the Python module.

import * as t from "../../engine/schema";
import { RecipeOverrideItem, SelectionDocumentResponse } from "./converter";
import { DynamicMaterialResultResponse, validateBenefitCaps } from "./dynamic_material";
import { PaletteEntrySchema } from "./lut";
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
