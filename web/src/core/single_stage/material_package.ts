// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_package.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Archives are extracted to a `MaterialTree` in memory, after the size limits have been checked. The
// `LUMINA_MATERIAL_PACKAGE_*` variables cannot be set in a browser, so the limits are the defaults.
import { BadZipFile, FileExistsError, FileNotFoundError, ValueError } from "../../engine/errors";
import { ZipReader } from "../../lib/zip";
import { sha256Hex } from "../download";
import * as materialFiles from "./material_files";
import { filamentDisplay } from "../filament_display";
import { MaterialTree, baseName, joinPath, parentPath, relativeTo } from "./material_tree";
import {
  type Dict,
  compareCodePoints,
  deepcopyJson,
  get,
  hasKey,
  isDict,
  pyBool,
  pyInt,
  pyStr,
  pyStrip,
  strOr,
} from "./python_support";

export const MATERIAL_PACKAGE_MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MATERIAL_PACKAGE_MAX_ZIP_ENTRIES = 512;
const MATERIAL_PACKAGE_MAX_ZIP_ENTRY_BYTES = 50 * 1024 * 1024;
const MATERIAL_PACKAGE_MAX_UNCOMPRESSED_BYTES = 150 * 1024 * 1024;
const MATERIAL_PACKAGE_MAX_COMPRESSION_RATIO = 100;

export const MATERIAL_EXPORT_MANIFEST_FILENAME = "lumina_material_export.json";
export const MATERIAL_BUNDLE_MANIFEST_FILENAME = "lumina_material_bundle.json";
export const MATERIAL_PACKAGE_SCHEMA_VERSION = "2.0";

const MATERIAL_LOCAL_ONLY_FILENAMES = new Set(["usage_stats.json"]);
const MATERIAL_LOCAL_ONLY_DIRNAMES = new Set(["_solver_cache", ".history"]);

type Bytes = Uint8Array<ArrayBuffer>;

/** Return the compressed material-package byte limit. */
export function materialPackageMaxArchiveBytes(): number {
  return MATERIAL_PACKAGE_MAX_ARCHIVE_BYTES;
}

export function validateMaterialZipResourceLimits(archive: ZipReader, archivePath: string): void {
  if (archive.entries.length > MATERIAL_PACKAGE_MAX_ZIP_ENTRIES) {
    throw new ValueError(
      `Material package ZIP has too many entries: ${archive.entries.length} > ${MATERIAL_PACKAGE_MAX_ZIP_ENTRIES}`,
    );
  }
  let total = 0;
  for (const member of archive.entries) {
    if (member.isDir) continue;
    if (member.size > MATERIAL_PACKAGE_MAX_ZIP_ENTRY_BYTES) {
      throw new ValueError(`Material package ZIP entry exceeds maximum size: ${member.name}`);
    }
    total += member.size;
    if (total > MATERIAL_PACKAGE_MAX_UNCOMPRESSED_BYTES) {
      throw new ValueError(`Material package ZIP uncompressed size exceeds maximum: ${archivePath}`);
    }
    if (member.size / Math.max(member.compressedSize, 1) > MATERIAL_PACKAGE_MAX_COMPRESSION_RATIO) {
      throw new ValueError(`Material package ZIP compression ratio is too high: ${member.name}`);
    }
  }
}

function isLocalOnlyMaterialFile(relativePath: string): boolean {
  return MATERIAL_LOCAL_ONLY_FILENAMES.has(baseName(relativePath)) ||
    relativePath.split("/").some((part) => MATERIAL_LOCAL_ONLY_DIRNAMES.has(part));
}

export function materialBundleFileRole(relativePath: string, stageARelativePath: string): string {
  if (relativePath === "material.json") return "material_archive";
  if (relativePath === stageARelativePath) return "stage_a_parameters";
  return "sidecar";
}

