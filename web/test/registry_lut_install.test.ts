// SPDX-License-Identifier: AGPL-3.0-only
// Downloads, interrupted installs, several tabs, and the routes of upstream api/routers/lut_registry.py.
// Expected texts, limits and status codes are copied from upstream ec3df716 and must be identical. A failed
// step must leave every library file unchanged.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import * as sync from "../src/api/services/lut_registry_sync";
import { saveSourcePreferences } from "../src/core/resource_sources";
import type { Dict } from "../src/core/single_stage/python_support";
import { StorageQuotaError, closeDatabase, withLock } from "../src/engine/db";
import { FileExistsError } from "../src/engine/errors";
import type { HttpResponse } from "../src/engine/http";
import { UserFileChanges, changeUserFiles } from "../src/engine/user_files";
import { pyJsonDumps } from "../src/lib/python_json";
import { calls, clearStorage, connectPorts, fixture, fromBase64, libraryFiles } from "./registry_lut_support";

const BASE = "http://127.0.0.1:8123/public/v1";
const INDEX = "lut-preset/_sync/luts/index.json";
const good = (fixture("packages.json") as Dict[]).find((row) => row.name === "valid")!;
const entry = good.entry as Dict;
const bytes = fromBase64(good.package);
const TARGET = "lut-preset/Cloud/Official/Test/test_lut.json";

let packageResponse: () => Response;
let requests: [url: string, init: RequestInit][];

beforeAll(connectPorts);
beforeEach(async () => {
  await clearStorage();
  requests = [];
  calls.invalidations = 0;
  calls.downloads = [];
  packageResponse = () => new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push([url, init]);
    return Promise.resolve(url.endsWith("/catalog.json")
      ? new Response(pyJsonDumps({ schema_version: 1, items: [entry] }))
      : packageResponse());
  });
  await saveSourcePreferences("mirror", BASE);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const install = () => sync.installLutPackage(entry.lut_id, entry.revision_id);
const installArchive = (overrides: Dict = {}) =>
  sync.installLutArchiveBytes({ ...entry, ...overrides }, bytes, "test:source");

describe("download", () => {
  test("uses anonymous requests that cannot be redirected", async () => {
    await install();
    expect(requests.map(([url]) => url)).toEqual([`${BASE}/luts/catalog.json`, `${BASE}/luts/packages/test.zip`]);
    for (const [, init] of requests) {
      expect(init).toMatchObject({
        cache: "no-cache", credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer",
      });
      expect([...new Headers(init.headers)]).toEqual([]);
    }
  });

  test("stops reading as soon as the package is too long", async () => {
    let sent = 0;
    let cancelled = false;
    packageResponse = () => new Response(new ReadableStream({
      pull(controller) {
        sent += bytes.length;
        controller.enqueue(new Uint8Array(bytes.length));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 }));
    await expect(install()).rejects.toThrow(new sync.LutRegistryPackageError("LUT package bytes exceed package_bytes"));
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(3 * bytes.length);
    expect(await libraryFiles()).toEqual({});
  });

  test("checks the length without a Content-Length header", async () => {
    packageResponse = () => new Response(bytes.slice(1));
    await expect(install()).rejects.toThrow(
      `LUT package bytes mismatch: expected ${bytes.length}, got ${bytes.length - 1}`,
    );
  });

  test("reports a connection that closes early as a network error", async () => {
    packageResponse = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10));
      },
      pull(controller) {
        controller.error(new TypeError("network error"));
      },
    }));
    const error = await install().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(sync.LutRegistryRemoteError);
    expect(error).toMatchObject({ status_code: 502, message: expect.stringMatching(/^Failed to download LUT package: /) });
    expect(await libraryFiles()).toEqual({});
  });
});

