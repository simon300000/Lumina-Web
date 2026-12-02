// SPDX-License-Identifier: AGPL-3.0-only
// Times the Web vectorizer in Chromium and the wheel in turns, with the same pixels and parameters. It only runs
// when it is asked for, and always through tools/e2e.sh, so the browser uses the folders below build/e2e:
//
//   VECTORIZER_BENCH=<case or group>,... pnpm test:e2e vectorizer_bench --project=chromium --workers=1
//
// VECTORIZER_BENCH_RUNS=3, VECTORIZER_BENCH_WHEEL=1,18,default (empty: Web only) and
// VECTORIZER_BENCH_OUT=build/bench/vectorizer.jsonl are optional. The images must exist
// (tools/oracle/gen_vectorizer_large.py). Every run uses a new browser context, Worker and module, or a new
// Python process in the oracle's sandbox. Every result must have the SVG hash of cases.json. All runs are
// written to the file. This does not decide whether a budget is met: the rule is in tolerances.json, the
// reference time must be approved, and the computer must be idle.
//
// For the wheel's numbers, see --measure in gen_vectorizer_large.py. A Web run is in one Worker:
//   start_s  load and start the module          run_s     calculate
//   copy_s   copy the pixels into WebAssembly   result_s  read the SVG text
//   cpu_s    CPU time of all renderer processes, so it includes the other threads of the page
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test as base, type Browser } from "@playwright/test";
// @ts-ignore -- plain JavaScript, shared with tools/bench
import { CASES, DATA, ROOT, load, measure } from "../../tools/bench/vectorizer_cases.mjs";
import { expect } from "./fixtures";

const wanted = (process.env.VECTORIZER_BENCH ?? "").split(",").filter(Boolean);
const runs = Number(process.env.VECTORIZER_BENCH_RUNS ?? "3");
const wheelThreads = (process.env.VECTORIZER_BENCH_WHEEL ?? "1,18,default").split(",").filter(Boolean);
const output = resolve(ROOT, process.env.VECTORIZER_BENCH_OUT ?? "build/bench/vectorizer.jsonl");
const names: string[] = CASES
  .filter((item: { name: string; group: string }) => wanted.includes(item.name) || wanted.includes(item.group))
  .map((item: { name: string }) => item.name);

type Result = Record<string, unknown> & { wall_s: number; svg_sha256: string };

const test = base.extend<{ origin: string }>({
  // eslint-disable-next-line no-empty-pattern
  origin: async ({}, use) => {
    const files: Record<string, [string, string]> = {
      "/": ["", "text/html"],
      "/vectorizer.js": [join(ROOT, "build/wasm/vectorizer/vectorizer.js"), "text/javascript"],
      "/vectorizer.wasm": [join(ROOT, "build/wasm/vectorizer/vectorizer.wasm"), "application/wasm"],
      ...Object.fromEntries(names.map((name) => [`/${name}.npy`, [join(DATA, `${load(name).info.image}.npy`), "application/octet-stream"]])),
    };
    const server: Server = createServer((request, response) => {
      const entry = files[decodeURIComponent(request.url!)];
      if (!entry) return void response.writeHead(404).end();
      response.setHeader("Content-Type", entry[1]);
      response.end(entry[0] ? readFileSync(entry[0]) : "<!doctype html>");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  },
});

async function runWeb(browser: Browser, origin: string, name: string): Promise<Result> {
  const load1 = loadavg().map((value) => +value.toFixed(2));
  const cdp = await browser.newBrowserCDPSession();
  const rendererCpu = async () => (await cdp.send("SystemInfo.getProcessInfo")).processInfo
    .filter((entry) => entry.type === "renderer").reduce((sum, entry) => sum + entry.cpuTime, 0);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    const { width, height, channels, params } = load(name);
    const before = await rendererCpu();
    const { text, ...result } = await page.evaluate(async ([source, input]) => {
      const code = `${source.replace(/^export /, "")}
        onmessage = async (event) => {
          try { postMessage({ ok: await measure(event.data) }); } catch (error) { postMessage({ error: String(error) }); }
        };`;
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
      const answer = await new Promise<{ ok?: Result & { text: string }; error?: string }>((done) => {
        worker.onmessage = (event) => done(event.data as { ok?: Result & { text: string } });
        worker.postMessage(input);
      });
      if (!answer.ok) throw new Error(answer.error);
      return answer.ok;
    }, [measure.toString(), { data: `${origin}/${encodeURIComponent(name)}.npy`, url: `${origin}/vectorizer.js`, width, height, channels, params }] as const);
    const cpu_s = +((await rendererCpu()) - before).toFixed(3);
    return { load: load1, ...result, cpu_s, svg_sha256: createHash("sha256").update(text).digest("hex") };
  } finally {
    await context.close();
    await cdp.detach();
  }
}

function runWheel(name: string, threads: string, mode: "time" | "count"): Result {
  const out = execFileSync(join(ROOT, "tools/oracle/run.sh"), [
    "python", join(ROOT, "tools/oracle/gen_vectorizer_large.py"), `--measure=${name}`, `--threads=${threads}`, `--mode=${mode}`,
  ], { encoding: "utf8", maxBuffer: 2 ** 28 });
  const { name: _name, expected: _expected, ...result } =
    JSON.parse(out.split("\n").find((line) => line.startsWith("MEASURE "))!.slice(8)) as Result & { name: string; expected: unknown };
  return result as unknown as Result;
}

test.describe("vectorizer times", () => {
  test.skip(wanted.length === 0, "set VECTORIZER_BENCH");
  test.describe.configure({ mode: "serial", retries: 0 });

  test("every requested case or group exists", () => {
    for (const item of wanted) {
      expect(CASES.some((entry: { name: string; group: string }) => entry.name === item || entry.group === item), item).toBe(true);
    }
  });

  for (const name of names) {
    test(name, async ({ browser, browserName, origin }) => {
      expect(browserName).toBe("chromium");
      test.setTimeout(3_600_000);
      const results: Record<string, Result[]> = { web: [] };
      for (const threads of wheelThreads) results[`wheel_${threads}`] = [];
      for (let i = 0; i < runs; i++) {
        results.web.push(await runWeb(browser, origin, name));
        for (const threads of wheelThreads) results[`wheel_${threads}`].push(runWheel(name, threads, "time"));
      }
      const counts = Object.fromEntries(wheelThreads.map((threads) => [`wheel_${threads}`, runWheel(name, threads, "count")]));
      const fastest = Object.fromEntries(Object.entries(results).map(([kind, all]) => [kind, Math.min(...all.map((r) => r.wall_s))]));
      mkdirSync(dirname(output), { recursive: true });
      appendFileSync(output, JSON.stringify({ name, fastest_wall_s: fastest, results, wheel_thread_counts: counts }) + "\n");
      console.log(name, JSON.stringify(fastest));
      const hashes = [...Object.values(results).flat(), ...Object.values(counts)].map((result) => result.svg_sha256);
      expect(new Set(hashes)).toEqual(new Set([load(name).info.svg_sha256]));
    });
  }
});
