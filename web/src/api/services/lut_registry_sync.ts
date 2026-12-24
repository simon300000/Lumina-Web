// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/services/lut_registry_sync.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Cloud LUT registry catalog and install service.
 *
 * Differences from the server version:
 * - There are no environment variables, so every source is a static catalog and no request has a token.
 *   Upstream only creates catalog page snapshots, uses backup servers, and looks up recent or offline
 *   entries in those pages for a dynamic registry. These branches of `_fetch_lut_catalog`,
 *   `_resolve_catalog_entry_for_install` and `_download_limited_package` can never run here.
 *   The page functions themselves (`cachedCatalogSlice` and `cachedPreviews`) are kept.
 * - `LutRegistryProxyError` is not ported: a web page cannot see that the system's proxy failed.
 * - A browser refuses a redirect without saying so. It is reported as a failed connection.
 * - Paths are relative to the user's library, and have no symbolic links. The lock file is a Web Lock, which
 *   the browser releases when its tab closes, so it can never be stale. The LUT and the index are written in
 *   one transaction, which replaces the temporary and backup files.
 */
import { catalogThumbnailMetadata, filamentDisplay } from "../../core/filament_display";
import {
  type Dict,
  compareCodePoints,
  get,
  isDict,
  isPyInt,
  isoformatUtc,
  pyBool,
  pyCasefold,
  pyInt,
  pyJsonDumps,
  pyJsonLoads,
  pyStr,
  pyStrip,
  setDefault,
  setKey,
  strOr,
} from "../../core/single_stage/python_support";
import { HTTPError, HTTPStatusError } from "../../core/http_client";
import { downloadLimited, sha256Hex } from "../../core/download";
import { fetchStaticCatalog } from "../../core/public_catalog";
import { lutRegistryUrl } from "../../core/public_resources";
import { unquote, urljoin, urlparse } from "../../lib/python_url";
import { catalogSourceScope, snapshotIsRecent } from "../../core/registry_catalog_cache";
import { tryLock, withLock } from "../../engine/db";
import {
  BadZipFile,
  EOFError,
  FileExistsError,
  ImportError,
  JSONDecodeError,
  KeyError,
  NotADirectoryError,
  OSError,
  PyTypeError,
  RuntimeError,
  UnicodeDecodeError,
  ValueError,
  registerError,
  IsADirectoryError,
} from "../../engine/errors";
import { removeFile, writeFile } from "../../engine/storage";
import { changeUserFiles, getUserFile, listUserFiles } from "../../engine/user_files";
import { NpzFile, ZipReader, type ZipEntry, decodeUtf8, loadNpy, npLoad, pyRepr, toFloat } from "./lut_registry_libs";
import { type ArrayView, lutManagerPort, msgpackPort, nativeReferencePort } from "./lut_registry_ports";

export const MANIFEST_NAME = "lumina_lut_bundle.json";
export const ALLOWED_LUT_EXTENSIONS: ReadonlySet<string> = new Set([".json", ".npy", ".npz", ".msgpack"]);
export const DEFAULT_CHANNELS = ["official", "community"];
export const MAX_CATALOG_LIMIT = 200;
const MAX_LUT_PREVIEWS = 24;
const RECENT_LUT_LOOKUP_SECONDS = 5 * 60;
export const MAX_LUT_PACKAGE_BYTES = 256 * 1024 * 1024;
export const MAX_LUT_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_LUT_MANIFEST_BYTES = 2 * 1024 * 1024;
/** The timeout of `_make_http_client()`. Like `httpx`, it limits each wait, not the whole download. */
const READ_TIMEOUT_MS = 20_000;

/** `LUTManager.LUT_PRESET_DIR`, `custom_lut_dir()`, `cloud_lut_dir()` and `cloud_lut_sync_dir()` without settings. */
export const LUT_PRESET_DIR = "lut-preset";
export const CUSTOM_LUT_DIR = `${LUT_PRESET_DIR}/Custom`;
export const CLOUD_LUT_DIR = `${LUT_PRESET_DIR}/Cloud`;
export const CLOUD_LUT_SYNC_DIR = `${LUT_PRESET_DIR}/_sync/luts`;
const INDEX_PATH = `${CLOUD_LUT_SYNC_DIR}/index.json`;
const INSTALL_LOCK_PATH = `${CLOUD_LUT_SYNC_DIR}/install.lock`;

/** Base error for LUT registry sync failures. */
export class LutRegistryError extends RuntimeError {
  status_code = 500;
}
registerError("LutRegistryError", LutRegistryError);

/** Raised when registry sync is not configured. */
export class LutRegistryConfigError extends LutRegistryError {
  override status_code = 503;
}
registerError("LutRegistryConfigError", LutRegistryConfigError);

/** Raised when a remote registry request fails. */
export class LutRegistryRemoteError extends LutRegistryError {
  constructor(message: string, options: ErrorOptions & { status_code?: number } = {}) {
    super(message, options);
    this.status_code = options.status_code ?? 502;
  }
}
registerError("LutRegistryRemoteError", LutRegistryRemoteError);

/** Raised when a downloaded LUT package is invalid or unsafe. */
export class LutRegistryPackageError extends LutRegistryError {
  override status_code = 422;
}
registerError("LutRegistryPackageError", LutRegistryPackageError);

/** Resolved LUT registry configuration. */
export interface LutRegistryConfig {
  base_url: string | null;
  channels: string[];
  token: null;
}

/** Resolve registry sync configuration. An empty address disables sync. */
export async function getRegistryConfig(): Promise<LutRegistryConfig> {
  const baseUrl = await lutRegistryUrl();
  return { base_url: baseUrl.replace(/\/+$/, "") || null, channels: [...DEFAULT_CHANNELS], token: null };
}

const message = (error: unknown): string => (error as Error).message;

/** `left == right` for a JSON number. */
function equalsInt(value: unknown, expected: number): boolean {
  if (typeof value === "boolean") return Number(value) === expected;
  return value !== null && typeof value !== "string" && !Array.isArray(value) && Number(value as number) === expected;
}

// --- Paths -----------------------------------------------------------------------------------------

/** `PurePosixPath(path).parts` for a path that passed `isSafeZipPath`. */
const pathParts = (path: string): string[] => path.split("/").filter((part) => part !== "");

/** `PurePosixPath(path).name` */
const pathName = (path: string): string =>
  path.split("/").filter((part) => part !== "" && part !== ".").at(-1) ?? "";

