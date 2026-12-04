// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Public catalogs and packages in real browsers (plan 5.2), with a mirror on this machine.
 *
 * Every test has its own browser context, and so its own IndexedDB. All other hosts are refused by `LocalProxy`.
 * The expected status codes and texts are those of upstream ec3df716. The limits below were set before any
 * result was seen.
 */
import { crc32, deflateSync } from "node:zlib";
import { writeZip } from "../../web/src/lib/zip";
import { api, expect, openApp, test as base, type Page, type Site } from "./fixtures";
import {
  LUT_CATALOG, LUT_FILE, LUT_ID, LUT_MANIFEST, MATERIAL_CATALOG, MATERIAL_ID, MIB, Mirror, type Reply, type Resource,
  declareSize, lutEntries, makeLut, makeMaterial, materialFiles, publish, publishPreview, sha256, withPackage,
} from "./registry_mirror";

/** The mirror offers this much. */
const STREAM_BYTES = 1024 * MIB;
/** It may send this much more than the limit of the app: data that is already on its way, in all buffers. */
const IN_FLIGHT_BYTES = 64 * MIB;


const test = base.extend<{ mirror: Mirror }>({
  // eslint-disable-next-line no-empty-pattern
  mirror: async ({ localProxy }, use) => {
    const mirror = new Mirror();
    await mirror.start();
    // The page reaches the mirror through the proxy of the shared fixtures.
    localProxy.allowedPorts.add(mirror.port);
    await use(mirror);
    localProxy.allowedPorts.delete(mirror.port);
    await mirror.stop();
  },
});

// --- Helpers -----------------------------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Result {
  status: number;
  body: any;
}

async function call(page: Page, method: string, path: string, json?: unknown): Promise<Result> {
  const { status, text } = await api(page, method, path, json);
  return { status, body: JSON.parse(text) };
}

async function ok(page: Page, method: string, path: string, json?: unknown): Promise<any> {
  const { status, body } = await call(page, method, path, json);
  expect(status, `${method} ${path}: ${JSON.stringify(body)}`).toBe(200);
  return body;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Connect the modules that are not ported yet. Every new engine needs this. */
const connect = (page: Page) => ok(page, "POST", "/api/e2e/registry/connect");

/** Load the page again, with a new engine. The saved source is used from the start. */
async function reopen(page: Page, site: Site): Promise<void> {
  await openApp(page, site);
  await connect(page);
}

/** Open the app and select the mirror, without checking the mirror's catalogs. */
async function openWithMirror(page: Page, site: Site, url: string): Promise<void> {
  await openApp(page, site);
  const { source_settings: settings } = await ok(page, "PUT", "/api/resources/source", { mode: "mirror", mirror_url: url });
  expect(settings).toMatchObject({ mode: "mirror", mirror_url: url, error: null, urls: { materials: url, luts: url } });
  await connect(page);
}

const lutCatalog = (page: Page, refresh = false) => call(page, "GET", `/api/lut-registry/catalog?refresh=${refresh}`);
const materialCatalog = (page: Page, refresh = false) => call(page, "GET", `/api/material-sync/catalog?refresh=${refresh}`);

async function refreshCatalogs(page: Page): Promise<void> {
  for (const result of [await lutCatalog(page, true), await materialCatalog(page, true)]) {
    expect(result, "a refreshed catalog").toMatchObject({ status: 200, body: { cached: false } });
  }
}

const installLut = (page: Page, revision = 1) =>
  call(page, "POST", "/api/lut-registry/install", { lut_id: LUT_ID, revision_id: `rev-${revision}` });

function installMaterial(page: Page, { entry }: Resource): Promise<Result> {
  const { package_url, package_sha256, material_id, revision_id } = entry;
  return call(page, "POST", "/api/material-sync/install-from-registry", {
    package_url, package_sha256, material_id, revision_id,
  });
}

/** All files of the user's library, read directly from IndexedDB: path → SHA-256. */
function library(page: Page): Promise<Record<string, string>> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("lumina-web");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    const files = await new Promise<{ path: string; blob: Blob }[]>((resolve, reject) => {
      const request = database.transaction("user_files").objectStore("user_files").getAll();
      request.onsuccess = () => resolve(request.result as { path: string; blob: Blob }[]);
      request.onerror = () => reject(request.error!);
    });
    const result: Record<string, string> = {};
    for (const { path, blob } of files) {
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
      result[path] = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    database.close();
    return result;
  });
}

/** The hashes of the saved resource files, sorted, without the two indexes. */
const resourceHashes = (files: Record<string, string>): string[] =>
  Object.entries(files).filter(([path]) => !path.endsWith("/index.json")).map(([, hash]) => hash).sort();

const expectedHashes = (...resources: Resource[]): string[] => resources.flatMap(({ files }) => files).sort();