async function sha256Text(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

export async function materialContentHashFromFileRecords(fileRecords: Dict[]): Promise<string> {
  const lines = fileRecords
    .filter((record) => ["material_archive", "stage_a_parameters"].includes(strOr(get(record, "role"))))
    .sort((a, b) => compareCodePoints(strOr(get(a, "role")), strOr(get(b, "role"))))
    .map((record) => {
      const logicalPath = strOr(get(record, "role")) === "material_archive"
        ? "material.json"
        : baseName(strOr(get(record, "path")));
      return `${logicalPath}:${pyStr(record.sha256)}`;
    });
  return `sha256:${await sha256Text(lines.join("\n"))}`;
}

// `\s` and `\b` as in Python. With its IGNORECASE, "i" also matches "\u0130" and "\u0131".
const INVALID_PACKAGE_ID = new RegExp(
  "[/\\\\?\\x00-\\x20\\x7f-\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ud800-\\udfff]" +
  "|(?<![\\p{L}\\p{N}_])(?:f[i\\u0130\\u0131]le|ma[i\\u0130\\u0131]lto|data):",
  "iu",
);

/** Check a `material_id` or `revision_id` and return it unchanged. Other types are not converted to text. */
export function validateMaterialPackageId(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new ValueError(`Material bundle package ${fieldName} must be a string`);
  }
  const length = [...value].length;
  if (length < 1 || length > 128 || value.includes("..") || INVALID_PACKAGE_ID.test(value)) {
    throw new ValueError(`Material bundle package ${fieldName} is invalid`);
  }
  return value;
}

/** Reject invalid IDs that `material.json` contains explicitly. Missing IDs are allowed, but not null. */
export function validateArchiveExplicitIds(archivePayload: Dict): void {
  for (const fieldName of ["material_id", "revision_id"]) {
    if (hasKey(archivePayload, fieldName)) validateMaterialPackageId(archivePayload[fieldName], fieldName);
  }
}

async function materialPackageIdentity(
  relativeDirectoryName: string,
  materialName: string,
  contentHash: string,
  archivePayload: Dict,
): Promise<[materialId: string, revisionId: string]> {
  validateArchiveExplicitIds(archivePayload);
  const materialId = hasKey(archivePayload, "material_id")
    ? archivePayload.material_id as string
    : `mat_${(await sha256Text(`${relativeDirectoryName}\n${materialName}`)).slice(0, 26)}`;
  return [materialId, `rev_${contentHash.replace(/^sha256:/, "").slice(0, 26)}`];
}

export function displayPayloadFromMaterialArchive(archivePayload: Dict, relativeDirectoryName: string): Dict {
  // `Path(".").parts` is empty.
  const parts = relativeDirectoryName === "." ? [] : relativeDirectoryName.split("/");
  const fallbackBrand = parts.length > 1 ? parts[0] : "";
  const fallbackName = parts.at(-1) ?? relativeDirectoryName;
  const display: Dict = {
    ...filamentDisplay(archivePayload),
    ...filamentDisplay(get(archivePayload, "display")),
    brand: strOr(get(archivePayload, "brand"), fallbackBrand),
    material_name: strOr(get(archivePayload, "material_name"), fallbackName),
  };
  for (const key of ["material_type", "color_name"]) {
    const value = materialFiles.cleanOptionalArchiveText(get(archivePayload, key));
    if (value) display[key] = value;
  }
  const materialSummary = get(archivePayload, "material_summary");
  if (isDict(materialSummary)) {
    const estimatedRgb = materialFiles.safeRgbTriplet(get(materialSummary, "estimated_rgb"));
    if (estimatedRgb.length === 3 && estimatedRgb.every((channel) => 0 <= channel && channel <= 255)) {
      display.estimated_rgb = estimatedRgb;
    }
  }
  return display;
}

/** Return the package manifest, and the files to write with their paths in the ZIP file. */
export async function buildMaterialBundlePackageManifest(
  tree: MaterialTree,
  targetRoot: string,
  materialDir: string,
): Promise<[manifest: Dict, filesToWrite: [filePath: string, zipPath: string][]]> {
  const relativeDirectoryName = materialFiles.relativeDirectoryName(targetRoot, materialDir);
  const archivePayload = await materialFiles.loadJsonObject(
    tree,
    joinPath(materialDir, "material.json"),
    "Saved material archive is not valid UTF-8 JSON",
  );
  const stageARelativePath =
    relativeTo(materialFiles.resolveStageAParamsPath(materialDir, archivePayload), materialDir)!;
  const fileRecords: Dict[] = [];
  const filesToWrite: [string, string][] = [];
  for (const filePath of tree.files(materialDir)) {
    const relativePath = relativeTo(filePath, materialDir)!;
    if (isLocalOnlyMaterialFile(relativePath)) continue;
    const zipPath = joinPath("materials", relativeDirectoryName === "." ? "" : relativeDirectoryName, relativePath);
    const role = materialBundleFileRole(relativePath, stageARelativePath);
    fileRecords.push({
      path: zipPath,
      role,
      sha256: await sha256Hex(await tree.read(filePath)),
      bytes: tree.size(filePath),
      required: role !== "sidecar",
    });
    filesToWrite.push([filePath, zipPath]);
  }

  const roles = new Set(fileRecords.map((record) => record.role as string));
  if (!roles.has("material_archive") || !roles.has("stage_a_parameters")) {
    throw new FileNotFoundError(`Saved material archive is missing required files: ${relativeDirectoryName}`);
  }
  return [await bundlePackageManifest(relativeDirectoryName, archivePayload, fileRecords), filesToWrite];
}

