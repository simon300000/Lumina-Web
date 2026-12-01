// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_library.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Every change is made in a `MaterialTree` and saved in one transaction, so there is nothing to clean up
// after an error. Archives are staged in memory instead of `_sync/staging`. Upstream does not lock when it
// saves, edits or deletes one material; here those changes wait for the library lock, without a time limit.
import { MATERIALS_DIR } from "../../config";
import { withLock } from "../../engine/db";
import {
  FileNotFoundError,
  NotADirectoryError,
  OSError,
  OverflowError,
  ValueError,
} from "../../engine/errors";
import { writeFile } from "../../engine/storage";
import { type ZipInput, writeZip } from "../../lib/zip";
import { getLogger } from "../../api/structured_logging";
import * as materialFiles from "./material_files";
import * as materialPackage from "./material_package";
import { filamentDisplayPort, materialLutSynthesisPort, materialRunsPort } from "./material_ports";
import { applyOfficialRegistryMetadata } from "./material_registry_client";
import * as materialSync from "./material_sync";
import { MaterialTree, baseName, joinPath, parentPath, relativeTo } from "./material_tree";
import {
  type Dict,
  compareCodePoints,
  deepcopyJson,
  dumpJson,
  get,
  isDict,
  pyBool,
  pyInt,
  pyStrip,
  requireDict,
  setKey,
  strOr,
  timestamp,
  toInt,
} from "./python_support";

const log = getLogger("core.single_stage.material_library");

type Bytes = Uint8Array<ArrayBuffer>;

/** Saved material archive. Paths are inside the user's library. */
export interface MaterialArchiveSaveResult {
  archive_path: string;
  stage_a_params_path: string;
  material_summary: Dict;
}

export type MaterialArchiveUpdateResult = MaterialArchiveSaveResult;

export interface MaterialArchiveDeleteResult {
  directory_name: string;
  material_name: string;
  deleted_path: string;
}

/** Exported ZIP file. `archive_path` is a temporary file in `engine/storage.ts`. */
export interface MaterialArchiveExportResult {
  archive_path: string;
  download_filename: string;
  exported_directory_names: string[];
}

export interface MaterialArchiveImportResult {
  imported_materials: Dict[];
}

function editMaterialLibrary<T>(targetRoot: string, fn: (tree: MaterialTree) => Promise<T>): Promise<T> {
  return withLock(materialFiles.MATERIALS_LOCK, async () => {
    const tree = await MaterialTree.load(targetRoot);
    const result = await fn(tree);
    await tree.commit();
    return result;
  });
}

/** `int(value or runs or 1)`, or the number of runs if the value is not a number. */
function verificationCount(value: unknown, runs: number): number | bigint {
  try {
    return toInt(pyInt(pyBool(value) ? value : runs || 1));
  } catch (error) {
    if (materialFiles.isValueOrTypeError(error)) return runs || 1;
    throw error;
  }
}

function updatedAt(payload: Dict): unknown {
  const value: unknown = get(payload, "updated_at");
  return pyBool(value) ? value : get(payload, "created_at");
}

async function usageSummary(tree: MaterialTree, materialDir: string): Promise<Dict> {
  const usage = await materialFiles.loadUsagePayload(tree, materialDir);
  return {
    usage_total: usage.total as number,
    usage_by_color_mode: usage.by_color_mode as Dict,
    usage_last_used_at: usage.last_used_at as string | null,
    usage_last_used_color_mode: usage.last_used_color_mode as string | null,
  };
}

async function materialSummaryFromSavedArchive(
  tree: MaterialTree,
  targetRoot: string,
  materialDir: string,
  payload: Dict,
): Promise<Dict> {
  const directoryName = materialFiles.relativeDirectoryName(targetRoot, materialDir);
  const stageAParamsPath = materialFiles.resolveStageAParamsPath(materialDir, payload);
  if (!tree.exists(stageAParamsPath)) {
    throw new FileNotFoundError(`Saved Stage A parameters not found for material: ${directoryName}`);
  }
  const runs: unknown = get(payload, "verification_runs");
  const materialName = strOr(get(payload, "material_name"), baseName(materialDir));
  const aggregation: unknown = get(payload, "aggregation");
  const method: unknown = isDict(aggregation) ? get(aggregation, "method") : null;
  const selection: unknown = isDict(aggregation) ? get(aggregation, "selection") : null;
  return {
    material_name: materialName,
    directory_name: directoryName,
    brand: materialFiles.savedMaterialBrandFromArchivePayload(payload, directoryName),
    ...materialFiles.pickerMetadataFromArchive(payload, materialName, directoryName),
    archive_path: joinPath(materialDir, "material.json"),
    stage_a_params_path: stageAParamsPath,
    verification_count: verificationCount(get(payload, "verification_count"), Array.isArray(runs) ? runs.length : 1),
    created_at: get(payload, "created_at") as unknown,
    updated_at: updatedAt(payload),
    // The frontend uses these to show which runs were combined, and why others were excluded.
    aggregation_method: typeof method === "string" ? method : null,
    aggregation_selection: isDict(selection) ? deepcopyJson(selection) : null,
    ...(await usageSummary(tree, materialDir)),
  };
}

