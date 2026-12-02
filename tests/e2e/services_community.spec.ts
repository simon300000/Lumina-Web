// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Community login, submissions and queue with a mock server on 127.0.0.1. The address is set with a route
 * that only exists in the test build (`/api/e2e/env`).
 */
import { randomBytes } from "node:crypto";
import { CommunityServer } from "../../web/test/mocks/community_server";
import { encodedForms, findSecret } from "../../web/test/mocks/token_search";
import { type Page, apiJson, engineOf, expect, openApp, test as base } from "./services_fixtures";
import { useLocalCatalog } from "./local_catalog";

const API = "/api/contributions";
const KEY = "Brand/Red";
/** A 1×1 PNG. */
const PHOTO = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Unique in each run. The other characters of the token change when they are encoded. */
const SECRET = randomBytes(16).toString("hex");

const test = base.extend<{ community: CommunityServer; consoleText: string[] }>({
  // eslint-disable-next-line no-empty-pattern
  community: async ({}, use) => {
    const server = new CommunityServer();
    server.tokenMarker = `"${SECRET}" /+=&%~!*'()`;
    await server.start();
    await use(server);
    await server.stop();
  },
  consoleText: async ({ page }, use) => {
    const text: string[] = [];
    page.on("console", (message) => text.push(message.text()));
    page.on("worker", (worker) => worker.on("console", (message) => text.push(message.text())));
    await use(text);
  },
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

function call(page: Page, method: string, path: string, json?: unknown): Promise<Reply> {
  return page.evaluate(async ([requestMethod, url, body]) => {
    const response = await fetch(url as string, {
      method: requestMethod as string,
      headers: { "X-Lumina-Contribution": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }, [method, path, json] as unknown[]);
}

/** Use the mock server in this page's engine. It must be called again after a reload. */
async function connectMock(page: Page, community: CommunityServer): Promise<void> {
  await apiJson(page, "PUT", "/api/e2e/env", { LUMINA_CONTRIBUTION_REGISTRY_URL: community.baseUrl });
  await apiJson(page, "POST", "/api/e2e/community/setup");
}

async function login(page: Page, community: CommunityServer): Promise<void> {
  const { body } = await call(page, "POST", `${API}/connection`, {});
  community.approve(body.code as string);
  expect((await call(page, "GET", `${API}/connection`)).body).toMatchObject({ state: "connected", subject: "maker" });
}

async function createMaterial(page: Page): Promise<void> {
  await apiJson(page, "POST", "/api/e2e/library", {
    [`materials/${KEY}/material.json`]: '{"material_name":"Red","brand":"Brand","material_type":"PLA"}',
    [`materials/${KEY}/stage_A_parameters.json`]: '{"parameters":{"k":1.0}}',
  });
}

const getQueue = async (page: Page) =>
  (await call(page, "GET", `${API}/queue`)).body as { enabled: boolean; items: Record<string, unknown>[] };

/** Everything the page saved: all databases, OPFS files, web storage, caches and cookies. */
function readStorage(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const parts: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), document.cookie];
    const collect = async (value: unknown): Promise<void> => {
      if (value instanceof Blob) parts.push(await value.text());
      else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) parts.push(new TextDecoder().decode(value));
      else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          parts.push(key);
          await collect(item);
        }
      } else parts.push(String(value));
    };
    const result = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    for (const { name } of await indexedDB.databases()) {
      const database = await result(indexedDB.open(name!));
      for (const store of database.objectStoreNames) {
        parts.push(`store ${name!}/${store}`);
        const objects = database.transaction(store).objectStore(store);
        const [keys, rows] = await Promise.all([result(objects.getAllKeys()), result(objects.getAll())]);
        await collect(keys);
        await collect(rows);
      }
      database.close();
    }
    const readDirectory = async (directory: FileSystemDirectoryHandle): Promise<void> => {
      for await (const [name, handle] of directory as unknown as AsyncIterable<[string, FileSystemHandle]>) {
        parts.push(`file ${name}`);
        if (handle.kind === "directory") await readDirectory(handle as FileSystemDirectoryHandle);
        else await (handle as FileSystemFileHandle).getFile().then((file) => file.text()).then((text) => parts.push(text));
      }
    };
    await readDirectory(await navigator.storage.getDirectory());
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        parts.push(request.url, JSON.stringify([...request.headers]));
        if (!/\.(js|wasm|css|png|woff2|json)$/.test(new URL(request.url).pathname)) {
          parts.push(await (await cache.match(request))!.text());
        }
      }
    }
    return parts.join("\n");
  });
}

