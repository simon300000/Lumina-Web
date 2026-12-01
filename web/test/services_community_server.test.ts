// SPDX-License-Identifier: AGPL-3.0-only

/** Runs the community code with a mock server on 127.0.0.1: token safety, failures and recovery. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { resetEnv, setEnv } from "../src/api/environ";
import { setPrintPhotoCodec } from "../src/api/print_photo_codec";
import { materialContentHashFromFileRecords } from "../src/api/routers/e2e_community";
import { captureCalibration, processOne, queueStore } from "../src/api/services/contribution_queue";
import { ContributionConnection, connection } from "../src/api/services/resource_contribution";
import { databaseLogSink, flushLogs, getLogger, setLogSink } from "../src/api/structured_logging";
import { MAX_BYTES } from "../src/core/contribution_queue";
import { setResourceContributionDeps } from "../src/core/resource_contribution_deps";
import { DB_NAME, transaction, withLock } from "../src/engine/db";
import { serializeError } from "../src/engine/errors";
import { changeUserFiles } from "../src/engine/user_files";
import { sendJson } from "./mocks/base";
import { COMMUNITY_PATH, CommunityServer } from "./mocks/community_server";

const API = "/api/contributions";
const KEY = "Brand/Red";
const PHOTO = btoa("photo");
let server: CommunityServer;

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function api(method: string, path: string, body?: unknown, signal = new AbortController().signal): Promise<Reply> {
  const url = new URL(path, "http://localhost");
  const response = await handleRequest({
    method, path: url.pathname, query: url.searchParams,
    headers: new Headers({ "X-Lumina-Contribution": "1", "Content-Type": "application/json" }),
    body: body === undefined ? null : { kind: "text", text: JSON.stringify(body) }, signal,
  });
  return { status: response.status, body: JSON.parse(response.body as string) as Record<string, unknown> };
}

async function login(): Promise<void> {
  const started = await api("POST", `${API}/connection`, {});
  expect(started).toMatchObject({ status: 200, body: { state: "pending", persistent: false, can_remember: false } });
  expect(started.body.connect_url).toBe(`${server.url}/#/studio-connect?code=${started.body.code as string}`);
  expect((await api("GET", `${API}/connection`)).body.state).toBe("pending");
  server.approve(started.body.code as string);
  expect((await api("GET", `${API}/connection`)).body).toMatchObject({ state: "connected", subject: "maker" });
}

async function submission(): Promise<Record<string, unknown>> {
  const prepared = await api("POST", `${API}/prepare`, { kind: "materials", key: KEY });
  expect(prepared.status).toBe(200);
  return {
    kind: "materials", key: KEY, fingerprint: prepared.body.fingerprint, name: "Red",
    product: { brand: "Brand", material_type: "PLA" }, consent: true, account_id: "maker",
    attribution: { relationship: "original" }, print_images: [PHOTO],
  };
}

const enable = () => api("PUT", `${API}/automatic`, { account_id: "maker", enabled: true, consent: true });
const uploadPath = (request: { method: string; path: string }) =>
  request.method === "POST" && request.path === `${COMMUNITY_PATH}/me/material-submissions`;
const queue = async () => (await api("GET", `${API}/queue`)).body.items as Record<string, unknown>[];

/** Wait for long timeouts only briefly, and return the requested times. */
function shortenTimeouts(): number[] {
  const real = globalThis.setTimeout;
  const requested: number[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0, ...args: []) => {
    if (ms >= 10_000) requested.push(ms);
    return real(fn, ms >= 10_000 ? 150 : ms, ...args);
  }) as typeof setTimeout);
  return requested;
}

/** Forget the connection like a reload. Saved data stays. */
function forgetConnection(): void {
  setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", "");
  connection.source();
  setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", server.baseUrl);
}

beforeAll(async () => {
  await changeUserFiles(async (files) => {
    await files.write(`materials/${KEY}/material.json`,
      '{"material_name":"Red","brand":"Brand","material_type":"PLA","schema_version":"1.1"}');
    await files.write(`materials/${KEY}/stage_A_parameters.json`, '{"parameters":{"k":1.0}}');
  });
  setResourceContributionDeps({
    resolveSavedMaterialDir: (key) => `materials/${key}`,
    resolveStageAParamsPath: (directory) => `${directory}/stage_A_parameters.json`,
    displayPayloadFromMaterialArchive: ({ material_name, brand, material_type }) => ({ material_name, brand, material_type }),
    measuredGradientPreview: () => ({}),
    pickerMetadataFromArchive: () => ({}),
    materialContentHashFromFileRecords,
    installedMaterials: () => [],
  });
  setPrintPhotoCodec({
    init: () => Promise.resolve(),
    open: () => ({ format: "PNG", isAnimated: false, width: 1, height: 1, load: () => null }),
    withBombWarningAsError: (fn) => fn(),
  });
});