async function expectInstalled(page: Page, luts: Resource[], materials: Resource[], message: string): Promise<void> {
  const lutStatus = await ok(page, "GET", "/api/lut-registry/status");
  expect(lutStatus, `${message}: LUT status`).toMatchObject({
    installed_count: luts.length, synced_count: luts.length, local_lut_count: luts.length,
  });
  const revisions = luts.map(({ entry }) => expect.objectContaining({ revision_id: entry.revision_id, available: true }));
  if (luts.length > 0) expect(lutStatus.history[0].revisions, `${message}: LUT revisions`).toEqual(revisions);
  const materialStatus = await ok(page, "GET", "/api/material-sync/status");
  expect(materialStatus, `${message}: material status`).toMatchObject(
    materials.length === 0
      ? { installed_count: 0 }
      : {
          installed_count: 1,
          index_state: "ready",
          installed: [{ material_id: MATERIAL_ID, local_exists: true, material_file_exists: true, source: "catalog" }],
        },
  );
  expect(resourceHashes(await library(page)), `${message}: saved files`).toEqual(expectedHashes(...luts, ...materials));
}

const NETWORK_ERROR = { status: 502, body: { detail: { code: "material_registry_network" } } };
const PACKAGE_ERROR = { status: 422, body: { detail: { code: "material_registry_package_invalid" } } };
const lutError = (status: number, detail: string | RegExp) =>
  ({ status, body: { detail: typeof detail === "string" ? detail : expect.stringMatching(detail) } });

// --- Clock -------------------------------------------------------------------------------------------------

/**
 * `page.clock` does not change Workers, and the engine is one. This code runs in the engine's Worker before the
 * unchanged engine file. It moves the clock and only replaces timers of one hour or more.
 */
const CLOCK = `
  const RealDate = Date, realNow = Date.now, realPerformanceNow = performance.now.bind(performance);
  const realSetTimeout = setTimeout, realClearTimeout = clearTimeout;
  const timers = new Map();
  let offset = 0, nextId = -1;
  const now = () => realNow.call(RealDate) + offset;
  self.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    get: (target, key) => (key === "now" ? now : Reflect.get(target, key)),
  });
  performance.now = () => realPerformanceNow() + offset;
  self.setTimeout = (callback, delay = 0, ...args) => {
    if (delay < 3600000) return realSetTimeout(callback, delay, ...args);
    timers.set(nextId, { due: now() + delay, run: () => callback(...args) });
    return nextId--;
  };
  self.clearTimeout = (id) => (id < 0 ? void timers.delete(id) : realClearTimeout(id));
  const channel = new BroadcastChannel("e2e-clock");
  channel.onmessage = ({ data }) => {
    if (data.advance === undefined) return;
    offset += data.advance;
    for (const [id, timer] of [...timers]) {
      if (timer.due > now() || !timers.delete(id)) continue;
      timer.run();
    }
    channel.postMessage({ timers: timers.size });
  };
`;

async function installClock(page: Page): Promise<void> {
  await page.addInitScript((clock) => {
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        const { href } = new URL(url, location.href);
        const source = `${clock}\nawait import(${JSON.stringify(href)});`;
        super(
          href.includes("engine_worker") ? URL.createObjectURL(new Blob([source], { type: "text/javascript" })) : url,
          options,
        );
      }
    };
  }, CLOCK);
}

/** Move the engine's clock. Returns the number of long timers that are still waiting. */
function advance(page: Page, seconds: number): Promise<number> {
  return page.evaluate((milliseconds) => new Promise<number>((resolve) => {
    const channel = new BroadcastChannel("e2e-clock");
    channel.onmessage = ({ data }: MessageEvent<{ timers?: number }>) => {
      if (data.timers === undefined) return;
      channel.close();
      resolve(data.timers);
    };
    channel.postMessage({ advance: milliseconds });
  }), seconds * 1000);
}

// --- Catalogs and installation -----------------------------------------------------------------------------

/** A PNG of 2 × 1 pixels. */
function boardPng(): string {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const [size, checksum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, checksum]);
  };
  const header = Uint8Array.of(0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0);
  const pixels = deflateSync(Uint8Array.of(0, 1, 2, 3, 250, 251, 252));
  const signature = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))])
    .toString("base64");
}

