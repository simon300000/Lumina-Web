// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_registry.py, which runs core/public_catalog.py and core/registry_catalog_cache.py of
// upstream ec3df716 with httpx.MockTransport. Each scenario runs the same steps here with a mocked `fetch`.
//
// Tolerance (set before any web result was seen): none. After every step, the result (with the int or float type of
// every number) or the error type and text, the cached flag, the saved time, all requests and the wait before a
// retry must be identical. Objects are compared by field. Requests of one step are compared sorted, because
// upstream reads previews in threads. These cases are not compared, because a browser cannot cause them:
// - ETag, If-None-Match and 304. The web version does not use them (plan 5.2), and the reference never sends an ETag.
// - Redirects. `redirect: "manual"` reports them as a 302 HTTPStatusError (the browser hides the real status).
// - Two causes of a timeout. When a server accepts the connection but does not answer, httpx raises ReadTimeout
//   and the browser version ConnectTimeout. Both are retried. Only timeouts in the body are compared.
// - Error texts of a failed connection come from the system or the browser. The mocks use the same texts.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { catalogCacheDir, fetchStaticCatalog, readDocument, snapshotActivity } from "../src/core/public_catalog";
import {
  type CatalogRow, CatalogAccessDenied, type CatalogResponse, CatalogSnapshot, catalogSourceScope, snapshotFilename,
  snapshotIsRecent,
} from "../src/core/registry_catalog_cache";
import { StorageQuotaError, transaction } from "../src/engine/db";
import * as db from "../src/engine/db";
import { RuntimeError } from "../src/engine/errors";
import {
  type Dict, BASE, START, clearStorage, expectedOutcome, fixture, outcome, requests, setRoute, sleeps, startServer,
  stopServer,
} from "./registry_catalog_support";

beforeEach(async () => {
  await clearStorage();
  startServer();
});
afterEach(stopServer);

const plain = (response: CatalogResponse | { body: unknown; headers: { cached: boolean; fetchedAt: string | null } } | null) =>
  response && { body: response.body, cached: response.headers.cached, fetched_at: response.headers.fetchedAt };

function cacheDir(step: Dict, family: string): string | null {
  if (step.use_cache === false) return null;
  return step.previews ? `${catalogCacheDir(family)}/public-previews` : catalogCacheDir(family);
}
const familyOf = (suffix: string) => (suffix.startsWith("/materials/") ? "MATERIAL" : "LUT");

async function editCache(step: Dict): Promise<void> {
  const key = `${cacheDir(step, familyOf(step.suffix))}/${await snapshotFilename(BASE + step.suffix, [])}`;
  await transaction("catalog_cache", "readwrite", async (tx) => {
    const row = await tx.get<Dict>("catalog_cache", key);
    expect(row).toBeDefined();
    if ("body" in step) row!.body_text = step.body;
    for (const name of ["url", "fetched_at"]) if (name in step) row![name] = step[name];
    await tx.put("catalog_cache", row);
  });
}

function run(step: Dict): Promise<unknown> {
  const base = (step.base as string | undefined) ?? BASE;
  switch (step.op) {
    case "read":
      return readDocument({
        base, suffix: step.suffix, cacheDir: cacheDir(step, familyOf(step.suffix)), refresh: step.refresh,
        immutable: step.immutable, expectedSha256: step.sha256,
      }).then(plain);
    case "catalog":
      return fetchStaticCatalog({
        primary: base, family: step.family, channels: step.channels, params: step.params, refresh: step.refresh,
        useCache: step.use_cache,
      }).then(plain);
    case "activity":
      return snapshotActivity({ base, kind: step.kind, ids: step.ids });
    default:
      throw new Error(`unknown step ${step.op}`);
  }
}

const scenarios = fixture("scenarios.json") as Record<string, Dict[]>;

describe.each(Object.keys(scenarios))("%s", (group) => {
  test.each(scenarios[group].map((item) => [item.name as string, item.steps as Dict[]] as const))("%s", { timeout: 120_000 }, async (_name, steps) => {
    for (const [index, step] of steps.entries()) {
      if (step.op === "advance") vi.setSystemTime(Date.now() + (step.ms as number));
      else if (step.op === "route") setRoute(step.path, step.replies);
      else if (step.op === "edit_cache") await editCache(step);
      else {
        requests.length = 0;
        sleeps.length = 0;
        const { requests: expectedRequests, sleeps: expectedSleeps, ...expected } = step.expected as Dict;
        const result = await outcome(() => run(step));
        const { expected: _expected, ...args } = step;
        expect({ index, args, result, requests: [...requests].sort(), sleeps: [...sleeps] }).toEqual({
          index, args, result: expectedOutcome(expected), requests: expectedRequests, sleeps: expectedSleeps,
        });
      }
    }
  });
});

