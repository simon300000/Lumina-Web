// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_files.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Paths are strings in a `MaterialTree`, which has no symbolic links, so `resolve()` is not needed.
// Not ported:
// - The saved-material list cache and its file-state snapshot. They only save time: the cache is dropped
//   when a file changes. Here the list is always read again, so there is nothing to invalidate.
// - `accessible_material_dirs` and `material_access.py`, which repair Windows file permissions.
import { withLock } from "../../engine/db";
import {
  FileNotFoundError,
  JSONDecodeError,
  OSError,
  PyTypeError,
  UnicodeDecodeError,
  ValueError,
} from "../../engine/errors";
import { MaterialTree, PROJECT_MATERIALS_INDEX, baseName, joinPath, parentPath, relativeTo } from "./material_tree";
import {
  type Dict,
  decodeUtf8,
  dumpJson,
  get,
  hasKey,
  isDict,
  isoformatUtc,
  pyBool,
  pyCasefold,
  pyInt,
  pyJsonLoads,
  pyStr,
  pyStrip,
  setKey,
  strOr,
  timestamp,
  toInt,
} from "./python_support";

/** `config.MATERIALS_DIR`: the directory of the material library in `engine/user_files.ts`. */
export const MATERIALS_DIR = "materials";

const INVALID_WINDOWS_FILENAME = /[<>:"/\\|?*\x00-\x1f]/g;
export const INTERNAL_MATERIAL_ROOT_NAMES: ReadonlySet<string> = new Set(["_sync", "_solver_cache"]);

/** Web Lock for every change to the material library. */
export const MATERIALS_LOCK = "materials";

export { PROJECT_MATERIALS_INDEX };

export const nowIso = (): string => isoformatUtc();

export function isValueOrTypeError(error: unknown): boolean {
  return error instanceof ValueError || error instanceof PyTypeError;
}

export function sanitizeMaterialDirname(materialName: string): string {
  const cleaned = pyStrip(pyStrip(materialName.replace(INVALID_WINDOWS_FILENAME, "_")), ". ");
  return cleaned || "material";
}

/** Compute an unused material directory path, optionally under a brand subdirectory. */
export function uniqueMaterialDir(
  tree: MaterialTree,
  baseDir: string,
  materialName: string,
  brand: string | null = null,
): string {
  const stem = sanitizeMaterialDirname(materialName);
  const parent = brand === null ? baseDir : joinPath(baseDir, sanitizeMaterialDirname(brand));
  const candidate = joinPath(parent, stem);
  if (!tree.exists(candidate)) return candidate;
  return joinPath(parent, `${stem}_${timestamp(new Date(), false)}`);
}

/**
 * Normalize a user-provided material directory name to a POSIX relative path. Both separators are
 * accepted; empty, absolute and traversal paths are rejected.
 */
export function normalizeRelativeDirectoryName(directoryName: unknown): string {
  const raw = pyStrip(pyStr(directoryName)).replaceAll("\\", "/");
  if (!raw || raw === "." || raw === "..") {
    throw new ValueError("directory_name must reference a saved material directory");
  }
  if (raw.startsWith("/")) throw new ValueError("directory_name must be a relative path");
  const parts = raw.split("/").filter((segment) => segment !== "");
  if (parts.length === 0) throw new ValueError("directory_name must reference a saved material directory");
  if (parts.some((segment) => segment === "." || segment === "..")) {
    throw new ValueError("directory_name must not contain '.' or '..' segments");
  }
  return parts.join("/");
}

/** A material name that the project's own materials do not contain. */
export class MaterialNotInProject extends ValueError {}

/**
 * Resolve a saved-material directory below `baseDir`, such as `"瑞贝思/瑞贝思 PLA 白"`. In the materials of
 * a project, the names are keys of an index file and the directories have numbers.
 */
export function resolveSavedMaterialDir(tree: MaterialTree, baseDir: string, directoryName: unknown): string {
  const normalized = normalizeRelativeDirectoryName(directoryName);
  let resolved: string;
  const indexPath = joinPath(baseDir, PROJECT_MATERIALS_INDEX);
  if (tree.isFile(indexPath)) {
    const index: unknown = pyJsonLoads(decodeUtf8(tree.readLoaded(indexPath)));
    if (!isDict(index)) throw new ValueError("Invalid project material index");
    if (!hasKey(index, normalized)) throw new MaterialNotInProject("Material not in project");
    const slot: unknown = index[normalized];
    if (typeof slot !== "string" || !/^(?:0|[1-9][0-9]{0,5})$/.test(slot)) {
      throw new ValueError("Invalid project material slot");
    }
    resolved = joinPath(baseDir, slot);
  } else {
    if (normalized.includes("\0")) throw new ValueError("lstat: embedded null character in path");
    resolved = joinPath(baseDir, normalized);
  }
  if (!tree.isDir(resolved)) throw new FileNotFoundError(`Saved material directory not found: ${normalized}`);
  return resolved;
}

/** Return the relative directory name of a saved material. */
export function relativeDirectoryName(baseDir: string, materialDir: string): string {
  const relative = relativeTo(materialDir, baseDir);
  if (relative === null) return baseName(materialDir);
  return relative || ".";
}

/** Remove empty directories from `startDir` up to `stopDir`, which is kept. This also sets their parent's time. */
export function pruneEmptyParents(tree: MaterialTree, startDir: string, stopDir: string): void {
  let current = startDir;
  while (current !== stopDir && relativeTo(current, stopDir) !== null && tree.children(current).length === 0) {
    tree.remove(current);
    current = parentPath(current);
  }
}

export async function readJson(tree: MaterialTree, path: string): Promise<unknown> {
  return pyJsonLoads(decodeUtf8(await tree.read(path)));
}

/** `except (OSError, json.JSONDecodeError, UnicodeDecodeError)`. */
export function isJsonReadError(error: unknown): boolean {
  return error instanceof OSError || error instanceof JSONDecodeError || error instanceof UnicodeDecodeError;
}

export async function loadJsonObject(tree: MaterialTree, path: string, errorMessage: string): Promise<Dict> {
  let payload: unknown;
  try {
    payload = await readJson(tree, path);
  } catch (error) {
    if (isJsonReadError(error)) throw new ValueError(errorMessage, { cause: error });
    throw error;
  }
  if (!isDict(payload)) throw new ValueError(errorMessage);
  return payload;
}

export function resolveStageAParamsPath(materialDir: string, archivePayload: Dict): string {
  const rawValue = strOr(get(archivePayload, "stage_a_params_file"), "stage_A_parameters.json");
  const parts = pyStrip(rawValue).replaceAll("\\", "/").split("/").filter((segment) => segment !== "");
  if (parts.length === 0 || parts.some((segment) => segment === "." || segment === "..")) {
    throw new ValueError("stage_a_params_file must reference a file inside the material directory");
  }
  if (parts.some((segment) => segment.includes("\0"))) {
    throw new ValueError("lstat: embedded null character in path");
  }
  return joinPath(materialDir, ...parts);
}

export function savedMaterialBrandFromArchivePayload(
  archivePayload: Dict,
  relativeDirectory: string,
): string | null {
  if (hasKey(archivePayload, "brand")) return cleanOptionalArchiveText(get(archivePayload, "brand"));
  return relativeDirectory.includes("/") ? relativeDirectory.split("/", 1)[0] : null;
}

export const MATERIAL_PICKER_METADATA_KEYS = [
  "material_type",
  "material_product_id",
  "material_profile_id",
  "contributor_name",
] as const;

const NO_ATTRIBUTION_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "原作者未留署名",
  "未署名",
  "未留署名",
  "匿名",
  "匿名用户",
  "社区校准者",
  "lumina 用户",
  "anonymous",
  "unknown",
]);