test("reads catalogs, previews and activity, and installs a LUT and a material that stay after a reload", async ({
  page, site, mirror,
}) => {
  const board = { family: "board", set_size: 1, pages: [{ number: 1, rows: 1, cols: 2, padding: 0, count: 2, png: boardPng() }] };
  const lut = publishPreview(mirror, makeLut(), board);
  const material = makeMaterial();
  publish(mirror, [lut], [material]);
  const activity = { resource_id: LUT_ID, likes: 3, saves: 2, downloads: 1, revisions: [] };
  mirror.files.set("/luts/activity.json", {
    body: JSON.stringify({ schema_version: 1, generated_at: "2026-12-02T00:00:00Z", items: [activity] }),
  });
  await openWithMirror(page, site, mirror.url());

  expect(await lutCatalog(page)).toMatchObject({
    status: 200,
    body: { cached: false, total: 1, items: [{ lut_id: LUT_ID, revision_id: "rev-1", local_state: "not_installed" }] },
  });
  expect(await materialCatalog(page)).toMatchObject({
    status: 200, body: { cached: false, total_count: 1, materials: [{ material_id: MATERIAL_ID, revision_id: "rev_1" }] },
  });
  const previews = `/api/lut-registry/previews?lut_id=${encodeURIComponent(LUT_ID)}`;
  expect((await ok(page, "GET", previews)).previews, "the preview").toMatchObject([
    { lut_id: LUT_ID, display: { lut_board_preview: board } },
  ]);
  expect(await ok(page, "GET", `/api/e2e/registry/activity?id=${encodeURIComponent(LUT_ID)}`), "the activity")
    .toMatchObject({ items: [{ ...activity, stats_source: "snapshot" }] });
  expect(mirror.paths(/packages/), "reading the catalogs must not request packages").toEqual([]);
  expect(await library(page), "reading the catalogs must not install anything").toEqual({});

  expect(await installLut(page)).toMatchObject({ status: 200, body: { lut_id: LUT_ID, revision_id: "rev-1" } });
  expect(await installMaterial(page, material)).toMatchObject({ status: 200, body: { status: "ok", installed_count: 1 } });
  await expectInstalled(page, [lut], [material], "after the installation");
  expect(mirror.paths(/packages/), "each package is requested once").toEqual([lut.path, material.path]);

  const before = await library(page);
  await reopen(page, site);
  await expectInstalled(page, [lut], [material], "after a reload");
  expect(await library(page), "a reload must not change files").toEqual(before);
  expect((await lutCatalog(page)).body.items[0].local_state).toBe("installed");
});

// --- Requests ----------------------------------------------------------------------------------------------

test("a server without CORS headers is a network error and nothing is installed", async ({ page, site, mirror }) => {
  const [lut, material] = [makeLut(), makeMaterial()];
  publish(mirror, [lut], [material]);
  mirror.cors = false;
  await openWithMirror(page, site, mirror.url());
  expect(await lutCatalog(page), "LUT catalog without CORS").toMatchObject(lutError(502, /^Failed to fetch LUT catalog: /));
  expect(await materialCatalog(page), "material catalog without CORS").toMatchObject(NETWORK_ERROR);
  expect((await installLut(page)).status, "LUT installation without a catalog").toBe(502);
  expect(await installMaterial(page, material), "material installation without a catalog").toMatchObject(NETWORK_ERROR);
  expect(mirror.count(LUT_CATALOG), "the server got the LUT catalog request").toBeGreaterThan(0);
  expect(mirror.paths(/packages/), "no package without a catalog").toEqual([]);

  // Only the packages have no CORS headers.
  mirror.cors = true;
  for (const { path, package: body } of [lut, material]) mirror.files.set(path, { body, cors: false });
  await refreshCatalogs(page);
  expect(await installLut(page), "LUT package without CORS").toMatchObject(lutError(502, /^Failed to download LUT package: /));
  expect(await installMaterial(page, material), "material package without CORS").toMatchObject(NETWORK_ERROR);
  expect(mirror.count(lut.path), "the server got the LUT package request").toBe(1);
  expect(await library(page), "nothing is installed").toEqual({});
});

/** Everything else is a custom header, or tells the mirror something about the user. */
const BROWSER_HEADERS =
  /^(host|connection|user-agent|accept|accept-(encoding|language)|origin|sec-fetch-(dest|mode|site|storage-access)|sec-ch-ua(-mobile|-platform)?|sec-gpc|dnt|cache-control|pragma|priority|te)$/;

test("requests are anonymous, simple GET requests without custom headers", async ({ context, page, site, mirror }) => {
  const [lut, material] = [makeLut(), makeMaterial()];
  publish(mirror, [lut], [material]);
  mirror.files.set("/control", { headers: { "Access-Control-Allow-Origin": site.url, "Access-Control-Allow-Credentials": "true" } });
  // `localhost` is the same site as the app, so cookies would be sent with credentials. Ports do not matter.
  const url = mirror.url("localhost");
  await context.addCookies([{ name: "e2e_session", value: "secret", url: new URL(url).origin }]);
  await openWithMirror(page, site, url);

  const control = `${url}/control`;
  await page.evaluate((target) => fetch(target, { credentials: "include" }).catch(() => undefined), control);
  expect(mirror.requests.find(({ path }) => path === "/control")?.headers.cookie, "control: the cookie can be sent")
    .toContain("e2e_session=secret");

  mirror.requests.length = 0;
  await refreshCatalogs(page);
  expect((await installLut(page)).status).toBe(200);
  expect((await installMaterial(page, material)).status).toBe(200);
  expect(new Set(mirror.paths())).toEqual(new Set([LUT_CATALOG, MATERIAL_CATALOG, lut.path, material.path]));
  for (const { method, path, headers } of mirror.requests) {
    expect(method, `${path} must not need a preflight`).toBe("GET");
    for (const name of ["authorization", "cookie", "referer", "if-none-match", "if-modified-since"]) {
      expect(headers, `${path} must not send ${name}`).not.toHaveProperty(name);
    }
    expect(headers.origin, `${path}: origin`).toBe(site.url);
    const other = Object.keys(headers).filter((name) => !BROWSER_HEADERS.test(name));
    expect(other, `${path} must not send other headers`).toEqual([]);
  }
});

