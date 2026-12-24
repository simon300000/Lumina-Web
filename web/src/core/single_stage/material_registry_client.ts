// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_registry_client.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// A browser cannot set environment variables, so the selected source is always a static catalog. The
// options for another URL, a token, a timeout or an HTTP transport are only used by upstream tests.
// Not ported, because these paths cannot run with a static catalog:
// - Package URLs of other services, redirects (`fetch` rejects them), and the fallback address.
// - `offline_full_page` and catalogs without paging. `fetch_static_catalog` ignores the first one, and
//   always returns paging fields. It also does the search itself.
// - ETag requests and 304 responses for a refresh. `fetch_static_catalog` ignores them, and the browser
//   does not read an ETag (plan §5.2). Without an ETag, no catalog validator is saved, so
//   `_material_registry_catalog_is_locally_converged` has no effect.
import { getLogger } from "../../api/structured_logging";
import { MATERIALS_DIR } from "./material_files";
import { FileNotFoundError, OSError, RuntimeError, ValueError } from "../../engine/errors";
import { downloadLimited, sha256Hex } from "../download";
import {
  CoreError,
  MaterialRegistryNetworkError,
  MaterialRegistryPackageError,
  MaterialRegistryTimeoutError,
  MaterialSyncBusyError,
} from "../errors";
import { HTTPError, HTTPStatusError, TimeoutException } from "../http_client";
import { fetchStaticCatalog } from "../public_catalog";
import { materialRegistryUrl } from "../public_resources";
import { CatalogAccessDenied, catalogSourceScope } from "../registry_catalog_cache";
import { mapPackageUrl, readWithFallback } from "../registry_transport";
import * as materialFiles from "./material_files";
import * as materialLibrary from "./material_library";
import * as materialPackage from "./material_package";
import { catalogThumbnailMetadata } from "../filament_display";
import * as materialSync from "./material_sync";
import { MaterialTree, joinPath, relativeTo } from "./material_tree";
import {
  type Dict,
  deepcopyJson,
  get,
  hasKey,
  isDict,
  pyBool,
  pyCasefold,
  pyInt,
  pyJsonDumps,
  pySplit,
  pyStr,
  pyStrip,
  strOr,
} from "./python_support";

// Keep the log name from before upstream split this module.
const log = getLogger("core.single_stage.materials");

type Bytes = Uint8Array<ArrayBuffer>;

const READ_TIMEOUT_MS = 30_000;
/** Without a fallback there is one attempt, so upstream's total limit of 120 seconds is never reached. */
const DOWNLOAD_ATTEMPT_MS = 60_000;

const MATERIAL_REGISTRY_REFRESH_PACKAGE_FAILURE_DETAIL =
  "Material registry package could not be installed. Check the package and try refreshing again.";

const MATERIAL_REGISTRY_AMBIGUOUS_REVISION_FAILURE_DETAIL =
  "ambiguous_revision: Registry returned multiple revisions for one material; " +
  "automatic installation was skipped.";

const MATERIAL_REGISTRY_REFRESH_PUBLIC_ERROR_PREFIXES: readonly (readonly [prefix: string, text: string])[] = [
  ["ambiguous_revision:", MATERIAL_REGISTRY_AMBIGUOUS_REVISION_FAILURE_DETAIL],
  ["ambiguous_local_match:", materialSync.MATERIAL_REGISTRY_AMBIGUOUS_LOCAL_MATCH_FAILURE_DETAIL],
  ["Material registry package exceeds maximum size", "Material registry package exceeds maximum size."],
  ["Material registry package_sha256 is invalid", "Material registry package_sha256 is invalid."],
  ["Material registry package_sha256 mismatch", "Material registry package_sha256 mismatch."],
  [
    "Material registry catalog entry is missing material identity",
    "Material registry catalog entry is missing material identity.",
  ],
  ["Material package ZIP has too many entries", "Material registry package ZIP has too many entries."],
  [
    "Material package ZIP entry exceeds maximum size",
    "Material registry package ZIP entry exceeds maximum size.",
  ],
  [
    "Material package ZIP uncompressed size exceeds maximum",
    "Material registry package ZIP contents exceed the supported size.",
  ],
  [
    "Material package ZIP compression ratio is too high",
    "Material registry package ZIP compression ratio is too high.",
  ],
];

