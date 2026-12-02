// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/responses.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";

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
