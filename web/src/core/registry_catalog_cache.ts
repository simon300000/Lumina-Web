// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/registry_catalog_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Bounded anonymous catalog snapshots, scoped to one source and query. The cache directory of upstream
 * (`<MATERIALS_DIR>/_sync/catalogs`, `<cloud sync dir>/catalogs`, and their `public-previews`) becomes the `dir`
 * prefix of rows in the IndexedDB `catalog_cache` store. A row keeps the JSON text of the body, so floats such as
 * `1.0` survive. The cache is rebuildable; a failed write never fails a read.
 *
 * Not ported, because only a live Registry uses them: `CatalogPageSnapshot` and `CatalogPageSuperseded` (paged
 * listings with a generation counter in SQLite) and the `group` argument.
 */
import { prefixRange, transaction } from "../engine/db";
import { RuntimeError, UnicodeEncodeError, registerError } from "../engine/errors";
import { pyStr } from "../lib/py_builtins";
import { type JsonValue, PyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { isoformatUtc } from "./single_stage/python_support";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 32;

export interface CatalogRow {
  key: string;
  dir: string;
  url: string;
  body_text: string;
  fetched_at: string;
  params: unknown;
  /** Milliseconds since the epoch, to order rows like file mtimes. */
  stored_at: number;
}

export async function snapshotFilename(url: string, params: unknown): Promise<string> {
  const key = JSON.stringify([url, params]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") + ".json";
}

const SCOPE_KEY = crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

/** Opaque identity for pages served from the same source and credential scope. */
export async function catalogSourceScope(source: string, channels: readonly string[], token: string | null): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([source, [...channels].sort(), token || ""]));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await SCOPE_KEY, data));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const ISO_DATE = "(\\d{4})(?:(-?)(\\d\\d)\\2(\\d\\d)|(-?)W(\\d\\d)(?:\\5([1-7]))?)";
const ISO_TIME = "([01]\\d|2[0-3])(?:(:?)([0-5]\\d)(?:\\9([0-5]\\d)(?:[.,](\\d+))?)?)?";
const ISO_ZONE = "(?:Z|([+-])([01]\\d|2[0-3])(?::?([0-5]\\d)(?::?([0-5]\\d))?)?)";
const ISO = new RegExp(`^${ISO_DATE}.${ISO_TIME}${ISO_ZONE}$`, "su");

/**
 * `datetime.fromisoformat(value)` in milliseconds, with microseconds as a fraction. NaN when it is not valid or has
 * no time zone, which upstream cannot compare with the current time.
 */
export function parseIso(value: unknown): number {
  const match = typeof value === "string" ? ISO.exec(value) : null;
  if (!match) return Number.NaN;
  const number = (index: number) => Number(match[index] ?? 0);
  let date: number;
  if (match[6] === undefined) {
    date = Date.UTC(number(1), number(3) - 1, number(4));
    if (new Date(date).getUTCMonth() !== number(3) - 1) return Number.NaN;
  } else {
    // Week 1 has January 4. The Thursday of every week is in the week's year.
    const january4 = Date.UTC(number(1), 0, 4);
    const monday = january4 - ((new Date(january4).getUTCDay() + 6) % 7) * 86_400_000 + (number(6) - 1) * 7 * 86_400_000;
    if (new Date(monday + 3 * 86_400_000).getUTCFullYear() !== number(1)) return Number.NaN;
    date = monday + (Number(match[7] ?? 1) - 1) * 86_400_000;
  }
  const seconds = (hours: number, minutes: number, rest: number) => number(hours) * 3600 + number(minutes) * 60 + number(rest);
  const offset = seconds(14, 15, 16) * (match[13] === "-" ? -1 : 1);
  const microseconds = Number((match[12] ?? "").slice(0, 6).padEnd(6, "0"));
  return date + (seconds(8, 10, 11) - offset) * 1000 + microseconds / 1000;
}

/** `text.encode("utf-8")` */
export function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const surrogates = /\p{Surrogate}+/u.exec(text);
  if (surrogates) {
    const start = [...text.slice(0, surrogates.index)].length;
    throw new UnicodeEncodeError("utf-8", text, start, start + surrogates[0].length, "surrogates not allowed");
  }
  return new TextEncoder().encode(text);
}