/** `Path(path).suffix` */
function pathSuffix(path: string): string {
  const name = pathName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

/** `Path(path).stem` */
function pathStem(path: string): string {
  const name = pathName(path);
  const suffix = pathSuffix(path);
  return suffix ? name.slice(0, -suffix.length) : name;
}

const isLutSuffix = (path: string): boolean => ALLOWED_LUT_EXTENSIONS.has(pathSuffix(path).toLowerCase());

/** `LUTManager.logical_lut_path(path)` */
function relativeLutPresetPath(path: string): string | null {
  return path.startsWith(`${LUT_PRESET_DIR}/`) ? path.slice(LUT_PRESET_DIR.length + 1) : null;
}

async function readLibraryFile(path: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const file = await getUserFile(path);
  return file ? new Uint8Array(await file.blob.arrayBuffer()) : null;
}

const isDirectory = async (path: string): Promise<boolean> => (await listUserFiles(path)).length > 0;

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// --- Configuration and catalog queries -------------------------------------------------------------

export function requireBaseUrl(config: Pick<LutRegistryConfig, "base_url">): string {
  if (!config.base_url) throw new LutRegistryConfigError("LUT registry base URL is not configured");
  const parsed = urlparse(config.base_url);
  if (!["http", "https"].includes(parsed.scheme) || !parsed.netloc) {
    throw new LutRegistryConfigError("LUT registry base URL must be an HTTP(S) URL");
  }
  if (parsed.username || parsed.password) {
    throw new LutRegistryConfigError("LUT registry base URL must not contain userinfo credentials");
  }
  return config.base_url;
}

const boundedLimit = (limit: number): number => Math.max(1, Math.min(limit, MAX_CATALOG_LIMIT));
const boundedOffset = (offset: number): number => Math.max(0, offset);

const DISPLAY_NAME_KEYS = ["name", "display_name", "lut_name", "title"];

export function cleanDisplayText(value: unknown): string | null {
  return typeof value === "string" ? pyStrip(value) || null : null;
}

export function catalogItemDisplayName(item: Dict): string | null {
  const display: unknown = get(item, "display");
  for (const block of [display, item]) {
    if (!isDict(block)) continue;
    for (const key of DISPLAY_NAME_KEYS) {
      const text = cleanDisplayText(get(block, key));
      if (text) return text;
    }
  }
  const localPath = cleanDisplayText(get(item, "local_path"));
  if (localPath) return pathStem(localPath.replaceAll("\\", "/"));
  return cleanDisplayText(get(item, "lut_id"));
}

export function recordKeyFromItem(item: Dict): string | null {
  const lutId = pyStrip(strOr(get(item, "lut_id")));
  const revisionId = pyStrip(strOr(get(item, "revision_id")));
  return lutId && revisionId ? `${lutId}@${revisionId}` : null;
}

function normalizedLutLocalParts(localPath: unknown, stripCloudPrefix: boolean): string[] | null {
  if (typeof localPath !== "string" || !pyStrip(localPath)) return null;
  const normalized = pyStrip(localPath);
  if (!isSafeZipPath(normalized) || !isLutSuffix(normalized)) return null;
  let parts = pathParts(normalized);
  if (stripCloudPrefix && parts[0].toLowerCase() === "cloud") parts = parts.slice(1);
  return parts.length === 0 || parts[0] === "_sync" ? null : parts;
}

export function canonicalCloudLocalPath(localPath: unknown): string | null {
  return normalizedLutLocalParts(localPath, true)?.join("/") ?? null;
}

export function safeLutPathUnderRoot(localPath: unknown, cloud: boolean): string | null {
  let parts = normalizedLutLocalParts(localPath, cloud);
  if (!parts) return null;
  let root = LUT_PRESET_DIR;
  if (cloud) {
    root = CLOUD_LUT_DIR;
  } else if (parts[0].toLowerCase() === "custom") {
    root = CUSTOM_LUT_DIR;
    parts = parts.slice(1);
  } else if (parts[0].toLowerCase() === "cloud") {
    root = CLOUD_LUT_DIR;
    parts = parts.slice(1);
  }
  // `Path.resolve()` rejects a null character.
  return parts.length === 0 || parts.some((part) => part.includes("\0")) ? null : [root, ...parts].join("/");
}

async function existingLutPath(path: string | null): Promise<string | null> {
  return path !== null && isLutSuffix(path) && (await getUserFile(path)) ? path : null;
}

export async function safeIndexInstalledPath(record: Dict): Promise<string | null> {
  const rawPath: unknown = get(record, "installed_path");
  if (typeof rawPath !== "string" || !pyStrip(rawPath)) return null;
  // Absolute paths are outside the library.
  return rawPath.startsWith("/") ? null : existingLutPath(safeLutPathUnderRoot(rawPath, false));
}

async function readInstalledIndexSafe(): Promise<Dict> {
  try {
    return await readInstalledIndex();
  } catch (error) {
    if (error instanceof LutRegistryPackageError) return { luts: {} };
    throw error;
  }
}

/** Bind package names and aliases to the exact installed file seen by the local catalog. */
export async function installedLutDisplays(): Promise<Map<string, Dict>> {
  const displays = new Map<string, Dict>();
  for (const item of Object.values((await readInstalledIndexSafe()).luts as Dict) as unknown[]) {
    if (!isDict(item)) continue;
    const display = filamentDisplay(get(item, "display"));
    if (Object.keys(display).length === 0) continue;
    const path = await safeIndexInstalledPath(item);
    if (path !== null && (await localLutMatches(path, item))) displays.set(path, display);
  }
  return displays;
}

/** Resolve the local selection; legacy indexes use the last installation. */
function currentLutRecord(index: Dict, lutId: string): Dict | null {
  const luts = index.luts as Dict;
  const current: unknown = get(index, "current_revisions");
  const revision: unknown = isDict(current) ? get(current, lutId) : null;
  const selected: unknown = get(luts, `${lutId}@${pyStr(revision)}`);
  if (isDict(selected)) return selected;
  let latest: Dict | null = null;
  for (const row of Object.values(luts) as unknown[]) {
    if (!isDict(row) || get(row, "lut_id") !== lutId) continue;
    const installedAt = strOr(get(row, "installed_at"));
    if (latest === null || compareCodePoints(installedAt, strOr(get(latest, "installed_at"))) > 0) latest = row;
  }
  return latest;
}

function setCurrentLutRecord(index: Dict, record: Dict): void {
  if (!isDict(get(index, "current_revisions"))) index.current_revisions = {};
  setKey(index.current_revisions as Dict, pyStr(record.lut_id), pyStr(record.revision_id));
  index.updated_at = isoformatUtc();
}

export async function catalogItemLocalPresence(item: Dict, knownIndex?: Dict): Promise<Dict> {
  const index = knownIndex ?? (await readInstalledIndexSafe());
  const luts = index.luts as Dict;
  const current = currentLutRecord(index, strOr(get(item, "lut_id")));
  const recordKey = recordKeyFromItem(item);
  const record: unknown = recordKey ? get(luts, recordKey) : null;
  if (isDict(record)) {
    const installedPath = await safeIndexInstalledPath(record);
    if (installedPath !== null && (await localLutMatches(installedPath, item))) {
      const relativePath = relativeLutPresetPath(installedPath);
      return {
        local_state: current === null || get(current, "revision_id") === get(item, "revision_id")
          ? "installed"
          : "local_available",
        local_exists: true,
        local_match_path: relativePath,
        installed_path: relativePath,
        installed_at: get(record, "installed_at") as unknown,
      };
    }
    // An exact installation record lets us distinguish recovery from a first download. Never classify
    // an unrelated same-name file this way.
    return {
      local_state: installedPath !== null ? "local_modified" : "local_missing",
      local_exists: false,
      local_match_path: null,
    };
  }

  if (current !== null) {
    const currentPath = await safeIndexInstalledPath(current);
    if (currentPath !== null && (await localLutMatches(currentPath, item))) {
      return {
        local_state: "installed",
        local_exists: true,
        local_match_path: relativeLutPresetPath(currentPath),
        installed_path: relativeLutPresetPath(currentPath),
      };
    }
    return { local_state: "update_available", local_exists: false, local_match_path: null };
  }

  const localPath: unknown = get(item, "local_path");
  const path =
    (await existingLutPath(safeLutPathUnderRoot(localPath, false))) ??
    (await existingLutPath(safeLutPathUnderRoot(localPath, true)));
  if (path === null) return { local_state: "not_installed", local_exists: false, local_match_path: null };
  if (hexDigest(get(item, "content_hash")) && !(await localLutMatches(path, item))) {
    return { local_state: "not_installed", local_exists: false, local_match_path: relativeLutPresetPath(path) };
  }
  return { local_state: "local_available", local_exists: true, local_match_path: relativeLutPresetPath(path) };
}

/** Registries have published both raw-file and keyed content digests. */
async function localLutMatches(path: string, item: Dict): Promise<boolean> {
  const bytes = await readLibraryFile(path);
  if (bytes === null) return false;
  const fileHash = await sha256Hex(bytes);
  const logicalName = pathName(strOr(get(item, "local_path"), pathName(path)).replaceAll("\\", "/"));
  const keyedHash = await sha256Hex(new TextEncoder().encode(`${logicalName}:${fileHash}`));
  return [fileHash, keyedHash].includes(hexDigest(get(item, "content_hash")));
}

async function normalizeCatalogItem(item: Dict, index: Dict): Promise<Dict> {
  const normalized = catalogThumbnailMetadata(item);
  const display: unknown = get(normalized, "display");
  const displayRecord: Dict = isDict(display) ? { ...display } : {};
  const displayName = catalogItemDisplayName(normalized);
  if (displayName) {
    if (!cleanDisplayText(get(normalized, "name"))) normalized.name = displayName;
    if (!cleanDisplayText(get(displayRecord, "name"))) displayRecord.name = displayName;
  }
  normalized.display = displayRecord;
  return Object.assign(normalized, await catalogItemLocalPresence(normalized, index));
}

/** One saved page or preview batch, like the payloads of `CatalogSnapshot`. */
export interface SnapshotPayload {
  body: unknown;
  params?: unknown;
  fetched_at?: unknown;
}

/** The part of `CatalogSnapshot` and `CatalogPageSnapshot` that the page functions use. */
export interface RelatedSnapshots {
  relatedPayloads(options?: {
    maxAgeSeconds?: number | null;
  }): AsyncIterable<SnapshotPayload> | Iterable<SnapshotPayload>;
}

export async function normalizeCatalogResponse(
  payload: unknown,
  config: LutRegistryConfig,
  { offset, offlinePages = null }: { offset: number; offlinePages?: RelatedSnapshots | null },
): Promise<Dict> {
  let items: unknown[];
  let total: unknown = null;
  if (Array.isArray(payload)) {
    items = payload;
  } else if (isDict(payload)) {
    const rawItems: unknown = Object.hasOwn(payload, "items") ? payload.items : get(payload, "luts");
    items = Array.isArray(rawItems) ? rawItems : [];
    total = Object.hasOwn(payload, "total") ? payload.total : get(payload, "total_count");
  } else {
    throw new LutRegistryRemoteError("LUT catalog response must be a JSON object or list");
  }

  if (total === null) {
    let extent = items.length > 0 ? offset + items.length : 0;
    // Only an offline listing can draw on its cached sibling pages.
    for await (const snapshot of offlinePages?.relatedPayloads() ?? []) {
      const page = catalogPage(snapshot);
      if (page !== null && (page.rows.length > 0 || page.total !== null)) {
        extent = Math.max(extent, page.total ?? page.offset + page.rows.length);
      }
    }
    total = extent;
  }

  const index = await readInstalledIndexSafe();
  const normalizedItems: Dict[] = [];
  for (const item of items.slice(0, MAX_CATALOG_LIMIT)) {
    if (isDict(item)) normalizedItems.push(await normalizeCatalogItem(item, index));
  }
  return {
    configured: config.base_url !== null,
    channels: [...config.channels],
    items: normalizedItems,
    total,
  };
}

export function catalogParams(channels: readonly string[], limit: number, offset: number): [string, string][] {
  return [
    ...channels.map((channel): [string, string] => ["channel", channel]),
    ["limit", String(boundedLimit(limit))],
    ["offset", String(boundedOffset(offset))],
  ];
}

// --- Cached pages of a listing ---------------------------------------------------------------------

export function snapshotGroup(channels: readonly string[], { previews = false } = {}): string {
  return pyJsonDumps([[...new Set(channels)].sort(compareCodePoints), previews ? "previews" : "pages"]);
}

function catalogRows(body: unknown): unknown[] | null {
  const rows: unknown = !isDict(body) ? body : Object.hasOwn(body, "items") ? body.items : get(body, "luts");
  return Array.isArray(rows) ? rows : null;
}

interface CatalogPage {
  offset: number;
  rows: unknown[];
  total: number | null;
}

export function catalogPage(snapshot: SnapshotPayload): CatalogPage | null {
  const { body, params } = snapshot;
  const rows = catalogRows(body);
  const query = (name: string): number => {
    const pair = Array.isArray(params) ? (params as [string, string][]).find(([key]) => key === name) : undefined;
    if (!pair) throw new KeyError(name);
    return Number(pyInt(pair[1]));
  };
  let start: number;
  let limit: number;
  try {
    start = query("offset");
    limit = query("limit");
  } catch (error) {
    if (error instanceof KeyError || error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
  if (rows === null || start < 0 || limit < 1 || limit > MAX_CATALOG_LIMIT || rows.length > limit) return null;
  const end = start + rows.length;
  if (isDict(body)) {
    if (Object.hasOwn(body, "offset") && !equalsInt(body.offset, start)) return null;
    if (Object.hasOwn(body, "count") && !equalsInt(body.count, rows.length)) return null;
    const total: unknown = Object.hasOwn(body, "total") ? body.total : get(body, "total_count");
    if (total !== null) {
      if (!isPyInt(total) || total < 0 || (rows.length > 0 && end > total)) return null;
      return { offset: start, rows, total: Number(total) };
    }
  }
  // An empty page past the end does not reveal the catalog's exact size.
  return { offset: start, rows, total: rows.length < limit && (rows.length > 0 || start === 0) ? end : null };
}

export function catalogFullyCovered(spans: readonly [number, number][], totals: ReadonlySet<number>): boolean {
  if (totals.size !== 1) return false;
  const [total] = totals;
  let covered = 0;
  for (const [start, end] of [...spans].sort((left, right) => left[0] - right[0] || left[1] - right[1])) {
    if (start > covered) break;
    covered = Math.max(covered, end);
  }
  return covered === total;
}

/** Project a complete requested slice from pages of the same listing generation. */
export async function cachedCatalogSlice(
  pages: RelatedSnapshots,
  offset: number,
  limit: number,
): Promise<{ body: { items: unknown[]; total: number }; fetchedAt: string } | null> {
  const entries = new Map<number, unknown>();
  const totals = new Set<number>();
  let fetchedAt = "";
  for await (const snapshot of pages.relatedPayloads()) {
    const page = catalogPage(snapshot);
    if (page === null) continue;
    fetchedAt ||= snapshot.fetched_at === undefined ? "" : pyStr(snapshot.fetched_at);
    if (page.total !== null) totals.add(page.total);
    const end = Math.min(offset + limit, page.offset + page.rows.length);
    for (let index = Math.max(offset, page.offset); index < end; index++) {
      if (!entries.has(index)) entries.set(index, page.rows[index - page.offset]);
    }
  }
  if (totals.size !== 1) return null;
  const [total] = totals;
  const items: unknown[] = [];
  for (let index = offset; index < Math.min(offset + limit, total); index++) {
    if (!entries.has(index)) return null;
    items.push(entries.get(index));
  }
  return { body: { items, total }, fetchedAt };
}

/** Rows with a complete identity, by a string that stands for `(lut_id, revision_id, content_hash)`. */
function* requestedRows(
  rows: unknown,
  wanted: ReadonlySet<string>,
): Generator<[key: string, lutId: string, row: Dict]> {
  if (!Array.isArray(rows)) return;
  for (const row of rows as unknown[]) {
    if (!isDict(row)) continue;
    const identity = ["lut_id", "revision_id", "content_hash"].map((name) => get(row, name) as unknown);
    if (identity.every((value) => typeof value === "string" && value) && wanted.has(identity[0] as string)) {
      yield [JSON.stringify(identity), identity[0] as string, row];
    }
  }
}

function boardRow(row: Dict): Dict | null {
  const display: unknown = get(catalogThumbnailMetadata(row), "display");
  if (!isDict(display) || !Object.hasOwn(display, "lut_board_preview")) return null;
  return {
    lut_id: row.lut_id as unknown,
    revision_id: row.revision_id as unknown,
    content_hash: row.content_hash as unknown,
    display: { lut_board_preview: display.lut_board_preview as unknown },
  };
}

export function previewRows(body: unknown, wanted: ReadonlySet<string>): Dict[] {
  const rows = isDict(body) && Object.hasOwn(body, "previews") ? (body.previews as unknown) : catalogRows(body);
  const result = new Map<string, Dict>();
  for (const [key, , row] of requestedRows(rows, wanted)) {
    const board = boardRow(row);
    if (board === null) continue;
    result.set(key, board);
    if (result.size === MAX_LUT_PREVIEWS) break;
  }
  return [...result.values()];
}

/** Combine actual artwork only, using the latest listed identities for the requested IDs. */
export async function cachedPreviews(
  pages: RelatedSnapshots,
  batches: RelatedSnapshots,
  wanted: ReadonlySet<string>,
  { offline, liveRows = null }: { offline: boolean; liveRows?: Dict[] | null },
): Promise<Dict[] | null> {
  const age = offline ? null : RECENT_LUT_LOOKUP_SECONDS;
  const identities = new Map<string, Set<string>>();
  const identitiesOf = (lutId: string): Set<string> => {
    if (!identities.has(lutId)) identities.set(lutId, new Set());
    return identities.get(lutId)!;
  };
  let boards = new Map<string, Dict>();
  const boardIds = () => new Set([...boards.values()].map((row) => row.lut_id as string));
  const spans: [number, number][] = [];
  const totals = new Set<number>();
  for await (const snapshot of pages.relatedPayloads()) {
    const page = catalogPage(snapshot);
    if (page === null) continue;
    spans.push([page.offset, page.offset + page.rows.length]);
    if (page.total !== null) totals.add(page.total);
    const freshArt = age === null || snapshotIsRecent(snapshot as Dict, age);
    for (const [key, lutId, row] of requestedRows(page.rows, wanted)) {
      identitiesOf(lutId).add(key);
      const board = freshArt ? boardRow(row) : null;
      if (board !== null && boards.size < MAX_LUT_PREVIEWS) boards.set(key, board);
    }
  }
  if (catalogFullyCovered(spans, totals)) for (const lutId of wanted) identitiesOf(lutId);

  if (liveRows !== null) {
    // A live board can arrive before its listing. Retain its exact identity; readers will match it to
    // the catalog current at the time of lookup.
    const liveBoards = new Map<string, Dict>();
    const unlisted = new Set([...wanted].filter((lutId) => !identities.has(lutId)));
    for (const [key, lutId, row] of requestedRows(liveRows, wanted)) {
      liveBoards.set(key, row);
      if (unlisted.has(lutId)) identitiesOf(lutId).add(key);
    }
    for (const [key, row] of boards) if (!liveBoards.has(key)) liveBoards.set(key, row);
    boards = liveBoards;
  }

  const complete = (): boolean => {
    const ids = boardIds();
    return (
      [...wanted].every((lutId) => ids.has(lutId)) &&
      [...identities.values()].every((expected) => [...expected].every((key) => boards.has(key)))
    );
  };

  if (!complete()) {
    for await (const snapshot of batches.relatedPayloads({ maxAgeSeconds: age })) {
      for (const [key, lutId, row] of requestedRows(previewRows(snapshot.body, wanted), wanted)) {
        const expected = identities.get(lutId);
        if (boards.size < MAX_LUT_PREVIEWS && (!expected || expected.has(key)) && !boards.has(key)) {
          boards.set(key, row);
        }
      }
      if (complete() || boards.size === MAX_LUT_PREVIEWS) break;
    }
  }
  return complete() || (offline && boards.size > 0) ? [...boards.values()].slice(0, MAX_LUT_PREVIEWS) : null;
}

// --- Remote catalog --------------------------------------------------------------------------------

export interface CatalogRequest {
  channels?: readonly string[] | null;
  limit?: number;
  offset?: number;
  previewIds?: readonly string[] | null;
  refresh?: boolean;
}

/** Fetch a bounded LUT catalog payload from the configured source. */
export async function fetchRemoteCatalog(request: CatalogRequest = {}): Promise<Dict> {
  const config = await getRegistryConfig();
  return fetchLutCatalog(config, request.channels?.length ? request.channels : config.channels, request);
}

async function fetchLutCatalog(
  config: LutRegistryConfig,
  channels: readonly string[],
  { limit = MAX_CATALOG_LIMIT, offset = 0, previewIds = null, refresh = false }: CatalogRequest,
): Promise<Dict> {
  const baseUrl = requireBaseUrl(config);
  const params = catalogParams(channels, limit, offset);
  if (previewIds !== null) {
    if (
      previewIds.length < 1 || previewIds.length > MAX_LUT_PREVIEWS ||
      previewIds.some((id) => typeof id !== "string" || id === "" || [...id].length > 128)
    ) {
      throw new LutRegistryConfigError("A LUT preview page requires between 1 and 24 valid LUT IDs");
    }
    for (const id of [...new Set(previewIds)].sort(compareCodePoints)) params.push(["preview_id", id]);
  }

  let response: Awaited<ReturnType<typeof fetchStaticCatalog>>;
  try {
    response = await fetchStaticCatalog({ primary: baseUrl, family: "LUT", channels, params, refresh });
  } catch (error) {
    if (error instanceof HTTPError) {
      if (error instanceof HTTPStatusError && [401, 403].includes(error.response.status_code)) {
        throw new LutRegistryRemoteError(
          `LUT catalog request failed with status ${error.response.status_code}`,
          { cause: error, status_code: error.response.status_code },
        );
      }
      throw new LutRegistryRemoteError(`Failed to fetch LUT catalog: ${message(error)}`, { cause: error });
    }
    if (error instanceof ValueError) {
      throw new LutRegistryRemoteError("LUT catalog response is invalid", { cause: error });
    }
    throw error;
  }

  const scope = await catalogSourceScope(baseUrl, channels, config.token);
  if (previewIds !== null) {
    return { source_scope: scope, previews: previewRows(response.body, new Set(previewIds)) };
  }
  return {
    ...(await normalizeCatalogResponse(response.body, config, { offset: boundedOffset(offset) })),
    source_scope: scope,
    cached: response.headers.cached,
    fetched_at: response.headers.fetchedAt,
  };
}

// --- Checks of a package and its LUT ---------------------------------------------------------------

export function hexDigest(value: unknown): string {
  const digest = pyStrip(strOr(value)).toLowerCase();
  return digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
}

const isSha256 = (value: string): boolean => /^[0-9a-f]{64}$/.test(value);

export function requiredContentHash(value: unknown, label: string): string {
  const contentHash = hexDigest(value);
  if (!contentHash) throw new LutRegistryPackageError(`${label} content_hash is required`);
  if (!isSha256(contentHash)) {
    throw new LutRegistryPackageError(`${label} content_hash must be a 64-character hex sha256`);
  }
  return contentHash;
}

function integer(value: unknown, label: string): bigint {
  try {
    return pyInt(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) {
      throw new LutRegistryPackageError(`${label} must be an integer`, { cause: error });
    }
    throw error;
  }
}

export function validateExpectedBytes(data: Uint8Array, expected: unknown, label: string): void {
  if (expected === null) return;
  const expectedInt = integer(expected, `${label} bytes`);
  if (BigInt(data.length) !== expectedInt) {
    throw new LutRegistryPackageError(`${label} bytes mismatch: expected ${expectedInt}, got ${data.length}`);
  }
}

function validateSizeLimit(value: number | bigint, limit: number, label: string): void {
  if (value > limit) throw new LutRegistryPackageError(`${label} exceeds maximum size: ${value} > ${limit}`);
}

function requiredSize(rawValue: unknown, name: string, label: string, limit: number): number {
  if (rawValue === null) throw new LutRegistryPackageError(`${name} is required`);
  const value = integer(rawValue, name);
  if (value < 0n) throw new LutRegistryPackageError(`${name} must be non-negative`);
  validateSizeLimit(value, limit, label);
  return Number(value);
}

export function requiredPackageBytes(entry: Dict): number {
  return requiredSize(get(entry, "package_bytes"), "package_bytes", "LUT package", MAX_LUT_PACKAGE_BYTES);
}

function requiredSha256(rawValue: unknown, name: string): string {
  const value = hexDigest(rawValue);
  if (!value) throw new LutRegistryPackageError(`${name} is required`);
  if (!isSha256(value)) throw new LutRegistryPackageError(`${name} must be a 64-character hex digest`);
  return value;
}

export const requiredPackageSha256 = (entry: Dict): string =>
  requiredSha256(get(entry, "package_sha256"), "package_sha256");

export const requiredLutFileSha256 = (fileEntry: Dict): string =>
  requiredSha256(get(fileEntry, "sha256"), "LUT file sha256");

export function requiredLutFileBytes(fileEntry: Dict): number {
  const rawValue: unknown = get(fileEntry, "bytes") ?? get(fileEntry, "size");
  return requiredSize(rawValue, "LUT file bytes", "LUT file", MAX_LUT_FILE_BYTES);
}

export async function validateExpectedSha256(
  data: Uint8Array<ArrayBuffer>,
  expected: unknown,
  label: string,
): Promise<void> {
  const expectedHash = hexDigest(expected);
  if (!expectedHash) return;
  const actualHash = await sha256Hex(data);
  if (actualHash !== expectedHash) {
    throw new LutRegistryPackageError(`${label} sha256 mismatch: expected ${expectedHash}, got ${actualHash}`);
  }
}

export function isSafeZipPath(name: string): boolean {
  if (name.includes("\\") || name.includes("//") || name.startsWith("/")) return false;
  const body = name.endsWith("/") ? name.slice(0, -1) : name;
  return body.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.includes(":"));
}

export function isSpecialZipEntry(info: Pick<ZipEntry, "externalAttr">): boolean {
  return [0o120000, 0o020000, 0o060000, 0o010000].includes((info.externalAttr >>> 16) & 0o170000);
}

function normalizedZipEntryName(info: ZipEntry): string {
  const name = info.name.replaceAll("\\", "/");
  return info.isDir ? `${name.replace(/\/+$/, "")}/` : name;
}

export function requiredParentDirs(path: string): Set<string> {
  const parts = pathParts(path).slice(0, -1);
  return new Set(parts.map((_, index) => `${parts.slice(0, index + 1).join("/")}/`));
}

export function manifestLutFile(manifest: Dict): Dict {
  const files: unknown = get(manifest, "files");
  if (!Array.isArray(files)) throw new LutRegistryPackageError("LUT package manifest files must be a list");
  const lutFiles = files.filter((item): item is Dict => isDict(item) && get(item, "role") === "lut_file");
  if (lutFiles.length !== 1) {
    throw new LutRegistryPackageError("LUT package manifest must contain exactly one lut_file");
  }
  return lutFiles[0];
}

export function fileEntryPath(fileEntry: Dict): string {
  const rawPath = ["path", "name", "filename"].map((key) => get(fileEntry, key) as unknown).find(pyBool);
  if (typeof rawPath !== "string" || !pyStrip(rawPath)) {
    throw new LutRegistryPackageError("LUT package lut_file path is required");
  }
  const normalized = pyStrip(rawPath);
  if (!isSafeZipPath(normalized)) throw new LutRegistryPackageError("LUT package contains unsafe lut_file path");
  if (!isLutSuffix(normalized)) {
    throw new LutRegistryPackageError("LUT package lut_file extension is not supported");
  }
  return normalized;
}

function zipInfoByName(zip: ZipReader, name: string): ZipEntry {
  const info = zip.get(name);
  if (!info) throw new LutRegistryPackageError(`LUT package entry is missing: ${name}`);
  return info;
}

function numericTriplet(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  let values: number[];
  try {
    values = value.map(toFloat);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
  return values.every(Number.isFinite) ? values : null;
}

export const isNumericTriplet = (value: unknown): boolean => numericTriplet(value) !== null;

export const isRgbTriplet = (value: unknown): boolean =>
  numericTriplet(value)?.every((component) => component >= 0 && component <= 255) ?? false;

const jsonEntryHasRealColor = (entry: unknown): boolean =>
  isDict(entry) && (isRgbTriplet(get(entry, "rgb")) || isNumericTriplet(get(entry, "lab")));

/** Check RGB data and return its row count. */
function requireRgbRows({ shape, data }: ArrayView, label: string): number {
  let values: ArrayLike<number>;
  try {
    // NumPy also converts integers and text to float64.
    values = ArrayBuffer.isView(data) && !(data instanceof BigInt64Array) && !(data instanceof BigUint64Array)
      ? (data as ArrayLike<number>)
      : Array.from(data, toFloat);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) {
      throw new LutRegistryPackageError(`${label} RGB values must be numeric`, { cause: error });
    }
    throw error;
  }
  if (values.length === 0) throw new LutRegistryPackageError(`${label} contains no RGB rows`);
  if (!(shape.length === 2 && shape[1] === 3)) {
    if (shape.length !== 1 && shape.length !== 3) {
      throw new LutRegistryPackageError(`${label} RGB data must be shaped as N x 3`);
    }
    if (values.length % 3 !== 0) {
      throw new LutRegistryPackageError(`${label} RGB data is not divisible into RGB triplets`);
    }
  }
  let outOfRange = false;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!Number.isFinite(value)) {
      throw new LutRegistryPackageError(`${label} RGB data contains non-finite values`);
    }
    if (value < 0 || value > 255) outOfRange = true;
  }
  if (outOfRange) throw new LutRegistryPackageError(`${label} RGB values must be between 0 and 255`);
  return values.length / 3;
}

