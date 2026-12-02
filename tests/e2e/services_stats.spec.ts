// SPDX-License-Identifier: AGPL-3.0-only
// Usage counts from compute Workers of real browsers. Rules, set before any result:
// - N calls that start at 0 return 1 to N, each exactly once, and `/api/system/stats` is exactly N.
// - The calls run in compute Workers, and at least two Workers of each tab are used.
// - A failed write returns the increased value without an error and does not change the stored count.
import { apiJson, expect, openApp, test, type Page } from "./services_fixtures";

interface Result { values: number[]; script: string; started: number }

const TASKS = 8;
const CALLS = 25;

const oneTo = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);
const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);
const getStats = (page: Page) => apiJson<Record<string, number>>(page, "GET", "/api/system/stats");

async function runTask<T>(page: Page, task: string, payload: unknown, threads = 1): Promise<T> {
  return (await apiJson<{ result: T }>(page, "POST", "/api/e2e/task", { task, payload, threads })).result;
}

const count = (page: Page, key: string) =>
  Promise.all(Array.from({ length: TASKS }, () => runTask<Result>(page, "e2e.stats", { key, count: CALLS })));

function expectComputeWorkers(results: Result[]): void {
  for (const { script } of results) expect(new URL(script).pathname).toMatch(/compute_(worker|entry)/);
  expect(new Set(results.map((result) => result.started)).size).toBeGreaterThan(1);
}

test("overlapping tasks in compute Workers do not lose or repeat a count", async ({ page, site }) => {
  await openApp(page, site);
  expect(await getStats(page)).toEqual({ calibrations: 0, extractions: 0, conversions: 0 });
  const results = await count(page, "conversions");
  expectComputeWorkers(results);
  expect(sorted(results.flatMap((result) => result.values))).toEqual(oneTo(TASKS * CALLS));
  expect(await getStats(page)).toEqual({ calibrations: 0, extractions: 0, conversions: TASKS * CALLS });
  // The count is kept after a reload.
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect((await getStats(page)).conversions).toBe(TASKS * CALLS);
});

test("overlapping tasks in two tabs do not lose or repeat a count", async ({ page, context, site }) => {
  await openApp(page, site);
  const other = await context.newPage();
  await openApp(other, site);
  const [first, second, calibrations] = await Promise.all([
    count(page, "conversions"), count(other, "conversions"), count(other, "calibrations"),
  ]);
  expectComputeWorkers(first);
  expectComputeWorkers(second);
  expect(sorted([...first, ...second].flatMap((result) => result.values))).toEqual(oneTo(2 * TASKS * CALLS));
  expect(sorted(calibrations.flatMap((result) => result.values))).toEqual(oneTo(TASKS * CALLS));
  const expected = { calibrations: TASKS * CALLS, extractions: 0, conversions: 2 * TASKS * CALLS };
  expect(await getStats(page)).toEqual(expected);
  expect(await getStats(other)).toEqual(expected);
});

test("helper Workers of one task count correctly", async ({ page, site }) => {
  await openApp(page, site);
  const threads = await page.evaluate(() => Math.min(navigator.hardwareConcurrency, 4));
  expect(threads).toBeGreaterThan(1);
  const result = await runTask<{ threads: number; values: number[]; scripts: string[] }>(
    page, "e2e.statsMap", { key: "extractions", count: CALLS, parts: TASKS }, threads);
  expect(result.threads).toBeGreaterThan(1);
  for (const script of result.scripts) expect(new URL(script).pathname).toMatch(/compute_(worker|entry)/);
  expect(sorted(result.values)).toEqual(oneTo(TASKS * CALLS));
  expect(await getStats(page)).toEqual({ calibrations: 0, extractions: TASKS * CALLS, conversions: 0 });
});

test("a failed write in a compute Worker returns the new value and keeps the stored count", async ({ page, site }) => {
  await openApp(page, site);
  await runTask<Result>(page, "e2e.stats", { key: "conversions", count: 3 });
  const failed = await runTask<Result>(page, "e2e.stats", { key: "conversions", count: 2, abort: true });
  expect(failed.values).toEqual([4, 4]);
  expect((await getStats(page)).conversions).toBe(3);
  expect((await runTask<Result>(page, "e2e.stats", { key: "conversions", count: 1 })).values).toEqual([4]);
  expect((await getStats(page)).conversions).toBe(4);
});