const REMOTE_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

const remoteCatalogCache = new Map<string, { registryUrl: string; cachedAt: number; payload: Dict }>();

/** Mark saved materials that are the same as an official material in the catalog. */
export async function applyOfficialRegistryMetadata(items: Dict[]): Promise<Dict[]> {
  const official = new Map<materialSync.MaterialSyncSignature, Dict>();
  try {
    const catalog = await listMaterialRegistryCatalog({ channels: ["official"], limit: null, offset: 0 });
    for (const entry of catalogEntries(catalog)) {
      const signature = materialSync.materialSyncSignature(entry);
      if (strOr(get(entry, "channel")) !== "official" || signature === null) continue;
      official.set(signature, {
        sync_material_id: strOr(get(entry, "material_id")),
        sync_revision_id: strOr(get(entry, "revision_id")),
        sync_channel: "official",
        sync_official: true,
      });
    }
  } catch {
    // The local library also works without the catalog. Upstream catches every exception here.
    return items;
  }
  for (const item of items) {
    if (pyBool(get(item, "sync_official"))) continue;
    const signature = materialSync.materialSyncSignature({
      local_directory: get(item, "directory_name"),
      content_hash: get(item, "content_hash"),
    });
    if (signature !== null) Object.assign(item, official.get(signature));
  }
  return items;
}