/** `except (OSError, ValueError, TypeError, EOFError)` around `numpy.load`. */
function parseArray<T>(format: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof EOFError
    ) {
      throw new LutRegistryPackageError(`unable to parse ${format} data: ${message(error)}`, { cause: error });
    }
    throw error;
  }
}

/** `npz[name]`: an array, or the bytes of a member that is not a `.npy` file, which NumPy reads as a scalar. */
function npzMember(payload: NpzFile, name: string): ArrayView {
  const data = payload.zip.read(payload.zip.get(name) ? name : `${name}.npy`);
  const isNpy = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59].every((byte, index) => data[index] === byte);
  return isNpy ? loadNpy(data) : { shape: [], data: [data] };
}

/**
 * Check the contents of a LUT file. `path` does not exist in the library; upstream passes a temporary
 * file. The LUT loaders read a model package from that file and look for companion files next to it, so JSON and
 * msgpack data are written to an engine temporary file for the check and the file is removed afterwards.
 */
export async function validateLutPayload(data: Uint8Array<ArrayBuffer>, path: string): Promise<void> {
  const extension = pathSuffix(path).toLowerCase();
  if (extension !== ".json" && extension !== ".msgpack") return validateLutPayloadAt(data, path, path);
  const temporary = await writeFile(data, extension);
  try {
    await validateLutPayloadAt(data, path, temporary);
  } finally {
    await removeFile(temporary);
  }
}

