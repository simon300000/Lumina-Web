// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The memory that tasks register, in real Workers.
 *
 * Rules, written before the first browser run:
 * - However a task ends, the pool forgets everything that it and its helpers registered: success, an error,
 *   cancellation at a checkpoint, cancellation of a stuck task (its Worker is terminated), a Worker that stops,
 *   a thread that fails, and a helper that stops or has a failed thread. The next task must see exactly the
 *   estimate from before. Other tasks and sessions must not be affected.
 * - While a task runs, what its helpers registered still counts after these helpers have ended, because the
 *   task can own arrays that they returned. Nothing is released before the task ends, except by reserve().
 * - Only Chromium reports its memory, so only there can the numbers be compared. In Firefox and WebKit,
 *   `availableBytes` must be unknown. All other checks are the same in the three browsers.
 * - The numbers never refuse a task, also if more is registered than the whole estimate.
 * - The fourth argument of map() limits the number of helpers. The results stay in input order.
 */
import { type Page, api, expect, openApp, test } from "./fixtures";

const FAILED = { status: 500, text: '{"detail":"Internal server error"}' };
const BYTES = 1024 ** 2;

function register(page: Page, end: string, bytes = BYTES, threads = 1) {
  return api(page, "POST", "/api/e2e/task", { task: "e2e.register", payload: { end, bytes }, threads });
}

/** The estimates of a new task: at its start, after it has registered `bytes`, and after its helpers ended. */
async function measure(page: Page, end = "finish", bytes = BYTES, threads = 1): Promise<(number | null)[]> {
  const { status, text } = await register(page, end, bytes, threads);
  expect(status, text).toBe(200);
  return (JSON.parse(text) as { result: (number | null)[] }).result;
}

function cancel(page: Page, end: string): Promise<string> {
  return page.evaluate(([how, bytes]) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    return fetch("/api/e2e/task", {
      method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "e2e.register", payload: { end: how, bytes }, threads: 1 }),
    }).then(() => "finished", (error) => (error as Error).name);
  }, [end, BYTES] as const);
}

test("forgets the memory of a task however it ends", async ({ page, site, browserName }) => {
  test.setTimeout(120_000);
  await openApp(page, site);
  const session = JSON.parse((await api(page, "POST", "/api/e2e/session")).text) as object;
  const [initial, registered] = await measure(page);
  if (browserName === "chromium") {
    expect(initial).toBeGreaterThan(BYTES);
    expect(registered).toBe(initial! - BYTES);
  } else {
    expect([initial, registered]).toEqual([null, null]);
  }
  const expectClean = async () => {
    // A cancelled Worker may still have to be stopped.
    await expect.poll(async () => (await measure(page))[0], { timeout: 10_000 }).toBe(initial);
    expect((await api(page, "POST", "/api/session/heartbeat", session)).status).toBe(200);
  };

  await expectClean();
  expect((await register(page, "fail")).status).toBe(500);
  await expectClean();
  for (const end of ["spin", "block"]) {
    expect(await cancel(page, end)).toBe("AbortError");
    await expectClean();
  }
  for (const end of ["crash", "thread"]) {
    expect(await register(page, end), end).toMatchObject(FAILED);
    await expectClean();
  }
  for (const end of ["helper-crash", "helper-thread"]) {
    expect(await register(page, end, BYTES, 4), end).toMatchObject(FAILED);
    await expectClean();
  }

  // More than the estimate only leaves 0.
  const [, afterHuge] = await measure(page, "finish", 2 ** 45);
  expect(afterHuge).toBe(browserName === "chromium" ? 0 : null);
  await expectClean();
});

test("counts what ended helpers registered until the task ends", async ({ page, site, browserName }) => {
  await openApp(page, site);
  const threads = await page.evaluate(() => Math.min(4, navigator.hardwareConcurrency));
  expect(threads).toBeGreaterThan(1);
  const [initial, registered, afterHelpers] = await measure(page, "helpers", BYTES, threads);
  if (browserName === "chromium") {
    expect([registered, afterHelpers]).toEqual([initial! - BYTES, initial! - 5 * BYTES]);
  } else {
    expect([initial, registered, afterHelpers]).toEqual([null, null, null]);
  }
  expect((await measure(page))[0]).toBe(initial);
});

test("map() can use fewer helpers than threads", async ({ page, site }) => {
  await openApp(page, site);
  const threads = await page.evaluate(() => Math.min(4, navigator.hardwareConcurrency));
  expect(threads).toBeGreaterThan(2);
  for (const [maxWorkers, expected] of [[2, 2], [1, 1], [100, threads]]) {
    const { status, text } = await api(page, "POST", "/api/e2e/task", {
      task: "e2e.helperCount", payload: { count: 8, maxWorkers }, threads,
    });
    expect(status, text).toBe(200);
    const { order, workers } = (JSON.parse(text) as { result: { order: number[]; workers: string[] } }).result;
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(workers).size).toBe(expected);
  }
});