/** Return a trimmed contributor name, or null when it is empty or a placeholder such as "匿名". */
export function cleanContributorName(value: unknown): string | null {
  const cleaned = cleanOptionalArchiveText(value);
  return cleaned === null || NO_ATTRIBUTION_PLACEHOLDERS.has(pyCasefold(cleaned)) ? null : cleaned;
}

/** Return a trimmed archive metadata string or null. */
export function cleanOptionalArchiveText(value: unknown): string | null {
  return typeof value === "string" ? pyStrip(value) || null : null;
}

/**
 * Resolve a material type for the picker. Explicit metadata comes first. Old archives only match complete
 * `PLA` or `PETG` words, also next to Chinese characters. Never use this result to group products.
 */
export function resolvePickerMaterialType(
  archivePayload: Dict,
  materialName: string,
  relativeDirectory: string,
): [materialType: string | null, source: string | null] {
  const explicit = cleanOptionalArchiveText(get(archivePayload, "material_type"));
  if (explicit) return [explicit.toUpperCase(), "archive"];
  const haystack = `${materialName} ${relativeDirectory}`;
  // With Python's IGNORECASE, [A-Za-z] also matches "İ", "ı", "ſ" and the Kelvin sign.
  const letters = "A-Za-z0-9\\u0130\\u0131\\u017f\\u212a";
  for (const candidate of ["PETG", "PLA"]) {
    if (new RegExp(`(?<![${letters}])${candidate}(?![${letters}])`, "i").test(haystack)) {
      return [candidate, "legacy_name"];
    }
  }
  return [null, null];
}

