// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The material, LUT-sync and public-catalog functions of `setResourceContributionDeps`, connected to registry's
 * `core/single_stage/*`, `api/services/lut_registry_sync.ts`, `core/public_resources.ts` and `core/public_catalog.ts`.
 *
 * Upstream calls these functions with `Path(MATERIALS_DIR)` and reads the folder directly; the port's material
 * functions take a `MaterialTree` of the library instead, which is loaded here for each call (upstream has no
 * cache either). `measured_gradient_preview` (`core/single_stage/material_runs`) is not ported and stays
 * unregistered.
 */
import { readInstalledIndex, safeIndexInstalledPath } from "../api/services/lut_registry_sync";
import { snapshotActivity } from "./public_catalog";
import { isStaticCatalog, lutRegistryUrl, materialRegistryUrl } from "./public_resources";
import type { PublicActivityDeps, ResourceContributionDeps } from "./resource_contribution_deps";
import {
  MATERIALS_DIR, pickerMetadataFromArchive, resolveSavedMaterialDir, resolveStageAParamsPath,
} from "./single_stage/material_files";
import {
  displayPayloadFromMaterialArchive, localMaterialContentHash, materialContentHashFromFileRecords,
} from "./single_stage/material_package";
import { catalogMaterialSource, getMaterialSyncStatus } from "./single_stage/material_sync";
import { MaterialTree } from "./single_stage/material_tree";
import type { Dict } from "./single_stage/python_support";

const library = () => MaterialTree.load(MATERIALS_DIR);

export const registryContributionDeps: Omit<
  ResourceContributionDeps, "measuredGradientPreview" | "getLutPath" | "getAllLutFiles" | "parseLut" |
  "filamentDisplay" | "lutBoardPreview"
> & PublicActivityDeps = {
  // `resolve_saved_material_dir(Path(MATERIALS_DIR), key)`
  resolveSavedMaterialDir: async (key) => resolveSavedMaterialDir(await library(), MATERIALS_DIR, key),
  resolveStageAParamsPath: (directory, archive) => resolveStageAParamsPath(directory, archive),
  displayPayloadFromMaterialArchive: (archive, key) => displayPayloadFromMaterialArchive(archive, key),
  // `_picker_metadata_from_archive(archive, material_name=…, relative_directory_name=…)`
  pickerMetadataFromArchive: (archive, options) =>
    pickerMetadataFromArchive(archive, options.material_name as string, options.relative_directory_name),
  materialContentHashFromFileRecords: (records) => materialContentHashFromFileRecords(records),
  // `_local_material_content_hash(directory, metadata)`: upstream passes the parsed `material.json` as it is.
  localMaterialContentHash: async (directory, metadata) =>
    localMaterialContentHash(await library(), directory, metadata as Dict),
  // `get_material_sync_status()["installed"]`
  installedMaterials: async () => (await getMaterialSyncStatus()).installed as Dict[],
  catalogMaterialSource: (row) => catalogMaterialSource(row),
  readInstalledLutIndex: () => readInstalledIndex(),
  safeIndexInstalledPath: (row) => safeIndexInstalledPath(row),
  // `material_registry_url() if kind == "materials" else lut_registry_url()`
  registryUrl: (kind) => (kind === "materials" ? materialRegistryUrl() : lutRegistryUrl()),
  isStaticCatalog: (source) => isStaticCatalog(source),
  snapshotActivity: ({ base, kind, ids }) => snapshotActivity({ base, kind, ids }),
};