/** Build the v2 identity and checksums. Complete packages and packages with only the solver's inputs use it. */
export async function bundlePackageManifest(
  relativeDirectoryName: string,
  archivePayload: Dict,
  fileRecords: Dict[],
): Promise<Dict> {
  const contentHash = await materialContentHashFromFileRecords(fileRecords);
  const display = displayPayloadFromMaterialArchive(archivePayload, relativeDirectoryName);
  const [materialId, revisionId] = await materialPackageIdentity(
    relativeDirectoryName,
    display.material_name as string,
    contentHash,
    archivePayload,
  );
  const schemaVersion = get(archivePayload, "schema_version");
  return {
    material_id: materialId,
    revision_id: revisionId,
    content_hash: contentHash,
    channel: "manual",
    visibility: "private",
    local_directory: relativeDirectoryName,
    display,
    files: fileRecords,
    compatibility: {
      min_app_version: "0.0.0",
      material_schema_version: pyBool(schemaVersion)
        ? pyStr(schemaVersion)
        : strOr(get(archivePayload, "material_schema_version"), "1"),
    },
  };
}

/** `PureWindowsPath(path).anchor` is not empty. It has a root or a drive, including UNC paths. */
function hasWindowsAnchor(path: string): boolean {
  return /^(?:[\\/]|.:)/su.test(path);
}

/** Extract a checked archive and return the directory of its contents. */
export function safeExtractMaterialZip(
  archiveBytes: Bytes,
  tree: MaterialTree,
  destination: string,
  archivePath = "archive.zip",
): string {
  if (archiveBytes.length > MATERIAL_PACKAGE_MAX_ARCHIVE_BYTES) {
    throw new ValueError(
      `Material package ZIP exceeds maximum size: ${archiveBytes.length} > ${MATERIAL_PACKAGE_MAX_ARCHIVE_BYTES}`,
    );
  }
  tree.mkdir(destination);
  try {
    const archive = new ZipReader(archiveBytes);
    validateMaterialZipResourceLimits(archive, archivePath);
    for (const member of archive.entries) {
      const rawName = pyStrip(member.name);
      if (hasWindowsAnchor(rawName) || rawName.split(/[\\/]/).includes("..")) {
        throw new ValueError(`Unsafe zip entry: ${member.name}`);
      }
    }
    for (const member of archive.entries) extractMember(archive, member, tree, destination);
  } catch (error) {
    if (error instanceof BadZipFile) throw new ValueError("Malformed ZIP archive", { cause: error });
    throw error;
  }

  // Manifest paths are relative to the package root. Do not unwrap its materials directory: a
  // material's own parent may also be named materials.
  if ([MATERIAL_BUNDLE_MANIFEST_FILENAME, MATERIAL_EXPORT_MANIFEST_FILENAME]
    .some((name) => tree.isFile(joinPath(destination, name)))) {
    return destination;
  }
  const directories = tree.children(destination)
    .map((name) => joinPath(destination, name))
    .filter((path) => tree.isDir(path));
  return directories.length === 1 ? directories[0] : destination;
}

/**
 * `ZipFile._extract_member` on POSIX. The archive's file modes are ignored, so a symbolic link becomes a
 * normal file that contains the link text.
 */
function extractMember(
  archive: ZipReader,
  member: ZipReader["entries"][number],
  tree: MaterialTree,
  destination: string,
): void {
  const name = member.name.split("/").filter((part) => !["", ".", ".."].includes(part)).join("/");
  if (name === "" && !member.isDir) throw new ValueError("Empty filename.");
  const target = joinPath(destination, name);
  if (name !== "" && !tree.exists(parentPath(target))) tree.mkdir(parentPath(target));
  if (member.isDir) {
    if (tree.isFile(target)) throw new FileExistsError(17, "File exists", target);
    tree.mkdir(target);
  } else {
    tree.write(target, archive.read(member) as Bytes);
  }
}