/** `httpx.Response(json=value).json()`: the value, or an error when it has NaN, an infinity or a lone surrogate. */
export function jsonResponseBody<T>(value: T): T {
  encodeUtf8(pyJsonDumps(value, { ensureAscii: false, separators: [",", ":"], allowNan: false }));
  return value;
}

export function snapshotIsRecent(payload: { fetched_at?: unknown }, maxAgeSeconds: number): boolean {
  const age = (Date.now() - parseIso(payload.fetched_at)) / 1000;
  return age >= 0 && age < maxAgeSeconds;
}

export class CatalogAccessDenied extends RuntimeError {
  readonly status_code: number;

  constructor(statusCode: number) {
    super(`Registry catalog request failed with status ${statusCode}`);
    this.status_code = statusCode;
  }
}
registerError("CatalogAccessDenied", CatalogAccessDenied);

export interface CatalogResponse {
  body: JsonValue;
  headers: { cached: boolean; fetchedAt: string };
}

export class CatalogSnapshot {
  readonly url: string;
  /** The loaded row, or null. */
  payload: CatalogRow | null = null;
  private constructor(
    readonly dir: string,
    source: string,
    readonly suffix: string,
    readonly params: unknown,
    private readonly filename: string,
  ) {
    this.url = source + suffix;
  }

  static async open(dir: string, source: string, suffix: string, params: unknown): Promise<CatalogSnapshot> {
    const snapshot = new CatalogSnapshot(dir, source, suffix, params, await snapshotFilename(source + suffix, params));
    snapshot.payload = await snapshot.load();
    return snapshot;
  }

  private get key(): string {
    return `${this.dir}/${this.filename}`;
  }

  private async load(): Promise<CatalogRow | null> {
    try {
      const row = await transaction("catalog_cache", "readonly", (tx) => tx.get<CatalogRow>("catalog_cache", this.key));
      if (!row || row.url !== this.url || new TextEncoder().encode(row.body_text).length > MAX_BYTES) return null;
      const body = pyJsonLoads(row.body_text);
      return body !== null && typeof body === "object" && !(body instanceof PyFloat) ? row : null;
    } catch {
      return null;
    }
  }

  response(offline: boolean): CatalogResponse | null {
    if (this.payload === null) return null;
    return {
      body: jsonResponseBody(pyJsonLoads(this.payload.body_text)),
      headers: { cached: offline, fetchedAt: pyStr(this.payload.fetched_at) },
    };
  }

  /** Keep the last good row when the new body is malformed or too large, or when it cannot be saved. */
  async store(bodyText: string): Promise<void> {
    // A malformed live response must reach the caller. Keep the last good row for a later interrupted request.
    this.payload = null;
    try {
      if (new TextEncoder().encode(bodyText).length > MAX_BYTES) return;
      const body = pyJsonLoads(bodyText);
      if (body === null || typeof body !== "object" || body instanceof PyFloat) return;
      const row: CatalogRow = {
        key: this.key, dir: this.dir, url: this.url, body_text: bodyText,
        fetched_at: isoformatUtc(), params: this.params, stored_at: Date.now(),
      };
      // The size of the file that upstream writes.
      const file = { url: this.url, etag: null, body, fetched_at: row.fetched_at };
      if (encodeUtf8(pyJsonDumps(file, { ensureAscii: false })).length > MAX_BYTES) return;
      // Upstream also keeps the new document in memory when it cannot be saved.
      this.payload = row;
      await transaction("catalog_cache", "readwrite", async (tx) => {
        await tx.put("catalog_cache", row);
        const rows = (await tx.getAll<CatalogRow>("catalog_cache", prefixRange(`${this.dir}/`))).filter(
          (row) => row.dir === this.dir,
        );
        rows.sort((a, b) => b.stored_at - a.stored_at);
        for (const expired of rows.slice(MAX_ENTRIES)) await tx.delete("catalog_cache", expired.key);
      });
    } catch {
      // Cache persistence cannot turn a usable response into a failure.
    }
  }

  /** Forget the loaded row after it failed validation (the stored row is replaced by the next good response). */
  discard(): void {
    this.payload = null;
  }
}