let stopCatalog: (() => Promise<void>) | null = null;

test.beforeEach(async ({ page, site, community, consoleText, localProxy }) => {
  expect(consoleText).toEqual([]);
  await openApp(page, site);
  // Saved materials make the app look up the public material catalog: use an empty one on this machine.
  stopCatalog = await useLocalCatalog(page, localProxy);
  await connectMock(page, community);
});

test.afterEach(async () => {
  await stopCatalog?.();
  stopCatalog = null;
});

test("connects in the settings with the code shown to the user", async ({ page, context, community }) => {
  // The welcome tutorial and the announcement cover the page on a first visit.
  const startup = page.locator('[aria-labelledby="tutorial-welcome-title"], [aria-label="版本更新"]');
  for (let count = 0; count < 2; count += 1) {
    await startup.first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(startup).toHaveCount(1 - count, { timeout: 5_000 }).catch(() => undefined);
  }
  // Other parts of the app may still be missing, and report that.
  await page.addLocatorHandler(page.getByRole("button", { name: "本次不再提示" }), (button) => button.click());
  await page.getByTestId("header-menu-button").click();
  await page.getByRole("menuitem", { name: "设置", exact: true }).or(page.getByRole("button", { name: "设置", exact: true }))
    .first().click();
  await page.getByRole("button", { name: "常规", exact: true }).click();
  await page.getByRole("button", { name: "连接社区账号" }).click();
  const dialog = page.getByRole("dialog", { name: "社区账号" });
  await dialog.getByRole("button", { name: "连接社区账号" }).click();
  await expect(dialog.getByText("CODE1")).toBeVisible();

  const [approval] = await Promise.all([
    context.waitForEvent("page"),
    dialog.getByRole("link", { name: "打开耗材库" }).click(),
  ]);
  await expect(approval).toHaveURL(`${community.url}/#/studio-connect?code=CODE1`);
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(approval.getByText("Approved")).toBeVisible();
  await approval.close();

  // The app checks the status itself.
  await expect(dialog.getByText("已连接社区账号")).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByText("Maker")).toBeVisible();
  await dialog.getByRole("button", { name: "断开连接" }).click();
  await expect(dialog.getByRole("button", { name: "连接社区账号" })).toBeVisible();
  expect(community.tokens.size).toBe(0);
});

test("after a reload the queue is still there, but the user must connect again", async ({ page, community }) => {
  await createMaterial(page);
  await login(page, community);
  expect(await call(page, "PUT", `${API}/automatic`, { account_id: "maker", enabled: true, consent: true }))
    .toMatchObject({ status: 200, body: { enabled: true, account_id: "maker", items: [] } });
  const capture = { kind: "materials", key: KEY, print_images: [PHOTO] };
  expect(await apiJson(page, "POST", "/api/e2e/community/capture", capture)).toMatchObject({ state: "queued" });
  const before = await getQueue(page);
  expect(before.items).toHaveLength(1);

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await connectMock(page, community);
  expect((await call(page, "GET", `${API}/connection`)).body).toMatchObject({ state: "disconnected", persistent: false });
  expect(await call(page, "GET", `${API}/history`)).toMatchObject({ status: 401 });
  expect(await getQueue(page)).toEqual(before);
  await apiJson(page, "POST", "/api/e2e/community/process-one");
  expect(await getQueue(page)).toEqual(before);
  expect(community.uploads).toHaveLength(0);

  // Another tab has the same queue and its own connection.
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await connectMock(other, community);
  await login(page, community);
  expect((await call(other, "GET", `${API}/connection`)).body.state).toBe("disconnected");
  expect(await getQueue(other)).toEqual(before);
  await apiJson(page, "POST", "/api/e2e/community/process-one");
  expect((await getQueue(other)).items[0]).toMatchObject({ state: "received", attempts: 1 });
  expect(community.uploads).toHaveLength(1);
  expect(community.materials[0]).toMatchObject({ status: "pending" });
});