async function savedMaterialLibraryItemFromArchive(
  tree: MaterialTree,
  targetRoot: string,
  materialDir: string,
  savedPayload: Dict,
): Promise<Dict> {
  const runsModule = materialRunsPort();
  const { filamentDisplay } = filamentDisplayPort();
  const stageAPath = materialFiles.resolveStageAParamsPath(materialDir, savedPayload);
  const payload = { ...savedPayload };
  for (const field of ["fit_summary", "material_summary"]) {
    if (!isDict(get(payload, field))) payload[field] = {};
  }
  const materialSummary = payload.material_summary as Dict;
  const validation: unknown = get(payload.fit_summary as Dict, "overall_validation");
  const estimatedRgb = materialFiles.safeRgbTriplet(get(materialSummary, "estimated_rgb"));
  const runs = await runsModule.loadExistingVerificationRuns(tree, materialDir, payload);
  const history = runsModule.summarizeVerificationRuns(runs);

  const directoryName = materialFiles.relativeDirectoryName(targetRoot, materialDir);
  const materialName = strOr(get(payload, "material_name"), baseName(materialDir));
  const display = {
    ...filamentDisplay(payload),
    ...filamentDisplay(get(payload, "display")),
    ...runsModule.measuredGradientPreview(payload),
  };
  return {
    display: Object.keys(display).length > 0 ? display : null,
    material_name: materialName,
    directory_name: directoryName,
    brand: materialFiles.savedMaterialBrandFromArchivePayload(payload, directoryName),
    ...materialFiles.pickerMetadataFromArchive(payload, materialName, directoryName),
    created_at: get(payload, "created_at") as unknown,
    updated_at: updatedAt(payload),
    archive_path: joinPath(materialDir, "material.json"),
    stage_a_params_path: tree.exists(stageAPath) ? stageAPath : null,
    estimated_rgb: estimatedRgb,
    layer_height_mm: get(materialSummary, "layer_height_mm") as unknown,
    mean_delta_e: isDict(validation) ? (get(validation, "mean_delta_e") as unknown) : null,
    verification_count: verificationCount(get(payload, "verification_count"), history.length),
    verification_history: history,
    ...(await usageSummary(tree, materialDir)),
  };
}

/**
 * Save a Stage A material archive. `merge` combines it with the existing verification runs, `override`
 * replaces them. `brand` is the parent directory of a new material and is ignored for an existing one.
 */
