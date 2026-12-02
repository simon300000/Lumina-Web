// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Versions of the site's files, and decoders that are only downloaded when they are used.
 *
 * Rules, written before the implementation and the same in every browser. There are no retries, no skipped
 * cases, and the test limits are not changed:
 * - The first visit does not download on-demand modules (HEIC and RAW decoders). Using one module downloads
 *   only its own files. After it was used once, it also works offline. All other modules, including resvg, are
 *   downloaded on the first visit and work offline. No file is published or downloaded twice.
 * - Every published WASM and data file has a content version in its URL. The JavaScript and WASM of a module
 *   always have the same version, in old and new tabs, before and after an update, and if only the page itself
 *   is newer. Files that did not change still work in an old tab. The cache only keeps files of the current
 *   version.
 * - Except for the page itself, no file that does not match its hash may be used. This includes fonts, which
 *   are part of exported images, the machine data, and images. A file that did not change still works if the
 *   server has another version, so this only affects files that would mix versions.
 * - If a file cannot be loaded (offline, missing from the cache and the server, or with another hash), the task
 *   ends with status 503 and the code `resource_load_failed`. It must not look like a damaged image, and code
 *   that handles the usual Python errors must not handle it. It must work again as soon as the file is available,
 *   without reloading the page, even in a Worker that was used before.
 */
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  E2E_DIST, NEXT_DIST, PRODUCTION_DIST, Site, api, expect, openApp, test, type Page,
} from "./fixtures";

const LAZY = "e2e_lazy"; // has another version in NEXT_DIST
const OTHER = "e2e_other"; // is the same in NEXT_DIST
const VERSIONED = /^(wasm|data)\/[0-9a-f]{16}\/[^/]+/;

function listFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1))
    .sort();
}

/** The published path of a file, such as `wasm/…/e2e_lazy.js`. */
function findFile(directory: string, name: string): string {
  const found = listFiles(directory).filter((file) => file.endsWith(`/${name}`));
  expect(found).toHaveLength(1);
  return found[0];
}

/** A copy of a site in which the content of one file is different but still valid. */
function siteWithChangedFile(source: string, file: string): string {
  const directory = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
  cpSync(source, directory, { recursive: true });
  // An empty custom section, a comment, white space, or ignored data after the end of a file.
  const change = file.endsWith(".wasm") ? Buffer.from([0, 1, 0]) : file.endsWith("js") ? "\n// changed\n" : "\n";
  appendFileSync(join(directory, file), change);
  return directory;
}

function load(page: Page, name: string, ms = 0) {
  return api(page, "POST", "/api/e2e/task", { task: "e2e.lazy", payload: { name, ms } });
}

async function expectLoaded(page: Page, name: string, version: number): Promise<void> {
  const { status, text } = await load(page, name);
  expect({ status, text }).toEqual({ status: 200, text: JSON.stringify({ result: [version, version] }) });
}

async function expectLoadError(page: Page, name: string): Promise<void> {
  const { status, text } = await load(page, name);
  expect(status, text).toBe(503);
  expect(JSON.parse(text)).toMatchObject({ detail: { code: "resource_load_failed" } });
}

function cachedUrls(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    }
    return urls.sort();
  });
}

async function cachedFiles(page: Page, name: string): Promise<string[]> {
  return (await cachedUrls(page)).map((url) => new URL(url).pathname.slice(1))
    .filter((path) => path.includes(`/${name}.`));
}

/** Delete files from the cache whose path contains `part`. */
function deleteCached(page: Page, part: string): Promise<number> {
  return page.evaluate(async (text) => {
    let count = 0;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (new URL(request.url).pathname.includes(text) && (await cache.delete(request))) count += 1;
      }
    }
    return count;
  }, part);
}

const requestsFor = (site: Site, name: string) => site.requests.filter((request) => request.includes(`/${name}.`));

async function waitForUpdate(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration())!;
    await registration.update();
    while (!registration.waiting) await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

const entryScript = (page: Page) =>
  page.evaluate(() => document.querySelector<HTMLScriptElement>("script[type=module][src]")!.src);

test("the first visit does not download on-demand modules", async ({ page, site }) => {
  await openApp(page, site);
  await page.waitForTimeout(1000);
  for (const name of [LAZY, OTHER]) {
    expect(requestsFor(site, name)).toEqual([]);
    expect(await cachedFiles(page, name)).toEqual([]);
  }
  expect((await cachedFiles(page, "geos")).length).toBe(2);
});