export async function loadMaterialExportManifest(tree: MaterialTree, extractedRoot: string): Promise<Dict | null> {
  const manifestPath = joinPath(extractedRoot, MATERIAL_EXPORT_MANIFEST_FILENAME);
  if (!tree.isFile(manifestPath)) return null;
  const manifest = await materialFiles.loadJsonObject(
    tree,
    manifestPath,
    "Material export manifest is not valid UTF-8 JSON",
  );
  if (strOr(get(manifest, "kind")) !== "lumina_material_export") {
    throw new ValueError("Material export manifest is invalid");
  }
  return manifest;
}

export async function loadMaterialBundleManifest(tree: MaterialTree, extractedRoot: string): Promise<Dict | null> {
  const manifestPath = joinPath(extractedRoot, MATERIAL_BUNDLE_MANIFEST_FILENAME);
  if (!tree.isFile(manifestPath)) return null;
  const manifest = await materialFiles.loadJsonObject(
    tree,
    manifestPath,
    "Material bundle manifest is not valid UTF-8 JSON",
  );
  if (strOr(get(manifest, "kind")) !== "lumina_material_bundle") {
    throw new ValueError("Material bundle manifest is invalid");
  }
  if (strOr(get(manifest, "schema_version")) !== MATERIAL_PACKAGE_SCHEMA_VERSION) {
    throw new ValueError("Material bundle manifest schema_version is unsupported");
  }
  const packages = get(manifest, "packages");
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new ValueError("Material bundle manifest is missing packages");
  }
  return manifest;
}

export function safeManifestRelativePath(rawPath: unknown): string {
  if (typeof rawPath !== "string" || !pyStrip(rawPath)) {
    throw new ValueError("Material bundle file path must be a non-empty string");
  }
  const stripped = pyStrip(rawPath);
  const parts = stripped.replaceAll("\\", "/").split("/").filter((segment) => segment !== "");
  if (hasWindowsAnchor(stripped) || parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    throw new ValueError(`Unsafe material bundle file path: ${rawPath}`);
  }
  return parts.join("/");
}

export async function verifyMaterialBundlePackage(
  tree: MaterialTree,
  extractedRoot: string,
  packageManifest: Dict,
): Promise<void> {
  const materialId = validateMaterialPackageId(get(packageManifest, "material_id"), "material_id");
  validateMaterialPackageId(get(packageManifest, "revision_id"), "revision_id");
  const files: unknown = get(packageManifest, "files");
  if (!Array.isArray(files) || files.length === 0) {
    throw new ValueError(`Material bundle package ${materialId} is missing files`);
  }

  const materialDir = joinPath(
    "materials",
    materialFiles.normalizeRelativeDirectoryName(strOr(get(packageManifest, "local_directory"))),
  );
  const expectedArchivePath = joinPath(materialDir, "material.json");

  const requiredRoles = ["material_archive", "stage_a_parameters"];
  const records: [record: Dict, relativePath: string, role: string][] = [];
  const requiredRolePaths = new Map<string, string>();
  for (const record of files as unknown[]) {
    if (!isDict(record)) {
      throw new ValueError(`Material bundle package ${materialId} has invalid file record`);
    }
    const relativePath = safeManifestRelativePath(get(record, "path"));
    const role = strOr(get(record, "role"));
    if (requiredRoles.includes(role)) {
      if (requiredRolePaths.has(role)) {
        throw new ValueError(`Material bundle package ${materialId} has duplicate required role: ${role}`);
      }
      requiredRolePaths.set(role, relativePath);
    }
    records.push([record, relativePath, role]);
  }
  if (requiredRolePaths.size < requiredRoles.length) {
    throw new ValueError(`Material bundle package ${materialId} is missing required roles`);
  }
  if (requiredRolePaths.get("material_archive") !== expectedArchivePath) {
    throw new ValueError(
      `Material bundle package ${materialId} material_archive role must point to ${expectedArchivePath}`,
    );
  }

  const archiveFile = joinPath(extractedRoot, expectedArchivePath);
  if (!tree.isFile(archiveFile)) {
    throw new FileNotFoundError(`Material bundle file is missing: ${expectedArchivePath}`);
  }
  const archivePayload = await materialFiles.loadJsonObject(
    tree,
    archiveFile,
    "Material bundle material archive is not valid UTF-8 JSON",
  );
  validateArchiveExplicitIds(archivePayload);
  const expectedStageAPath = materialFiles.resolveStageAParamsPath(materialDir, archivePayload);
  if (requiredRolePaths.get("stage_a_parameters") !== expectedStageAPath) {
    throw new ValueError(
      `Material bundle package ${materialId} stage_a_parameters role must point to ${expectedStageAPath}`,
    );
  }

  const normalizedRecords: Dict[] = [];
  for (const [record, relativePath, role] of records) {
    const filePath = joinPath(extractedRoot, relativePath);
    if (!tree.isFile(filePath)) {
      throw new FileNotFoundError(`Material bundle file is missing: ${relativePath}`);
    }
    const expectedSize = get(record, "bytes");
    if (expectedSize !== null && pyInt(expectedSize) !== BigInt(tree.size(filePath))) {
      throw new ValueError(`Material bundle file size mismatch: ${relativePath}`);
    }
    const actualHash = await sha256Hex(await tree.read(filePath));
    if (strOr(get(record, "sha256")) !== actualHash) {
      throw new ValueError(`Material bundle file hash mismatch: ${relativePath}`);
    }
    normalizedRecords.push({ path: relativePath, role, sha256: actualHash });
  }
  if (strOr(get(packageManifest, "content_hash")) !==
      await materialContentHashFromFileRecords(normalizedRecords)) {
    throw new ValueError(`Material bundle content hash mismatch: ${materialId}`);
  }
}

