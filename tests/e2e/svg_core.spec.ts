// SPDX-License-Identifier: AGPL-3.0-only

/**
 * svg-core in the real site: service worker (cross-origin isolation), engine, compute Worker and
 * pthreads. Numeric comparison with the original is in web/test/wasm/svg_core.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { api, expect, openApp, REPO_DIR, test, type Page } from "./fixtures";

interface Result {
  status: string;
  reason: string;
  workers: number;
  threads: number;
  isolated: boolean;
  hash: string;
}

async function analyze(page: Page, svg: string, threads: number, replayThreads?: string): Promise<Result> {
  const response = await api(page, "POST", "/api/e2e/task", {
    task: "e2e.svgCore", payload: { svg, replayThreads }, threads,
  });
  expect(response.status, response.text).toBe(200);
  return (JSON.parse(response.text) as { result: Result }).result;
}

const load = <T>(name: string): T =>
  JSON.parse(gunzipSync(readFileSync(join(REPO_DIR, "tests/fixtures/svg_core/boundary", name))).toString()) as T;

// Each path has more than 128 points, so svg-core uses threads by its default rule.
const LARGE_INPUT = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${Array.from(
  { length: 32 },
  (_, i) => `<path fill="#${((i * 99991) % 0xffffff).toString(16).padStart(6, "0")}" d="M${i} 0${Array.from(
    { length: 200 }, (_, k) => `L${(i + (k % 2)).toFixed(2)} ${k / 3}`).join("")}Z"/>`,
).join("")}</svg>`;

// Result of the first run (the same in all three browsers); a change means that results changed.
const LARGE_INPUT_HASH = "faf2e3f8330b5d94bf7f2b29cdfc21c85a7040568b5f590a910eda9239dadf21";

test.beforeEach(async ({ page, site }) => {
  await openApp(page, site);
});

test("uses the allowed threads, with the same result for every count", async ({ page }) => {
  const serial = await analyze(page, LARGE_INPUT, 1);
  expect(serial).toMatchObject({ status: "supported", reason: "", workers: 1, threads: 1, isolated: true });
  for (const threads of [2, 4]) {
    const parallel = await analyze(page, LARGE_INPUT, threads);
    expect(parallel.threads).toBe(threads);
    expect(parallel.workers).toBe(threads);
    expect(parallel.hash).toBe(serial.hash);
  }
  // Asking svg-core for more threads than allowed must not start more.
  const limited = await analyze(page, LARGE_INPUT, 2, "16");
  expect(limited.workers).toBe(2);
  expect(limited.hash).toBe(serial.hash);
  // WebAssembly is deterministic, so all browsers must give this result.
  expect(serial.hash).toBe(LARGE_INPUT_HASH);
});

test("handles the same nesting depth as the original", async ({ page }) => {
  test.setTimeout(180_000);
  type Reference = { analyze: Record<string, { result: { status: string; reason_code: string } }> };
  const cases = load<{ analyze: { id: string; svg: string }[] }>("cases.json.gz").analyze
    .filter((item) => item.id.startsWith("analyze:boundary:deep/"));
  const reference = load<Reference>("darwin-arm64.json.gz").analyze;
  expect(cases).toHaveLength(25);
  for (const { id, svg } of cases) {
    const { status, reason } = await analyze(page, svg, 2);
    const expected = reference[id]!.result;
    expect([status, reason], id).toEqual([expected.status, expected.reason_code]);
  }
});