async function validateLutPayloadAt(data: Uint8Array<ArrayBuffer>, path: string, filePath: string): Promise<void> {
  const extension = pathSuffix(path).toLowerCase();
  const displayName = pathStem(path);
  if (extension === ".npy") {
    const loaded = parseArray("NPY", () => npLoad(data));
    // NumPy treats a ZIP file as the list of its member names.
    const rgb: ArrayView = loaded instanceof NpzFile ? { shape: [loaded.files.length], data: loaded.files } : loaded;
    requireRgbRows(rgb, "NPY LUT");
  } else if (extension === ".npz") {
    parseArray("NPZ", () => {
      const payload = npLoad(data);
      if (!(payload instanceof NpzFile)) {
        throw new PyTypeError("'numpy.ndarray' object does not support the context manager protocol");
      }
      if (!payload.files.includes("rgb")) throw new LutRegistryPackageError("NPZ LUT is missing rgb data");
      const rgbRows = requireRgbRows(npzMember(payload, "rgb"), "NPZ LUT");
      if (payload.files.includes("stacks")) {
        const { shape } = npzMember(payload, "stacks");
        if (shape.length < 2) throw new LutRegistryPackageError("NPZ stacks must be a 2D array");
        if (shape[0] !== rgbRows) throw new LutRegistryPackageError("NPZ stacks row count does not match rgb");
      }
    });
  } else if (extension === ".json") {
    let payload: unknown;
    try {
      // Python reads text with universal newlines, which changes the positions in error messages.
      payload = pyJsonLoads(decodeUtf8(data).replace(/\r\n?/g, "\n"));
    } catch (error) {
      if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError) {
        throw new LutRegistryPackageError(`unable to parse JSON data: ${message(error)}`, { cause: error });
      }
      throw error;
    }
    await validateKeyedLutPayload(payload, displayName, filePath, "JSON LUT");
  } else if (extension === ".msgpack") {
    let payload: unknown;
    try {
      payload = msgpackPort().unpackb(data);
    } catch (error) {
      if (
        error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
        msgpackPort().isUnpackException(error)
      ) {
        throw new LutRegistryPackageError(`unable to parse msgpack data: ${message(error)}`, { cause: error });
      }
      throw error;
    }
    if (lutManagerPort().isModelPackagePayload(payload)) {
      try {
        nativeReferencePort().buildModelPackageRuntimePayload(filePath, payload);
      } catch (error) {
        if (
          error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
          error instanceof KeyError
        ) {
          throw new LutRegistryPackageError(
            `model package contains no usable runtime modes: ${message(error)}`,
            { cause: error },
          );
        }
        throw error;
      }
      return;
    }
    await validateKeyedLutPayload(payload, displayName, filePath, "msgpack LUT");
  } else {
    throw new LutRegistryPackageError(`unsupported LUT extension: ${extension}`);
  }
}

