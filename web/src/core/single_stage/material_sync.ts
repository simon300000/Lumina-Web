// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_sync.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The Web Lock "materials" replaces the lock file. A lock is released when its tab closes.
// Not ported, because a browser only reads static catalogs and never reads or sends an ETag (plan §5.2):
// - `_normalize_material_registry_etag`, `_material_sync_catalog_validator` and the part of
//   `_update_material_sync_catalog_validator` that saves a validator.
// - `_material_sync_local_state_descriptor` and `_material_sync_binding_projection`, whose results are
//   only used in those validators.
// - `restricted_directories`, for files that Windows permissions block. The list is always empty.
import { MATERIALS_DIR } from "./material_files";
import { withLock } from "../../engine/db";
import { FileNotFoundError, OSError, PyTypeError, RecursionError, ValueError } from "../../engine/errors";
import { getUserFile } from "../../engine/user_files";
import { MaterialSyncBusyError } from "../errors";
import * as materialFiles from "./material_files";
import * as materialPackage from "./material_package";
import { getLogger } from "../../api/structured_logging";
import { filamentDisplay } from "../filament_display";
import { MaterialTree, baseName, joinPath } from "./material_tree";
import {
  type Dict,
  compareCodePoints,
  decodeUtf8,
  deepcopyJson,
  dumpJson,
  get,
  hasKey,
  isDict,
  pyCasefold,
  pyJsonLoads,
  pyStrip,
  setDefault,
  setKey,
  strOr,
} from "./python_support";

export const MATERIAL_REGISTRY_AMBIGUOUS_LOCAL_MATCH_FAILURE_DETAIL =
  "ambiguous_local_match: Local content cannot be matched to one Registry material " +
  "unambiguously; automatic installation was skipped.";

const log = getLogger("core.single_stage.material_sync");

const MATERIAL_SYNC_INDEX_SCHEMA_VERSION = "1.0";
const MATERIAL_SYNC_LOCK_WAIT_MS = 15_000;
const MATERIAL_SYNC_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * `with _MaterialSyncRefreshFileLock(target_root)`. All tabs share this lock. Unlike upstream, a holder
 * cannot take it again, so do not nest calls.
 */
export async function withMaterialSyncLock<T>(
  fn: () => Promise<T>,
  timeoutMs = MATERIAL_SYNC_LOCK_WAIT_MS,
): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  let acquired = false;
  try {
    return await withLock(materialFiles.MATERIALS_LOCK, () => {
      acquired = true;
      return fn();
    }, { signal });
  } catch (error) {
    if (!acquired && signal.aborted) throw new MaterialSyncBusyError();
    throw error;
  }
}

/** Hold the lock, change the library in memory, and save everything in one transaction. */
export function changeMaterialLibrary<T>(
  targetRoot: string,
  fn: (tree: MaterialTree) => Promise<T>,
): Promise<T> {
  return withMaterialSyncLock(async () => {
    const tree = await MaterialTree.load(targetRoot);
    const result = await fn(tree);
    await tree.commit();
    return result;
  });
}

const indexPath = (targetRoot: string): string => joinPath(targetRoot, "_sync", "index.json");

function emptyMaterialSyncIndex(): Dict {
  return {
    schema_version: MATERIAL_SYNC_INDEX_SCHEMA_VERSION,
    last_sync_at: null,
    registries: {},
    installed: {},
    revisions: {},
    local_overrides: {},
    catalog_validators: {},
  };
}

const INDEX_MAPPINGS = ["registries", "installed", "revisions", "local_overrides", "catalog_validators"];

/** Parse the index, or return null if anything in it is damaged. A duplicate key could hide a record. */
function parseMaterialSyncIndex(bytes: Uint8Array): Dict | null {
  let index: unknown;
  try {
    index = pyJsonLoads(decodeUtf8(bytes), {
      objectPairsHook: (pairs) => {
        const result: Dict = {};
        for (const [key, value] of pairs) {
          if (hasKey(result, key)) throw new ValueError(`Duplicate JSON object key in sync index: '${key}'`);
          setKey(result, key, value);
        }
        return result;
      },
    });
  } catch (error) {
    if (error instanceof ValueError || error instanceof RecursionError) return null;
    throw error;
  }
  if (!isDict(index)) return null;
  for (const key of INDEX_MAPPINGS) {
    if (hasKey(index, key) && !isDict(index[key])) return null;
  }
  const allDicts = (value: Dict) => Object.values(value).every(isDict);
  const revisions = (get(index, "revisions") ?? {}) as Dict;
  if (!allDicts((get(index, "installed") ?? {}) as Dict) || !allDicts(revisions)) return null;
  return (Object.values(revisions) as Dict[]).every(allDicts) ? index : null;
}