export async function saveStageAMaterialArchive(options: {
  materialName: string;
  paramsPayload: Dict;
  fitSummary: Dict;
  sourceSummary: Dict;
  materialSummary: Dict;
  materialsDir?: string | null;
  existingDirectoryName?: string | null;
  saveMode?: string;
  brand?: string | null;
}): Promise<MaterialArchiveSaveResult> {
  const { paramsPayload, fitSummary, sourceSummary, materialSummary, existingDirectoryName } = options;
  const saveMode = options.saveMode ?? "merge";
  if (saveMode !== "merge" && saveMode !== "override") {
    throw new ValueError(`Invalid save_mode: '${saveMode}', expected 'merge' or 'override'`);
  }
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  const runsModule = materialRunsPort();
  return editMaterialLibrary(targetRoot, async (tree) => {
    let materialDir: string;
    let createdAt: string;
    let materialName = options.materialName;
    let brand: string | null;
    const pickerMetadata: Record<string, string> = {};
    let runs: Dict[] = [];
    if (existingDirectoryName) {
      materialDir = materialFiles.resolveSavedMaterialDir(tree, targetRoot, existingDirectoryName);
      const archivePath = joinPath(materialDir, "material.json");
      if (!tree.exists(archivePath)) {
        throw new FileNotFoundError(`Saved material archive not found: ${existingDirectoryName}`);
      }
      let existing: unknown;
      try {
        existing = await materialFiles.readJson(tree, archivePath);
      } catch (error) {
        if (!materialFiles.isJsonReadError(error)) throw error;
        throw new ValueError("Existing material archive is not valid UTF-8 JSON", { cause: error });
      }
      const existingPayload = requireDict(existing);
      createdAt = strOr(get(existingPayload, "created_at"), materialFiles.nowIso());
      materialName = strOr(get(existingPayload, "material_name"), materialName);
      brand = materialFiles.savedMaterialBrandFromArchivePayload(
        existingPayload,
        materialFiles.relativeDirectoryName(targetRoot, materialDir),
      );
      for (const key of materialFiles.MATERIAL_PICKER_METADATA_KEYS) {
        const value = materialFiles.cleanOptionalArchiveText(get(existingPayload, key));
        if (value !== null) pickerMetadata[key] = value;
      }
      if (saveMode === "merge") {
        runs = await runsModule.loadExistingVerificationRuns(tree, materialDir, existingPayload);
      }
    } else {
      brand = materialFiles.cleanOptionalArchiveText(options.brand);
      materialDir = materialFiles.uniqueMaterialDir(tree, targetRoot, materialName, brand);
      tree.mkdir(materialDir);
      createdAt = materialFiles.nowIso();
    }
    pickerMetadata.material_profile_id ??= `profile_${crypto.randomUUID().replaceAll("-", "")}`;

    const imageSource = runsModule.coerceImageSource(get(sourceSummary, "image_source"));
    if (saveMode === "merge" && runs.length > 0) {
      // Values from different image sources use different white references and cannot be combined.
      const existingSources = runsModule.collectRunImageSources(runs);
      if (existingSources.size > 0 && imageSource !== null && !existingSources.has(imageSource)) {
        const label = [...existingSources].sort(compareCodePoints).join(", ");
        throw new ValueError(
          "Cannot merge gradient-card captures from different image " +
            `sources: existing runs use [${label}] but the new ` +
            `capture is tagged '${imageSource}'. Re-capture the new ` +
            "card in the same mode, or use save_mode='override' to " +
            "discard previous verification runs.",
        );
      }
    }
    runs.push(runsModule.buildVerificationRun({ paramsPayload, fitSummary, materialSummary, sourceSummary }));

    // The session reference only uses other materials with the same image source, near the capture time of
    // the new run. Without them it is null, and aggregation uses the older selection rules.
    const capturedAt: unknown = get(runs[runs.length - 1], "captured_at");
    const sessionWhiteC0Reference = await runsModule.computeSessionWhiteC0Reference(tree, targetRoot, {
      imageSource,
      capturedAtIso: typeof capturedAt === "string" ? capturedAt : null,
      excludeDirectory: materialDir,
    });
    const [payload, aggregatedFitSummary, aggregatedMaterialSummary] = runsModule.aggregateStageARuns({
      materialName,
      paramsPayload,
      fitSummary,
      materialSummary,
      verificationRuns: runs,
      sessionWhiteC0Reference,
    });

    const stageAParamsPath = joinPath(materialDir, "stage_A_parameters.json");
    tree.write(stageAParamsPath, dumpJson(payload));

    const now = materialFiles.nowIso();
    const rawMeta: unknown = get(payload, "meta");
    const meta = pyBool(rawMeta) ? requireDict(rawMeta) : {};
    const selection: unknown = get(meta, "selection");
    const sources = [...runsModule.collectRunImageSources(runs)];
    const archivePayload: Dict = {
      schema_version: "1.1",
      kind: "lumina_stage_a_material",
      material_name: materialName,
      brand,
      ...pickerMetadata,
      created_at: createdAt,
      updated_at: now,
      stage_a_params_file: baseName(stageAParamsPath),
      fit_summary: aggregatedFitSummary,
      material_summary: aggregatedMaterialSummary,
      source: deepcopyJson(sourceSummary),
      verification_count: runs.length,
      verification_runs: runs,
      aggregation: {
        method: strOr(get(meta, "aggregation_method"), "mean"),
        aggregated_at: now,
        // Only old archives can contain more than one source.
        image_source: sources.length === 0 ? null : sources.length === 1 ? sources[0] : "mixed",
        selection: isDict(selection) ? selection : null,
      },
    };
    const archivePath = joinPath(materialDir, "material.json");
    tree.write(archivePath, dumpJson(archivePayload));
    return {
      archive_path: archivePath,
      stage_a_params_path: stageAParamsPath,
      material_summary: await materialSummaryFromSavedArchive(tree, targetRoot, materialDir, archivePayload),
    };
  });
}