describe("interrupted changes", () => {
  const states: [string, () => Promise<unknown>][] = [
    ["an empty library", async () => undefined],
    ["an edited file", () => changeUserFiles((files) => files.write(TARGET, "mine"))],
    ["another revision", () => installArchive({ revision_id: "rev-0" })],
  ];
  for (const [label, prepare] of states) {
    test.each([
      ["the LUT", TARGET.split("/").at(-1)!],
      ["the index", "index.json"],
    ])(`an install with ${label} keeps all data when writing %s fails`, async (_, name) => {
      await prepare();
      if (label === "another revision") await changeUserFiles((files) => files.write(TARGET, "changed"));
      const before = await libraryFiles();
      const write = UserFileChanges.prototype.write;
      for (const failure of [
        new StorageQuotaError(28, "No space left on device"), new Error("The tab was closed"),
      ]) {
        vi.spyOn(UserFileChanges.prototype, "write").mockImplementation(async function (this: UserFileChanges, path, data) {
          await write.call(this, path, data);
          if (path.endsWith(name)) throw failure;
        });
        const error = await installArchive().catch((reason: unknown) => reason);
        if (failure instanceof StorageQuotaError) {
          expect(error).toBeInstanceOf(sync.LutRegistryPackageError);
          expect(error).toMatchObject({ message: "LUT install failed: [Errno 28] No space left on device", status_code: 422 });
        } else {
          expect(error).toBe(failure);
        }
        vi.restoreAllMocks();
        expect(await libraryFiles()).toEqual(before);
      }
      await installArchive();
      expect((await sync.readInstalledIndex()).luts).toHaveProperty(["official/test-lut@rev-1"]);
    });
  }

  test("selecting a revision keeps the index when the write fails", async () => {
    await installArchive();
    await installArchive({ revision_id: "rev-2" });
    const before = await libraryFiles();
    vi.spyOn(UserFileChanges.prototype, "write").mockRejectedValue(
      new StorageQuotaError(28, "No space left on device"),
    );
    const expected = new sync.LutRegistryPackageError("LUT sync index write failed: [Errno 28] No space left on device");
    await expect(sync.restoreLutRevision(entry.lut_id, "rev-1")).rejects.toThrow(expected);
    await expect(installArchive()).rejects.toThrow(expected);
    vi.restoreAllMocks();
    expect(await libraryFiles()).toEqual(before);
  });

  test("a full disk when the transaction is saved keeps all data", async () => {
    await changeUserFiles((files) => files.write(TARGET, "mine"));
    const before = await libraryFiles();
    const open = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      const transaction = open.apply(this, args);
      if (args[1] === "readwrite") {
        Object.defineProperty(transaction, "error", { value: new DOMException("", "QuotaExceededError") });
        const put = transaction.objectStore("user_files").put;
        const store = transaction.objectStore("user_files");
        transaction.objectStore = () => store;
        store.put = (value: { path: string }) => {
          const request = put.call(store, value);
          if (value.path === INDEX) request.addEventListener("success", () => transaction.abort());
          return request;
        };
      }
      return transaction;
    });
    await expect(installArchive()).rejects.toThrow(
      new sync.LutRegistryPackageError("LUT install failed: [Errno 28] No space left on device"),
    );
    vi.restoreAllMocks();
    expect(await libraryFiles()).toEqual(before);
  });
});

describe("installs at the same time", () => {
  test("in one tab wait for each other", async () => {
    const ids = ["a", "b", "c"];
    await Promise.all(ids.map((id) => installArchive({ lut_id: id, local_path: `Official/${id}.json` })));
    expect(Object.keys((await sync.readInstalledIndex()).luts)).toEqual(ids.map((id) => `${id}@rev-1`));
    expect(Object.keys(await libraryFiles())).toEqual([...ids.map((id) => `lut-preset/Cloud/Official/${id}.json`), INDEX]);
  });

  test("another tab that is installing makes installs and restores fail at once", async () => {
    await installArchive();
    const before = await libraryFiles();
    await withLock("lut-registry-install", async () => {
      for (const change of [installArchive, () => sync.restoreLutRevision(entry.lut_id, "rev-1")]) {
        const error = await change().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(sync.LutRegistryPackageError);
        expect(error).toMatchObject({ message: "LUT registry install is already running", status_code: 422 });
        expect((error as Error).cause).toBeInstanceOf(FileExistsError);
      }
    });
    expect(await libraryFiles()).toEqual(before);
    await installArchive({ revision_id: "rev-2" });
  });

  test("other changes to the LUT library make an install wait", async () => {
    let done = false;
    let running: Promise<unknown> = Promise.resolve();
    await withLock("luts", async () => {
      running = installArchive().then(() => (done = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(done).toBe(false);
      expect(await libraryFiles()).toEqual({});
    });
    await running;
    expect(await libraryFiles()).toHaveProperty([TARGET]);
  });

  test("two tabs never lose each other's changes", async () => {
    const openTab = async () => {
      vi.resetModules();
      (await import("./registry_lut_support")).connectPorts();
      return { sync: await import("../src/api/services/lut_registry_sync"), db: await import("../src/engine/db") };
    };
    const tabs = [await openTab(), await openTab()];
    expect(tabs[0].sync).not.toBe(tabs[1].sync);
    const results = await Promise.allSettled(tabs.flatMap((tab, number) => ["a", "b"].map((id) => {
      const lutId = `${id}${number}`;
      return tab.sync.installLutArchiveBytes({ ...entry, lut_id: lutId, local_path: `${lutId}.json` }, bytes, "test");
    })));
    const installed = results.flatMap((result) => (result.status === "fulfilled" ? [`${result.value.lut_id}@rev-1`] : []));
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ name: "LutRegistryPackageError", message: "LUT registry install is already running" });
      }
    }
    expect(installed.length).toBeGreaterThan(0);
    expect(Object.keys((await sync.readInstalledIndex()).luts).sort()).toEqual(installed.sort());
    const names = installed.map((key) => `lut-preset/Cloud/${key.split("@")[0]}.json`);
    expect(Object.keys(await libraryFiles()).sort()).toEqual([...names, INDEX].sort());
    for (const tab of tabs) await tab.db.closeDatabase();
    await closeDatabase();
  });
});