export function pickerMetadataFromArchive(
  archivePayload: Dict,
  materialName: string,
  relativeDirectory: string,
): Record<string, string | null> {
  const [materialType, source] = resolvePickerMaterialType(archivePayload, materialName, relativeDirectory);
  return {
    material_type: materialType,
    material_type_source: source,
    material_product_id: cleanOptionalArchiveText(get(archivePayload, "material_product_id")),
    material_profile_id: cleanOptionalArchiveText(get(archivePayload, "material_profile_id")),
    contributor_name: cleanContributorName(get(archivePayload, "contributor_name")),
  };
}

export function normalizeMaterialDirectoryNames(directoryNames: unknown[]): string[] {
  const normalized = new Set<string>();
  for (const name of directoryNames) {
    if (typeof name !== "string") throw new ValueError("directory_names must contain only strings");
    normalized.add(normalizeRelativeDirectoryName(name));
  }
  if (normalized.size === 0) {
    throw new ValueError("directory_names must contain at least one saved material directory");
  }
  return [...normalized];
}

export function isInternalMaterialDirectory(directoryName: string): boolean {
  return directoryName.replaceAll("\\", "/").split("/")
    .some((part) => INTERNAL_MATERIAL_ROOT_NAMES.has(pyCasefold(part)));
}

/** Find archives. Internal directories are skipped by default, and directories inside an archive always. */
export function discoverSavedMaterialDirs(
  tree: MaterialTree,
  materialRoot: string,
  { includeInternal = false } = {},
): string[] {
  if (tree.isFile(joinPath(materialRoot, "material.json"))) return [materialRoot];
  return tree.children(materialRoot).flatMap((name) => {
    const child = joinPath(materialRoot, name);
    if (!tree.isDir(child) || (!includeInternal && isInternalMaterialDirectory(name))) return [];
    return discoverSavedMaterialDirs(tree, child, { includeInternal });
  });
}

export function importTargetMaterialDir(tree: MaterialTree, targetRoot: string, directoryName: string): string {
  const requested = joinPath(targetRoot, normalizeRelativeDirectoryName(directoryName));
  if (!tree.exists(requested)) return requested;
  const prefix = joinPath(parentPath(requested), `${baseName(requested)}_${timestamp(new Date(), true)}`);
  let candidate = prefix;
  for (let index = 2; tree.exists(candidate); index++) candidate = `${prefix}_${index}`;
  return candidate;
}