function validateEstimatedRgbOverride(value: unknown): (number | bigint)[] {
  if (!Array.isArray(value)) {
    throw new ValueError("estimated_rgb must be a 3-element sequence of integers");
  }
  if (value.length !== 3) throw new ValueError("estimated_rgb must contain exactly 3 channels");
  return value.map((channel: unknown) => {
    let integer: bigint;
    try {
      integer = pyInt(channel);
    } catch (error) {
      if (!materialFiles.isValueOrTypeError(error)) throw error;
      throw new ValueError("estimated_rgb channels must be integers in [0, 255]", { cause: error });
    }
    if (integer < 0n || integer > 255n) {
      throw new ValueError("estimated_rgb channels must be integers in [0, 255]");
    }
    return toInt(integer);
  });
}

/** Update the name, brand and display colour. Leave out `estimatedRgb` to keep the saved colour. */
export async function updateSavedStageAMaterialArchiveMetadata(options: {
  directoryName: string;
  materialName: string;
  brand?: string | null;
  estimatedRgb?: readonly unknown[];
  materialsDir?: string | null;
}): Promise<MaterialArchiveUpdateResult> {
  const materialName = pyStrip(options.materialName);
  if (!materialName) throw new ValueError("material_name is required");
  const brand = materialFiles.cleanOptionalArchiveText(options.brand);
  const estimatedRgb =
    options.estimatedRgb === undefined ? null : validateEstimatedRgbOverride(options.estimatedRgb);

  const targetRoot = options.materialsDir || MATERIALS_DIR;
  return editMaterialLibrary(targetRoot, async (tree) => {
    const materialDir = materialFiles.resolveSavedMaterialDir(tree, targetRoot, options.directoryName);
    const archivePath = joinPath(materialDir, "material.json");
    if (!tree.exists(archivePath)) {
      throw new FileNotFoundError(`Saved material archive not found: ${options.directoryName}`);
    }
    const archivePayload = await materialFiles.loadJsonObject(
      tree,
      archivePath,
      "Existing material archive is not valid UTF-8 JSON",
    );
    const stageAParamsPath = materialFiles.resolveStageAParamsPath(materialDir, archivePayload);
    if (!tree.exists(stageAParamsPath)) {
      throw new FileNotFoundError(
        `Saved Stage A parameters not found for material: ${options.directoryName}`,
      );
    }
    const stageAPayload = await materialFiles.loadJsonObject(
      tree,
      stageAParamsPath,
      "Saved Stage A parameters are not valid UTF-8 JSON",
    );

    archivePayload.material_name = materialName;
    archivePayload.brand = brand;
    archivePayload.updated_at = materialFiles.nowIso();
    if (estimatedRgb !== null) {
      if (!isDict(get(archivePayload, "material_summary"))) archivePayload.material_summary = {};
      (archivePayload.material_summary as Dict).estimated_rgb = estimatedRgb;
    }
    const fitSummary: unknown = get(archivePayload, "fit_summary");
    if (isDict(fitSummary)) fitSummary.colors = [materialName];
    tree.write(archivePath, dumpJson(archivePayload));
    tree.write(
      stageAParamsPath,
      dumpJson(materialRunsPort().updateStageAPayloadMaterialName(stageAPayload, materialName)),
    );
    return {
      archive_path: archivePath,
      stage_a_params_path: stageAParamsPath,
      material_summary: await savedMaterialLibraryItemFromArchive(tree, targetRoot, materialDir, archivePayload),
    };
  });
}