test("redirects are not followed", async ({ page, site, mirror }) => {
  const [lut, material] = [makeLut(), makeMaterial()];
  publish(mirror, [lut], [material]);
  const originals = new Map(mirror.files);
  /** Redirect to a valid copy on the same server. Following it would work. */
  const redirect = (path: string, target: Reply) => {
    mirror.files.set(`/moved${path}`, target);
    mirror.files.set(path, { status: 302, headers: { Location: `${mirror.url()}/moved${path}` } });
  };

  for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) redirect(path, originals.get(path)!);
  await openWithMirror(page, site, mirror.url());
  expect((await lutCatalog(page)).status, "a redirected LUT catalog without an old one").toBe(502);
  expect((await materialCatalog(page)).status, "a redirected material catalog without an old one").toBe(502);

  for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) mirror.files.set(path, originals.get(path)!);
  await refreshCatalogs(page);
  for (const { path } of [lut, material]) redirect(path, originals.get(path)!);
  expect(await installLut(page), "redirected LUT package").toMatchObject(lutError(502, /^Failed to download LUT package: /));
  expect(await installMaterial(page, material), "redirected material package").toMatchObject(NETWORK_ERROR);
  expect(mirror.count(lut.path), "the LUT package was requested").toBeGreaterThan(0);
  expect(mirror.count(material.path), "the material package was requested").toBeGreaterThan(0);
  expect(mirror.paths(/moved/), "no redirect may be followed").toEqual([]);
  expect(await library(page), "nothing is installed").toEqual({});
});

// --- Sizes -------------------------------------------------------------------------------------------------

/**
 * The mirror must have stopped soon after the app's limit.
 *
 * What the app does is the same in every browser: `publicGet` throws at the first chunk over the limit and calls
 * `reader.cancel()` (unit-tested with a mock body in `registry_catalog_sources.test.ts`). The app's error is returned
 * while the mirror is still sending, so `sentAtReturn` (what the mirror had sent when the app's call returned) must
 * be close to the limit in every browser.
 *
 * Firefox is different in what the mirror can see afterwards: it does not stop the download of a cancelled `fetch`
 * in a Worker that is controlled by a service worker with a `fetch` listener, even if the listener ignores the
 * request. `AbortController`, `reader.cancel()` and `Worker.terminate()` make no difference. Without the listener,
 * or in the page, it stops. So the connection checks (closed early, aborted) only apply to other browsers.
 */
function sentNow(mirror: Mirror, path: string): number {
  const requests = mirror.requests.filter((request) => request.path === path);
  expect(requests, `${path} must be requested once`).toHaveLength(1);
  return requests[0]!.sent;
}

async function expectStopped(mirror: Mirror, path: string, limit: number, sentAtReturn: number, browserName: string): Promise<void> {
  const requests = mirror.requests.filter((request) => request.path === path);
  expect(requests, `${path} must be requested once`).toHaveLength(1);
  // Soft: a failed test shows the result of every download.
  expect.soft(sentAtReturn, `${path}: ${sentAtReturn} bytes were sent when the app returned the error`).toBeLessThanOrEqual(limit + IN_FLIGHT_BYTES);
  if (browserName === "firefox") return;
  await expect.poll(() => requests[0]!.done, { message: `${path}: the connection must close`, timeout: 30_000 }).toBe(true);
  const { sent, aborted } = requests[0]!;
  test.info().annotations.push({ type: "bytes sent", description: `${path}: ${(sent / MIB).toFixed(0)} MiB` });
  expect.soft(aborted, `${path}: the download must be aborted`).toBe(true);
  expect.soft(sent, `${path}: sent ${sent} of ${STREAM_BYTES} bytes`).toBeLessThanOrEqual(limit + IN_FLIGHT_BYTES);
}

test("stops reading a catalog at 8 MiB", async ({ page, site, mirror, browserName }) => {
  for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) {
    mirror.files.set(path, { stream: { bytes: STREAM_BYTES, contentLength: false } });
  }
  await openWithMirror(page, site, mirror.url());
  expect(await lutCatalog(page)).toMatchObject(lutError(502, "LUT catalog response is invalid"));
  const lutSent = sentNow(mirror, LUT_CATALOG);
  expect((await materialCatalog(page)).status).toBe(422);
  const materialSent = sentNow(mirror, MATERIAL_CATALOG);
  await expectStopped(mirror, LUT_CATALOG, 8 * MIB, lutSent, browserName);
  await expectStopped(mirror, MATERIAL_CATALOG, 8 * MIB, materialSent, browserName);
});