beforeEach(async () => {
  server = new CommunityServer();
  await server.start();
  forgetConnection();
  await transaction("contributions", "readwrite", async (tx) => {
    for (const key of await tx.getAllKeys("contributions")) await tx.delete("contributions", key);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetEnv();
  await server.stop();
});

afterAll(() => setPrintPhotoCodec(null));

describe("the access token", () => {
  /** All text in all stores of all databases. */
  async function databaseText(): Promise<string> {
    const parts: string[] = [];
    const collect = async (value: unknown): Promise<void> => {
      if (value instanceof Blob) parts.push(await value.text());
      else if (ArrayBuffer.isView(value)) parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1"));
      else if (value !== null && typeof value === "object") for (const item of Object.values(value)) await collect(item);
      else parts.push(String(value));
    };
    for (const { name } of await indexedDB.databases()) {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error!);
      });
      for (const store of database.objectStoreNames) {
        const rows = await new Promise<unknown[]>((resolve) => {
          const request = database.transaction(store).objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result as unknown[]);
        });
        await collect(rows);
      }
      database.close();
    }
    return parts.join("\n");
  }

  test("is never saved, logged, returned or added to errors", async () => {
    server.tokenMarker = "TOKEN_SENTINEL_7d1f";
    const output: string[] = [];
    const remember = (...values: unknown[]) => { output.push(values.map(String).join(" ")); };
    for (const level of ["error", "warn", "debug", "log", "info"] as const) vi.spyOn(console, level).mockImplementation(remember);
    setLogSink(databaseLogSink);
    try {
      getLogger("test").warning("LOG_CONTROL");
      const replies: unknown[] = [];
      const call = async (...args: Parameters<typeof api>) => { replies.push(await api(...args)); };

      await login();
      await call("GET", `${API}/connection`);
      await call("PUT", `${API}/automatic`, { account_id: "maker", enabled: true, consent: true });
      replies.push(await captureCalibration("materials", KEY, { printImages: [PHOTO] }));
      await processOne();
      await call("GET", `${API}/queue`);
      await call("GET", `${API}/history`);
      await call("POST", `${API}/submit`, await submission());
      await call("PUT", "/api/community/materials/activity", {
        resource_id: "m", revision_id: "r", content_hash: "c", action: "liked", enabled: true, account_id: "maker",
      });
      const token = [...server.tokens.keys()][0]!;
      expect(token).toContain(server.tokenMarker);
      expect(server.requests.some((request) => request.headers.authorization === `Bearer ${token}`)).toBe(true);

      // A server that repeats the token in an error, and network failures.
      for (const status of [400, 403, 429, 500]) {
        const current = [...server.tokens.keys()].at(-1)!;
        server.inject({ kind: "status", status, body: JSON.stringify({ detail: `${"x".repeat(480)} Bearer ${current}!` }) });
        await call("GET", `${API}/history`);
        if (status === 403) await login();
      }
      for (const kind of ["drop", "truncate"] as const) {
        server.inject({ kind });
        await call("GET", `${API}/connection`);
      }
      server.inject({ kind: "drop" });
      const error = await connection.history().then(() => null, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      replies.push(serializeError(error), String((error as Error).stack));
      replies.push({ ...connection }, structuredClone({ ...connection, lock: null }));
      await call("DELETE", `${API}/connection`);

      await flushLogs();
      const stored = await databaseText();
      expect(stored).toContain("LOG_CONTROL"); // The search covers logs,
      expect(stored).toContain("stage_A_parameters"); // saved snapshots and receipts.
      expect(stored).toContain("sub-1");
      expect((await indexedDB.databases()).map(({ name }) => name)).toContain(DB_NAME);
      for (const text of [stored, output.join("\n"), JSON.stringify(replies)]) {
        expect(text).not.toContain(server.tokenMarker);
        expect(text).not.toContain("Bearer studio");
      }
      expect(JSON.stringify(replies)).toContain("Bearer ***!");
    } finally {
      setLogSink(() => undefined);
    }
  });

  test("stays in one connection: another tab or a reloaded page is not connected", async () => {
    await login();
    expect(await new ContributionConnection().status()).toMatchObject({ state: "disconnected" });
    forgetConnection();
    expect((await api("GET", `${API}/connection`)).body.state).toBe("disconnected");
  });

  test("is not sent to another server", async () => {
    await login();
    const other = new CommunityServer();
    await other.start();
    try {
      setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", other.baseUrl);
      expect((await api("GET", `${API}/connection`)).body.state).toBe("disconnected");
      expect((await api("GET", `${API}/history`)).status).toBe(401);
      expect(other.requests).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  test("is forgotten when it expires, and the user can connect again", async () => {
    await login();
    server.expire();
    expect(await api("GET", `${API}/connection`)).toMatchObject({
      status: 401, body: { detail: "Reconnect your material account and try again." },
    });
    expect((await api("GET", `${API}/connection`)).body.state).toBe("disconnected");
    await login();
    expect((await api("GET", `${API}/history`)).body).toEqual({ items: [] });
  });
});

describe("requests", () => {
  test("send only the headers that need permission, and no cookies", async () => {
    const init = vi.spyOn(globalThis, "fetch");
    await login();
    await api("POST", `${API}/submit`, await submission());
    expect(init.mock.calls.length).toBeGreaterThan(5);
    for (const [, options] of init.mock.calls) {
      expect(options).toMatchObject({
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      });
      const names = Object.keys(options!.headers as object).map((name) => name.toLowerCase());
      expect(names.every((name) => server.allowHeaders.includes(name)), names.join()).toBe(true);
    }
  });

  test("do not follow redirects", async () => {
    server.inject({ kind: "status", status: 307, headers: { Location: `${server.url}/other` } });
    expect((await api("POST", `${API}/connection`, {})).status).toBe(502);
    expect(server.requests.map((request) => request.path)).toEqual([`${COMMUNITY_PATH}/auth/studio/start`]);
  });

  test("report a server that does not answer", async () => {
    await login();
    const requested = shortenTimeouts();
    server.inject({ kind: "hang" });
    expect(await api("GET", `${API}/connection`)).toMatchObject({
      status: 502, body: { detail: "The material server could not be reached. Please retry." },
    });
    expect(requested).toContain(12_000);
    server.inject({ kind: "hang" }, uploadPath);
    expect((await api("POST", `${API}/submit`, await submission())).status).toBe(502);
    // The wait also includes time to send the package.
    expect(requested.some((ms) => ms > 45_000 && ms < 46_000)).toBe(true);
  });

  test("accept a slow reply that keeps sending data", async () => {
    const requested = shortenTimeouts();
    server.route("GET", new RegExp("/resources/luts/contributor$"), (_request, response) => {
      response.writeHead(200);
      const text = JSON.stringify({ contributor: { id: "slow", display_name: "Slow" } });
      [...text].forEach((char, index) => setTimeout(() => {
        response.write(char);
        if (index === text.length - 1) response.end();
      }, index * 10));
    });
    server["routes"].unshift(server["routes"].pop()!);
    const reference = { resource_id: "r", revision_id: "v", content_hash: "a".repeat(64) };
    expect((await api("POST", "/api/community/luts/contributor", reference)).body)
      .toEqual({ contributor: { id: "slow", display_name: "Slow" } });
    expect(requested.length).toBeGreaterThan(10);
  });

  test("stop reading a revision archive above 50 MiB", async () => {
    await login();
    server.materials.push({ material_id: "mat_1", revision_id: "rev_1", submission_id: "big", status: "pending" });
    let sent = 0;
    server.route("GET", /big\/archive$/, (_request, response) => {
      response.writeHead(200);
      const chunk = Buffer.alloc(1024 * 1024);
      const write = (): void => {
        while (!response.destroyed && sent < 200) {
          sent += 1;
          if (!response.write(chunk)) return void response.once("drain", write);
        }
        response.end();
      };
      write();
    });
    expect(await api("POST", `${API}/prepare-revision`, {
      kind: "materials", resource_id: "mat_1", revision_id: "rev_1", account_id: "maker",
    })).toMatchObject({ status: 413, body: { detail: "The revision archive exceeds the contribution limit." } });
    expect(sent).toBeLessThan(200);
  });
});

describe("submissions", () => {
  test("two identical submissions at the same time upload once", async () => {
    await login();
    const body = await submission();
    const results = await Promise.all([api("POST", `${API}/submit`, body), api("POST", `${API}/submit`, body)]);
    expect(results.map((result) => [result.status, result.body.status])).toEqual([[200, "pending"], [200, "pending"]]);
    expect(server.uploads).toHaveLength(1);
  });

  test("continue without another upload when a reply was lost", async () => {
    await login();
    const body = await submission();
    server.inject({ kind: "drop" }, uploadPath);
    expect((await api("POST", `${API}/submit`, body)).status).toBe(502);
    expect(server.uploads).toHaveLength(0);
    server.inject({ kind: "truncate" }, (request) => request.path.endsWith("/sub-1/submit"));
    expect((await api("POST", `${API}/submit`, body)).status).toBe(502);
    expect(await api("POST", `${API}/submit`, body)).toMatchObject({ status: 200, body: { status: "pending" } });
    expect(server.uploads).toHaveLength(1);
  });

  test("finish when the page cancels its request, as before", async () => {
    await login();
    const body = await submission();
    const controller = new AbortController();
    server.inject({ kind: "delay", ms: 50 }, uploadPath);
    const result = api("POST", `${API}/submit`, body, controller.signal);
    await vi.waitFor(() => expect(server.requests.some(uploadPath)).toBe(true));
    controller.abort();
    expect((await result).status).toBe(200);
    expect(server.materials[0]).toMatchObject({ status: "pending" });
  });

  test("logout waits for a running submission", async () => {
    await login();
    const body = await submission();
    server.inject({ kind: "delay", ms: 30 }, uploadPath);
    const order: string[] = [];
    await Promise.all([
      api("POST", `${API}/submit`, body).then(({ status }) => order.push(`submit ${status}`)),
      vi.waitFor(() => expect(server.requests.some(uploadPath)).toBe(true))
        .then(() => api("DELETE", `${API}/connection`)).then(({ status }) => order.push(`logout ${status}`)),
    ]);
    expect(order).toEqual(["submit 200", "logout 200"]);
    expect(server.tokens.size).toBe(0);
  });
});

describe("queue", () => {
  const capture = () => captureCalibration("materials", KEY, { printImages: [PHOTO] });

  test("continues after a reload, once the user connects again", async () => {
    await login();
    await enable();
    await capture();
    const before = await queue();
    forgetConnection();
    expect(await queue()).toEqual(before);
    await processOne();
    expect(server.uploads).toHaveLength(0);
    expect((await queue())[0]).toMatchObject({ state: "queued", attempts: 0 });
    await login();
    await processOne();
    expect((await queue())[0]).toMatchObject({ state: "received", attempts: 1 });
    expect(JSON.parse((await queue())[0]!.receipt as string)).toMatchObject({ submission_id: "sub-1", status: "pending" });
    expect(await transaction("contributions", "readonly", (tx) => tx.getAllKeys("contributions")))
      .not.toContain(`snapshot/${(await queue())[0]!.id as string}`);
  });

  test("sends a job again when the page closed during the upload", async () => {
    await login();
    await enable();
    const job = await capture();
    expect(await queueStore().claim(server.baseUrl, "maker")).toBe((job as { id: string }).id);
    expect((await queue())[0]).toMatchObject({ state: "sending" });
    forgetConnection();
    await login();
    await processOne();
    expect((await queue())[0]).toMatchObject({ state: "received", attempts: 2 });
  });

  test("only one tab sends jobs", async () => {
    await login();
    await enable();
    await capture();
    await withLock("contribution-worker", async () => {
      await processOne();
      expect((await queue())[0]).toMatchObject({ state: "queued", attempts: 0 });
    });
    await Promise.all([processOne(), processOne()]);
    expect(server.uploads).toHaveLength(1);
  });

  test("waits after rate limits and keeps a pause during an upload", async () => {
    await login();
    await enable();
    await capture();
    server.inject({ kind: "status", status: 429, body: '{"detail":"slow"}' }, uploadPath);
    await processOne();
    expect((await queue())[0]).toMatchObject({ state: "queued", reason: "upload", attempts: 1 });
    await processOne();
    expect((await queue())[0]).toMatchObject({ attempts: 1 });
    const [job] = await queue();
    expect((job!.next_attempt as number) - Date.now() / 1000).toBeGreaterThan(55);
    await api("POST", `${API}/queue/${job!.id as string}`, { action: "retry", account_id: "maker" });
    server.inject({ kind: "delay", ms: 500 }, uploadPath).inject({ kind: "drop" }, (request) => request.path.endsWith("/submit"));
    const running = processOne();
    await vi.waitFor(async () => expect((await queue())[0]!.state).toBe("sending"));
    await queueStore().pause(server.baseUrl);
    await running;
    expect((await queue())[0]).toMatchObject({ state: "paused", attempts: 2 });
  });

  test("keeps the saved calibration when the queue or the storage is full", async () => {
    await login();
    await enable();
    const failed = { state: "needs_attention", reason: "snapshot_failed" };
    await capture();
    const [job] = await queue();
    const row = await transaction("contributions", "readwrite", async (tx) => {
      const record = (await tx.get<Record<string, unknown>>("contributions", `job/${job!.id as string}`))!;
      await tx.put("contributions", { ...record, fingerprint: "old", snapshot_bytes: MAX_BYTES - 10 });
      return record;
    });
    expect(await capture()).toEqual(failed);
    await transaction("contributions", "readwrite", (tx) => tx.put("contributions", { ...row, fingerprint: "old" }));
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(await capture()).toEqual(failed);
    expect(await api("PUT", `${API}/automatic`, { account_id: "maker", enabled: false })).toMatchObject({
      status: 503, body: { detail: "The contribution queue is unavailable. Check local storage and retry." },
    });
    put.mockRestore();
    expect(await queue()).toHaveLength(1);
    expect(await capture()).toMatchObject({ state: "queued" });
  });

  test("reports a damaged snapshot and does not upload it", async () => {
    await login();
    await enable();
    const { id } = await capture() as { id: string };
    await transaction("contributions", "readwrite", (tx) =>
      tx.put("contributions", { key: `snapshot/${id}`, snapshot: new Blob(["damaged"]) }));
    expect((await api("GET", `${API}/queue/${id}/prepare`)).status).toBe(422);
    await processOne();
    expect((await queue())[0]).toMatchObject({ state: "needs_review", reason: "snapshot" });
    expect(server.uploads).toHaveLength(0);
  });
});

test("likes, history and reports", async () => {
  await login();
  const reference = { resource_id: "mat", revision_id: "rev", content_hash: "a".repeat(64) };
  expect((await api("PUT", "/api/community/materials/activity", {
    ...reference, action: "saved", enabled: true, account_id: "maker",
  })).body).toMatchObject({ item: { saved: true, liked: false }, subject: "maker" });
  expect((await api("GET", "/api/community/materials/mine")).body).toMatchObject({
    items: [{ resource_id: "mat", saved: true }], subject: "maker",
  });
  expect((await api("POST", "/api/community/materials/reports", {
    ...reference, account_id: "maker", request_id: "0".repeat(32), category: "other", message: "Something is wrong",
  })).status).toBe(200);
  expect((await api("GET", "/api/community/reports")).body).toMatchObject({ items: [{ report_id: "r1" }] });
  expect(await connection.recordDownload("materials", { material_id: "mat", revision_id: "rev", content_hash: "c" }, "maker"))
    .toBe(true);
  expect(await connection.recordDownload("materials", { material_id: "mat", revision_id: "rev", content_hash: "c" }, "other"))
    .toBe(false);
  expect(await connection.recordDownload("materials", {}, null)).toBeNull();
});

test("public counts use the resource catalog, or the account server without a static catalog", async () => {
  const snapshot = vi.fn(() => ({ items: [], stats_source: "snapshot" }));
  let isStatic = true;
  setResourceContributionDeps({
    registryUrl: (kind) => `http://127.0.0.1/${kind}`, isStaticCatalog: () => isStatic, snapshotActivity: snapshot,
  });
  const path = "/api/community/luts/activity?resource_id=a&resource_id=b%20c";
  expect((await api("GET", path)).body).toEqual({ items: [], stats_source: "snapshot", subject: null });
  expect(snapshot).toHaveBeenCalledWith({ base: "http://127.0.0.1/luts", kind: "luts", ids: ["a", "b c"] });
  expect(server.requests).toEqual([]);
  isStatic = false;
  server.route("GET", /\/resources\/luts\/activity$/, (_request, response) => sendJson(response, 200, { items: [1] }));
  await login();
  expect((await api("GET", path)).body).toEqual({ items: [1], subject: "maker" });
  const request = server.requests.at(-1)!;
  expect(new URL(request.path, server.url).searchParams.getAll("resource_id")).toEqual(["a", "b c"]);
  expect(request.headers.authorization).toBeUndefined(); // The counts are public.
  const failed = { status: 502, body: { detail: "The public activity snapshot could not be loaded." } };
  for (const fault of [{ kind: "status", status: 500 }, { kind: "drop" }, { kind: "status", status: 200, body: "x" }] as const) {
    server.inject(fault);
    expect(await api("GET", path)).toEqual(failed);
  }
  setEnv("LUMINA_CONTRIBUTION_REGISTRY_URL", "");
  expect((await api("GET", path)).status).toBe(503);
  expect((await api("GET", `${API}/connection`)).body.state).toBe("unavailable");
});
