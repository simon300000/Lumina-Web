// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compute Workers that start together, and threads that cannot start.
 *
 * Rules, written before the fix and the same in every browser. There are no retries, no skipped cases, and the
 * test and task limits are not changed:
 * - Every compute Worker and helper Worker must be controlled by the service worker and cross-origin isolated,
 *   however many start at the same time. They only read a cached file, so the server must not receive any
 *   request for it, and the same must work offline. One request is enough to fail: such a Worker would also
 *   load WASM without the integrity check.
 * - If a thread of a WASM module cannot start, its task must end with the same 500 as other Worker crashes,
 *   even if the module's loading promise never settles, and even if the error came before the module set its
 *   error handler. Later tasks must run, and sessions must not be lost.
 */
import { api, expect, openApp, test, type Page, type Site } from "./fixtures";

const DATA = "GET /data/machine_registry/registry.json";

function runTask(page: Page, task: string, payload: unknown, threads = 1) {
  return api(page, "POST", "/api/e2e/task", { task, payload, threads });
}

interface FetchResult {
  ok: boolean;
  isolated: boolean;
}

/** Run tasks together, and return what each of them and their helpers found. */
async function runTogether(page: Page, round: number): Promise<FetchResult[]> {
  const single = (index: number) => runTask(page, "e2e.fetch", { id: `${round}-${index}`, ms: 300 });
  const helpers = (index: number) => runTask(
    page, "e2e.fetchMap", { ids: [0, 1, 2, 3].map((part) => `${round}-${index}-${part}`), ms: 300 }, 4,
  );
  const responses = await Promise.all([single(0), helpers(1), single(2), helpers(3), single(4), helpers(5)]);
  return responses.flatMap(({ status, text }) => {
    expect(status, text).toBe(200);
    return (JSON.parse(text) as { result: FetchResult | FetchResult[] }).result;
  });
}

async function expectControlled(page: Page, site: Site): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const results = await runTogether(page, round);
    expect(results).toEqual(Array.from({ length: 15 }, () => ({ ok: true, isolated: true })));
  }
  expect(site.requests.filter((request) => request === DATA)).toEqual([]);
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

for (const kind of ["missing", "missing-late", "throw", "messageerror"]) {
  test(`a thread that cannot start ends its task: ${kind}`, async ({ page, site }) => {
    await openApp(page, site);
    const session = JSON.parse((await api(page, "POST", "/api/e2e/session")).text) as { session_id: string };
    const started = Date.now();
    const [failed, other] = await Promise.all([
      runTask(page, "e2e.threadFailure", { kind }, 4),
      runTask(page, "e2e.spin", { ms: 500 }),
    ]);
    expect(failed).toMatchObject({ status: 500, text: '{"detail":"Internal server error"}' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(other.status).toBe(200);

    const later = await Promise.all(Array.from({ length: 5 }, () => runTask(page, "e2e.spin", { ms: 50 })));
    expect(later.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
    expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
  });
}