test("submits a calibration and keeps the token out of all storage and logs", async ({ page, community, consoleText }) => {
  await createMaterial(page);
  await login(page, community);
  const { body: prepared } = await call(page, "POST", `${API}/prepare`, { kind: "materials", key: KEY });
  const request = {
    kind: "materials", key: KEY, fingerprint: prepared.fingerprint, name: "Red",
    product: { brand: "Brand", material_type: "PLA" }, consent: true, account_id: "maker",
    attribution: { relationship: "original" },
  };
  const refused = await call(page, "POST", `${API}/submit`, { ...request, print_images: [btoa("no image")] });
  expect(refused.status).toBe(422);
  expect(await call(page, "POST", `${API}/submit`, { ...request, print_images: [PHOTO] }))
    .toMatchObject({ status: 200, body: { status: "pending", kind: "materials" } });
  expect(community.uploads).toHaveLength(1);
  expect(await call(page, "PUT", "/api/community/materials/activity", {
    resource_id: "m", revision_id: "r", content_hash: "c", action: "liked", enabled: true, account_id: "maker",
  })).toMatchObject({ status: 200, body: { item: { liked: true } } });
  await call(page, "PUT", `${API}/automatic`, { account_id: "maker", enabled: true, consent: true });
  await apiJson(page, "POST", "/api/e2e/community/capture", { kind: "materials", key: KEY, print_images: [] });

  const token = [...community.tokens.keys()][0]!;
  expect(token).toContain(community.tokenMarker);
  expect(community.requests.some((entry) => entry.headers.authorization === `Bearer ${token}`)).toBe(true);
  expect(community.requests.every((entry) => entry.headers.cookie === undefined)).toBe(true);
  community.inject({ kind: "status", status: 429, body: JSON.stringify({ detail: `Slow down, ${token}` }) });
  const limited = await call(page, "GET", `${API}/history`);
  expect(limited).toEqual({ status: 429, body: { detail: "Slow down, ***" } });
  // Browsers may repeat a request when the connection closes before a reply, so send part of one.
  community.inject({ kind: "truncate" });
  expect((await call(page, "GET", `${API}/history`)).status).toBe(502);
  // The server may also repeat the token in other forms, in errors and in other replies.
  const forms = encodedForms(token);
  const replies: string[] = [];
  for (const form of forms) {
    community.inject({ kind: "status", status: 429, body: JSON.stringify({ detail: form }) });
    const reply = await call(page, "GET", `${API}/history`);
    expect(reply.status).toBe(429);
    expect(reply.body.detail).toContain("***");
    replies.push(JSON.stringify(reply));
  }
  community.materials.push({ revision_id: "echo", status: "pending", note: forms });
  replies.push(JSON.stringify(await call(page, "GET", `${API}/history`)));
  expect(replies.at(-1)).toContain('"note":["***"');
  community.materials.pop();

  // Redirects are not followed, not even to a server that allows everything.
  const target = new CommunityServer();
  await target.start();
  for (const status of [301, 302, 303, 307, 308]) {
    for (const [method, path, body] of [
      ["GET", `${API}/connection`, undefined],
      ["PUT", "/api/community/materials/activity", {
        resource_id: "m", revision_id: "r", content_hash: "c", action: "liked", enabled: true, account_id: "maker",
      }],
    ] as const) {
      const matches = (entry: { method: string; path: string }) =>
        entry.method === method && /\/(status|activity)$/.test(entry.path);
      const count = community.requests.length;
      community.inject({ kind: "status", status, headers: { Location: `${target.baseUrl}/auth/studio/status` } }, matches);
      const reply = await call(page, method, path, body);
      expect(reply).toMatchObject({ status: 502 });
      replies.push(JSON.stringify(reply));
      const sent = community.requests.slice(count).filter(matches);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((entry) => entry.headers.authorization === `Bearer ${token}`)).toBe(true);
    }
  }
  expect([target.requests, target.preflights]).toEqual([[], []]);
  await target.stop();

  const { text } = await apiJson<{ text: string }>(page, "GET", "/api/e2e/community/connection-object");
  await page.waitForTimeout(1000); // Log lines are saved after half a second.

  const stored = await readStorage(page);
  // The search covers the log, the queue and its saved snapshots.
  for (const control of ["Slow down, ***", "store lumina-web/contributions", "snapshot.json"]) {
    expect(stored).toContain(control);
  }
  for (const content of [stored, consoleText.join("\n"), text, replies.join("\n")]) {
    expect(findSecret(content, SECRET)).toEqual([]);
    expect(content).not.toContain("Bearer studio");
  }
});