for (const contentLength of [true, false]) {
  test(`stops downloading packages that are too large ${contentLength ? "with" : "without"} Content-Length`, async ({
    page, site, mirror, browserName,
  }) => {
    const [lut, material] = [makeLut(), makeMaterial()];
    publish(mirror, [lut], [material]);
    for (const { path } of [lut, material]) mirror.files.set(path, { stream: { bytes: STREAM_BYTES, contentLength } });
    await openWithMirror(page, site, mirror.url());
    expect(await installLut(page)).toMatchObject(lutError(422, contentLength
      ? `LUT package exceeds maximum size: ${STREAM_BYTES} > ${256 * MIB}`
      : "LUT package bytes exceed package_bytes"));
    const lutSent = sentNow(mirror, lut.path);
    expect(await installMaterial(page, material)).toMatchObject(PACKAGE_ERROR);
    const materialSent = sentNow(mirror, material.path);
    expect(await library(page), "nothing is installed").toEqual({});
    await expectStopped(mirror, lut.path, lut.package.length, lutSent, browserName);
    await expectStopped(mirror, material.path, contentLength ? 0 : 100 * MIB, materialSent, browserName);
  });
}

// --- Invalid packages --------------------------------------------------------------------------------------

function changedByte(resource: Resource): Uint8Array {
  const bytes = resource.package.slice();
  bytes[bytes.length >> 1]! ^= 0xff;
  return bytes;
}

const evil = { name: "../evil.txt", data: new TextEncoder().encode("evil") };
const zeros = (size: number) => new Uint8Array(size);

/** The second revision of a LUT, the bytes that the mirror sends, and the expected error. */
const BAD_LUTS: Record<string, () => [lut: Resource, body: Uint8Array, error: string | RegExp]> = {
  "a wrong hash in the catalog": () => {
    const lut = makeLut(2);
    return [{ ...lut, entry: { ...lut.entry, package_sha256: sha256("other") } }, lut.package, /^LUT package sha256 mismatch: /];
  },
  "changed package bytes": () => {
    const lut = makeLut(2);
    return [lut, changedByte(lut), /^LUT package sha256 mismatch: /];
  },
  "a changed LUT file": () => {
    const [manifest, file] = lutEntries(2);
    const data = file!.data.slice();
    data[data.length - 1]! ^= 0xff;
    const lut = makeLut(2, [manifest!, { ...file!, data }]);
    return [lut, lut.package, /^LUT file sha256 mismatch: /];
  },
  "a path with ..": () => {
    const lut = makeLut(2, [...lutEntries(2), evil]);
    return [lut, lut.package, "LUT package contains unsafe path"];
  },
  "a manifest that expands to 64 MiB": () => {
    const [manifest, file] = lutEntries(2);
    const data = zeros(64 * MIB).fill(0x20);
    data.set(manifest!.data);
    const lut = makeLut(2, [{ ...manifest!, data }, file!]);
    return [lut, lut.package, `LUT package manifest exceeds maximum size: ${64 * MIB} > ${2 * MIB}`];
  },
  "a LUT that expands to more than its declared size": () => {
    const entries = lutEntries(2);
    const size = entries[1]!.data.length;
    const bomb = writeZip([entries[0]!, { name: LUT_FILE, data: zeros(64 * MIB) }]);
    const lut = withPackage(makeLut(2), declareSize(bomb, LUT_FILE, size));
    return [lut, lut.package, /^LUT (package|file) /];
  },
};

const BAD_MATERIALS: Record<string, () => [material: Resource, body: Uint8Array]> = {
  "a wrong hash in the catalog": () => {
    const material = makeMaterial(2);
    return [{ ...material, entry: { ...material.entry, package_sha256: sha256("other") } }, material.package];
  },
  "changed package bytes": () => {
    const material = makeMaterial(2);
    return [material, changedByte(material)];
  },
  "a path with ..": () => {
    const material = makeMaterial(2, [evil]);
    return [material, material.package];
  },
  "a file that expands to 40 MiB": () => {
    const material = makeMaterial(2, [{ name: "materials/zeros.bin", data: zeros(40 * MIB) }]);
    return [material, material.package];
  },
  "a file that expands to more than its declared size": () => {
    const material = makeMaterial(2, [{ name: "materials/zeros.bin", data: zeros(40 * MIB) }]);
    const changed = withPackage(material, declareSize(material.package, "materials/zeros.bin", 1000));
    return [changed, changed.package];
  },
};