async function validateKeyedLutPayload(
  payload: unknown,
  displayName: string,
  path: string,
  label: string,
): Promise<void> {
  if (!Array.isArray(payload) && !isDict(payload)) {
    throw new LutRegistryPackageError(`${label} root must be an object or list`);
  }
  if (Array.isArray(payload) && !payload.some(jsonEntryHasRealColor)) {
    throw new LutRegistryPackageError(`${label} contains no valid rgb or lab entries`);
  }
  let rgb: ArrayView;
  try {
    ({ rgb } = Array.isArray(payload)
      ? await lutManagerPort().loadKeyedJsonFlatList(payload, displayName, path)
      : await lutManagerPort().loadKeyedPayload(payload, displayName, path, { skipMalformedRecipes: true }));
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof KeyError || error instanceof RuntimeError || error instanceof ImportError
    ) {
      throw new LutRegistryPackageError(`invalid ${label} payload: ${message(error)}`, { cause: error });
    }
    throw error;
  }
  requireRgbRows(rgb, label);
}

function openLutPackage(
  packageData: Uint8Array,
  localPath: string | null,
): { manifest: Dict; fileEntry: Dict; lutPath: string; lutBytes: Uint8Array<ArrayBuffer>; expectedLutBytes: number } {
  const zip = new ZipReader(packageData);
  for (const info of zip.entries) {
    if (isSpecialZipEntry(info)) throw new LutRegistryPackageError("LUT package contains special entry");
    if (!isSafeZipPath(info.name)) throw new LutRegistryPackageError("LUT package contains unsafe path");
  }
  const actualNames = new Set(zip.entries.map(normalizedZipEntryName));
  if (zip.entries.length !== actualNames.size) {
    throw new LutRegistryPackageError("LUT package contains duplicate entry");
  }

  validateSizeLimit(zipInfoByName(zip, MANIFEST_NAME).size, MAX_LUT_MANIFEST_BYTES, "LUT package manifest");
  let manifest: unknown;
  try {
    manifest = pyJsonLoads(decodeUtf8(zip.read(MANIFEST_NAME)));
  } catch (error) {
    if (error instanceof UnicodeDecodeError || error instanceof JSONDecodeError) {
      throw new LutRegistryPackageError("LUT package manifest is not valid JSON", { cause: error });
    }
    throw error;
  }
  if (!isDict(manifest)) throw new LutRegistryPackageError("LUT package manifest must be a JSON object");

  const fileEntry = manifestLutFile(manifest);
  const lutPath = fileEntryPath(fileEntry);
  if (localPath !== null && pathSuffix(lutPath).toLowerCase() !== pathSuffix(localPath).toLowerCase()) {
    throw new LutRegistryPackageError("LUT package file extension does not match its installation path");
  }
  const allowedNames = new Set([MANIFEST_NAME, lutPath, ...requiredParentDirs(lutPath)]);
  const extra = [...actualNames].filter((name) => !allowedNames.has(name)).sort(compareCodePoints);
  if (extra.length > 0 || !actualNames.has(lutPath)) {
    throw new LutRegistryPackageError(`LUT package contains unexpected payload entries: ${pyRepr(extra)}`);
  }
  const lutInfo = zipInfoByName(zip, lutPath);
  const expectedLutBytes = requiredLutFileBytes(fileEntry);
  validateSizeLimit(lutInfo.size, MAX_LUT_FILE_BYTES, "LUT file");
  if (lutInfo.size !== expectedLutBytes) {
    throw new LutRegistryPackageError(
      `LUT file bytes mismatch: expected ${expectedLutBytes}, got ${lutInfo.size}`,
    );
  }
  const lutBytes = zip.read(lutPath) as Uint8Array<ArrayBuffer>;
  return { manifest, fileEntry, lutPath, lutBytes, expectedLutBytes };
}