test("a module is downloaded when it is used, and then works offline", async ({ page, site }) => {
  await openApp(page, site);
  await expectLoaded(page, LAZY, 1);
  expect(requestsFor(site, LAZY).sort()).toEqual(
    [`GET /${findFile(E2E_DIST, `${LAZY}.js`)}`, `GET /${findFile(E2E_DIST, `${LAZY}.wasm`)}`],
  );
  expect(requestsFor(site, OTHER)).toEqual([]);
  await expect.poll(() => cachedFiles(page, LAZY)).toHaveLength(2);

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await site.stop();
  await expectLoaded(page, LAZY, 1);
  await expectLoadError(page, OTHER);
  await site.start();
  await expectLoaded(page, OTHER, 1);
});

test("loading works again in a used Worker after the network is back", async ({ page, site }) => {
  await openApp(page, site);
  // Start the Worker before the network fails. Browsers can remember a failed import.
  expect((await api(page, "POST", "/api/e2e/task", { task: "e2e.spin", payload: { ms: 1 } })).status).toBe(200);
  await site.stop();
  for (let attempt = 0; attempt < 3; attempt++) await expectLoadError(page, LAZY);
  await site.start();
  await expectLoaded(page, LAZY, 1);
});

for (const extension of ["js", "wasm"]) {
  test(`a changed file of a module is never used: ${extension}`, async ({ page, site }) => {
    await openApp(page, site);
    const original = site.directory;
    site.directory = siteWithChangedFile(original, findFile(original, `${LAZY}.${extension}`));
    await expectLoadError(page, LAZY);
    site.directory = original;
    await expectLoaded(page, LAZY, 1);
  });

  test(`a module whose cached file was lost is loaded again: ${extension}`, async ({ page, site }) => {
    await openApp(page, site);
    await expectLoaded(page, LAZY, 1);
    await expect.poll(() => cachedFiles(page, LAZY)).toHaveLength(2);
    expect(await deleteCached(page, `/${LAZY}.${extension}`)).toBe(1);
    await page.reload();
    await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
    await site.stop();
    await expectLoadError(page, LAZY);
    await site.start();
    await expectLoaded(page, LAZY, 1);
  });
}

test("several tasks and tabs can use a module for the first time together", async ({ context, page, site }) => {
  const other = await context.newPage();
  await openApp(page, site);
  await openApp(other, site);
  const results = await Promise.all([page, page, page, page, other, other, other, other].map((tab) =>
    load(tab, LAZY, 300)));
  for (const { status, text } of results) expect({ status, text }).toEqual({ status: 200, text: '{"result":[1,1]}' });
  await expect.poll(() => cachedFiles(page, LAZY)).toHaveLength(2);
});

test("an old tab does not mix versions when it first uses a module after an update", async ({ context, page, site }) => {
  await openApp(page, site);
  site.directory = NEXT_DIST;
  await waitForUpdate(page);
  await expectLoadError(page, LAZY);
  await expectLoaded(page, OTHER, 1);

  await page.close();
  const reopened = await context.newPage();
  await expect(async () => {
    await reopened.goto("about:blank");
    await reopened.waitForTimeout(500);
    await openApp(reopened, site);
    await expectLoaded(reopened, LAZY, 2);
  }).toPass({ timeout: 30_000 });
  await expectLoaded(reopened, OTHER, 1);
  await expect.poll(() => cachedFiles(reopened, LAZY)).toEqual(
    [findFile(NEXT_DIST, `${LAZY}.js`), findFile(NEXT_DIST, `${LAZY}.wasm`)],
  );
});

test("an old tab keeps its used module after an update, and the new version replaces it", async ({
  context, page, site,
}) => {
  await openApp(page, site);
  await expectLoaded(page, LAZY, 1);
  await expectLoaded(page, OTHER, 1);
  await expect.poll(() => cachedFiles(page, LAZY)).toHaveLength(2);
  await expect.poll(() => cachedFiles(page, OTHER)).toHaveLength(2);
  site.directory = NEXT_DIST;
  await waitForUpdate(page);
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await site.stop();
  await expectLoaded(page, LAZY, 1);
  await site.start();

  await page.close();
  const reopened = await context.newPage();
  await expect(async () => {
    await reopened.goto("about:blank");
    await reopened.waitForTimeout(500);
    await openApp(reopened, site);
    // The old files are deleted when the new version starts. Files that did not change are kept.
    expect(await cachedFiles(reopened, LAZY)).toEqual([]);
  }).toPass({ timeout: 30_000 });
  expect(await cachedFiles(reopened, OTHER)).toHaveLength(2);
  await expectLoaded(reopened, LAZY, 2);
  await expect.poll(() => cachedFiles(reopened, LAZY)).toEqual(
    [findFile(NEXT_DIST, `${LAZY}.js`), findFile(NEXT_DIST, `${LAZY}.wasm`)],
  );
});