async function loadMaterialSyncIndexWithState(
  tree: MaterialTree,
  targetRoot: string,
): Promise<[index: Dict, state: "missing" | "invalid" | "ready"]> {
  const path = indexPath(targetRoot);
  if (!tree.isFile(path)) return [emptyMaterialSyncIndex(), "missing"];
  let bytes: Uint8Array;
  try {
    bytes = await tree.read(path);
  } catch (error) {
    if (error instanceof OSError) return [emptyMaterialSyncIndex(), "invalid"];
    throw error;
  }
  const index = parseMaterialSyncIndex(bytes);
  if (index === null) return [emptyMaterialSyncIndex(), "invalid"];
  setDefault(index, "schema_version", MATERIAL_SYNC_INDEX_SCHEMA_VERSION);
  for (const key of INDEX_MAPPINGS) setDefault(index, key, {});
  return [index, "ready"];
}

/** Read the index. A damaged index counts as empty, but it must not be replaced: use `forUpdate` before a change. */
export async function loadMaterialSyncIndex(
  tree: MaterialTree, targetRoot: string, { forUpdate = false } = {},
): Promise<Dict> {
  const [index, state] = await loadMaterialSyncIndexWithState(tree, targetRoot);
  if (forUpdate && state === "invalid") throw new ValueError("Cannot overwrite a damaged material sync index");
  return index;
}

/**
 * Normalize the display information of a synchronized material. Without a contributor, use the person who
 * calibrated the material.
 */
export function resolveSyncDisplay(display: unknown, calibrationProvenance: unknown = null): Dict {
  const clean = materialFiles.cleanContributorName;
  const normalized = filamentDisplay(display);
  const contributor = clean(get(normalized, "contributor_name")) ?? clean(get(normalized, "author")) ??
    (isDict(calibrationProvenance) ? clean(get(calibrationProvenance, "calibrator_display_name")) : null);
  if (contributor !== null) normalized.contributor_name = contributor;
  else delete normalized.contributor_name;
  if (clean(get(normalized, "author")) === null) delete normalized.author;
  return normalized;
}

/** Local directory and content hash. Compare two signatures with `===`. */
export type MaterialSyncSignature = string & { readonly _signature: never };