test("needs only the CORS permissions of the original requests", async ({ page, community, browserName }) => {
  // Playwright's WebKit never sends preflights. It does check the origin.
  const sendsPreflights = browserName !== "webkit";
  await createMaterial(page);
  await login(page, community);
  const { body: prepared } = await call(page, "POST", `${API}/prepare`, { kind: "materials", key: KEY });
  expect((await call(page, "POST", `${API}/submit`, {
    kind: "materials", key: KEY, fingerprint: prepared.fingerprint, name: "Red",
    product: { brand: "Brand", material_type: "PLA" }, consent: true, account_id: "maker",
    attribution: { relationship: "original" }, print_images: [PHOTO],
  })).status).toBe(200);
  const reference = { resource_id: "m", revision_id: "r", content_hash: "c".repeat(64) };
  await call(page, "PUT", "/api/community/luts/activity", {
    ...reference, action: "saved", enabled: true, account_id: "maker",
  });

  const asked = new Map(community.preflights.map((entry) => [
    `${String(entry.headers["access-control-request-method"])} ${entry.path.split("/v1")[1]!.split("?")[0]!}`,
    String(entry.headers["access-control-request-headers"]).split(",").map((name) => name.trim().toLowerCase()).sort(),
  ]));
  if (sendsPreflights) {
    expect(asked.get("GET /auth/studio/status")).toEqual(["authorization", "x-csrf-token"]);
    expect(asked.get("POST /me/material-submissions")).toEqual(["authorization", "x-csrf-token"]);
    expect(asked.get("POST /me/material-submissions/sub-1/submit")).toEqual(["authorization", "content-type", "x-csrf-token"]);
    expect(asked.get("PUT /me/resources/luts/activity")).toEqual(["authorization", "content-type", "x-csrf-token"]);
  }
  // Public requests without a body are simple requests.
  expect([...asked.keys()].some((name) => name.includes("/auth/studio/start"))).toBe(false);
  const upload = community.uploads[0]!.body.toString("latin1");
  expect(upload).toContain('name="archive"; filename="material.zip"');

  // Without permission, the request fails. It is not sent in another way.
  community.requests.length = 0;
  if (sendsPreflights) {
    community.allowHeaders = ["content-type"];
    expect(await call(page, "POST", "/api/community/materials/reports", {
      ...reference, account_id: "maker", request_id: "0".repeat(32), category: "other", message: "Something is wrong",
    })).toEqual({ status: 502, body: { detail: "The material server could not be reached. Please retry." } });
    expect(community.requests).toEqual([]);
  }
  community.allowOrigin = null;
  expect((await call(page, "GET", `${API}/connection`)).status).toBe(502);
  expect(community.requests.filter((entry) => entry.method !== "GET")).toEqual([]);
});

interface TimerScope {
  /** Every time limit that was set (ms). */
  limits: number[];
  running: Map<number, { ms: number; run: () => void }>;
}

/**
 * Keep the time limits of the requests (12 s, or 45 s and the upload time) from running out, so that a test can do
 * that itself without waiting. `page.clock` does not change Workers. Other timers, such as the 30 s of the queue,
 * keep running.
 */