describe("registry_catalog_cache", () => {
  const cache = fixture("cache.json") as Dict;
  const open = (dir: string, base = BASE, suffix = "/x.json", params: unknown = []) =>
    CatalogSnapshot.open(dir, base, suffix, params);

  // The reference has one clock for all cases. It moves 1 ms before every `store`.
  const stores = cache.stores as Dict[][];
  test.each(stores.map((rows, index) =>
    [rows.map((row) => row.text as string), rows, stores.slice(0, index).flat().length] as const,
  ))("store %j", async (_name, rows, earlier) => {
    vi.setSystemTime(START + earlier);
    const item = await open("a");
    for (const row of rows) {
      vi.setSystemTime(Date.now() + 1);
      await item.store(row.text);
      const others: [string, string, unknown][] = [
        [BASE, "/y.json", []], [`${BASE}/`, "x.json", []], [BASE, "/x.json", [["a", "b"]]], [`${BASE}x`, "/x.json", []],
      ];
      expect({
        text: row.text as string,
        now: await outcome(() => plain(item.response(false))),
        offline: await outcome(() => plain(item.response(true))),
        reopened: await outcome(async () => plain((await open("a")).response(false))),
        other: await Promise.all(others.map(async (args) => (await open("a", ...args)).payload === null)),
      }).toEqual(row);
      expect((await open("b")).payload).toBeNull();
    }
  });

  test("keeps the 32 newest documents of a directory", async () => {
    const names = Array.from({ length: 34 }, (_, index) => `/${index}.json`);
    const directory = (dir: string) => (dir ? `cache/${dir}` : "cache");
    const put = async (dir: string, name: string) => {
      vi.setSystemTime(Date.now() + 1);
      await (await open(directory(dir), BASE, name)).store("{}");
    };
    const left = async (dir: string) => {
      const found = await Promise.all(names.map(async (name) => (await open(directory(dir), BASE, name)).payload !== null));
      return names.filter((_, index) => found[index]);
    };
    const actual: Dict[] = [];
    const record = async (dir: string, name: string | null) => actual.push({ dir, put: name, left: await left(dir) });
    for (const name of names.slice(0, 3)) await put("public-previews", name);
    for (const name of names.slice(0, 32)) await put("", name);
    await put("", names[0]);
    await record("", names[0]);
    await put("", names[32]);
    await record("", names[32]);
    await put("", names[33]);
    await record("", names[33]);
    await record("public-previews", null);
    expect(actual).toEqual(cache.prune);
  });

  test.each((cache.recent as Dict[]).map((item) => [JSON.stringify([item.payload, Number(item.max_age)]), item] as const))(
    "snapshotIsRecent %s", (_name, item) => {
      expect(snapshotIsRecent(item.payload, Number(item.max_age))).toBe(item.value);
    });

  test("catalogSourceScope", async () => {
    const { args, same_as: sameAs } = cache.scopes as { args: [string, string[], string | null][]; same_as: number[] };
    const values = await Promise.all(args.map((value) => catalogSourceScope(...value)));
    for (const value of values) expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(values.map((value) => values.indexOf(value))).toEqual(sameAs);
    expect(await catalogSourceScope(...args[0])).toBe(values[0]);
  });

  test("CatalogAccessDenied", () => {
    const error = new CatalogAccessDenied(403);
    expect({
      message: error.message, status_code: error.status_code, runtime_error: error instanceof RuntimeError,
    }).toEqual(cache.access_denied);
    expect(error.name).toBe("CatalogAccessDenied");
  });
});

