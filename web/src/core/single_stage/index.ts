// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/__init__.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the exports of the material library. `invalidate_material_library_cache` is not needed, because
// saved materials are not cached (see material_files.ts).
export { getMaterialUsage, recordMaterialUsage, resolveSavedMaterialDir } from "./material_files";
export {
  type MaterialArchiveDeleteResult,
  type MaterialArchiveExportResult,
  type MaterialArchiveImportResult,
  type MaterialArchiveSaveResult,
  type MaterialArchiveUpdateResult,
  deleteSavedStageAMaterialArchive,
  exportSavedStageAMaterialArchives,
  importSavedStageAMaterialArchives,
  listSavedStageAMaterialArchives,
  saveStageAMaterialArchive,
  updateSavedStageAMaterialArchiveMetadata,
} from "./material_library";
export { materialPackageMaxArchiveBytes, validateMaterialBundleArchive } from "./material_package";
export {
  installMaterialRegistryPackage,
  invalidateMaterialRegistryRemoteCatalogCache,
  listMaterialRegistryCatalog,
  refreshMaterialSyncFromRegistry,
} from "./material_registry_client";
export { getMaterialSyncStatus, rollbackMaterialSyncRevision } from "./material_sync";
