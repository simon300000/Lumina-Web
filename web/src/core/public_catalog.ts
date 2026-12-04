// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/public_catalog.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Read the portable public catalog without querying a Registry or GitHub API. Catalogs are small JSON indexes.
 * Previews and immutable packages stay separate. Static hosts never receive account credentials and redirects
 * remain forbidden (`redirect: "manual"` in `http_client.publicGet`, an error for a 3xx response).
 *
 * Differences from upstream: no `If-None-Match` is sent and no ETag is read (plan 5.2); after the 300 seconds the
 * browser checks the document itself with `cache: "no-cache"`. A document is read with `pyJsonLoads`, so floats
 * such as `1.0` keep their type, and the cache keeps the JSON text.
 */
import { JSONDecodeError, PyTypeError, UnicodeDecodeError, ValueError } from "../engine/errors";
import { isPySpace, pyCasefold, pyInt, pyTypeName } from "../lib/py_builtins";
import { type JsonValue, PyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { sha256Hex } from "./download";
import { ResponseTooLargeError, publicGet, type HTTPError } from "./http_client";
import { PUBLIC_CHANNELS } from "./public_resources";
import { type CatalogResponse, CatalogSnapshot, encodeUtf8, jsonResponseBody, parseIso } from "./registry_catalog_cache";
import { retryable, readWithFallback, validBase } from "./registry_transport";
import { toInt } from "./single_stage/python_support";

export const MAX_JSON_BYTES = 8 * 1024 * 1024;
const CACHE_SECONDS = 300;
type Dict = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface DocumentResponse {
  body: JsonValue;
  headers: { cached: boolean; fetchedAt: string | null };
}

/**
 * True when the last `decodeUtf8` of this module decoded an encoded surrogate (CESU-8). Python keeps such a pair as
 * two separate surrogates, which cannot be written as UTF-8, but a JavaScript string joins them, so the fact is
 * remembered here. Read it right after `decodeJsonBytes`, in the same synchronous step.
 */
let surrogatesDecoded = false;

/** `bytes.decode("utf-8", "surrogatepass")`, with the same error as CPython. */
function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // Find the surrogates or the bad bytes below.
  }
  let text = "";
  let done = 0;
  const decodeUntil = (end: number) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(done, end));
  for (let start = 0; start < bytes.length; ) {
    const lead = bytes[start];
    const size = lead < 0x80 ? 1 : lead < 0xc2 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf5 ? 4 : 0;
    if (size === 0) throw new UnicodeDecodeError("utf-8", bytes, start, start + 1, "invalid start byte");
    const [second, third] = [bytes[start + 1], bytes[start + 2]];
    if (lead === 0xed && second >= 0xa0 && second <= 0xbf && third >= 0x80 && third <= 0xbf) {
      surrogatesDecoded = true;
      text += decodeUntil(start) + String.fromCharCode(0xd000 | ((second & 0x3f) << 6) | (third & 0x3f));
      start += 3;
      done = start;
      continue;
    }
    for (let offset = 1; offset < size; offset++) {
      const position = start + offset;
      if (position >= bytes.length) {
        throw new UnicodeDecodeError("utf-8", bytes, start, bytes.length, "unexpected end of data");
      }
      // The second byte also rules out overlong forms, surrogates and values above U+10FFFF.
      const low = offset > 1 ? 0x80 : lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
      const high = offset > 1 ? 0xbf : lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
      if (bytes[position] < low || bytes[position] > high) {
        throw new UnicodeDecodeError("utf-8", bytes, start, position, "invalid continuation byte");
      }
    }
    start += size;
  }
  return text + decodeUntil(bytes.length);
}

/** `bytes.decode("utf-16" or "utf-32", "surrogatepass")` from `from`, after the byte order mark. */
function decodeUnits(bytes: Uint8Array, size: 2 | 4, littleEndian: boolean, from: number): string {
  const encoding = `utf-${size * 8}-${littleEndian ? "le" : "be"}`;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - ((bytes.length - from) % size);
  const parts: string[] = [];
  for (let at = from; at < end; at += size) {
    const code = size === 2 ? view.getUint16(at, littleEndian) : view.getUint32(at, littleEndian);
    if (code > 0x10ffff) {
      throw new UnicodeDecodeError(encoding, bytes, at, at + 4, "code point not in range(0x110000)");
    }
    parts.push(size === 2 ? String.fromCharCode(code) : String.fromCodePoint(code));
  }
  if (end < bytes.length) throw new UnicodeDecodeError(encoding, bytes, end, bytes.length, "truncated data");
  return parts.join("");
}