// Upstream cannot be compared here, but its rule is the same: "Cache persistence cannot turn a usable response into
// a failure". `store` still remembers the new document, so the result has the time of the download.
describe("storage failures", () => {
  const materials = "/materials/catalog.json";
  const text = (v: number) => JSON.stringify({ schema_version: 1, materials: [{ channel: "official", v }] });
  const read = (refresh = false) => readDocument({ base: BASE, suffix: materials, cacheDir: "cache", refresh });
  const rows = () => transaction("catalog_cache", "readonly", (tx) => tx.getAll<CatalogRow>("catalog_cache"));
  const body = (v: number) => ({ schema_version: 1, materials: [{ channel: "official", v }] });
  const SAVED = "2026-12-01T08:30:00.123000+00:00";
  const LATER = "2026-12-01T08:40:00.123000+00:00";

  function failWrites(error: Error): void {
    const original = db.Transaction.prototype.put;
    vi.spyOn(db.Transaction.prototype, "put").mockImplementation(function (this: db.Transaction, store, value) {
      return store === "catalog_cache" ? Promise.reject(error) : original.call(this, store, value);
    });
  }

  test.each([
    ["StorageQuotaError", new StorageQuotaError(28, "No space left on device")],
    ["DOMException", new DOMException("disk error", "UnknownError")],
  ])("a failed write (%s) keeps the old row and returns the new document", async (_name, error) => {
    setRoute(materials, [{ text: text(1) }, { text: text(2) }, { fail: "connect", reason: "Failed to fetch" }]);
    expect(plain(await read())).toEqual({ body: body(1), cached: false, fetched_at: SAVED });
    const before = await rows();
    vi.setSystemTime(START + 600_000);
    failWrites(error);
    expect(plain(await read())).toEqual({ body: body(2), cached: false, fetched_at: LATER });
    expect(await rows()).toEqual(before);
    expect(requests).toHaveLength(2);
    // The old document is still there when the connection fails.
    expect(plain(await read())).toEqual({ body: body(1), cached: true, fetched_at: SAVED });
    expect(requests).toHaveLength(3);
  });

  test("a failed write of the first document", async () => {
    setRoute(materials, [{ text: text(1) }]);
    failWrites(new StorageQuotaError(28, "No space left on device"));
    expect(plain(await read())).toEqual({ body: body(1), cached: false, fetched_at: SAVED });
    expect(await rows()).toEqual([]);
    expect(plain(await read())).toEqual({ body: body(1), cached: false, fetched_at: SAVED });
    expect(requests).toHaveLength(2);
  });

  test("a failure while old rows are removed undoes the write", async () => {
    setRoute(materials, [{ text: text(1) }, { text: text(2) }]);
    await read();
    const before = await rows();
    vi.setSystemTime(START + 600_000);
    const spy = vi.spyOn(db.Transaction.prototype, "getAll").mockRejectedValueOnce(new DOMException("disk error", "UnknownError"));
    expect(plain(await read())).toEqual({ body: body(2), cached: false, fetched_at: LATER });
    spy.mockRestore();
    expect(await rows()).toEqual(before);
  });

  test("a failed cache read downloads the document", async () => {
    setRoute(materials, [{ text: text(1) }, { text: text(2) }]);
    await read();
    vi.spyOn(db.Transaction.prototype, "get").mockRejectedValueOnce(new DOMException("disk error", "UnknownError"));
    expect(plain(await read())).toEqual({ body: body(2), cached: false, fetched_at: SAVED });
    expect(requests).toHaveLength(2);
  });

  test("an ETag is not read or saved, and no request header is sent", async () => {
    setRoute(materials, [{ text: text(1), headers: { ETag: '"one"' } }]);
    await read();
    await read(true); // The mock checks that the request has no headers.
    expect((await rows()).map((row) => "etag" in row)).toEqual([false]);
    expect(requests).toHaveLength(2);
  });

  test("at most four previews are read at the same time", async () => {
    const hashes = Array.from({ length: 9 }, (_, index) => `${index}`.repeat(64));
    const items = hashes.map((hash, index) => ({ lut_id: `${index}`, channel: "official", preview_sha256: hash }));
    let active = 0;
    let most = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/luts/catalog.json")) return new Response(JSON.stringify({ schema_version: 1, items }));
      most = Math.max(most, ++active);
      // Long enough for all other requests to start.
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return new Response("missing", { status: 404 });
    });
    const params = items.map((item): [string, string] => ["preview_id", item.lut_id]);
    const error = await outcome(() => fetchStaticCatalog({ primary: BASE, family: "LUT", channels: ["official"], params }));
    // The first error in catalog order is reported.
    expect(error.message).toContain(`/luts/previews/${hashes[0]}.json'`);
    expect(most).toBe(4);
  });
});