export async function readLutFromPackage(
  packageData: Uint8Array,
  entryContentHash: string,
  localPath: string | null = null,
): Promise<Uint8Array<ArrayBuffer>> {
  let opened: ReturnType<typeof openLutPackage>;
  try {
    opened = openLutPackage(packageData, localPath);
  } catch (error) {
    if (error instanceof BadZipFile) {
      throw new LutRegistryPackageError("LUT package is not a valid ZIP archive", { cause: error });
    }
    throw error;
  }
  const { manifest, fileEntry, lutPath, lutBytes, expectedLutBytes } = opened;

  const lutFileSha256 = requiredLutFileSha256(fileEntry);
  await validateExpectedSha256(lutBytes, lutFileSha256, "LUT file");
  validateExpectedBytes(lutBytes, expectedLutBytes, "LUT file");
  await validateLutPayload(lutBytes, `tmp/lut${pathSuffix(lutPath).toLowerCase()}`);

  let manifestContentHash: string | null = null;
  if (get(manifest, "content_hash") !== null) {
    manifestContentHash = requiredContentHash(get(manifest, "content_hash"), "manifest");
    if (manifestContentHash !== entryContentHash) {
      throw new LutRegistryPackageError("LUT package content_hash mismatch");
    }
  }
  if (get(fileEntry, "content_hash") !== null) {
    const fileContentHash = requiredContentHash(get(fileEntry, "content_hash"), "manifest lut_file");
    if (fileContentHash !== lutFileSha256) {
      throw new LutRegistryPackageError("LUT file content_hash mismatch");
    }
    if (manifestContentHash === null && fileContentHash !== entryContentHash) {
      throw new LutRegistryPackageError("LUT file content_hash mismatch");
    }
  } else if (manifestContentHash === null) {
    throw new LutRegistryPackageError("LUT package content_hash is required");
  }
  return lutBytes;
}

export function resolveSameOriginPackageUrl(rawUrl: unknown, baseUrl: string): string {
  if (typeof rawUrl !== "string" || !pyStrip(rawUrl)) {
    throw new LutRegistryPackageError("package_url is required");
  }
  const base = urlparse(baseUrl);
  const parsed = urlparse(urljoin(`${baseUrl}/`, pyStrip(rawUrl)));
  if (!["http", "https"].includes(parsed.scheme)) throw new LutRegistryPackageError("package_url must be HTTP(S)");
  if (parsed.query || parsed.fragment) {
    throw new LutRegistryPackageError("package_url must not contain query or fragment");
  }
  if (parsed.username || parsed.password) {
    throw new LutRegistryPackageError("package_url must not contain userinfo credentials");
  }
  if (parsed.scheme !== base.scheme || parsed.netloc !== base.netloc) {
    throw new LutRegistryPackageError("package_url origin does not match registry");
  }
  const packagePath = validatedUrlPath(parsed.path, "package_url");
  const basePath = validatedUrlPath(base.path || "/", "registry base URL", true).replace(/\/+$/, "");
  if (!packagePath.startsWith(`${basePath}/luts/packages/`)) {
    throw new LutRegistryPackageError("package_url must stay under registry luts/packages path");
  }
  return `${parsed.scheme}://${parsed.netloc}${packagePath}`;
}

function validatedUrlPath(path: string, label: string, allowRoot = false): string {
  if (allowRoot && (path === "" || path === "/")) return "/";
  if (!path.startsWith("/") || path.includes("\\") || path.includes("//")) {
    throw new LutRegistryPackageError(`${label} path is unsafe`);
  }
  const rawSegments = path.slice(1).split("/");
  if (rawSegments.includes("")) throw new LutRegistryPackageError(`${label} path is unsafe`);
  const decodedSegments = rawSegments.map((segment) => {
    const decoded = unquote(segment);
    if (decoded === "." || decoded === ".." || /[:/\\]/.test(decoded)) {
      throw new LutRegistryPackageError(`${label} path contains unsafe segment`);
    }
    return decoded;
  });
  return `/${decodedSegments.join("/")}`;
}