test("bad LUT packages are refused and the installed revision stays", async ({ page, site, mirror }) => {
  const good = makeLut(1);
  publish(mirror, [good]);
  await openWithMirror(page, site, mirror.url());
  expect((await installLut(page)).status).toBe(200);
  const before = await library(page);
  for (const [name, make] of Object.entries(BAD_LUTS)) {
    const [lut, body, error] = make();
    publish(mirror, [lut]);
    mirror.files.set(lut.path, { body });
    await refreshCatalogs(page);
    const requests = mirror.count(lut.path);
    expect(await installLut(page, 2), name).toMatchObject(lutError(422, error));
    expect(mirror.count(lut.path), `${name}: the package was downloaded once`).toBe(requests + 1);
    expect(await library(page), `${name}: the library must not change`).toEqual(before);
  }
  await expectInstalled(page, [good], [], "after the bad packages");
  // The same steps work with a good package.
  const next = makeLut(2);
  publish(mirror, [next]);
  await refreshCatalogs(page);
  expect((await installLut(page, 2)).status, "a good second revision").toBe(200);
});

test("bad material packages are refused and the installed revision stays", async ({ page, site, mirror }) => {
  const good = makeMaterial(1);
  publish(mirror, [], [good]);
  await openWithMirror(page, site, mirror.url());
  expect((await installMaterial(page, good)).status).toBe(200);
  const before = await library(page);
  for (const [name, make] of Object.entries(BAD_MATERIALS)) {
    const [material, body] = make();
    publish(mirror, [], [material]);
    mirror.files.set(material.path, { body });
    await refreshCatalogs(page);
    const requests = mirror.count(material.path);
    expect(await installMaterial(page, material), name).toMatchObject(PACKAGE_ERROR);
    expect(mirror.count(material.path), `${name}: the package was downloaded once`).toBe(requests + 1);
    expect(await library(page), `${name}: the library must not change`).toEqual(before);
  }
  await expectInstalled(page, [], [good], "after the bad packages");
  const next = makeMaterial(2);
  publish(mirror, [], [next]);
  await refreshCatalogs(page);
  expect((await installMaterial(page, next)).status, "a good second revision").toBe(200);
});

// --- Cache and connection problems -------------------------------------------------------------------------

test("uses a catalog for 300 seconds, then or on request asks the server again", async ({ page, site, mirror }) => {
  publish(mirror, [makeLut()], [makeMaterial()]);
  await installClock(page);
  await openWithMirror(page, site, mirror.url());
  const counts = () => [mirror.count(LUT_CATALOG), mirror.count(MATERIAL_CATALOG)];
  const load = async (refresh = false) => {
    expect((await lutCatalog(page, refresh)).status).toBe(200);
    expect((await materialCatalog(page, refresh)).status).toBe(200);
    return counts();
  };
  expect(counts(), "selecting a source must not request anything").toEqual([0, 0]);
  expect(await load(), "the first time").toEqual([1, 1]);
  expect(await load(), "at once").toEqual([1, 1]);
  await advance(page, 290);
  expect(await load(), "after 290 seconds").toEqual([1, 1]);
  await advance(page, 20);
  expect(await load(), "after 310 seconds").toEqual([2, 2]);
  expect(await load(), "at once after the update").toEqual([2, 2]);
  expect(await load(true), "a manual refresh").toEqual([3, 3]);
  // A changed catalog must not come from the HTTP cache.
  publish(mirror, [makeLut(2)], [makeMaterial(2)]);
  expect(await lutCatalog(page, true)).toMatchObject({ body: { cached: false, items: [{ revision_id: "rev-2" }] } });
  expect(await materialCatalog(page, true)).toMatchObject({ body: { cached: false, materials: [{ revision_id: "rev_2" }] } });
  expect(mirror.requests.filter(({ method }) => method !== "GET"), "no preflight, also with an ETag").toEqual([]);
});

test("uses the old catalog without a connection, but not after an invalid answer", async ({ page, site, mirror }) => {
  publish(mirror, [makeLut()], [makeMaterial()]);
  await openWithMirror(page, site, mirror.url());
  await refreshCatalogs(page);
  const expectOld = async (message: string) => {
    expect(await lutCatalog(page, true), `${message}: LUTs`).toMatchObject({
      status: 200, body: { cached: true, items: [{ lut_id: LUT_ID, revision_id: "rev-1" }] },
    });
    expect(await materialCatalog(page, true), `${message}: materials`).toMatchObject({
      status: 200, body: { cached: true, materials: [{ material_id: MATERIAL_ID, revision_id: "rev_1" }] },
    });
  };

  await mirror.stop();
  await expectOld("a stopped server");
  await mirror.start();

  const invalid: Record<string, string> = {
    "text that is not JSON": "<html>",
    "another schema": JSON.stringify({ schema_version: 2, items: [], materials: [] }),
    "no list": JSON.stringify({ schema_version: 1, items: {}, materials: {} }),
  };
  for (const [name, body] of Object.entries(invalid)) {
    for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) mirror.files.set(path, { body });
    expect(await lutCatalog(page, true), `LUTs, ${name}`).toMatchObject(lutError(502, "LUT catalog response is invalid"));
    expect((await materialCatalog(page, true)).status, `materials, ${name}`).toBe(422);
  }
  for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) mirror.files.set(path, { status: 503 });
  await expectOld("a server error after invalid answers");
  for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) mirror.files.set(path, { status: 403 });
  expect((await lutCatalog(page, true)).status, "LUTs without access").toBe(403);
  expect((await materialCatalog(page, true)).status, "materials without access").toBe(403);
});