export function materialSyncSignature(entry: Dict): MaterialSyncSignature | null {
  const localDirectory = pyStrip(strOr(get(entry, "local_directory")));
  const contentHash = pyStrip(strOr(get(entry, "content_hash")));
  if (!localDirectory || !contentHash) return null;
  try {
    const normalized = materialFiles.normalizeRelativeDirectoryName(localDirectory);
    return JSON.stringify([normalized, contentHash]) as MaterialSyncSignature;
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
}

/** Return the catalog relationship recorded for a material's revision. */
export function catalogMaterialSource(entry: Dict): string | null {
  const source: unknown = get(entry, "source");
  if (source === "catalog" || source === "registry_adopted") return source;
  const channel: unknown = get(entry, "channel");
  if (
    (source === null || source === "package") &&
    typeof channel === "string" &&
    channel !== "local" &&
    channel !== "manual" &&
    /^[a-z0-9_-]+$/.test(channel)
  ) {
    return "catalog";
  }
  return null;
}

export interface InstalledPackageIdentity {
  materialId: string;
  revisionId: string;
  channel: string;
  catalogSource: string | null;
}

/** Return unambiguous identities and catalog relationships for backup. */
export async function installedPackageIdentities(
  tree: MaterialTree,
  targetRoot: string,
): Promise<Map<MaterialSyncSignature, InstalledPackageIdentity>> {
  const installed: unknown = get(await loadMaterialSyncIndex(tree, targetRoot), "installed");
  if (!isDict(installed)) return new Map();
  const identities = new Map<MaterialSyncSignature, InstalledPackageIdentity[]>();
  for (const [materialId, entry] of Object.entries(installed)) {
    if (!isDict(entry)) continue;
    const signature = materialSyncSignature(entry);
    const revisionId: unknown = get(entry, "revision_id");
    if (signature === null || !pyStrip(materialId) || typeof revisionId !== "string" || !pyStrip(revisionId)) {
      continue;
    }
    const catalogSource = catalogMaterialSource(entry);
    const channel = catalogSource ? strOr(get(entry, "channel"), "manual") : "manual";
    const matches = identities.get(signature) ?? [];
    identities.set(signature, [...matches, { materialId, revisionId, channel, catalogSource }]);
  }
  return new Map(
    [...identities].flatMap(([signature, matches]) => (matches.length === 1 ? [[signature, matches[0]]] : [])),
  );
}

/** `except (FileNotFoundError, OSError, TypeError, ValueError, …)` for damaged archives. */
function isUnusableArchiveError(error: unknown): boolean {
  return error instanceof OSError || error instanceof PyTypeError || error instanceof ValueError;
}

async function localMaterialSyncEntries(tree: MaterialTree, targetRoot: string): Promise<Dict[]> {
  const entries: Dict[] = [];
  for (const materialDir of materialFiles.discoverSavedMaterialDirs(tree, targetRoot)) {
    let manifest: Dict;
    let localDirectory: string;
    try {
      [manifest] = await materialPackage.buildMaterialBundlePackageManifest(tree, targetRoot, materialDir);
      localDirectory = materialFiles.normalizeRelativeDirectoryName(strOr(get(manifest, "local_directory")));
    } catch (error) {
      if (isUnusableArchiveError(error)) continue;
      throw error;
    }
    const display: unknown = get(manifest, "display");
    const displayPayload = isDict(display) ? display : {};
    const revisionId = strOr(get(manifest, "revision_id"));
    const resolved = joinPath(targetRoot, localDirectory);
    entries.push({
      material_id: strOr(get(manifest, "material_id")),
      revision_id: revisionId,
      content_hash: strOr(get(manifest, "content_hash")),
      channel: "local",
      source: "local",
      local_directory: localDirectory,
      display_brand: strOr(get(displayPayload, "brand")),
      display_name: strOr(get(displayPayload, "material_name"), baseName(materialDir)),
      installed_at: null,
      updated_at: null,
      local_exists: tree.isDir(resolved),
      material_file_exists: tree.isFile(joinPath(resolved, "material.json")),
      available_revisions: revisionId ? [revisionId] : [],
    });
  }
  return entries;
}

export async function localMaterialPathsBySyncSignature(
  tree: MaterialTree,
  targetRoot: string,
): Promise<Map<MaterialSyncSignature, string[]>> {
  const paths = new Map<MaterialSyncSignature, string[]>();
  for (const entry of await localMaterialSyncEntries(tree, targetRoot)) {
    const signature = materialSyncSignature(entry);
    if (signature === null) continue;
    paths.set(signature, [...(paths.get(signature) ?? []), joinPath(targetRoot, entry.local_directory as string)]);
  }
  for (const list of paths.values()) list.sort((a, b) => compareCodePoints(pyCasefold(a), pyCasefold(b)));
  return paths;
}

interface StatusCacheEntry {
  cachedAt: number;
  indexMarker: string;
  payload: Dict;
}

const materialSyncStatusCache = new Map<string, StatusCacheEntry>();

/**
 * Return the local sync-index status, with the installed packages and whether their files exist. As
 * upstream, it is cached for 5 minutes until the index changes.
 */
export async function getMaterialSyncStatus(options: { materialsDir?: string | null } = {}): Promise<Dict> {
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  const indexFile = await getUserFile(indexPath(targetRoot));
  const indexMarker = indexFile ? `${indexFile.mtime}:${indexFile.size}` : "missing";
  const cached = materialSyncStatusCache.get(targetRoot);
  if (
    cached?.indexMarker === indexMarker &&
    performance.now() - cached.cachedAt <= MATERIAL_SYNC_STATUS_CACHE_TTL_MS
  ) {
    return deepcopyJson(cached.payload);
  }

  const tree = await MaterialTree.load(targetRoot);
  const [index, indexState] = await loadMaterialSyncIndexWithState(tree, targetRoot);
  const installedMap: unknown = get(index, "installed");
  const revisionMap: unknown = get(index, "revisions");
  const installedEntries: Dict[] = [];
  const seenSignatures = new Set<MaterialSyncSignature>();
  for (const [materialId, rawEntry] of Object.entries(isDict(installedMap) ? installedMap : {})) {
    if (!isDict(rawEntry)) continue;
    let localDirectory = pyStrip(strOr(get(rawEntry, "local_directory")));
    let localExists = false;
    let materialFileExists = false;
    if (localDirectory) {
      try {
        localDirectory = materialFiles.normalizeRelativeDirectoryName(localDirectory);
        const materialDir = joinPath(targetRoot, localDirectory);
        localExists = tree.isDir(materialDir);
        materialFileExists = tree.isFile(joinPath(materialDir, "material.json"));
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
      }
    }
    const rawRevisions: unknown = isDict(revisionMap) ? get(revisionMap, materialId) : null;
    const revisions = isDict(rawRevisions) ? rawRevisions : {};
    const entry: Dict = {
      material_id: materialId,
      revision_id: strOr(get(rawEntry, "revision_id")),
      content_hash: strOr(get(rawEntry, "content_hash")),
      channel: strOr(get(rawEntry, "channel"), "manual"),
      source: strOr(get(rawEntry, "source"), "package"),
      local_directory: localDirectory,
      display_brand: strOr(get(rawEntry, "display_brand")),
      display_name: strOr(get(rawEntry, "display_name")),
      installed_at: get(rawEntry, "installed_at"),
      updated_at: get(rawEntry, "updated_at"),
      local_exists: localExists,
      material_file_exists: materialFileExists,
      revision_history: Object.entries(revisions).flatMap(([revisionId, revision]) =>
        isDict(revision) ? [{ revision_id: revisionId, installed_at: get(revision, "installed_at") }] : []),
      available_revisions: Object.keys(revisions).sort(compareCodePoints),
    };
    const signature = materialSyncSignature(entry);
    if (signature !== null) seenSignatures.add(signature);
    installedEntries.push(entry);
  }

  for (const localEntry of await localMaterialSyncEntries(tree, targetRoot)) {
    const signature = materialSyncSignature(localEntry);
    if (signature !== null) {
      if (seenSignatures.has(signature)) continue;
      seenSignatures.add(signature);
    }
    installedEntries.push(localEntry);
  }

  const casefolded = (entry: Dict, key: string) => pyCasefold(entry[key] as string);
  installedEntries.sort((a, b) =>
    compareCodePoints(casefolded(a, "display_brand"), casefolded(b, "display_brand")) ||
    compareCodePoints(casefolded(a, "display_name"), casefolded(b, "display_name")) ||
    compareCodePoints(a.material_id as string, b.material_id as string));
  const registries: unknown = get(index, "registries");
  const localOverrides: unknown = get(index, "local_overrides");
  const payload: Dict = {
    schema_version: strOr(get(index, "schema_version"), MATERIAL_SYNC_INDEX_SCHEMA_VERSION),
    index_state: indexState,
    restricted_directories: [],
    last_sync_at: get(index, "last_sync_at"),
    registries: isDict(registries) ? registries : {},
    installed_count: installedEntries.filter((entry) => entry.local_exists && entry.material_file_exists).length,
    installed: installedEntries,
    local_overrides_count: isDict(localOverrides) ? Object.keys(localOverrides).length : 0,
  };
  materialSyncStatusCache.set(targetRoot, {
    cachedAt: performance.now(),
    indexMarker,
    payload: deepcopyJson(payload),
  });
  return payload;
}

export async function materialSyncMetadataByDirectory(
  tree: MaterialTree,
  targetRoot: string,
): Promise<Map<string, Dict>> {
  const metadata = new Map<string, Dict>();
  const [index, state] = await loadMaterialSyncIndexWithState(tree, targetRoot);
  if (state === "invalid") {
    log.warning("Skipping invalid material sync index", { event: "material_sync_index_invalid" });
  }
  const installed: unknown = get(index, "installed");
  if (!isDict(installed)) return metadata;
  for (const [materialId, rawEntry] of Object.entries(installed)) {
    if (!isDict(rawEntry)) continue;
    const rawDirectory = pyStrip(strOr(get(rawEntry, "local_directory")));
    if (!rawDirectory) continue;
    let localDirectory: string;
    try {
      localDirectory = materialFiles.normalizeRelativeDirectoryName(rawDirectory);
    } catch (error) {
      if (error instanceof ValueError) continue;
      throw error;
    }
    const channel = strOr(get(rawEntry, "channel"));
    const item: Dict = {
      sync_material_id: materialId,
      sync_revision_id: strOr(get(rawEntry, "revision_id")),
      sync_channel: channel,
      sync_official: channel === "official",
      // Always present: calibrated materials get their IDs only if the contents still have this hash.
      display_hash: get(rawEntry, "content_hash"),
    };
    const display = filamentDisplay(get(rawEntry, "display"));
    if (Object.keys(display).length > 0) item.display = display;
    metadata.set(localDirectory, item);
  }
  return metadata;
}

function writeMaterialSyncIndex(tree: MaterialTree, targetRoot: string, index: Dict): void {
  tree.mkdir(joinPath(targetRoot, "_sync"));
  tree.write(indexPath(targetRoot), dumpJson(index));
  materialSyncStatusCache.delete(targetRoot);
}

/** `index.setdefault(key, {})`, also replacing values that are not objects. */
function ensureDict(value: Dict, key: string): Dict {
  if (!isDict(get(value, key))) setKey(value, key, {});
  return value[key] as Dict;
}

export async function recordMaterialSyncEntries(
  tree: MaterialTree,
  targetRoot: string,
  installedPackages: [packageManifest: Dict, destinationDir: string][],
  source = "package",
): Promise<void> {
  if (installedPackages.length === 0) return;
  const now = materialFiles.nowIso();
  const index = await loadMaterialSyncIndex(tree, targetRoot, { forUpdate: true });
  const installed = ensureDict(index, "installed");
  const revisions = ensureDict(index, "revisions");
  for (const [packageManifest, destinationDir] of installedPackages) {
    const materialId = strOr(packageManifest.material_id);
    const rawDisplay: unknown = get(packageManifest, "display");
    const display = isDict(rawDisplay) ? rawDisplay : {};
    const materialRevisions = ensureDict(revisions, materialId);
    const previousEntry: unknown = get(installed, materialId);
    if (isDict(previousEntry)) {
      const previousRevisionId = strOr(get(previousEntry, "revision_id"));
      if (previousRevisionId) setKey(materialRevisions, previousRevisionId, { ...previousEntry });
    }
    const backupSource: unknown = get(packageManifest, "catalog_source");
    const nextEntry: Dict = {
      revision_id: strOr(packageManifest.revision_id),
      content_hash: strOr(packageManifest.content_hash),
      channel: strOr(get(packageManifest, "channel"), "manual"),
      source: source === "package" && (backupSource === "catalog" || backupSource === "registry_adopted")
        ? backupSource
        : source,
      local_directory: materialFiles.relativeDirectoryName(targetRoot, destinationDir),
      display_brand: strOr(get(display, "brand")),
      display_name: strOr(get(display, "material_name"), baseName(destinationDir)),
      display: resolveSyncDisplay(display, get(packageManifest, "calibration_provenance")),
      installed_at: now,
      updated_at: now,
    };
    setKey(materialRevisions, nextEntry.revision_id as string, { ...nextEntry });
    setKey(installed, materialId, nextEntry);
  }
  index.last_sync_at = now;
  writeMaterialSyncIndex(tree, targetRoot, index);
}

export async function adoptExistingLocalMaterialBundleRevision(
  tree: MaterialTree,
  targetRoot: string,
  packageManifest: Dict,
  localPathsBySignature: Map<MaterialSyncSignature, string[]>,
): Promise<string | null> {
  const signature = materialSyncSignature(packageManifest);
  if (signature === null) return null;
  const candidates = localPathsBySignature.get(signature) ?? [];
  if (candidates.length === 0) return null;
  if (candidates.length > 1) throw new ValueError(MATERIAL_REGISTRY_AMBIGUOUS_LOCAL_MATCH_FAILURE_DETAIL);

  const materialId = strOr(get(packageManifest, "material_id"));
  const installed: unknown = get(await loadMaterialSyncIndex(tree, targetRoot), "installed");
  for (const [indexedMaterialId, rawEntry] of Object.entries(isDict(installed) ? installed : {})) {
    if (indexedMaterialId === materialId || !isDict(rawEntry)) continue;
    if (materialSyncSignature(rawEntry) === signature) {
      throw new ValueError(MATERIAL_REGISTRY_AMBIGUOUS_LOCAL_MATCH_FAILURE_DETAIL);
    }
  }

  const candidate = candidates[0];
  let localPackage: Dict;
  try {
    [localPackage] = await materialPackage.buildMaterialBundlePackageManifest(tree, targetRoot, candidate);
  } catch (error) {
    if (isUnusableArchiveError(error)) return null;
    throw error;
  }
  if (materialSyncSignature(localPackage) !== signature) return null;

  await recordMaterialSyncEntries(tree, targetRoot, [[packageManifest, candidate]], "registry_adopted");
  return candidate;
}

export async function recordMaterialRegistryRefresh(
  tree: MaterialTree,
  targetRoot: string,
  refresh: {
    registryUrl: string;
    channels: string[];
    cursor: string | null;
    checkedCount: number;
    installedCount: number;
    skippedCount: number;
    failedCount: number;
  },
): Promise<void> {
  const now = materialFiles.nowIso();
  const index = await loadMaterialSyncIndex(tree, targetRoot, { forUpdate: true });
  setKey(ensureDict(index, "registries"), refresh.registryUrl, {
    url: refresh.registryUrl,
    channels: [...refresh.channels],
    last_refresh_at: now,
    last_cursor: refresh.cursor,
    checked_count: refresh.checkedCount,
    installed_count: refresh.installedCount,
    skipped_count: refresh.skippedCount,
    failed_count: refresh.failedCount,
  });
  // `_update_material_sync_catalog_validator(validator=None)`
  const validators = ensureDict(index, "catalog_validators");
  const registryValidators: unknown = get(validators, refresh.registryUrl);
  if (isDict(registryValidators)) {
    delete registryValidators[refresh.channels.join(",")];
    if (Object.keys(registryValidators).length === 0) delete validators[refresh.registryUrl];
  }
  index.last_sync_at = now;
  writeMaterialSyncIndex(tree, targetRoot, index);
}

/** Return the directory of an installed revision, if its files still match the package. */
export async function installedMaterialBundleRevisionPath(
  tree: MaterialTree,
  targetRoot: string,
  packageManifest: Dict,
  options: { includeRevisionHistory?: boolean; index?: Dict } = {},
): Promise<string | null> {
  const materialId = strOr(get(packageManifest, "material_id"));
  if (!materialId) return null;
  const index = options.index ?? (await loadMaterialSyncIndex(tree, targetRoot));
  const installed: unknown = get(index, "installed");
  if (!isDict(installed)) return null;
  const candidates: unknown[] = [get(installed, materialId)];
  if (options.includeRevisionHistory) {
    const revisions: unknown = get(index, "revisions");
    const materialRevisions: unknown = isDict(revisions) ? get(revisions, materialId) : null;
    if (isDict(materialRevisions)) {
      candidates.push(get(materialRevisions, strOr(get(packageManifest, "revision_id"))));
    }
  }
  for (const entry of candidates) {
    if (!isDict(entry)) continue;
    const materialDir = await materialSyncRevisionEntryPath(tree, targetRoot, entry, packageManifest);
    if (materialDir !== null) return materialDir;
  }
  return null;
}

async function materialSyncRevisionEntryPath(
  tree: MaterialTree,
  targetRoot: string,
  entry: Dict,
  packageManifest: Dict,
): Promise<string | null> {
  const contentHash = strOr(get(packageManifest, "content_hash"));
  if (strOr(get(entry, "revision_id")) !== strOr(get(packageManifest, "revision_id"))) return null;
  if (strOr(get(entry, "content_hash")) !== contentHash) return null;
  const localDirectory: unknown = get(entry, "local_directory");
  if (typeof localDirectory !== "string" || !pyStrip(localDirectory)) return null;
  try {
    const materialDir = materialFiles.resolveSavedMaterialDir(tree, targetRoot, localDirectory);
    const archive = await materialFiles.readJson(tree, joinPath(materialDir, "material.json"));
    if (!isDict(archive)) return null;
    const actual = await materialPackage.localMaterialContentHash(tree, materialDir, archive);
    return actual === contentHash ? materialDir : null;
  } catch (error) {
    if (isUnusableArchiveError(error)) return null;
    throw error;
  }
}

/** Link active older entries after confirming their saved revisions. */
export async function linkExistingCatalogRevisions(
  tree: MaterialTree,
  targetRoot: string,
  matches: [packageManifest: Dict, materialDir: string][],
): Promise<void> {
  if (matches.length === 0) return;
  const index = await loadMaterialSyncIndex(tree, targetRoot, { forUpdate: true });
  const installed: unknown = get(index, "installed");
  if (!isDict(installed)) return;
  const revisions: unknown = get(index, "revisions");
  let changed = false;
  for (const [packageManifest, materialDir] of matches) {
    const materialId = strOr(packageManifest.material_id);
    const entry: unknown = get(installed, materialId);
    if (
      !isDict(entry) ||
      catalogMaterialSource(entry) !== null ||
      (await materialSyncRevisionEntryPath(tree, targetRoot, entry, packageManifest)) !== materialDir
    ) {
      continue;
    }
    const fields = {
      source: "registry_adopted",
      channel: strOr(get(packageManifest, "channel"), strOr(get(entry, "channel"), "manual")),
    };
    Object.assign(entry, fields);
    const history: unknown = isDict(revisions) ? get(revisions, materialId) : null;
    const previous: unknown = isDict(history) ? get(history, strOr(packageManifest.revision_id)) : null;
    if (isDict(previous) && materialSyncSignature(previous) === materialSyncSignature(entry)) {
      Object.assign(previous, fields);
    }
    changed = true;
  }
  if (changed) writeMaterialSyncIndex(tree, targetRoot, index);
}

/** Make a previously installed material revision current again, and return its sync entry. */
export async function rollbackMaterialSyncRevision(options: {
  materialId: string;
  revisionId: string;
  materialsDir?: string | null;
}): Promise<Dict> {
  const materialId = pyStrip(options.materialId);
  const revisionId = pyStrip(options.revisionId);
  if (!materialId || !revisionId) throw new ValueError("material_id and revision_id are required");
  const targetRoot = options.materialsDir || MATERIALS_DIR;
  return changeMaterialLibrary(targetRoot, async (tree) => {
    const index = await loadMaterialSyncIndex(tree, targetRoot, { forUpdate: true });
    const installed: unknown = get(index, "installed");
    const revisions: unknown = get(index, "revisions");
    if (!isDict(installed) || !isDict(revisions)) throw new ValueError("Material sync index is invalid");
    const materialRevisions: unknown = get(revisions, materialId);
    const targetEntry: unknown = isDict(materialRevisions) ? get(materialRevisions, revisionId) : null;
    if (!isDict(materialRevisions) || !isDict(targetEntry)) {
      throw new FileNotFoundError(`Material sync revision not found: ${materialId}/${revisionId}`);
    }
    const localDirectory =
      materialFiles.normalizeRelativeDirectoryName(strOr(get(targetEntry, "local_directory")));
    if (!tree.isFile(joinPath(targetRoot, localDirectory, "material.json"))) {
      throw new FileNotFoundError(
        `Material sync rollback target is missing material.json: ${localDirectory}`,
      );
    }

    const currentEntry: unknown = get(installed, materialId);
    if (isDict(currentEntry)) {
      const currentRevisionId = strOr(get(currentEntry, "revision_id"));
      if (currentRevisionId) setKey(materialRevisions, currentRevisionId, { ...currentEntry });
    }

    const nextEntry: Dict = { ...targetEntry };
    nextEntry.revision_id = revisionId;
    nextEntry.updated_at = materialFiles.nowIso();
    setKey(materialRevisions, revisionId, { ...nextEntry });
    setKey(installed, materialId, nextEntry);
    index.last_sync_at = nextEntry.updated_at;
    writeMaterialSyncIndex(tree, targetRoot, index);
    return {
      material_id: materialId,
      revision_id: revisionId,
      content_hash: strOr(get(nextEntry, "content_hash")),
      channel: strOr(get(nextEntry, "channel")),
      local_directory: localDirectory,
    };
  });
}