export function safeCloudTarget(localPath: unknown): string {
  if (typeof localPath !== "string" || !pyStrip(localPath)) {
    throw new LutRegistryPackageError("local_path is required");
  }
  const normalized = pyStrip(localPath);
  if (!isSafeZipPath(normalized)) throw new LutRegistryPackageError("local_path is unsafe");
  if (!isLutSuffix(normalized)) throw new LutRegistryPackageError("local_path extension is not supported");
  const parts = normalizedLutLocalParts(localPath, true);
  if (!parts) throw new LutRegistryPackageError("local_path is unsafe");
  return [CLOUD_LUT_DIR, ...parts].join("/");
}

// --- Installed LUTs --------------------------------------------------------------------------------

/** Installations in this tab wait for each other, like the threads of one server process. */
let lastInstall: Promise<unknown> = Promise.resolve();

/**
 * Like two server processes, two tabs never install at the same time: the second one fails at once.
 * Other changes to the LUT library only need the `luts` lock, and wait.
 */
function withInstallLock<T>(fn: () => Promise<T>): Promise<T> {
  const install = lastInstall.then(async () => {
    const result = await tryLock("lut-registry-install", async () => ({ value: await withLock("luts", fn) }));
    if (result === null) {
      throw new LutRegistryPackageError("LUT registry install is already running", {
        cause: new FileExistsError(17, "File exists", INSTALL_LOCK_PATH),
      });
    }
    return result.value;
  });
  lastInstall = install.catch(() => undefined);
  return install;
}

/** Read the cloud LUT sync index, returning an empty index when absent. */
export async function readInstalledIndex(): Promise<Dict> {
  const bytes = await readLibraryFile(INDEX_PATH);
  if (bytes === null) return { version: 1, luts: {} };
  const text = decodeUtf8(bytes);
  let payload: unknown;
  try {
    payload = pyJsonLoads(text);
  } catch (error) {
    if (error instanceof JSONDecodeError) {
      throw new LutRegistryPackageError("LUT sync index is not readable JSON", { cause: error });
    }
    throw error;
  }
  if (!isDict(payload)) throw new LutRegistryPackageError("LUT sync index must be a JSON object");
  if (!isDict(get(payload, "luts"))) payload.luts = {};
  setDefault(payload, "version", 1);
  return payload;
}

/** `json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True)` */
function dumpSortedJson(value: unknown, indent = "\n"): string {
  const inner = `${indent}  `;
  if (Array.isArray(value) && value.length > 0) {
    return `[${value.map((item) => inner + dumpSortedJson(item, inner)).join(",")}${indent}]`;
  }
  if (isDict(value) && Object.keys(value).length > 0) {
    const items = Object.keys(value).sort(compareCodePoints).map((key) =>
      `${inner}${pyJsonDumps(key, { ensureAscii: false })}: ${dumpSortedJson(value[key], inner)}`);
    return `{${items.join(",")}${indent}}`;
  }
  return pyJsonDumps(value, { ensureAscii: false });
}

async function writeInstalledIndex(payload: Dict): Promise<void> {
  const text = dumpSortedJson(payload);
  try {
    await changeUserFiles((files) => files.write(INDEX_PATH, text));
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    throw new LutRegistryPackageError(`LUT sync index write failed: ${message(error)}`, { cause: error });
  }
}

export function recordKey(entry: Dict): string {
  const key = recordKeyFromItem(entry);
  if (key === null) throw new LutRegistryPackageError("lut_id and revision_id are required");
  return key;
}

async function downloadLimitedPackage(packageUrl: string, expectedBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  let data: Uint8Array<ArrayBuffer>;
  try {
    data = await downloadLimited(packageUrl, {
      maxBytes: MAX_LUT_PACKAGE_BYTES,
      timeoutMs: READ_TIMEOUT_MS,
      onResponse: (headers) => {
        const contentLength = headers.get("content-length");
        if (contentLength === null) return;
        let length: bigint;
        try {
          length = pyInt(contentLength);
        } catch (error) {
          if (!(error instanceof ValueError)) throw error;
          throw new LutRegistryPackageError("LUT package Content-Length is invalid", { cause: error });
        }
        validateSizeLimit(length, MAX_LUT_PACKAGE_BYTES, "LUT package");
        if (length !== BigInt(expectedBytes)) {
          throw new LutRegistryPackageError("LUT package Content-Length does not match package_bytes");
        }
      },
      // `expectedBytes` is never above `MAX_LUT_PACKAGE_BYTES`.
      onProgress: (total) => {
        if (total > expectedBytes) throw new LutRegistryPackageError("LUT package bytes exceed package_bytes");
      },
    });
  } catch (error) {
    if (error instanceof HTTPStatusError) {
      throw new LutRegistryRemoteError(
        `LUT package download failed with status ${error.response.status_code}`,
        { cause: error },
      );
    }
    if (error instanceof HTTPError) {
      throw new LutRegistryRemoteError(`Failed to download LUT package: ${message(error)}`, { cause: error });
    }
    throw error;
  }
  validateExpectedBytes(data, expectedBytes, "LUT package");
  return data;
}

async function catalogEntryForInstall(
  lutId: string,
  revisionId: string,
  config: LutRegistryConfig,
  channels: readonly string[],
): Promise<Dict> {
  let offset = 0;
  for (;;) {
    const catalog = await fetchLutCatalog(config, channels, { limit: MAX_CATALOG_LIMIT, offset });
    const items = catalog.items as Dict[];
    for (const item of items) {
      if (
        pyStrip(strOr(get(item, "lut_id"))) === lutId &&
        pyStrip(strOr(get(item, "revision_id"))) === revisionId
      ) {
        return { ...item };
      }
    }
    // `fetchStaticCatalog` always returns an integer total.
    if (items.length === 0 || offset + items.length >= Number(catalog.total)) break;
    offset += items.length;
  }
  throw new LutRegistryPackageError("LUT registry catalog entry was not found");
}

/** Download, validate, and install a cloud LUT package under Cloud/. */
async function installVerifiedCatalogEntry(entry: Dict, config: LutRegistryConfig): Promise<Dict> {
  const packageUrl = resolveSameOriginPackageUrl(get(entry, "package_url"), requireBaseUrl(config));
  safeCloudTarget(get(entry, "local_path"));
  requiredPackageSha256(entry);
  const packageBytes = requiredPackageBytes(entry);
  requiredContentHash(get(entry, "content_hash"), "catalog entry");
  const packageData = await downloadLimitedPackage(packageUrl, packageBytes);
  return installLutArchiveBytes(entry, packageData, packageUrl);
}

/**
 * Install the same verified package from a download or offline collection.
 *
 * Conflicting contents receive a revision path; previous project references and locally edited files keep
 * their original bytes and locations.
 */