/** Validate a v2 material bundle ZIP without importing it, and return its manifest. */
export async function validateMaterialBundleArchive(archiveBytes: Bytes): Promise<Dict> {
  const tree = new MaterialTree();
  let manifestRoot = safeExtractMaterialZip(archiveBytes, tree, "");
  if (
    !tree.isFile(joinPath(manifestRoot, MATERIAL_BUNDLE_MANIFEST_FILENAME)) &&
    tree.isFile(MATERIAL_BUNDLE_MANIFEST_FILENAME)
  ) {
    manifestRoot = "";
  }
  const manifest = await loadMaterialBundleManifest(tree, manifestRoot);
  if (manifest === null) throw new ValueError("Material bundle manifest is invalid");
  for (const packageManifest of manifest.packages as unknown[]) {
    if (!isDict(packageManifest)) throw new ValueError("Material bundle manifest contains invalid package");
    await verifyMaterialBundlePackage(tree, manifestRoot, packageManifest);
  }
  return deepcopyJson(manifest);
}

export async function localMaterialContentHash(
  tree: MaterialTree,
  materialDir: string,
  archivePayload: Dict,
  /** Contents that were already read, and the Stage A path they belong to. */
  options: {
    archiveBytes?: Uint8Array<ArrayBuffer>;
    stageABytes?: Uint8Array<ArrayBuffer>;
    stageAPath?: string;
  } = {},
): Promise<string | null> {
  const { archiveBytes, stageABytes } = options;
  const archivePath = joinPath(materialDir, "material.json");
  let { stageAPath } = options;
  if (stageAPath === undefined) {
    try {
      stageAPath = materialFiles.resolveStageAParamsPath(materialDir, archivePayload);
    } catch (error) {
      if (error instanceof ValueError) return null;
      throw error;
    }
  }
  if (!archiveBytes && !tree.isFile(archivePath)) return null;
  if (!stageABytes && !tree.isFile(stageAPath)) return null;
  return materialContentHashFromFileRecords([
    {
      path: baseName(archivePath),
      role: "material_archive",
      sha256: await sha256Hex(archiveBytes ?? (await tree.read(archivePath))),
    },
    {
      path: baseName(stageAPath),
      role: "stage_a_parameters",
      sha256: await sha256Hex(stageABytes ?? (await tree.read(stageAPath))),
    },
  ]);
}

/** Copy the files listed in the manifest to a new directory. */
export async function copyMaterialBundlePackageFiles(
  tree: MaterialTree,
  manifestRoot: string,
  stagedMaterialDir: string,
  destinationDir: string,
  packageManifest: Dict,
): Promise<void> {
  if (tree.exists(destinationDir)) throw new FileExistsError(17, "File exists", destinationDir);
  tree.mkdir(destinationDir);
  const files: unknown = get(packageManifest, "files");
  if (!Array.isArray(files)) throw new ValueError("Material bundle package files must be a list");
  for (const record of files as unknown[]) {
    if (!isDict(record)) throw new ValueError("Material bundle package contains invalid file record");
    const sourcePath = joinPath(manifestRoot, safeManifestRelativePath(get(record, "path")));
    const relativePath = relativeTo(sourcePath, stagedMaterialDir);
    if (relativePath === null) {
      throw new ValueError(`Material bundle file is outside material directory: ${pyStr(get(record, "path"))}`);
    }
    if (isLocalOnlyMaterialFile(relativePath)) continue;
    const targetPath = joinPath(destinationDir, relativePath);
    tree.mkdir(parentPath(targetPath));
    tree.write(targetPath, await tree.read(sourcePath));
  }
}
