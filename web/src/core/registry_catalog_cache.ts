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
import { RuntimeError, registerError } from "../engine/errors";
import { type JsonValue, pyJsonLoads } from "../lib/python_json";
import { isoformatUtc } from "./single_stage/python_support";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 32;

export interface CatalogRow {
  key: string;
  dir: string;
  url: string;
  etag: string | null;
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

/** `datetime.fromisoformat(...)` of what `isoformatUtc` writes, in milliseconds. NaN when it is not valid. */
export function parseIso(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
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
      return body !== null && typeof body === "object" ? row : null;
    } catch {
      return null;
    }
  }

  get etag(): string | null {
    const value = this.payload?.etag;
    return typeof value === "string" && value.length <= 1024 && !value.includes("\r") && !value.includes("\n") ? value : null;
  }

  response(offline: boolean): CatalogResponse | null {
    if (this.payload === null) return null;
    return {
      body: pyJsonLoads(this.payload.body_text),
      headers: { cached: offline, fetchedAt: String(this.payload.fetched_at ?? "") },
    };
  }

  /** Keep the last good row when the new body is malformed or too large. Returns true when a row was written. */
  async store(bodyText: string, etag: string | null): Promise<boolean> {
    // A malformed live response must reach the caller. Keep the last good row for a later interrupted request.
    this.payload = null;
    try {
      if (new TextEncoder().encode(bodyText).length > MAX_BYTES) return false;
      const body = pyJsonLoads(bodyText);
      if (body === null || typeof body !== "object") return false;
      const row: CatalogRow = {
        key: this.key, dir: this.dir, url: this.url, etag, body_text: bodyText,
        fetched_at: isoformatUtc(), params: this.params, stored_at: Date.now(),
      };
      if (new TextEncoder().encode(JSON.stringify(row)).length > MAX_BYTES) return false;
      await transaction("catalog_cache", "readwrite", async (tx) => {
        await tx.put("catalog_cache", row);
        const rows = (await tx.getAll<CatalogRow>("catalog_cache", prefixRange(`${this.dir}/`))).filter(
          (row) => row.dir === this.dir,
        );
        rows.sort((a, b) => b.stored_at - a.stored_at);
        for (const expired of rows.slice(MAX_ENTRIES)) await tx.delete("catalog_cache", expired.key);
      });
      this.payload = row;
      return true;
    } catch {
      // Cache persistence cannot turn a usable response into a failure.
      return false;
    }
  }

  /** Forget the loaded row after it failed validation (the stored row is replaced by the next good response). */
  discard(): void {
    this.payload = null;
  }
}