export async function installLutArchiveBytes(
  entry: Dict,
  packageData: Uint8Array<ArrayBuffer>,
  sourceUrl: string,
): Promise<Dict> {
  const packageSha256 = requiredPackageSha256(entry);
  const packageBytes = requiredPackageBytes(entry);
  const contentHash = requiredContentHash(get(entry, "content_hash"), "catalog entry");
  const canonicalLocalPath = canonicalCloudLocalPath(get(entry, "local_path"));
  if (canonicalLocalPath === null) throw new LutRegistryPackageError("local_path is unsafe");
  const firstTarget = safeCloudTarget(canonicalLocalPath);
  validateExpectedBytes(packageData, packageBytes, "LUT package");
  await validateExpectedSha256(packageData, packageSha256, "LUT package");
  const lutBytes = await readLutFromPackage(packageData, contentHash, canonicalLocalPath);
  const lutSha256 = await sha256Hex(lutBytes);

  const record: Dict = {
    lut_id: pyStr(get(entry, "lut_id")),
    revision_id: pyStr(get(entry, "revision_id")),
    content_hash: contentHash,
    local_path: canonicalLocalPath,
    installed_path: relativeLutPresetPath(firstTarget),
    package_sha256: packageSha256,
    package_bytes: packageBytes,
    source_url: sourceUrl,
    installed_at: isoformatUtc(),
    channel: get(entry, "channel") as unknown,
    visibility: get(entry, "visibility") as unknown,
    display: get(entry, "display") as unknown,
    compatibility: get(entry, "compatibility") as unknown,
  };

  return withInstallLock(async () => {
    const index = await readInstalledIndex();
    const key = recordKey(entry);
    const previous = (get(index.luts as Dict, key) ?? {}) as Dict;
    const previousPath = await safeIndexInstalledPath(previous);
    if (previousPath !== null && (await hasContent(previousPath, lutBytes))) {
      setCurrentLutRecord(index, previous);
      await writeInstalledIndex(index);
      return previous;
    }
    let target = firstTarget;
    if ((await hasContent(target, lutBytes)) === false) {
      target = safeCloudTarget(`_revisions/${lutSha256}/${pathName(canonicalLocalPath)}`);
      if ((await hasContent(target, lutBytes)) === false) {
        // Preserve a locally edited revision even when its original content-addressed location is occupied.
        const suffix = pathSuffix(target);
        const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
        target = `${target.slice(0, target.length - suffix.length)}-restored-${id}${suffix}`;
      }
      record.installed_path = relativeLutPresetPath(target);
    }
    setKey(index.luts as Dict, key, record);
    setCurrentLutRecord(index, record);
    const indexText = dumpSortedJson(index);
    try {
      await checkParentDirectories(target);
      await changeUserFiles(async (files) => {
        await files.write(target, lutBytes);
        await files.write(INDEX_PATH, indexText);
      });
    } catch (error) {
      if (!(error instanceof OSError)) throw error;
      throw new LutRegistryPackageError(`LUT install failed: ${message(error)}`, { cause: error });
    }
    lutManagerPort().invalidatePresetCache();
    return record;
  });
}

/** `path.read_bytes() == expected`, or null when the path does not exist. */
async function hasContent(path: string, expected: Uint8Array): Promise<boolean | null> {
  const bytes = await readLibraryFile(path);
  if (bytes !== null) return bytesEqual(bytes, expected);
  if (await isDirectory(path)) throw new IsADirectoryError(21, "Is a directory", path);
  return null;
}

/** `path.parent.mkdir(parents=True, exist_ok=True)`, which fails when a parent is a file. */
async function checkParentDirectories(path: string): Promise<void> {
  const parts = path.split("/").slice(0, -1);
  for (let length = parts.length; length > 0; length--) {
    if (!(await getUserFile(parts.slice(0, length).join("/")))) continue;
    if (length === parts.length) throw new FileExistsError(17, "File exists", parts.join("/"));
    throw new NotADirectoryError(20, "Not a directory", parts.join("/"));
  }
}

/** Select a verified local revision without downloading or replacing files. */
export function restoreLutRevision(lutId: string, revisionId: string): Promise<Dict> {
  return withInstallLock(async () => {
    const index = await readInstalledIndex();
    const record: unknown = get(index.luts as Dict, `${lutId}@${revisionId}`);
    if (!isDict(record)) throw new LutRegistryPackageError("This LUT revision is not in local history");
    const path = await safeIndexInstalledPath(record);
    if (path === null || !(await localLutMatches(path, record))) {
      throw new LutRegistryPackageError("This LUT revision is missing or was modified; download it again");
    }
    setCurrentLutRecord(index, record);
    await writeInstalledIndex(index);
    return record;
  });
}

interface LutHistory {
  resource_id: string;
  name: string;
  current_revision: unknown;
  revisions: { revision_id: unknown; installed_at: unknown; available: boolean; local_path: string | null }[];
}

async function localLutHistory(index: Dict): Promise<LutHistory[]> {
  const groups = new Map<string, LutHistory>();
  for (const record of Object.values(index.luts as Dict) as unknown[]) {
    if (!isDict(record) || !pyBool(get(record, "lut_id")) || !pyBool(get(record, "revision_id"))) continue;
    const lutId = pyStr(record.lut_id);
    let group = groups.get(lutId);
    if (!group) {
      const current = currentLutRecord(index, lutId) ?? record;
      group = {
        resource_id: lutId,
        name: catalogItemDisplayName(current) || strOr(get(current, "local_path"), lutId),
        current_revision: get(current, "revision_id") as unknown,
        revisions: [],
      };
      groups.set(lutId, group);
    }
    const path = await safeIndexInstalledPath(record);
    const valid = path !== null && (await localLutMatches(path, record));
    group.revisions.push({
      revision_id: record.revision_id as unknown,
      installed_at: get(record, "installed_at") as unknown,
      available: valid,
      local_path: valid ? relativeLutPresetPath(path) : null,
    });
  }
  return [...groups.values()];
}

/** Describe retained versions for local browsers without hiding project files. */
export async function installedLutVersions(): Promise<Map<string, { current: boolean; installed_at: unknown }>> {
  const versions = new Map<string, { current: boolean; installed_at: unknown }>();
  const index = await readInstalledIndexSafe();
  for (const group of await localLutHistory(index)) {
    if (group.revisions.length < 2) continue;
    for (const revision of group.revisions) {
      if (!revision.available) continue;
      const key = `${group.resource_id}@${pyStr(revision.revision_id)}`;
      if (!Object.hasOwn(index.luts as Dict, key)) throw new KeyError(key);
      const path = await safeIndexInstalledPath((index.luts as Dict)[key] as Dict);
      if (path === null) continue;
      const current = revision.revision_id === group.current_revision;
      // Equal-content revisions can share a file; the current record wins.
      if (!versions.has(path) || current) {
        versions.set(path, { current, installed_at: revision.installed_at });
      }
    }
  }
  return versions;
}

/** Find the LUT in the catalog again, instead of trusting the caller's entry, and install its package. */
export async function installLutPackage(
  lutId: string,
  revisionId: string,
  channels: readonly string[] | null = null,
): Promise<Dict> {
  if (!pyStrip(lutId)) throw new LutRegistryPackageError("lut_id is required");
  if (!pyStrip(revisionId)) throw new LutRegistryPackageError("revision_id is required");
  const config = await getRegistryConfig();
  const selectedChannels = channels?.length ? channels : config.channels;
  const entry = await catalogEntryForInstall(pyStrip(lutId), pyStrip(revisionId), config, selectedChannels);
  return installVerifiedCatalogEntry(entry, config);
}

async function localLutStatusEntries(): Promise<Dict[]> {
  let lutFiles: Map<string, string>;
  try {
    lutFiles = await lutManagerPort().getAllLutFiles();
  } catch (error) {
    if (error instanceof OSError || error instanceof RuntimeError || error instanceof ValueError) return [];
    throw error;
  }
  const entries: Dict[] = [];
  const sorted = [...lutFiles].sort(([left], [right]) => compareCodePoints(pyCasefold(left), pyCasefold(right)));
  for (const [displayName, path] of sorted) {
    const relativePath = relativeLutPresetPath(path);
    if (relativePath === null || pathParts(relativePath).includes("_sync")) continue;
    entries.push({
      display_name: displayName,
      local_path: relativePath,
      local_exists: (await getUserFile(path)) !== undefined,
      source: "local",
    });
  }
  return entries;
}

/** Return local cloud LUT registry sync status. */
export async function registryStatus(): Promise<Dict> {
  const config = await getRegistryConfig();
  let baseUrl: string | null = null;
  try {
    baseUrl = requireBaseUrl(config);
  } catch (error) {
    if (!(error instanceof LutRegistryConfigError)) throw error;
  }
  const index = await readInstalledIndexSafe();
  const localEntries = await localLutStatusEntries();
  const syncedRecords = Object.values(index.luts as Dict) as unknown[];
  let installedCount = 0;
  for (const record of syncedRecords) {
    if (isDict(record) && (await safeIndexInstalledPath(record)) !== null) installedCount += 1;
  }
  return {
    configured: baseUrl !== null,
    source_scope: await catalogSourceScope(baseUrl ?? "", config.channels, config.token),
    base_url: baseUrl,
    channels: [...config.channels],
    installed_count: installedCount,
    local_lut_count: localEntries.filter((entry) => entry.local_exists as boolean).length,
    local_luts: localEntries,
    installed: localEntries,
    synced_count: syncedRecords.length,
    history: await localLutHistory(index),
  };
}