async function normalizedRegistryUrl(): Promise<string> {
  const url = pyStrip(await materialRegistryUrl());
  if (!url) throw new ValueError("Material registry URL is not configured");
  if (!/^https?:\/\//.test(url)) throw new ValueError("Material registry URL must be http:// or https://");
  return url.replace(/\/+$/, "");
}

export function normalizeMaterialRegistryChannels(channels: readonly string[] | null | undefined): string[] {
  const normalized = new Set<string>();
  for (const rawChannel of channels ?? ["official", "community"]) {
    const channel = pyStrip(rawChannel);
    if (!channel) continue;
    if (!/^[a-z0-9_-]+$/.test(channel)) {
      throw new ValueError(`Material registry channel is invalid: ${channel}`);
    }
    normalized.add(channel);
  }
  return normalized.size > 0 ? [...normalized] : ["official"];
}

/** Identify the current read scope even if the registry is unreachable. */
export async function configuredMaterialCatalogScope(): Promise<string> {
  let source: string;
  try {
    source = await normalizedRegistryUrl();
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return catalogSourceScope("", [], null);
  }
  return catalogSourceScope(source, normalizeMaterialRegistryChannels(null), "");
}

function sha256HexFromCatalog(value: unknown): string {
  const digest = pyStrip(strOr(value)).toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new ValueError("Material registry package_sha256 is invalid");
  return digest;
}

function catalogEntries(payload: unknown): Dict[] {
  if (!isDict(payload)) throw new ValueError("Material registry catalog response must be a JSON object");
  const entries: unknown = get(payload, "materials") ?? get(payload, "packages");
  if (!Array.isArray(entries)) throw new ValueError("Material registry catalog response is missing materials");
  return entries.map((entry: unknown) => {
    if (!isDict(entry)) throw new ValueError("Material registry catalog contains invalid entry");
    return catalogThumbnailMetadata(entry);
  });
}

function packageUrlFromCatalog(registryUrl: string, rawPackageUrl: unknown): string {
  const packageUrl = pyStrip(strOr(rawPackageUrl));
  if (!packageUrl) throw new ValueError("Material registry catalog entry is missing package_url");
  return mapPackageUrl(packageUrl, registryUrl, registryUrl);
}

function publicRefreshFailureError(error: Error): string {
  if (error instanceof MaterialSyncBusyError) return error.message;
  if (error instanceof TimeoutException || error instanceof MaterialRegistryTimeoutError) {
    return new MaterialRegistryTimeoutError().message;
  }
  if (error instanceof HTTPError || error instanceof MaterialRegistryNetworkError) {
    return new MaterialRegistryNetworkError().message;
  }
  const message = pyStrip(error.message);
  return MATERIAL_REGISTRY_REFRESH_PUBLIC_ERROR_PREFIXES.find(([prefix]) => message.startsWith(prefix))?.[1] ??
    MATERIAL_REGISTRY_REFRESH_PACKAGE_FAILURE_DETAIL;
}

/** Download a package and check its size and SHA-256. The download stops as soon as it is too large. */
async function downloadMaterialRegistryPackage(options: {
  registryUrl: string;
  packageUrl: string;
  expectedPackageSha256: string;
  identityLabel: string;
}): Promise<Bytes> {
  const maxBytes = materialPackage.materialPackageMaxArchiveBytes();
  const checkSize = (size: bigint | number) => {
    if (size > maxBytes) {
      throw new ValueError(`Material registry package exceeds maximum size: ${size} > ${maxBytes}`);
    }
  };
  return readWithFallback({
    primary: options.registryUrl,
    fallback: null,
    action: async () => {
      const bytes = await downloadLimited(options.packageUrl, {
        maxBytes,
        deadlineMs: DOWNLOAD_ATTEMPT_MS,
        timeoutMs: READ_TIMEOUT_MS,
        onResponse: (headers) => {
          let declared: bigint;
          try {
            declared = pyInt(headers.get("content-length") ?? "0");
          } catch (error) {
            if (!(error instanceof ValueError)) throw error;
            return;
          }
          checkSize(declared);
        },
        onProgress: checkSize,
      });
      if ((await sha256Hex(bytes)) !== options.expectedPackageSha256) {
        throw new ValueError(`Material registry package_sha256 mismatch: ${options.identityLabel}`);
      }
      return bytes;
    },
  });
}

function pageCatalog(catalog: Dict, limit: number | null, offset: number): Dict {
  const entries = catalog.materials as Dict[];
  const page = limit === null ? entries.slice(offset) : entries.slice(offset, offset + limit);
  return deepcopyJson({
    ...catalog,
    count: page.length,
    total_count: (catalog.total_count as number) || entries.length,
    offset,
    limit,
    materials: page,
  });
}

/** Clear cached catalogs, or only those of one source. */
export function invalidateMaterialRegistryRemoteCatalogCache(registryUrl?: string): void {
  if (registryUrl === undefined) {
    remoteCatalogCache.clear();
    return;
  }
  const normalized = pyStrip(registryUrl).replace(/\/+$/, "");
  for (const [key, cached] of remoteCatalogCache) {
    if (cached.registryUrl === normalized) remoteCatalogCache.delete(key);
  }
}

export interface MaterialCatalogOptions {
  channels?: readonly string[] | null;
  query?: string | null;
  useCache?: boolean;
  limit?: number | null;
  offset?: number | null;
}

/** Fetch the remote material catalog without installing packages. */
export async function listMaterialRegistryCatalog(options: MaterialCatalogOptions = {}): Promise<Dict> {
  const registryUrl = await normalizedRegistryUrl();
  const channels = normalizeMaterialRegistryChannels(options.channels);
  const useCache = options.useCache ?? true;
  const offset = options.offset ?? 0;
  const limit = options.limit ?? null;
  if (offset < 0) throw new ValueError("Material registry catalog offset must be non-negative");
  if (limit !== null && limit <= 0) throw new ValueError("Material registry catalog limit must be positive");
  const query = pySplit(pyCasefold(options.query ?? "")).join(" ");

  const cacheKey = (pageLimit: number | null, pageOffset: number) =>
    JSON.stringify([registryUrl, channels, pageLimit, pageOffset, query]);
  const cachedCatalog = (key: string): Dict | null => {
    const cached = remoteCatalogCache.get(key);
    if (cached === undefined) return null;
    if (performance.now() - cached.cachedAt <= REMOTE_CATALOG_CACHE_TTL_MS) return deepcopyJson(cached.payload);
    remoteCatalogCache.delete(key);
    return null;
  };
  if (useCache) {
    const cached = cachedCatalog(cacheKey(limit, offset));
    if (cached !== null) return cached;
    const full = limit !== null || offset !== 0 ? cachedCatalog(cacheKey(null, 0)) : null;
    if (full !== null) return pageCatalog(full, limit, offset);
  }

  const params: [string, string][] = channels.map((channel) => ["channel", channel]);
  if (query) params.push(["q", query]);
  if (limit !== null || offset !== 0) params.push(["offset", String(offset)]);
  if (limit !== null) params.push(["limit", String(limit)]);

  let payload: Dict;
  let entries: Dict[];
  let headers: { cached: boolean; fetchedAt: string | null };
  try {
    const response = await fetchStaticCatalog({
      primary: registryUrl, family: "MATERIAL", channels, params, refresh: !useCache,
    });
    entries = catalogEntries(response.body);
    payload = response.body as Dict;
    headers = response.headers;
  } catch (error) {
    if (error instanceof HTTPStatusError && [401, 403].includes(error.response.status_code)) {
      throw new CatalogAccessDenied(error.response.status_code);
    }
    if (error instanceof TimeoutException) throw new MaterialRegistryTimeoutError();
    if (error instanceof HTTPError) throw new MaterialRegistryNetworkError();
    if (error instanceof ValueError) {
      throw new ValueError("Material registry catalog response is invalid", { cause: error });
    }
    throw error;
  }

  const totalCount = (payload.total_count as number) || entries.length;
  const catalog: Dict = {
    source_scope: await catalogSourceScope(registryUrl, channels, ""),
    cached: headers.cached,
    fetched_at: headers.fetchedAt,
    schema_version: pyStr(get(payload, "schema_version")) || "1.0",
    channels,
    count: entries.length,
    total_count: totalCount,
    offset: hasKey(payload, "offset") ? (payload.offset as number) : offset,
    limit: get(payload, "limit") as number | null,
    materials: entries,
  };
  if (useCache && (limit !== null || offset !== 0 || totalCount === entries.length)) {
    remoteCatalogCache.set(cacheKey(limit, offset), {
      registryUrl,
      cachedAt: performance.now(),
      payload: deepcopyJson(catalog),
    });
  }
  return deepcopyJson(catalog);
}

export interface MaterialRegistryInstallOptions {
  packageUrl: string;
  packageSha256: string;
  materialId: string;
  revisionId: string;
  materialsDir?: string | null;
  display?: unknown;
  channel?: string | null;
}

/** Requests for the same revision share one download and installation. */
const installFlights = new Map<string, { digest: string; result: Promise<Dict> }>();

/** Install one selected package into the local material library. */
export async function installMaterialRegistryPackage(options: MaterialRegistryInstallOptions): Promise<Dict> {
  const key = JSON.stringify([
    options.materialsDir || MATERIALS_DIR, pyStrip(options.materialId), pyStrip(options.revisionId),
  ]);
  const digest = sha256HexFromCatalog(options.packageSha256);
  let flight = installFlights.get(key);
  if (flight === undefined) {
    const result = installPackage(options).finally(() => installFlights.delete(key));
    flight = { digest, result };
    installFlights.set(key, flight);
  } else if (flight.digest !== digest) {
    throw new MaterialRegistryPackageError();
  }
  return deepcopyJson(await flight.result);
}

async function installPackage(options: MaterialRegistryInstallOptions): Promise<Dict> {
  const registryUrl = await normalizedRegistryUrl();
  const materialId = pyStrip(options.materialId);
  const revisionId = pyStrip(options.revisionId);
  if (!materialId || !revisionId) throw new ValueError("Material registry package identity is required");
  const packageUrl = packageUrlFromCatalog(registryUrl, options.packageUrl);
  const expectedPackageSha256 = sha256HexFromCatalog(options.packageSha256);
  const targetRoot = options.materialsDir || MATERIALS_DIR;

  let archiveBytes: Bytes;
  try {
    archiveBytes = await downloadMaterialRegistryPackage({
      registryUrl, packageUrl, expectedPackageSha256, identityLabel: `${materialId}/${revisionId}`,
    });
  } catch (error) {
    if (error instanceof TimeoutException) throw new MaterialRegistryTimeoutError();
    if (error instanceof HTTPError) throw new MaterialRegistryNetworkError();
    if (error instanceof ValueError) throw new MaterialRegistryPackageError(error.message);
    throw error;
  }
  let importedMaterials: Dict[];
  try {
    // The ZIP file, manifest and hashes are checked before the short library change.
    const prepared = await materialLibrary.prepareMaterialArchive(archiveBytes, {
      selectedMaterialId: materialId, selectedRevisionId: revisionId,
    });
    const result = await materialSync.changeMaterialLibrary(targetRoot, (tree) =>
      prepared.install(tree, targetRoot, {
        selectedDisplay: options.display, selectedChannel: options.channel,
      }));
    importedMaterials = result.imported_materials;
  } catch (error) {
    if (materialFiles.isValueOrTypeError(error) || error instanceof FileNotFoundError) {
      throw new MaterialRegistryPackageError();
    }
    throw error;
  }
  return {
    registry_url: registryUrl,
    material_id: materialId,
    revision_id: revisionId,
    installed_count: importedMaterials.length,
    installed_materials: importedMaterials,
  };
}

/** `(root / relative).resolve()`, or null if `relative` is empty or the result is outside `root`. */
function resolveInside(root: string, relative: string): string | null {
  if (relative === "" || relative.startsWith("/")) return null;
  const resolved: string[] = [];
  for (const part of `${root}/${relative}`.split("/")) {
    if (part === "..") {
      // The directory above the user's library is unknown, so a path cannot come back from there.
      if (resolved.pop() === undefined) return null;
    } else if (part !== "" && part !== ".") {
      resolved.push(part);
    }
  }
  const directory = resolved.join("/");
  return relativeTo(directory, root) === null ? null : directory;
}

/** The index entries and the saved content of a material. It changes if anything touched the material. */
async function materialInstallState(
  tree: MaterialTree,
  targetRoot: string,
  materialId: string,
  index: Dict,
): Promise<string> {
  const indexEntry = (section: string): unknown => {
    const entries: unknown = get(index, section);
    return isDict(entries) ? get(entries, materialId) : null;
  };
  const entry = indexEntry("installed");
  let contentHash: string | null = null;
  if (isDict(entry)) {
    const directory = resolveInside(targetRoot, strOr(get(entry, "local_directory")));
    if (directory !== null) {
      try {
        const payload =
          await materialFiles.loadJsonObject(tree, joinPath(directory, "material.json"), "Invalid material archive");
        contentHash = await materialPackage.localMaterialContentHash(tree, directory, payload);
      } catch (error) {
        if (!(error instanceof OSError || error instanceof ValueError)) throw error;
      }
    }
  }
  // Python compares dictionaries without their order.
  return pyJsonDumps([entry, indexEntry("local_overrides"), contentHash], { sortKeys: true });
}

/** Install and update all packages of the catalog. Only the user starts this. */
export async function refreshMaterialSyncFromRegistry(
  options: { channels?: readonly string[] | null; materialsDir?: string | null } = {},
): Promise<Dict> {
  const registryUrl = await normalizedRegistryUrl();
  const channels = normalizeMaterialRegistryChannels(options.channels);
  const targetRoot = options.materialsDir || MATERIALS_DIR;

  // Keep one state of the library from before all downloads. Local edits may not change the index.
  const { syncIndex, initialStates } = await materialSync.withMaterialSyncLock(async () => {
    const tree = await MaterialTree.load(targetRoot);
    const index = await materialSync.loadMaterialSyncIndex(tree, targetRoot);
    const states = new Map<string, string>();
    for (const section of ["installed", "local_overrides"]) {
      const entries: unknown = get(index, section);
      for (const materialId of isDict(entries) ? Object.keys(entries) : []) {
        if (states.has(materialId)) continue;
        states.set(materialId, await materialInstallState(tree, targetRoot, materialId, index));
      }
    }
    return { syncIndex: index, initialStates: states };
  });
  const emptyState = pyJsonDumps([null, null, null]);

  let catalogPayload: unknown;
  let entries: Dict[];
  try {
    const response = await fetchStaticCatalog({
      primary: registryUrl,
      family: "MATERIAL",
      channels,
      params: channels.map((channel) => ["channel", channel]),
      useCache: false,
    });
    catalogPayload = response.body;
    entries = catalogEntries(catalogPayload);
  } catch (error) {
    if (error instanceof TimeoutException) throw new MaterialRegistryTimeoutError();
    if (error instanceof HTTPError) throw new MaterialRegistryNetworkError();
    if (error instanceof ValueError) {
      throw new ValueError("Material registry catalog response is invalid", { cause: error });
    }
    throw error;
  }

  const entryId = (entry: Dict, key: string) => pyStrip(strOr(get(entry, key)));
  const addTo = <K>(map: Map<K, Set<string>>, key: K, value: string) =>
    map.set(key, (map.get(key) ?? new Set<string>()).add(value));
  const revisionsByMaterial = new Map<string, Set<string>>();
  const materialsBySignature = new Map<materialSync.MaterialSyncSignature, Set<string>>();
  for (const entry of entries) {
    const materialId = entryId(entry, "material_id");
    const revisionId = entryId(entry, "revision_id");
    if (!materialId || !revisionId) continue;
    addTo(revisionsByMaterial, materialId, revisionId);
    const signature = materialSync.materialSyncSignature(entry);
    if (signature !== null) addTo(materialsBySignature, signature, materialId);
  }
  const isAmbiguous = <K>(map: Map<K, Set<string>>, key: K) => (map.get(key)?.size ?? 0) > 1;
  const localPathsBySignature = await materialSync.localMaterialPathsBySyncSignature(
    await MaterialTree.load(targetRoot),
    targetRoot,
  );
  const installedIndex: unknown = get(syncIndex, "installed");
  const unlinkedMaterialIds = new Set(
    Object.entries(isDict(installedIndex) ? installedIndex : {})
      .filter(([, row]) => isDict(row) && materialSync.catalogMaterialSource(row) === null)
      .map(([materialId]) => materialId),
  );

  const installedMaterials: Dict[] = [];
  const existingCatalogMatches: [Dict, string][] = [];
  const failures: Dict[] = [];
  let skippedCount = 0;

  /** Install one entry. Returns its materials, or null if it was skipped. */
  const refreshEntry = async (
    entry: Dict, materialId: string, revisionId: string, packageUrl: string,
  ): Promise<Dict[] | null> => {
    const initialState = initialStates.get(materialId) ?? emptyState;
    const isUnchanged = async (tree: MaterialTree) =>
      (await materialInstallState(
        tree, targetRoot, materialId, await materialSync.loadMaterialSyncIndex(tree, targetRoot),
      )) === initialState;

    const needsDownload = await materialSync.changeMaterialLibrary(targetRoot, async (tree) => {
      if (!(await isUnchanged(tree))) return false;
      // Local directories were listed once, before this loop. Adoption checks the selected directory and
      // the index again, so the whole library is not read for every entry.
      const contentHash = entryId(entry, "content_hash");
      if (!materialId || !revisionId || !contentHash) {
        throw new ValueError("Material registry catalog entry is missing material identity");
      }
      const signature = materialSync.materialSyncSignature(entry);
      const signatureIsAmbiguous = signature !== null && isAmbiguous(materialsBySignature, signature);
      const installedPath = await materialSync.installedMaterialBundleRevisionPath(
        tree,
        targetRoot,
        { material_id: materialId, revision_id: revisionId, content_hash: contentHash },
        { includeRevisionHistory: true },
      );
      if (installedPath !== null) {
        if (
          unlinkedMaterialIds.has(materialId) &&
          !isAmbiguous(revisionsByMaterial, materialId) &&
          !signatureIsAmbiguous
        ) {
          existingCatalogMatches.push([entry, installedPath]);
        }
        return false;
      }
      if (isAmbiguous(revisionsByMaterial, materialId)) {
        throw new ValueError(MATERIAL_REGISTRY_AMBIGUOUS_REVISION_FAILURE_DETAIL);
      }
      if (signature !== null && signatureIsAmbiguous && localPathsBySignature.has(signature)) {
        throw new ValueError(materialSync.MATERIAL_REGISTRY_AMBIGUOUS_LOCAL_MATCH_FAILURE_DETAIL);
      }
      const adoptedPath = await materialSync.adoptExistingLocalMaterialBundleRevision(
        tree, targetRoot, entry, localPathsBySignature,
      );
      return adoptedPath === null;
    });
    if (!needsDownload) return null;

    const archiveBytes = await downloadMaterialRegistryPackage({
      registryUrl,
      packageUrl: packageUrlFromCatalog(registryUrl, packageUrl),
      expectedPackageSha256: sha256HexFromCatalog(get(entry, "package_sha256")),
      identityLabel: `${materialId}/${revisionId}`,
    });
    const prepared = await materialLibrary.prepareMaterialArchive(archiveBytes, {
      selectedMaterialId: materialId, selectedRevisionId: revisionId,
    });
    return materialSync.changeMaterialLibrary(targetRoot, async (tree) => {
      if (!(await isUnchanged(tree))) return null;
      const result = await prepared.install(tree, targetRoot, {
        selectedDisplay: materialSync.resolveSyncDisplay(get(entry, "display"), get(entry, "calibration_provenance")),
        selectedChannel: get(entry, "channel") as string | null,
      });
      return result.imported_materials;
    });
  };

  for (const entry of entries) {
    const materialId = entryId(entry, "material_id");
    const revisionId = entryId(entry, "revision_id");
    const packageUrl = entryId(entry, "package_url");
    try {
      const imported = await refreshEntry(entry, materialId, revisionId, packageUrl);
      if (imported === null) skippedCount += 1;
      else installedMaterials.push(...imported);
    } catch (error) {
      if (
        error instanceof MaterialSyncBusyError ||
        !(
          error instanceof HTTPError ||
          error instanceof OSError ||
          error instanceof RuntimeError ||
          materialFiles.isValueOrTypeError(error) ||
          error instanceof CoreError
        )
      ) {
        throw error;
      }
      const failure = error as Error;
      log.warning("Material registry package refresh failed", {
        event: "material_sync_package_refresh_failed",
        material_id: materialId,
        revision_id: revisionId,
        package_url: packageUrl,
        error_type: failure.name,
        error_message: failure.message,
      });
      failures.push({
        material_id: materialId,
        revision_id: revisionId,
        package_url: packageUrl,
        error: publicRefreshFailureError(failure),
      });
    }
  }

  const counts = {
    checked_count: entries.length,
    installed_count: installedMaterials.length,
    skipped_count: skippedCount,
    failed_count: failures.length,
  };
  await materialSync.changeMaterialLibrary(targetRoot, async (tree) => {
    await materialSync.linkExistingCatalogRevisions(tree, targetRoot, existingCatalogMatches);
    const cursor: unknown = isDict(catalogPayload) ? get(catalogPayload, "cursor") : null;
    await materialSync.recordMaterialRegistryRefresh(tree, targetRoot, {
      registryUrl,
      channels,
      cursor: cursor === null ? null : pyStr(cursor),
      checkedCount: counts.checked_count,
      installedCount: counts.installed_count,
      skippedCount: counts.skipped_count,
      failedCount: counts.failed_count,
    });
  });
  return {
    registry_url: registryUrl,
    channels,
    ...counts,
    installed_materials: installedMaterials,
    failures,
    catalog_not_modified: false,
  };
}
