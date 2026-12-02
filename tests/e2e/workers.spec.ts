// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compute Workers that start together, and Workers or threads that cannot start.
 *
 * Rules, written before the fixes and the same in every browser. There are no retries, no skipped cases, and
 * the test and task limits are not changed:
 * - Every compute Worker and helper Worker must be controlled by the service worker and cross-origin isolated,
 *   however many start at the same time or shortly after each other, in several tabs, while a new version
 *   waits, after cancelled and crashed tasks, and offline. They only read a cached file, so the server must not
 *   receive any request for it, and each response must have the header that only the service worker adds. One
 *   other request is enough to fail: such a Worker would also load WASM without the integrity check.
 * - The different URLs of the Workers must not add files to the cache. The entry must run once in each Worker,
 *   in the test site, the normal site and the development server.
 * - If a thread of a WASM module cannot start, its task must end with the same 500 as other Worker crashes,
 *   even if the module's loading promise never settles, and even if the error came before the module set its
 *   error handler. The same applies if the code of a compute Worker is missing or does not match its hash; code
 *   of another version must never run. Later tasks must run, and other tasks and sessions must not be affected.
 * - Repeated errors only end one task. An error of a thread that its module already stopped has no effect. A
 *   cancelled task ends at once, and its Worker is replaced.
 */
import { appendFileSync, cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  E2E_DIST, PRODUCTION_DIST, Site, registryPath, api, createNextVersion, expect, openApp, test, type Page,
} from "./fixtures";

const DATA = `GET ${registryPath(E2E_DIST)}`;
const FAILED = { status: 500, text: '{"detail":"Internal server error"}' };

function runTask(page: Page, task: string, payload: unknown, threads = 1) {
  return api(page, "POST", "/api/e2e/task", { task, payload, threads });
}

let nextId = 0;

/** Run tasks together or with a gap, and check what each of them and their helpers found. */
async function runTogether(page: Page, gap = 0): Promise<void> {
  const round = nextId++;
  const start = async (index: number) => {
    await new Promise((resolve) => setTimeout(resolve, index * gap));
    const id = `${round}-${index}`;
    return index % 2 === 0
      ? runTask(page, "e2e.fetch", { id, ms: 300 })
      : runTask(page, "e2e.fetchMap", { ids: [0, 1, 2, 3].map((part) => `${id}-${part}`), ms: 300 }, 4);
  };
  const responses = await Promise.all([0, 1, 2, 3, 4, 5].map(start));
  const results = responses.flatMap(({ status, text }) => {
    expect(status, text).toBe(200);
    return (JSON.parse(text) as { result: unknown }).result;
  });
  expect(results).toEqual(Array.from({ length: 15 }, () => ({ ok: true, isolated: true, controlled: true })));
}

async function expectControlled(page: Page, site: Site): Promise<void> {
  for (let round = 0; round < 3; round++) await runTogether(page);
  expect(site.requests.filter((request) => request === DATA)).toEqual([]);
}

/** Later tasks must use every Worker that the pool can have. */
async function expectPoolWorks(page: Page): Promise<void> {
  const later = await Promise.all(Array.from({ length: 5 }, () => runTask(page, "e2e.spin", { ms: 50 })));
  expect(later.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
}

async function createSession(page: Page): Promise<{ session_id: string }> {
  return JSON.parse((await api(page, "POST", "/api/e2e/session")).text) as { session_id: string };
}

test("the service worker controls all Workers that start together, online and offline", async ({ page, site }) => {
  await openApp(page, site);
  site.requests.length = 0;
  await expectControlled(page, site);

  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  site.requests.length = 0;
  await site.stop();
  await expectControlled(page, site);
  await site.start();
});

test("the service worker controls Workers that start shortly after each other", async ({ page, site }) => {
  for (const gap of [5, 20, 80]) {
    // A new page has no idle Workers.
    await openApp(page, site);
    site.requests.length = 0;
    await runTogether(page, gap);
    await runTogether(page, gap);
    expect(site.requests.filter((request) => request === DATA)).toEqual([]);
  }
});

test("the service worker controls the Workers of several tabs", async ({ context, page, site }) => {
  const other = await context.newPage();
  await openApp(page, site);
  await openApp(other, site);
  site.requests.length = 0;
  await Promise.all([expectControlled(page, site), expectControlled(other, site)]);
});

test("the service worker controls new Workers before and after an update", async ({ context, page, site }) => {
  await openApp(page, site);
  site.directory = createNextVersion();
  await page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration())!;
    await registration.update();
    while (!registration.waiting) await new Promise((resolve) => setTimeout(resolve, 50));
  });
  site.requests.length = 0;
  await expectControlled(page, site);

  await page.close();
  const reopened = await context.newPage();
  await expect(async () => {
    await reopened.goto("about:blank");
    await reopened.waitForTimeout(500);
    await reopened.goto(site.url);
    await expect(reopened).toHaveTitle("Lumina Studio 2", { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  await expect(reopened.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  site.requests.length = 0;
  await expectControlled(reopened, site);
});

test("the service worker controls new Workers after others were cancelled or crashed", async ({ page, site }) => {
  await openApp(page, site);
  site.requests.length = 0;
  await page.evaluate(async () => {
    await Promise.all([1, 2, 3, 4].map(async (index) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      await fetch("/api/e2e/task", {
        method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify(index % 2 ? { task: "e2e.block", payload: { ms: 20_000 } } : { task: "e2e.crash", payload: null }),
      }).catch(() => null);
    }));
  });
  await expectControlled(page, site);
});

test("the URLs of the Workers do not add files to the cache", async ({ page, site }) => {
  await openApp(page, site);
  const computeFiles = () => page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    }
    return {
      instances: urls.filter((url) => url.includes("instance=")),
      compute: urls.filter((url) => url.includes("/assets/compute_")).sort(),
    };
  });
  const before = await computeFiles();
  expect(before.instances).toEqual([]);
  expect(before.compute).toHaveLength(2);
  for (let round = 0; round < 3; round++) await runTogether(page);
  expect(await computeFiles()).toEqual(before);
});