// --- Installed data ----------------------------------------------------------------------------------------

test("restores older revisions, and installed data works without any server", async ({ page, site, mirror }) => {
  const luts = [makeLut(1), makeLut(2)];
  const materials = [makeMaterial(1), makeMaterial(2)];
  await openWithMirror(page, site, mirror.url());
  for (const [index, material] of materials.entries()) {
    publish(mirror, [luts[index]!], [material]);
    await refreshCatalogs(page);
    expect((await installLut(page, index + 1)).status).toBe(200);
    expect((await installMaterial(page, material)).status).toBe(200);
  }
  const files = resourceHashes(await library(page));
  expect(files, "both revisions are kept").toEqual(expectedHashes(...luts, ...materials));

  // As upstream, the directory of the other revision is also in this list, as a local material.
  const current = async () => [
    (await ok(page, "GET", "/api/lut-registry/status")).history[0].current_revision,
    ((await ok(page, "GET", "/api/material-sync/status")).installed as { material_id: string; revision_id: string }[])
      .find(({ material_id }) => material_id === MATERIAL_ID)?.revision_id,
  ];
  expect(await current(), "the last installed revisions").toEqual(["rev-2", "rev_2"]);

  // The app files come from the service worker.
  await page.waitForTimeout(500);
  await mirror.stop();
  await site.stop();
  const reloadOffline = async () => {
    await page.reload();
    await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
    await connect(page);
  };
  await reloadOffline();
  expect(await current(), "after an offline reload").toEqual(["rev-2", "rev_2"]);

  await ok(page, "POST", "/api/lut-registry/restore", { lut_id: LUT_ID, revision_id: "rev-1" });
  expect(await ok(page, "POST", "/api/material-sync/rollback", { material_id: MATERIAL_ID, revision_id: "rev_1" }))
    .toMatchObject({ status: "ok", revision_id: "rev_1", content_hash: materials[0]!.entry.content_hash });
  expect(await current(), "after the rollback").toEqual(["rev-1", "rev_1"]);
  await reloadOffline();
  expect(await current(), "after the rollback and a reload").toEqual(["rev-1", "rev_1"]);
  expect(resourceHashes(await library(page)), "the files of all revisions are the same").toEqual(files);
  expect((await call(page, "POST", "/api/lut-registry/restore", { lut_id: LUT_ID, revision_id: "rev-9" })).status).toBe(422);
  expect((await call(page, "POST", "/api/material-sync/rollback", { material_id: MATERIAL_ID, revision_id: "rev_9" })).status)
    .toBe(404);
  await site.start();
});

/** Hold a Web Lock in the page. Returns a function that releases it. */
async function holdLock(page: Page, name: string): Promise<() => Promise<void>> {
  await page.evaluate((lockName) => new Promise<void>((locked) => {
    void navigator.locks.request(lockName, () => {
      locked();
      return new Promise<void>((release) => Object.assign(window, { releaseTestLock: release }));
    });
  }), name);
  return () => page.evaluate(() => (window as unknown as { releaseTestLock: () => void }).releaseTestLock());
}

function countLocks(page: Page, state: "held" | "pending", name: string): Promise<number> {
  return page.evaluate(async ([list, lockName]) =>
    (await navigator.locks.query())[list]!.filter((lock) => lock.name === lockName).length, [state, name] as const);
}

test("two tabs can install the same resources at the same time", async ({ context, page, site, mirror }) => {
  const [lut, material] = [makeLut(), makeMaterial()];
  publish(mirror, [lut], [material]);
  await openWithMirror(page, site, mirror.url());
  const other = await context.newPage();
  await reopen(other, site);
  const tabs = [page, other];

  // Chromium lets requests for the same URL wait for each other, so the server cannot see both downloads at once.
  // Web Locks make both tabs reach the important step together instead.
  const releaseMaterials = await holdLock(page, "lumina-web:materials");
  const materialResults = Promise.all(tabs.map((tab) => installMaterial(tab, material)));
  await expect.poll(() => countLocks(page, "pending", "lumina-web:materials"), {
    message: "both tabs have a checked material package and wait to save it", timeout: 20_000,
  }).toBe(2);
  await releaseMaterials();
  const materialAnswers = await materialResults;
  expect(materialAnswers.map(({ status }) => status), JSON.stringify(materialAnswers)).toEqual([200, 200]);
  expect(materialAnswers.map(({ body }) => body.installed_count as number).sort(), "saved once").toEqual([0, 1]);

  // Without any help: both succeed, or the second one gets upstream's error.
  const lutAnswers = await Promise.all(tabs.map((tab) => installLut(tab)));
  const failed = lutAnswers.filter(({ status }) => status !== 200);
  expect(failed.length, `at least one tab installs the LUT: ${JSON.stringify(failed)}`).toBeLessThan(2);
  for (const answer of failed) expect(answer).toMatchObject(lutError(422, "LUT registry install is already running"));
  for (const tab of tabs) await expectInstalled(tab, [lut], [material], "after both installations");

  // Make the first tab wait while it installs. It keeps the installation lock, so the second one fails at once.
  const next = makeLut(2);
  publish(mirror, [next], [material]);
  await refreshCatalogs(other);
  const releaseLuts = await holdLock(other, "lumina-web:luts");
  const first = installLut(page, 2);
  await expect.poll(() => countLocks(other, "held", "lumina-web:lut-registry-install"), {
    message: "the first tab has the installation lock", timeout: 20_000,
  }).toBe(1);
  expect(await installLut(other, 2)).toMatchObject(lutError(422, "LUT registry install is already running"));
  await releaseLuts();
  expect((await first).status, "the first tab").toBe(200);
  expect(resourceHashes(await library(other))).toEqual(expectedHashes(lut, next, material));
});

