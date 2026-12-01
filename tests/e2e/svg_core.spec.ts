// SPDX-License-Identifier: AGPL-3.0-only

/**
 * svg-core in the real site: service worker (cross-origin isolation), engine, compute Worker and
 * pthreads. Numeric comparison with the original is in web/test/wasm/svg_core.test.ts.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { analyzeSvg, disposeSvgCore, initSvgCore } from "../../web/src/wasm/svg_core";
import { api, expect, openApp, REPO_DIR, test, type Page } from "./fixtures";

interface Result {
  status: string;
  reason: string;
  workers: number;
  threads: number;
  isolated: boolean;
  milliseconds: number;
  memoryBytes: number;
  hash: string;
}

async function analyze(
  page: Page, svg: string, threads: number, options: { replayThreads?: string; width?: number } = {},
): Promise<Result> {
  const response = await api(page, "POST", "/api/e2e/task", {
    task: "e2e.svgCore", payload: { svg, ...options }, threads,
  });
  expect(response.status, response.text).toBe(200);
  return (JSON.parse(response.text) as { result: Result }).result;
}

const load = <T>(name: string, group = "boundary"): T =>
  JSON.parse(gunzipSync(readFileSync(join(REPO_DIR, "tests/fixtures/svg_core", group, name))).toString()) as T;

/** Result in Node, which svg_core.test.ts compares with the original, value by value. */
async function analyzeInNode(svg: string, width: number, threads: number) {
  await initSvgCore({ threads });
  try {
    const result = analyzeSvg(new TextEncoder().encode(svg), width, 0.02);
    const hash = createHash("sha256");
    for (const collection of [result.raw, result.visible, result.silhouette, result.unprintableFragments]) {
      for (const value of Object.values(collection)) {
        if (ArrayBuffer.isView(value)) hash.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      }
    }
    return { status: result.status, reason: result.reasonCode, hash: hash.digest("hex") };
  } finally {
    disposeSvgCore();
  }
}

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
  const limited = await analyze(page, LARGE_INPUT, 2, { replayThreads: "16" });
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

test("handles deep and memory-heavy documents like the original", async ({ page }) => {
  test.setTimeout(900_000);
  type Reference = { analyze: Record<string, { result: { status: string; reason_code: string } }> };
  const cases = load<{ analyze: { id: string; svg: string; width: number }[] }>("cases.json.gz", "stress").analyze;
  const reference = load<Reference>("darwin-arm64.json.gz", "stress").analyze;
  expect(cases.length).toBeGreaterThanOrEqual(48);
  for (const { id, svg, width } of cases) {
    const expected = reference[id]!.result;
    const node = await analyzeInNode(svg, width, 2);
    expect([node.status, node.reason], id).toEqual([expected.status, expected.reason_code]);
    const { status, reason, hash } = await analyze(page, svg, 2, { width });
    expect({ status, reason, hash }, id).toEqual(node);
  }
});

test("cancels a running analysis, then works normally with several tasks", async ({ page }) => {
  test.setTimeout(180_000);
  const before = await analyze(page, LARGE_INPUT, 4);
  expect(before.workers).toBe(4);
  // Takes many seconds, and svg-core cannot stop in the middle, so the Worker has to be replaced.
  const slow = load<{ analyze: { id: string; svg: string }[] }>("cases.json.gz", "stress").analyze
    .find((item) => item.id === "analyze:stress:use/2000")!;
  for (const threads of [1, 4]) {
    const outcome = await page.evaluate(async ({ svg, threads: limit }) => {
      const controller = new AbortController();
      const started = performance.now();
      setTimeout(() => controller.abort(), 1500);
      const code = await window.__luminaAxios
        .post("/api/e2e/task", { task: "e2e.svgCore", payload: { svg }, threads: limit }, { signal: controller.signal })
        .then(() => "done", (error) => error.code as string);
      return { code, milliseconds: performance.now() - started };
    }, { svg: slow.svg, threads });
    expect(outcome.code).toBe("ERR_CANCELED");
    expect(outcome.milliseconds).toBeGreaterThan(1400);
    expect(outcome.milliseconds).toBeLessThan(6000);
  }
  // More tasks than Workers. The canceled ones must not block a Worker or any threads.
  const started = Date.now();
  const results = await Promise.all([1, 4, 2, 4, 1, 4].map((threads) => analyze(page, LARGE_INPUT, threads)));
  expect(results.map((result) => [result.status, result.hash])).toEqual(results.map(() => ["supported", before.hash]));
  for (const result of results) expect(result.workers).toBeLessThanOrEqual(result.threads);
  expect(Date.now() - started).toBeLessThan(30_000);
});

// svg_core.test.ts compares the Node results of these cases with the original, value by value.
const LARGE_CASES = join(REPO_DIR, "tests/local-data/svg_core/large/cases.json.gz");

test("gives the same results as Node for large documents", async ({ page, browserName }) => {
  test.skip(!existsSync(LARGE_CASES), "tests/local-data is not available");
  test.setTimeout(3_600_000);
  const cases = (JSON.parse(gunzipSync(readFileSync(LARGE_CASES)).toString()) as {
    analyze: { id: string; svg: string; width: number; tolerance: number; strokes: boolean }[];
  }).analyze.filter((item) => item.tolerance === 0.02 && item.strokes);
  expect(cases.length).toBeGreaterThanOrEqual(12);
  for (const { id, svg, width } of cases) {
    // Takes about two minutes each time, so use one browser and one run.
    const huge = id.includes("size/huge");
    if (huge && browserName !== "chromium") continue;
    const expected = await analyzeInNode(svg, width, 4);
    for (const threads of [1, 4]) {
      let best = Number.POSITIVE_INFINITY;
      let memory = 0;
      for (let run = 0; run < (huge ? 1 : 3); run += 1) {
        const result = await analyze(page, svg, threads, { width });
        expect({ status: result.status, reason: result.reason, hash: result.hash }, `${id}, ${threads} threads`)
          .toEqual(expected);
        best = Math.min(best, result.milliseconds);
        memory = Math.max(memory, result.memoryBytes);
      }
      console.log(`${browserName} ${threads} threads ${Math.round(best)} ms ${Math.round(memory / 2 ** 20)} MiB ${id.slice(8, 80)}`);
    }
  }
});