describe("routes", () => {
  async function request(method: string, path: string, body?: unknown): Promise<[number, any]> {
    const url = new URL(path, "http://localhost/api/lut-registry/");
    const response: HttpResponse = await handleRequest({
      method, path: url.pathname, query: url.searchParams, signal: new AbortController().signal,
      headers: new Headers({ "content-type": "application/json" }),
      body: body === undefined ? null : { kind: "text", text: JSON.stringify(body) },
    });
    return [response.status, JSON.parse(response.body as string)];
  }
  const identity = { lut_id: entry.lut_id, revision_id: entry.revision_id };

  test("browse, install, restore and show the status", async () => {
    const [status, catalog] = await request("GET", "catalog?limit=5000&channel=official&channel=community");
    expect(status).toBe(200);
    // Python floats, such as 1.0, are plain numbers in responses.
    expect(catalog).toMatchObject({
      configured: true, channels: ["official", "community"], total: 1, cached: false,
      items: [{ lut_id: entry.lut_id, local_state: "not_installed", display: { name: "测试 LUT", note: 1, ratio: 1.5e-7 } }],
    });
    expect(await libraryFiles()).toEqual({}); // Browsing never installs anything.

    // The catalog entry decides what is installed, not the request.
    const extra = { package_url: "luts/packages/bad.zip", local_path: "../escape.json" };
    const [installed, record] = await request("POST", "install", { ...identity, ...extra, account_id: "me" });
    expect(installed).toBe(200);
    expect(record).toMatchObject({
      ...identity, installed_path: "Cloud/Official/Test/test_lut.json", activity_recorded: true, display: { note: 1 },
      source_url: `${BASE}/luts/packages/test.zip`,
    });
    expect((await request("POST", "install", identity))[1].activity_recorded).toBeNull();
    expect(calls.downloads).toMatchObject([["luts", identity, "me"]]);
    expect(await request("POST", "restore", identity)).toMatchObject([200, identity]);
    expect(calls.invalidations).toBe(3);

    const [, state] = await request("GET", "status");
    expect(state).toMatchObject({
      configured: true, base_url: BASE, channels: ["official", "community"], installed_count: 1, synced_count: 1,
      local_lut_count: 1, source_scope: catalog.source_scope, history: [{ current_revision: "rev-1" }],
    });
    expect((await request("GET", "catalog"))[1].items[0].local_state).toBe("installed");
    expect((await request("GET", `previews?lut_id=${encodeURIComponent(entry.lut_id)}`))[1])
      .toEqual({ source_scope: catalog.source_scope, previews: [] });
  });

  test("errors use the upstream status codes", async () => {
    expect(await request("POST", "restore", identity))
      .toEqual([422, { detail: "This LUT revision is not in local history" }]);
    expect(await request("GET", "catalog?channel=team")).toEqual([502, { detail: "LUT catalog response is invalid" }]);
    expect(await request("GET", `previews?lut_id=${"a".repeat(129)}`))
      .toEqual([503, { detail: "A LUT preview page requires between 1 and 24 valid LUT IDs" }]);
    packageResponse = () => new Response(null, { status: 404 });
    expect(await request("POST", "install", identity))
      .toEqual([502, { detail: "LUT package download failed with status 404" }]);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 403 })));
    expect(await request("GET", "catalog?refresh=true"))
      .toEqual([403, { detail: "LUT catalog request failed with status 403" }]);
    expect(calls).toMatchObject({ invalidations: 0, downloads: [] });
  });

  test.each<[method: string, path: string, field: string, type: string, body?: unknown]>([
    ["GET", "catalog?limit=0", "limit", "greater_than_equal"],
    ["GET", "catalog?offset=-1", "offset", "greater_than_equal"],
    ["GET", "catalog?refresh=maybe", "refresh", "bool_parsing"],
    ["GET", "previews", "lut_id", "missing"],
    ["GET", `previews?${"lut_id=a&".repeat(25)}`, "lut_id", "too_long"],
    ["POST", "install", "lut_id", "string_too_short", { lut_id: "", revision_id: "r" }],
    ["POST", "install", "account_id", "string_too_long", { ...identity, account_id: "a".repeat(201) }],
    ["POST", "restore", "lut_id", "string_too_long", { ...identity, lut_id: "a".repeat(501) }],
  ])("%s %s rejects an invalid %s: %s", async (method, path, field, type, body) => {
    const [status, { detail }] = await request(method, path, body);
    expect(status).toBe(422);
    expect(detail).toMatchObject([{ loc: [method === "GET" ? "query" : "body", field], type }]);
    expect(requests).toEqual([]);
  });
});