for (const kind of ["missing", "missing-late", "throw", "messageerror", "repeated"]) {
  test(`a thread that cannot start ends its task: ${kind}`, async ({ page, site }) => {
    await openApp(page, site);
    const session = await createSession(page);
    const started = Date.now();
    const [failed, other] = await Promise.all([
      runTask(page, "e2e.threadFailure", { kind }, 4),
      runTask(page, "e2e.spin", { ms: 500 }),
    ]);
    expect(failed).toMatchObject(FAILED);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(other.status).toBe(200);
    await expectPoolWorks(page);
    expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
  });
}

test("threads that fail together only end their own task", async ({ page, site }) => {
  await openApp(page, site);
  for (let round = 0; round < 3; round++) {
    // The first task starts the Worker, so the failing task uses a Worker that ran a task before.
    expect((await runTask(page, "e2e.spin", { ms: 1 })).status).toBe(200);
    expect(await runTask(page, "e2e.threadFailure", { kind: "missing", count: 3 }, 4)).toMatchObject(FAILED);
    expect(await runTask(page, "e2e.spin", { ms: 1 }), `round ${round}`).toMatchObject({ status: 200 });
  }
  await expectPoolWorks(page);
});

for (const problem of ["missing", "changed"] as const) {
  test(`threads whose cached script was lost: ${problem}`, async ({ page, site }) => {
    await openApp(page, site);
    const file = (await page.evaluate(async () => {
      const urls: string[] = [];
      for (const name of await caches.keys()) {
        for (const request of await (await caches.open(name)).keys()) urls.push(new URL(request.url).pathname);
      }
      return urls;
    })).filter((path) => path.endsWith("/e2e_other.js"));
    expect(file).toEqual([]);
    const done = { status: 200, text: '{"result":"done"}' };
    // The same Worker loads the module first and later starts its threads.
    expect(await runTask(page, "e2e.moduleThreads", { count: 0, ms: 0 })).toMatchObject(done);
    const deleted = await page.evaluate(async () => {
      let count = 0;
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          if (new URL(request.url).pathname.endsWith("/e2e_other.js") && (await cache.delete(request))) count += 1;
        }
      }
      return count;
    });
    expect(deleted).toBe(1);
    const original = site.directory;
    if (problem === "missing") await site.stop();
    else {
      site.directory = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
      cpSync(original, site.directory, { recursive: true });
      const path = readdirSync(join(site.directory, "wasm"), { recursive: true, withFileTypes: true })
        .find((entry) => entry.name === "e2e_other.js")!;
      appendFileSync(join(path.parentPath, path.name), "\n// changed\n");
    }
    expect(await runTask(page, "e2e.moduleThreads", { count: 3, ms: 2000 }, 4)).toMatchObject(FAILED);
    if (problem === "missing") await site.start();
    site.directory = original;
    for (let round = 0; round < 3; round++) {
      expect(await runTask(page, "e2e.moduleThreads", { count: 3, ms: 300 }, 4), `round ${round}`).toMatchObject(done);
    }
    const together = await Promise.all(Array.from({ length: 6 }, () =>
      runTask(page, "e2e.moduleThreads", { count: 3, ms: 300 }, 4)));
    for (const result of together) expect(result).toMatchObject(done);
  });
}