/** The text that `json.loads(bytes)` reads. The encoding is found like in `json.detect_encoding`. */
export function decodeJsonBytes(b: Uint8Array): string {
  surrogatesDecoded = false;
  const startsWith = (...bytes: number[]) => bytes.every((value, index) => b[index] === value);
  if (startsWith(0xff, 0xfe, 0, 0)) return decodeUnits(b, 4, true, 4);
  if (startsWith(0, 0, 0xfe, 0xff)) return decodeUnits(b, 4, false, 4);
  if (startsWith(0xff, 0xfe)) return decodeUnits(b, 2, true, 2);
  if (startsWith(0xfe, 0xff)) return decodeUnits(b, 2, false, 2);
  if (startsWith(0xef, 0xbb, 0xbf)) return decodeUtf8(b.subarray(3));
  if (b.length >= 4) {
    if (!b[0]) return b[1] ? decodeUnits(b, 2, false, 0) : decodeUnits(b, 4, false, 0);
    if (!b[1]) return b[2] || b[3] ? decodeUnits(b, 2, true, 0) : decodeUnits(b, 4, true, 0);
  } else if (b.length === 2) {
    if (!b[0]) return decodeUnits(b, 2, false, 0);
    if (!b[1]) return decodeUnits(b, 2, true, 0);
  }
  return decodeUtf8(b);
}

const isDict = (value: unknown): value is Dict =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);
const isInt = (value: unknown) => typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));
/** Python `value == 1`, which is also true for `1.0` and `True`. */
const equalsOne = (value: unknown) =>
  value === 1 || value === 1n || value === true || (value instanceof PyFloat && value.value === 1);

async function validateDocument(body: unknown, suffix: string, expectedSha256: string | null): Promise<void> {
  if (!isDict(body) || !equalsOne(body.schema_version)) throw new ValueError("Unsupported public catalog document");
  if (suffix.endsWith("/catalog.json") || suffix.endsWith("/activity.json")) {
    const key = suffix === "/materials/catalog.json" ? "materials" : "items";
    const rows = body[key];
    if (!Array.isArray(rows) || rows.length > 20_000 || rows.some((row) => !isDict(row))) {
      throw new ValueError("Invalid public catalog entries");
    }
    if (suffix.endsWith("/activity.json")) {
      for (const row of rows as Dict[]) {
        if (
          typeof row.resource_id !== "string" ||
          ["likes", "saves", "downloads"].some((name) => !isInt(row[name]) || row[name] < 0) ||
          !Array.isArray(row.revisions) ||
          row.revisions.some(
            (revision: unknown) =>
              !isDict(revision) || !["revision_id", "content_hash"].every((name) => typeof revision[name] === "string"),
          )
        ) {
          throw new ValueError("Invalid public activity snapshot");
        }
      }
    }
  }
  if (expectedSha256) {
    const canonical = pyJsonDumps(body, { ensureAscii: false, sortKeys: true, separators: [",", ":"] });
    if ((await sha256Hex(encodeUtf8(canonical))) !== expectedSha256) {
      throw new ValueError("Public LUT preview checksum mismatch");
    }
  }
}

const invalidConnection = () => new ValueError("Public snapshots require an anonymous HTTP(S) connection");