test("only checks the catalogs at the start and every 6 hours, and never installs anything", async ({ page, site, mirror }) => {
  const [lut, material] = [makeLut(), makeMaterial()];
  publish(mirror, [lut], [material]);
  await installClock(page);
  await openWithMirror(page, site, mirror.url());
  await refreshCatalogs(page);
  expect((await installLut(page)).status).toBe(200);
  expect((await installMaterial(page, material)).status).toBe(200);
  const before = await library(page);

  // There are updates, but only the user may install them.
  publish(mirror, [makeLut(2)], [makeMaterial(2)]);
  mirror.requests.length = 0;
  await reopen(page, site);
  // The test builds do not refresh by themselves: turn the original defaults on, then start like the engine.
  await ok(page, "PUT", "/api/e2e/env", {
    LUMINA_MATERIAL_SYNC_STARTUP_REFRESH: null, LUMINA_MATERIAL_SYNC_REFRESH_INTERVAL_S: null,
  });
  await ok(page, "POST", "/api/e2e/registry/start-refresh");
  const requested = async (checks: number, message: string) => {
    await expect.poll(() => mirror.count(MATERIAL_CATALOG), { message, timeout: 10_000 }).toBe(checks);
    // The page may still use the LUT catalog that was saved before the reload.
    await page.waitForTimeout(3000);
    const paths = mirror.paths().filter((path) => path !== LUT_CATALOG && path !== MATERIAL_CATALOG);
    expect(paths, `${message}: only catalogs may be requested`).toEqual([]);
    expect(mirror.count(MATERIAL_CATALOG), `${message}: one request for each check`).toBe(checks);
    expect(await library(page), `${message}: nothing may be installed`).toEqual(before);
  };
  await requested(1, "at the start");
  const lutChecks = mirror.count(LUT_CATALOG);
  expect(lutChecks, "at most one LUT catalog request at the start").toBeLessThanOrEqual(1);

  for (const check of [1, 2]) {
    // The next check is planned when the last one ends.
    await expect.poll(() => advance(page, 0), { message: "the next check is planned" }).toBe(1);
    await advance(page, 6 * 3600 - 60);
    await requested(check, `before check ${check}`);
    expect(mirror.count(LUT_CATALOG), "no LUT catalog request yet").toBe(lutChecks + check - 1);
    await advance(page, 60);
    await requested(check + 1, `check ${check}`);
    expect(mirror.count(LUT_CATALOG), "one LUT catalog request").toBe(lutChecks + check);
  }
});

/**
 * KNOWN DIFFERENCE, NOT PASSED. Upstream raises an error for a redirected catalog even when an old catalog exists
 * (a 3xx response is not retryable). With `redirect: "error"` (plan 5.2) the browser cannot tell a redirect from a lost
 * connection, so the old catalog is returned. This test states the upstream behaviour and fails today. It only runs
 * with `LUMINA_KNOWN_DIFFERENCES=1` so that the normal suite stays usable; see handoff-registry.md.
 */
// A skipped test must not start the browser, so the choice is made here.
const knownDifference = process.env.LUMINA_KNOWN_DIFFERENCES ? test : test.skip;
knownDifference("a redirected catalog is an error even when an old one exists (known difference)", async ({ page, site, mirror }) => {
  const redirect = (path: string, target: Reply) => {
    mirror.files.set(`/moved${path}`, target);
    mirror.files.set(path, { status: 302, headers: { Location: `${mirror.url()}/moved${path}` } });
  };
  publish(mirror, [makeLut(1)], [makeMaterial(1)]);
  await openWithMirror(page, site, mirror.url());
  await refreshCatalogs(page);
  publish(mirror, [makeLut(2)], [makeMaterial(2)]);
  for (const path of [LUT_CATALOG, MATERIAL_CATALOG]) redirect(path, mirror.files.get(path)!);
  expect((await lutCatalog(page, true)).status, "upstream: an error, not the old catalog").toBe(502);
  expect((await materialCatalog(page, true)).status, "upstream: an error, not the old catalog").toBe(502);
});