/** Delete the directory of a saved material. */
export async function deleteSavedStageAMaterialArchive(options: {
  directoryName: string;
  materialsDir?: string | null;
}): Promise<MaterialArchiveDeleteResult> {
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  return editMaterialLibrary(targetRoot, async (tree) => {
    const materialDir = materialFiles.resolveSavedMaterialDir(tree, targetRoot, options.directoryName);
    const archivePath = joinPath(materialDir, "material.json");
    let materialName = baseName(materialDir);
    if (tree.exists(archivePath)) {
      try {
        const payload = requireDict(await materialFiles.readJson(tree, archivePath));
        materialName = strOr(get(payload, "material_name"), materialName);
      } catch (error) {
        if (!materialFiles.isJsonReadError(error)) throw error;
      }
    }
    tree.remove(materialDir);
    return {
      directory_name: materialFiles.relativeDirectoryName(targetRoot, materialDir),
      material_name: materialName,
      deleted_path: materialDir,
    };
  });
}

/** `time.localtime(seconds)[:6]`, the time of a ZIP entry. */
function zipTime(milliseconds: number): ZipInput["dateTime"] {
  const date = new Date(milliseconds);
  return [
    date.getFullYear(), date.getMonth() + 1, date.getDate(),
    date.getHours(), date.getMinutes(), date.getSeconds(),
  ];
}

/** Export one or more saved Stage A material archives to a ZIP file. */
export async function exportSavedStageAMaterialArchives(options: {
  directoryNames: unknown[];
  materialsDir?: string | null;
}): Promise<MaterialArchiveExportResult> {
  const names = materialFiles.normalizeMaterialDirectoryNames(options.directoryNames);
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  const tree = await MaterialTree.load(targetRoot);
  const installedIdentities = await materialSync.installedPackageIdentities(tree, targetRoot);
  const downloadFilename = `lumina_materials_${names.length}_${timestamp(new Date(), true)}.zip`;
  const exportedAt = materialFiles.nowIso();
  const packages: Dict[] = [];
  const bundleManifest = {
    schema_version: materialPackage.MATERIAL_PACKAGE_SCHEMA_VERSION,
    kind: "lumina_material_bundle",
    exported_at: exportedAt,
    material_count: names.length,
    packages,
  };
  const jsonEntry = (name: string, value: unknown): ZipInput => ({
    name,
    data: new TextEncoder().encode(dumpJson(value)),
    dateTime: zipTime(Date.now()),
  });
  const entries: ZipInput[] = [
    jsonEntry(materialPackage.MATERIAL_EXPORT_MANIFEST_FILENAME, {
      schema_version: "1.0",
      kind: "lumina_material_export",
      exported_at: exportedAt,
      directory_names: names,
      material_count: names.length,
    }),
  ];
  for (const directoryName of names) {
    const materialDir = materialFiles.resolveSavedMaterialDir(tree, targetRoot, directoryName);
    if (!tree.isFile(joinPath(materialDir, "material.json"))) {
      throw new FileNotFoundError(`Saved material archive not found: ${directoryName}`);
    }
    const [manifest, filesToWrite] =
      await materialPackage.buildMaterialBundlePackageManifest(tree, targetRoot, materialDir);
    const signature = materialSync.materialSyncSignature(manifest);
    const identity = signature === null ? undefined : installedIdentities.get(signature);
    if (identity !== undefined) {
      manifest.material_id = identity.materialId;
      manifest.revision_id = identity.revisionId;
      manifest.channel = identity.channel;
      if (identity.catalogSource !== null) manifest.catalog_source = identity.catalogSource;
    }
    packages.push(manifest);
    for (const [filePath, zipPath] of filesToWrite) {
      entries.push({
        name: zipPath,
        data: await tree.read(filePath),
        dateTime: zipTime(tree.mtime(filePath) * 1000),
        mode: 0o100644,
      });
    }
  }
  entries.push(jsonEntry(materialPackage.MATERIAL_BUNDLE_MANIFEST_FILENAME, bundleManifest));
  return {
    archive_path: await writeFile(writeZip(entries) as Bytes, ".zip"),
    download_filename: downloadFilename,
    exported_directory_names: names,
  };
}

export interface MaterialInstallOptions {
  selectedDisplay?: unknown;
  selectedChannel?: string | null;
  /** Keep names such as `_sync/…`. Only used for the temporary materials of a project. */
  preserveInternalPaths?: boolean;
}