/** Read an anonymous, validated document with a cache or one same-source retry. */
export async function readDocument(options: {
  base: string;
  suffix: string;
  /** Rows of the IndexedDB `catalog_cache` store are grouped by this name; null reads without a cache. */
  cacheDir: string | null;
  refresh?: boolean;
  immutable?: boolean;
  expectedSha256?: string | null;
}): Promise<DocumentResponse> {
  const { base, suffix, cacheDir, refresh = false, immutable = false } = options;
  const expectedSha256 = options.expectedSha256 ?? null;
  if (!validBase(base)) throw invalidConnection();
  const snapshot = cacheDir ? await CatalogSnapshot.open(cacheDir, base, suffix, []) : null;
  let cached = snapshot?.response(false) ?? null;
  if (cached !== null) {
    try {
      await validateDocument(cached.body, suffix, expectedSha256);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      snapshot!.discard();
      cached = null;
    }
  }
  if (cached !== null && !refresh) {
    const age = (Date.now() - parseIso(cached.headers.fetchedAt)) / 1000;
    if (immutable || (age >= 0 && age < CACHE_SECONDS)) return cached;
  }

  const request = async (source: string): Promise<DocumentResponse> => {
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = (await publicGet(source + suffix, { maxBytes: MAX_JSON_BYTES, timeoutMs: 20_000 })).body;
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new ValueError("Public catalog document exceeds maximum size", { cause: error });
      }
      throw error;
    }
    const text = decodeJsonBytes(bytes);
    const unencodable = surrogatesDecoded;
    // `json.loads(bytes)` does not look for a second byte order mark like `json.loads(str)`.
    if (text.startsWith("\ufeff")) throw new JSONDecodeError("Expecting value", text, 0);
    const body = pyJsonLoads(text);
    await validateDocument(body, suffix, expectedSha256);
    const result: DocumentResponse = { body, headers: { cached: false, fetchedAt: null } };
    // The text of such a document cannot be encoded for the cache upstream, so it is not stored (and not an error).
    if (unencodable) snapshot?.discard();
    else await snapshot?.store(text);
    return snapshot?.response(false) ?? result;
  };

  try {
    return await readWithFallback({ primary: base, fallback: null, action: request, retryPrimary: cached === null });
  } catch (error) {
    if (snapshot && retryable(error)) {
      const offline = snapshot.response(true);
      if (offline !== null) return offline;
    }
    throw error;
  }
}
export type { HTTPError };

const MATERIAL_CACHE_DIR = "materials/_sync/catalogs";
const LUT_CACHE_DIR = "lut-preset/Cloud/_sync/catalogs";

/** The cache group upstream used as `cache_dir` for a catalog family. */
export const catalogCacheDir = (family: string): string => (family === "MATERIAL" ? MATERIAL_CACHE_DIR : LUT_CACHE_DIR);

function pySplit(text: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const char of text) {
    if (isPySpace(char)) {
      if (current) words.push(current);
      current = "";
    } else current += char;
  }
  if (current) words.push(current);
  return words;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Adapt a complete static index to the existing paged catalog contract. */