export function safeRgbTriplet(value: unknown): (number | bigint)[] {
  if (!Array.isArray(value)) return [];
  try {
    return value.slice(0, 3).map((entry) => toInt(pyInt(entry)));
  } catch (error) {
    if (isValueOrTypeError(error)) return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Usage statistics: `usage_stats.json` in each material directory
// ---------------------------------------------------------------------------

const MATERIAL_USAGE_FILENAME = "usage_stats.json";
const MATERIAL_USAGE_SCHEMA_VERSION = "1.0";
/** Older events are removed. The counters are never reset. */
const MATERIAL_USAGE_HISTORY_LIMIT = 50;

/** Enum values are plain strings here. Empty values become "unknown". */
function normalizeColorModeForUsage(colorMode: unknown): string {
  if (colorMode === null || colorMode === undefined) return "unknown";
  return pyStrip(pyStr(colorMode)) || "unknown";
}

function emptyUsagePayload(): Dict {
  return {
    schema_version: MATERIAL_USAGE_SCHEMA_VERSION,
    total: 0,
    by_color_mode: {},
    last_used_at: null,
    last_used_color_mode: null,
    history: [],
  };
}

/** Read and normalize the usage file. A missing or damaged file must not block anything else. */
export async function loadUsagePayload(tree: MaterialTree, materialDir: string): Promise<Dict> {
  const normalized = emptyUsagePayload();
  const usagePath = joinPath(materialDir, MATERIAL_USAGE_FILENAME);
  if (!tree.isFile(usagePath)) return normalized;
  let raw: unknown;
  try {
    raw = await readJson(tree, usagePath);
  } catch (error) {
    if (isJsonReadError(error)) return normalized;
    throw error;
  }
  if (!isDict(raw)) return normalized;

  const total = get(raw, "total");
  try {
    const count = pyInt(pyBool(total) ? total : 0);
    normalized.total = count > 0n ? toInt(count) : 0;
  } catch (error) {
    if (!isValueOrTypeError(error)) throw error;
  }
  const byMode = get(raw, "by_color_mode");
  if (isDict(byMode)) {
    for (const [key, value] of Object.entries(byMode)) {
      let count: bigint;
      try {
        count = pyInt(value);
      } catch (error) {
        if (isValueOrTypeError(error)) continue;
        throw error;
      }
      if (count > 0n) setKey(normalized.by_color_mode as Dict, key, toInt(count));
    }
  }
  for (const key of ["last_used_at", "last_used_color_mode"]) {
    const value = get(raw, key);
    if (typeof value === "string" && pyStrip(value)) normalized[key] = value;
  }
  const history = get(raw, "history");
  if (Array.isArray(history)) {
    normalized.history = history.slice(-MATERIAL_USAGE_HISTORY_LIMIT).flatMap((entry: unknown) => {
      if (!isDict(entry)) return [];
      const colorMode = get(entry, "color_mode");
      const usedAt = get(entry, "used_at");
      return typeof colorMode === "string" && typeof usedAt === "string"
        ? [{ color_mode: colorMode, used_at: usedAt }]
        : [];
    });
  }
  return normalized;
}

/** Read the usage statistics of one saved material, for example `materials/BrandA/PLA`. */
export async function getMaterialUsage(materialDir: string): Promise<Dict> {
  return loadUsagePayload(await MaterialTree.load(materialDir), materialDir);
}

/**
 * Record one use of each material. A file that cannot be saved becomes an `{ error }` result, because
 * usage statistics must not make a successful conversion fail.
 */
export async function recordMaterialUsage(
  directoryNames: readonly unknown[],
  colorMode: unknown,
  options: { materialsDir?: string | null; usedAt?: string | null } = {},
): Promise<Dict> {
  if (directoryNames.length === 0) return {};
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  const usedAt = options.usedAt ?? "";
  const time = pyStrip(usedAt) ? usedAt : nowIso();
  const label = normalizeColorModeForUsage(colorMode);

  return withLock(MATERIALS_LOCK, async () => {
    let tree = await MaterialTree.load(targetRoot);
    const seen = new Set<string>();
    const results: Dict = {};
    for (const rawName of directoryNames) {
      if (typeof rawName !== "string") continue;
      let name: string;
      try {
        name = normalizeRelativeDirectoryName(rawName);
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
        setKey(results, rawName, { error: "invalid_directory_name" });
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      let materialDir: string;
      try {
        materialDir = resolveSavedMaterialDir(tree, targetRoot, name);
      } catch (error) {
        if (!(error instanceof ValueError || error instanceof FileNotFoundError)) throw error;
        setKey(results, name, { error: "material_not_found" });
        continue;
      }
      if (!tree.isFile(joinPath(materialDir, "material.json"))) {
        setKey(results, name, { error: "material_archive_missing" });
        continue;
      }

      const payload = await loadUsagePayload(tree, materialDir);
      payload.total = toInt(BigInt(payload.total as number | bigint) + 1n);
      const byMode = payload.by_color_mode as Dict;
      setKey(byMode, label, toInt(BigInt((get(byMode, label) ?? 0) as number | bigint) + 1n));
      payload.last_used_at = time;
      payload.last_used_color_mode = label;
      payload.history = [...(payload.history as Dict[]), { color_mode: label, used_at: time }]
        .slice(-MATERIAL_USAGE_HISTORY_LIMIT);
      try {
        // Like upstream, each material is saved separately, so one failure does not affect the others.
        tree.write(joinPath(materialDir, MATERIAL_USAGE_FILENAME), dumpJson(payload));
        await tree.commit();
        setKey(results, name, payload);
      } catch (error) {
        if (!(error instanceof OSError)) throw error;
        setKey(results, name, { error: `write_failed: ${error.message}` });
        tree = await MaterialTree.load(targetRoot);
      }
    }
    return results;
  });
}