/** A verified archive in memory. Nothing is saved until the tree passed to `install` is committed. */
export class PreparedMaterialArchive {
  constructor(
    private readonly staging: MaterialTree,
    private readonly materialRoot: string,
    private readonly stagedMaterialDirs: string[],
    private readonly publicationDirs: string[],
    private readonly packageByDirectory: Map<string, Dict>,
    private readonly selectedMaterialId: string,
  ) {}

  /** Add the materials to `tree`. If this throws, do not commit the tree. */
  async install(
    tree: MaterialTree,
    targetRoot: string,
    options: MaterialInstallOptions = {},
  ): Promise<MaterialArchiveImportResult> {
    const { staging, materialRoot, selectedMaterialId } = this;
    const { loadMaterialParams, validateStageASolverParameters } = materialLutSynthesisPort();
    const importedMaterials: Dict[] = [];
    const installedPackages: [Dict, string][] = [];
    for (const [index, stagedDir] of this.stagedMaterialDirs.entries()) {
      const directoryName = materialFiles.relativeDirectoryName(materialRoot, stagedDir);
      const restoreToLibrary =
        !options.preserveInternalPaths && materialFiles.isInternalMaterialDirectory(directoryName);
      let packageManifest = this.packageByDirectory.get(directoryName);
      if (packageManifest !== undefined) {
        const installedDir = await materialSync.installedMaterialBundleRevisionPath(
          tree,
          targetRoot,
          packageManifest,
          { includeRevisionHistory: selectedMaterialId !== "" },
        );
        if (
          installedDir !== null &&
          (!restoreToLibrary || !materialFiles.isInternalMaterialDirectory(
            materialFiles.relativeDirectoryName(targetRoot, installedDir),
          ))
        ) {
          continue;
        }
      }
      const archivePath = joinPath(stagedDir, "material.json");
      if (!staging.isFile(archivePath)) {
        throw new FileNotFoundError(`Saved material archive not found in ZIP: ${directoryName}`);
      }
      const archivePayload = await materialFiles.loadJsonObject(
        staging,
        archivePath,
        "Saved material archive is not valid UTF-8 JSON",
      );
      const stageAParamsPath = materialFiles.resolveStageAParamsPath(stagedDir, archivePayload);
      if (!staging.isFile(stageAParamsPath)) {
        throw new FileNotFoundError(`Saved Stage A parameters not found in ZIP: ${directoryName}`);
      }
      let destinationName = directoryName;
      if (restoreToLibrary) {
        // Check a restored material in the same way as a conversion does.
        await loadMaterialParams(directoryName, { tree: staging, materialsDir: materialRoot });
        const name = materialFiles.cleanOptionalArchiveText(get(archivePayload, "material_name"));
        destinationName = materialFiles.sanitizeMaterialDirname(name ?? baseName(stagedDir));
        if (materialFiles.isInternalMaterialDirectory(destinationName)) destinationName = "material";
      } else {
        const stageAPayload = await materialFiles.loadJsonObject(
          staging,
          stageAParamsPath,
          "Saved Stage A parameters are not valid UTF-8 JSON",
        );
        validateStageASolverParameters(stageAPayload, { materialLabel: directoryName });
      }
      const destinationDir = materialFiles.importTargetMaterialDir(tree, targetRoot, destinationName);
      tree.mkdir(parentPath(destinationDir));
      await copyTree(staging, this.publicationDirs[index], tree, destinationDir);
      if (packageManifest !== undefined) {
        if (selectedMaterialId) {
          const { filamentDisplay } = filamentDisplayPort();
          if (pyBool(options.selectedDisplay)) {
            packageManifest = {
              ...packageManifest,
              display: {
                ...filamentDisplay(get(packageManifest, "display")),
                ...filamentDisplay(options.selectedDisplay),
              },
            };
          }
          if (options.selectedChannel) packageManifest = { ...packageManifest, channel: options.selectedChannel };
        }
        installedPackages.push([packageManifest, destinationDir]);
      }
      importedMaterials.push(
        await materialSummaryFromSavedArchive(tree, targetRoot, destinationDir, archivePayload),
      );
    }
    await materialSync.recordMaterialSyncEntries(
      tree,
      targetRoot,
      installedPackages,
      selectedMaterialId ? "catalog" : "package",
    );
    return { imported_materials: importedMaterials };
  }
}

