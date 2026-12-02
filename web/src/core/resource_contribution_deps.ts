// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Functions of the material and LUT library that contributions need. The modules that own them register
 * their functions with `setResourceContributionDeps`.
 *
 * JSON values keep the difference between `1` and `1.0` (see `lib/python_json.ts`), because the contents
 * become part of hashes. Python floats must be created with `pyFloat`. Paths are user file paths, such as
 * `materials/Brand/Red`.
 */
import { NotImplementedError } from "../engine/errors";
import type { Dict } from "./python_dict";

type Async<T> = T | Promise<T>;

/** The fields of `core.lut_details.parser` results that are used here. */
export interface ParsedLut {
  rgb: unknown;
  color_mode: unknown;
  raw_metadata: unknown;
  metadata: {
    manufacturer: unknown;
    type: unknown;
    palette: { color: string; color_name: string | null; hex_color: string | null }[];
    layer_height_mm: unknown;
    max_color_layers: unknown;
    base_channel_idx: unknown;
    layer_order: unknown;
  };
}

export interface ResourceContributionDeps {
  /** `core.single_stage.material_files.resolve_saved_material_dir(Path(MATERIALS_DIR), key)` */
  resolveSavedMaterialDir(key: string): Async<string>;
  /** `core.single_stage.material_files._resolve_stage_a_params_path(directory, archive)` */
  resolveStageAParamsPath(directory: string, archive: Dict): Async<string>;
  /** `core.single_stage.material_package._display_payload_from_material_archive(archive, key)` */
  displayPayloadFromMaterialArchive(archive: Dict, key: string): Async<Dict>;
  /** `core.single_stage.material_runs.measured_gradient_preview(archive)` */
  measuredGradientPreview(archive: Dict): Async<Dict>;
  /** `core.single_stage.material_files._picker_metadata_from_archive(archive, …)` */
  pickerMetadataFromArchive(
    archive: Dict, options: { material_name: unknown; relative_directory_name: string },
  ): Async<Dict>;
  /** `core.single_stage.material_package._material_content_hash_from_file_records(records)` */
  materialContentHashFromFileRecords(records: Dict[]): Async<string>;
  /** `core.single_stage.material_package._local_material_content_hash(directory, metadata)` */
  localMaterialContentHash(directory: string, metadata: unknown): Async<string | null>;
  /** `core.single_stage.material_sync.get_material_sync_status()["installed"]` */
  installedMaterials(): Async<Dict[]>;
  /** `core.single_stage.material_sync.catalog_material_source(row)` */
  catalogMaterialSource(row: Dict): Async<string | null>;
  /** `utils.lut_manager.LUTManager.get_lut_path(key)` */
  getLutPath(key: string): Async<string | null>;
  /** `utils.lut_manager.LUTManager.get_all_lut_files()`, in the same order */
  getAllLutFiles(): Async<[name: string, path: string][]>;
  /** `core.lut_details.parser.LutParser().parse(name=name, path=path)` */
  parseLut(name: string, path: string): Async<ParsedLut>;
  /** `core.filament_display.filament_display(raw_metadata)` */
  filamentDisplay(rawMetadata: unknown): Async<Dict>;
  /** `core.lut_board_preview.lut_board_preview(rgb, color_mode, raw_metadata)` */
  lutBoardPreview(rgb: unknown, colorMode: unknown, rawMetadata: unknown): Async<Dict>;
  /** `api.services.lut_registry_sync.read_installed_index()` */
  readInstalledLutIndex(): Async<Dict>;
  /** `api.services.lut_registry_sync._safe_index_installed_path(row)` */
  safeIndexInstalledPath(row: Dict): Async<string | null>;
}

/** Functions for the public like, save and download counts. */
export interface PublicActivityDeps {
  /** `core.public_resources.material_registry_url()` or `lut_registry_url()` */
  registryUrl(kind: "materials" | "luts"): Async<string>;
  /** `core.public_resources.is_static_catalog(source)` */
  isStaticCatalog(source: string): Async<boolean>;
  /**
   * `core.public_catalog.snapshot_activity(…)` with its usual cache and 20 second timeout. Failures must be
   * a `ValueError` or an `HTTPError` from `api/httpx.ts`.
   */
  snapshotActivity(options: { base: string; kind: "materials" | "luts"; ids: string[] }): Async<Dict>;
}

const registered: Partial<ResourceContributionDeps & PublicActivityDeps> = {};

/** Register some of the functions. Using one that nobody registered is a clear error. */
export function setResourceContributionDeps(functions: typeof registered): void {
  Object.assign(registered, functions);
}

export const contributionDeps = new Proxy(registered as ResourceContributionDeps & PublicActivityDeps, {
  get(target, name) {
    const fn: unknown = Reflect.get(target, name);
    if (fn === undefined) throw new NotImplementedError(`${String(name)} is not registered for contributions yet`);
    return fn;
  },
});