test("a late error of a stopped thread affects neither its task nor a later one", async ({ page, site }) => {
  await openApp(page, site);
  for (let round = 0; round < 2; round++) {
    expect(await runTask(page, "e2e.threadFailure", { kind: "terminated" }, 4)).toMatchObject({
      status: 200, text: '{"result":"done"}',
    });
    // This uses the same Worker when the second late error arrives.
    expect((await runTask(page, "e2e.spin", { ms: 800 })).status).toBe(200);
  }
});

test("cancelling tasks with silent threads frees their Workers", async ({ page, site }) => {
  await openApp(page, site);
  const names = await page.evaluate(() => Promise.all([1, 2, 3, 4, 5].map(async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    return fetch("/api/e2e/task", {
      method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "e2e.threadFailure", payload: { kind: "silent" }, threads: 4 }),
    }).then(() => "finished", (error) => (error as Error).name);
  })));
  expect(names).toEqual(Array.from({ length: 5 }, () => "AbortError"));
  const started = Date.now();
  await expectPoolWorks(page);
  expect(Date.now() - started).toBeLessThan(10_000);
});

for (const name of ["compute_entry", "compute_worker"]) {
  for (const problem of ["missing", "changed"]) {
    test(`a task ends if its Worker code cannot be used: ${name} ${problem}`, async ({ page, site }) => {
      await openApp(page, site);
      const session = await createSession(page);
      const deleted = await page.evaluate(async (part) => {
        let count = 0;
        for (const cacheName of await caches.keys()) {
          const cache = await caches.open(cacheName);
          for (const request of await cache.keys()) {
            if (request.url.includes(`/assets/${part}-`) && (await cache.delete(request))) count += 1;
          }
        }
        return count;
      }, name);
      expect(deleted).toBe(1);

      const original = site.directory;
      if (problem === "missing") {
        await site.stop();
      } else {
        // Another version of the code, which would still run.
        site.directory = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
        cpSync(original, site.directory, { recursive: true });
        const file = readdirSync(join(original, "assets")).find((item) => item.startsWith(`${name}-`))!;
        appendFileSync(join(site.directory, "assets", file), "\n// changed\n");
      }
      const started = Date.now();
      expect(await runTask(page, "e2e.spin", { ms: 50 })).toMatchObject(FAILED);
      expect(Date.now() - started).toBeLessThan(10_000);

      site.directory = original;
      if (problem === "missing") await site.start();
      await expectPoolWorks(page);
      expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
    });
  }
}

test("the entry of the normal site runs once in each controlled Worker", async ({ page }) => {
  const entry = readdirSync(join(PRODUCTION_DIST, "assets")).find((item) => item.startsWith("compute_entry-"));
  expect(entry).toBeDefined();
  expect(E2E_DIST).not.toBe(PRODUCTION_DIST);
  const site = new Site(PRODUCTION_DIST);
  await site.start();
  await openApp(page, site);
  site.requests.length = 0;
  const messages = await page.evaluate((file) => Promise.all(Array.from({ length: 6 }, (_, index) =>
    new Promise<string[]>((resolve) => {
      const received: string[] = [];
      const worker = new Worker(`/assets/${file}?instance=test-${index}`, { type: "module" });
      worker.onmessage = ({ data }) => received.push((data as { type: string }).type);
      worker.onerror = () => received.push("error event");
      worker.postMessage({ type: "init", engineId: "test", lockName: `test-${index}` });
      worker.postMessage({ type: "run", task: "unknown", payload: 0, threads: 1, cancelFlag: new SharedArrayBuffer(4) });
      setTimeout(() => {
        worker.terminate();
        resolve(received);
      }, 3000);
    }))), entry!);
  expect(messages).toEqual(Array.from({ length: 6 }, () => ["ready", "error"]));
  expect(site.requests.filter((request) => request.includes("compute_"))).toEqual([]);
  await site.stop();
});

test("the development server controls Workers and reports failed threads in the same way", async ({ page }) => {
  await page.goto(process.env.LUMINA_DEV_URL!);
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  for (let round = 0; round < 3; round++) await runTogether(page);
  expect(await runTask(page, "e2e.threadFailure", { kind: "missing-late" }, 4)).toMatchObject(FAILED);
  await expectPoolWorks(page);
});