/** `shutil.copytree(source, destination)` */
async function copyTree(
  sourceTree: MaterialTree,
  source: string,
  targetTree: MaterialTree,
  destination: string,
): Promise<void> {
  if (!sourceTree.exists(source)) throw new FileNotFoundError(2, "No such file or directory", source);
  if (!sourceTree.isDir(source)) throw new NotADirectoryError(20, "Not a directory", source);
  targetTree.mkdir(destination);
  for (const file of sourceTree.files(source)) {
    const target = joinPath(destination, relativeTo(file, source)!);
    targetTree.mkdir(parentPath(target));
    targetTree.write(target, await sourceTree.read(file));
  }
}

/** Extract and check an archive in memory, before the library lock is needed. */
export async function prepareMaterialArchive(
  archiveBytes: Bytes,
  options: { selectedMaterialId?: string | null; selectedRevisionId?: string | null } = {},
): Promise<PreparedMaterialArchive> {
  const selectedMaterialId = pyStrip(options.selectedMaterialId ?? "");
  const selectedRevisionId = pyStrip(options.selectedRevisionId ?? "");
  if ((selectedMaterialId !== "") !== (selectedRevisionId !== "")) {
    throw new ValueError("selected_material_id and selected_revision_id must be provided together");
  }
  // Names from the archive and prepared files are in separate directories. A material named "_publish"
  // must never become its own copy destination.
  const staging = new MaterialTree();
  const payloadRoot = "payload";
  const extractedRoot = materialPackage.safeExtractMaterialZip(archiveBytes, staging, payloadRoot);
  const hasManifest = (directory: string) =>
    staging.isFile(joinPath(directory, materialPackage.MATERIAL_BUNDLE_MANIFEST_FILENAME)) ||
    staging.isFile(joinPath(directory, materialPackage.MATERIAL_EXPORT_MANIFEST_FILENAME));
  const manifestRoot = !hasManifest(extractedRoot) && hasManifest(payloadRoot) ? payloadRoot : extractedRoot;
  const bundleManifest = await materialPackage.loadMaterialBundleManifest(staging, manifestRoot);
  if (selectedMaterialId && bundleManifest === null) {
    throw new ValueError("A selected material revision requires a versioned material bundle manifest");
  }
  const manifest = await materialPackage.loadMaterialExportManifest(staging, manifestRoot);
  const materialsRoot = joinPath(extractedRoot, "materials");
  const materialRoot = staging.isDir(materialsRoot) ? materialsRoot : extractedRoot;
  const packageByDirectory = new Map<string, Dict>();
  let stagedMaterialDirs: string[];
  if (bundleManifest !== null) {
    const directoryNames: string[] = [];
    let selectedPackageFound = false;
    for (const packageManifest of bundleManifest.packages as unknown[]) {
      if (!isDict(packageManifest)) {
        throw new ValueError("Material bundle manifest contains invalid package");
      }
      if (selectedMaterialId) {
        if (
          pyStrip(strOr(get(packageManifest, "material_id"))) !== selectedMaterialId ||
          pyStrip(strOr(get(packageManifest, "revision_id"))) !== selectedRevisionId
        ) {
          continue;
        }
        if (selectedPackageFound) {
          throw new ValueError("Selected material revision is duplicated in the bundle");
        }
        selectedPackageFound = true;
      }
      await materialPackage.verifyMaterialBundlePackage(staging, manifestRoot, packageManifest);
      const directoryName = materialFiles.normalizeRelativeDirectoryName(
        strOr(get(packageManifest, "local_directory")),
      );
      directoryNames.push(directoryName);
      packageByDirectory.set(directoryName, packageManifest);
    }
    if (selectedMaterialId && !selectedPackageFound) {
      throw new ValueError(
        `Selected material bundle package not found: ${selectedMaterialId}/${selectedRevisionId}`,
      );
    }
    stagedMaterialDirs = materialFiles.normalizeMaterialDirectoryNames(directoryNames)
      .map((name) => joinPath(materialRoot, name));
  } else if (manifest !== null) {
    const directoryNames: unknown = get(manifest, "directory_names");
    if (!Array.isArray(directoryNames) || directoryNames.length === 0) {
      throw new ValueError("Material export manifest is missing directory_names");
    }
    stagedMaterialDirs = materialFiles.normalizeMaterialDirectoryNames(directoryNames)
      .map((name) => joinPath(materialRoot, name));
  } else {
    stagedMaterialDirs = materialFiles
      .discoverSavedMaterialDirs(staging, materialRoot, { includeInternal: true })
      .sort(compareCodePoints);
  }
  if (stagedMaterialDirs.length === 0) {
    throw new ValueError("Material archive ZIP does not contain any saved material directories");
  }

  const publicationDirs: string[] = [];
  for (const [index, stagedDir] of stagedMaterialDirs.entries()) {
    const publicationDir = joinPath("_publish", String(index));
    const packageManifest =
      packageByDirectory.get(materialFiles.relativeDirectoryName(materialRoot, stagedDir));
    if (packageManifest !== undefined) {
      await materialPackage.copyMaterialBundlePackageFiles(
        staging, manifestRoot, stagedDir, publicationDir, packageManifest,
      );
    } else {
      await copyTree(staging, stagedDir, staging, publicationDir);
    }
    publicationDirs.push(publicationDir);
  }
  return new PreparedMaterialArchive(
    staging, materialRoot, stagedMaterialDirs, publicationDirs, packageByDirectory, selectedMaterialId,
  );
}