export async function fetchStaticCatalog(options: {
  primary: string;
  family: string;
  channels: readonly string[];
  params: readonly (readonly [string, string])[];
  refresh?: boolean;
  /** False reads and writes no cache and never falls back to an old catalog (upstream `cache_dir=None`). */
  useCache?: boolean;
}): Promise<DocumentResponse & { body: Dict }> {
  const { primary, family, channels, params } = options;
  if (!channels.every((channel) => (PUBLIC_CHANNELS as readonly string[]).includes(channel))) {
    throw new ValueError("Public snapshots only contain public channels");
  }
  const cacheDir = options.useCache === false ? null : catalogCacheDir(family);
  const [kind, key] = family === "MATERIAL" ? ["materials", "materials"] : ["luts", "items"];
  const response = await readDocument({
    base: primary, suffix: `/${kind}/catalog.json`, cacheDir, refresh: options.refresh ?? false,
  });
  const body = response.body as Dict;
  let entries = (body[key] as Dict[]).filter((row) => channels.includes(row.channel));
  const first = (name: string) => params.find(([k]) => k === name)?.[1];
  const query = pySplit(pyCasefold(first("q") ?? "")).join(" ");
  if (query) {
    const words = query.split(" ");
    entries = entries.filter((row) => {
      const text = pyCasefold(
        pyJsonDumps(
          Object.fromEntries(["material_id", "lut_id", "display", "compatibility"].map((name) => [name, row[name] ?? null])),
          { ensureAscii: false },
        ),
      );
      return words.every((word) => text.includes(word));
    });
  }
  const previewIds = new Set(params.filter(([k]) => k === "preview_id").map(([, v]) => v));
  let payload: Dict;
  if (previewIds.size > 0) {
    if (previewIds.size > 24) throw new ValueError("A public preview request supports at most 24 LUTs");
    const previewCache = cacheDir ? `${cacheDir}/public-previews` : null;
    const loadPreview = async (row: Dict): Promise<Dict | null> => {
      const digest = row.preview_sha256;
      if (typeof digest !== "string" || !HEX64.test(digest)) return null;
      const preview = await readDocument({
        base: primary, suffix: `/luts/previews/${digest}.json`, cacheDir: previewCache, immutable: true,
        expectedSha256: digest,
      });
      const artwork = preview.body as Dict;
      for (const name of ["lut_id", "revision_id", "content_hash"]) {
        if (!sameValue(artwork[name] ?? null, row[name] ?? null)) throw new ValueError("Public LUT preview identity mismatch");
      }
      return artwork;
    };
    const visible = entries.filter((row) => {
      // Python: `row.get("lut_id") in preview_ids` needs a hashable value.
      const type = pyTypeName(row.lut_id);
      if (type === "list" || type === "dict") throw new PyTypeError(`unhashable type: '${type}'`);
      return previewIds.has(row.lut_id);
    });
    // At most four requests at once, started in catalog order, like ThreadPoolExecutor(max_workers=4).map.
    const settled: PromiseSettledResult<Dict | null>[] = new Array(visible.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, visible.length) }, async () => {
        while (next < visible.length) {
          const index = next++;
          settled[index] = await loadPreview(visible[index]).then(
            (value) => ({ status: "fulfilled", value }) as const,
            (reason) => ({ status: "rejected", reason }) as const,
          );
        }
      }),
    );
    const previews: Dict[] = [];
    for (const item of settled) {
      if (item.status === "rejected") throw item.reason;
      if (item.value !== null) previews.push(item.value);
    }
    payload = { previews };
  } else {
    const offsetText = first("offset") ?? "0";
    const offset = pyInt(offsetText);
    const start = offset > 0n ? toInt(offset) : 0;
    const limit = first("limit") !== undefined ? toInt(pyInt(first("limit")!)) : null;
    const page = limit === null ? entries.slice(Number(start)) : entries.slice(Number(start), Number(start) + Number(limit));
    payload = {
      [key]: page, total: entries.length, total_count: entries.length, count: page.length, offset: start, limit,
      schema_version: "1.0", channels: [...channels],
    };
  }
  payload.provider = "github";
  payload.snapshot_at = body.generated_at ?? null;
  return { body: jsonResponseBody(payload), headers: response.headers };
}

/** Python `a != b` for JSON values (1 == 1.0 == True). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof PyFloat) a = a.value;
  if (b instanceof PyFloat) b = b.value;
  if (typeof a === "boolean") a = Number(a);
  if (typeof b === "boolean") b = Number(b);
  // `==` compares a bigint and a number exactly, like Python.
  if (typeof a === "bigint" || typeof b === "bigint") return typeof a !== "string" && typeof b !== "string" && a == b;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  if (isDict(a) && isDict(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
  }
  return a === b;
}

export async function snapshotActivity(options: {
  base: string;
  kind: string;
  ids: readonly string[];
}): Promise<{ items: Dict[]; subject: null }> {
  const response = await readDocument({ base: options.base, suffix: `/${options.kind}/activity.json`, cacheDir: catalogCacheDir(options.kind === "materials" ? "MATERIAL" : "LUT") });
  const payload = response.body as Dict;
  const selected: Dict[] = [];
  for (const row of payload.items as Dict[]) {
    if (!isDict(row) || !options.ids.includes(row.resource_id)) continue;
    selected.push({
      resource_id: row.resource_id, likes: row.likes, saves: row.saves, downloads: row.downloads,
      revisions: row.revisions, liked: false, saved: false, downloaded: false,
      snapshot_at: payload.generated_at ?? null, stats_source: "snapshot",
    });
  }
  return { items: selected, subject: null };
}