test("versions are not mixed if only the page itself is newer", async ({ page, site }) => {
  await openApp(page, site);
  await expectLoaded(page, LAZY, 1);
  await expect.poll(() => cachedFiles(page, LAZY)).toHaveLength(2);
  const oldScript = await entryScript(page);
  expect(await page.evaluate(async () => {
    let deleted = false;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (new URL(request.url).pathname === "/") deleted = await cache.delete(request);
      }
    }
    return deleted;
  })).toBe(true);
  site.directory = NEXT_DIST;
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect(await entryScript(page)).not.toBe(oldScript);
  await expectLoaded(page, LAZY, 2);
  await expectLoaded(page, OTHER, 1);
});

for (const [name, file] of [
  ["a font", "fonts/misans/MiSans-Regular.woff2"],
  ["machine data", "registry.json"],
  ["a machine image", "api/system/machine-registry/assets/build_plates/bed_cool.png"],
] as const) {
  test(`a changed file is never used: ${name}`, async ({ page, site }) => {
    await openApp(page, site);
    await page.waitForTimeout(1000);
    const path = file.includes("/") ? file : findFile(E2E_DIST, file);
    const read = () => page.evaluate(async (url) => {
      try {
        const response = await fetch(url, { cache: "no-store" });
        return [response.status, (await response.arrayBuffer()).byteLength];
      } catch {
        return "failed";
      }
    }, `/${path}`);
    const size = readFileSync(join(E2E_DIST, path)).length;
    const original = site.directory;

    await deleteCached(page, `/${path}`);
    site.directory = siteWithChangedFile(original, path);
    expect(await read()).toBe("failed");
    // The server has another version of the site, but this file did not change.
    site.directory = siteWithChangedFile(original, "favicon.ico");
    expect(await read()).toEqual([200, size]);
    await expect.poll(async () => (await cachedUrls(page)).filter((url) => url.includes(`/${path}`)).length).toBe(1);
    await site.stop();
    expect(await read()).toEqual([200, size]);
    await site.start();
  });
}

test("the published files have versions and no duplicates", async () => {
  for (const directory of [PRODUCTION_DIST, E2E_DIST, NEXT_DIST]) {
    const files = listFiles(directory);
    const published = files.filter((file) => /^(wasm|data)\//.test(file));
    expect(published.length).toBeGreaterThan(0);
    expect(published.filter((file) => !VERSIONED.test(file))).toEqual([]);

    const hashes = new Map<string, string>();
    for (const file of files.filter((item) => /\.(wasm|js|mjs)$/.test(item))) {
      const hash = createHash("sha256").update(readFileSync(join(directory, file))).digest("hex");
      expect(hashes.get(hash), `${file} is a copy`).toBeUndefined();
      hashes.set(hash, file);
    }
    // The files of a module have the same version.
    for (const name of ["geos", "vectorizer"]) {
      const versions = published.filter((file) => file.includes(`/${name}.`)).map((file) => file.split("/")[1]);
      expect(versions).toHaveLength(2);
      expect(new Set(versions).size).toBe(1);
    }
  }
  const version = (directory: string, name: string) => findFile(directory, `${name}.wasm`).split("/")[1];
  expect(version(NEXT_DIST, LAZY)).not.toBe(version(E2E_DIST, LAZY));
  expect(version(NEXT_DIST, OTHER)).toBe(version(E2E_DIST, OTHER));
  expect(version(NEXT_DIST, "geos")).toBe(version(E2E_DIST, "geos"));
});

test("the development server loads modules and data", async ({ page }) => {
  await page.goto(process.env.LUMINA_DEV_URL!);
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await expectLoaded(page, LAZY, 1);
  await expectLoadError(page, "missing");
  await expectLoaded(page, OTHER, 1);
});