/** Check an archive and import it into the user's library. */
export async function importSavedStageAMaterialArchives(
  options: MaterialInstallOptions & {
    archiveBytes: Bytes;
    materialsDir?: string | null;
    selectedMaterialId?: string | null;
    selectedRevisionId?: string | null;
  },
): Promise<MaterialArchiveImportResult> {
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  const prepared = await prepareMaterialArchive(options.archiveBytes, options);
  return materialSync.changeMaterialLibrary(targetRoot, (tree) =>
    prepared.install(tree, targetRoot, options));
}

/** List the saved Stage A materials, with the most recent first. */
export async function listSavedStageAMaterialArchives(
  options: { materialsDir?: string | null } = {},
): Promise<Dict[]> {
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  const tree = await MaterialTree.load(targetRoot);
  if (!tree.exists(targetRoot)) return [];
  const { loadMaterialParams } = materialLutSynthesisPort();
  const syncMetadata = await materialSync.materialSyncMetadataByDirectory(tree, targetRoot);

  const items: Dict[] = [];
  const materialDirs = materialFiles.discoverSavedMaterialDirs(tree, targetRoot)
    .map((path) => ({ path, time: tree.directoryTime(path) }))
    .sort((a, b) => b.time - a.time);
  for (const { path: materialDir } of materialDirs) {
    const directoryName = materialFiles.relativeDirectoryName(targetRoot, materialDir);
    let archivePayload: Dict;
    let item: Dict;
    try {
      archivePayload = await materialFiles.loadJsonObject(
        tree,
        joinPath(materialDir, "material.json"),
        "Saved material archive is not valid UTF-8 JSON",
      );
      const stageAFile: unknown = get(archivePayload, "stage_a_params_file");
      materialFiles.normalizeRelativeDirectoryName(pyBool(stageAFile) ? stageAFile : "stage_A_parameters.json");
      await loadMaterialParams(directoryName, { tree, materialsDir: targetRoot });
      item = await savedMaterialLibraryItemFromArchive(tree, targetRoot, materialDir, archivePayload);
    } catch (error) {
      if (!(error instanceof OSError || error instanceof OverflowError || materialFiles.isValueOrTypeError(error))) {
        throw error;
      }
      log.debug("Skipped unavailable saved material", {
        event: "material_library_archive_skipped",
        directory_name: directoryName,
        error_type: (error as Error).name,
        error_message: (error as Error).message,
      });
      continue;
    }
    const contentHash = await materialPackage.localMaterialContentHash(tree, materialDir, archivePayload);
    if (contentHash) item.content_hash = contentHash;
    const metadata = syncMetadata.get(directoryName);
    if (metadata !== undefined) {
      const { display, display_hash: displayHash, ...indexed } = metadata;
      for (const [key, value] of Object.entries(indexed)) setKey(item, key, value);
      // A material that was renamed or calibrated again locally keeps its own display information.
      if (isDict(display) && contentHash && displayHash === contentHash) {
        const localDisplay = isDict(item.display) ? item.display : {};
        const merged: Dict = { ...localDisplay, ...display };
        const swatches: unknown = get(localDisplay, "preview_swatches");
        if (isDict(swatches) && get(swatches, "source") === "measured") merged.preview_swatches = swatches;
        item.display = merged;
      }
    }
    items.push(item);
  }
  return applyOfficialRegistryMetadata(items);
}