async function holdTimeLimits(page: Page) {
  const engine = await engineOf(page);
  await engine.evaluate(() => {
    const scope = self as unknown as TimerScope;
    const [set, clear] = [self.setTimeout.bind(self), self.clearTimeout.bind(self)];
    scope.limits = [];
    scope.running = new Map();
    let nextId = -1;
    self.setTimeout = ((run: () => void, ms: number) => {
      if (ms !== 12_000 && !(ms >= 45_000)) return set(run, ms);
      scope.limits.push(ms);
      scope.running.set(nextId, { ms, run });
      return nextId--;
    }) as typeof self.setTimeout;
    self.clearTimeout = ((id?: number) => {
      if (id === undefined || !scope.running.delete(id)) clear(id);
    }) as typeof self.clearTimeout;
  });
  return {
    all: () => engine.evaluate(() => (self as unknown as TimerScope).limits),
    running: () => engine.evaluate(() => [...(self as unknown as TimerScope).running.values()].map(({ ms }) => ms)),
    /** The time of the only limit is over. */
    expire: () => engine.evaluate(() => {
      const { running } = self as unknown as TimerScope;
      if (running.size !== 1) throw new Error(`${running.size} time limits are running`);
      const [id, { run }] = [...running][0]!;
      running.delete(id);
      run();
    }),
  };
}

const UNREACHABLE = { status: 502, body: { detail: "The material server could not be reached. Please retry." } };

// These check when a request stops in a real browser. They do not make the limits the same as in httpx: until the
// reply headers, one limit covers connecting, uploading and waiting (see `idleTimeoutMs` in api/httpx.ts).
for (const failure of ["none", "disconnected", "no reply headers", "unfinished reply"] as const) {
  test(`time limits of an upload: ${failure}`, async ({ page, community }) => {
    await createMaterial(page);
    await login(page, community);
    const { body: prepared } = await call(page, "POST", `${API}/prepare`, { kind: "materials", key: KEY });
    const submit = () => call(page, "POST", `${API}/submit`, {
      kind: "materials", key: KEY, fingerprint: prepared.fingerprint, name: "Red",
      product: { brand: "Brand", material_type: "PLA" }, consent: true, account_id: "maker",
      attribution: { relationship: "original" }, print_images: [PHOTO],
    });
    const timers = await holdTimeLimits(page);
    let failing = failure !== "none";
    const isUpload = (entry: { method: string; path: string }) =>
      entry.method === "POST" && entry.path.endsWith("/me/material-submissions");
    const uploads = () => community.requests.filter(isUpload);
    // Browsers may repeat a request after a disconnect.
    const fail = (fault: Parameters<CommunityServer["inject"]>[0]) =>
      community.inject(fault, (entry) => failing && isUpload(entry), Infinity);
    if (failure === "disconnected") fail({ kind: "drop" });
    if (failure === "no reply headers") fail({ kind: "hang" });
    if (failure === "unfinished reply") fail({ kind: "drip", parts: ['{"par'], ms: 0, end: false });

    if (failing) {
      let reply: Reply | undefined;
      const sent = submit().then((value) => { reply = value; });
      if (failure !== "disconnected") {
        // The server has the whole upload. The upload time is part of the limit only until the reply headers.
        await expect.poll(() => uploads().length).toBe(1);
        const limit = expect.poll(timers.running);
        if (failure === "unfinished reply") await limit.toEqual([45_000]);
        else {
          await limit.toEqual([expect.any(Number)]);
          const [ms] = await timers.running();
          expect(ms).toBeGreaterThan(45_000);
          expect(ms).toBeLessThanOrEqual(45_000 + uploads()[0]!.body.length / 16);
        }
        expect(reply).toBeUndefined();
        await timers.expire();
      }
      await sent;
      expect(reply).toEqual(UNREACHABLE);
      expect(uploads().length).toBeGreaterThan(0);
      if (failure !== "disconnected") expect(uploads()).toHaveLength(1);
      expect(community.uploads).toEqual([]);
      expect(await timers.running()).toEqual([]);
      failing = false;
    }

    // Without a failure, or when the user tries again afterwards, it works and no limit is left.
    expect(await submit()).toMatchObject({ status: 200, body: { status: "pending", kind: "materials" } });
    expect(community.uploads).toHaveLength(1);
    expect(await timers.running()).toEqual([]);
    const all = await timers.all();
    expect(all).toEqual(expect.arrayContaining([12_000, 45_000]));
    const size = uploads().at(-1)!.body.length;
    expect(all.some((ms) => ms > 45_000 && ms <= 45_000 + size / 16)).toBe(true);
  });
}
