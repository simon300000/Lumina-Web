// SPDX-License-Identifier: AGPL-3.0-only
// Time and memory of large material candidate runtimes and of the dynamic solver in a real compute Worker. Only runs
// when it is asked for, in Chromium, through tools/e2e.sh:
//
//   LUMINA_BENCH=1 LUMINA_BENCH_CASES=cand33m_10,... pnpm test:e2e --project=chromium tests/e2e/material_budget_bench.spec.ts
//
// Without LUMINA_BENCH_CASES, every case runs. Each case uses a new browser context and appends one JSON line to
// build/logs/material_bench.jsonl. Memory, sampled while the task runs:
//   uasm_max_bytes   the largest performance.measureUserAgentSpecificMemory() of the page (with its Workers)
//   rss_max_bytes    the largest sum of the RSS of the browser's processes (their ids from CDP, then `ps -p`)
// When the RSS sum goes over LUMINA_BENCH_RSS_LIMIT_GIB (default 16), the page is closed and the case fails, so a
// case never fills this machine's memory. Upstream's numbers: tools/oracle/bench_material_budget.py.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { REPO_DIR, api, expect, openApp, test } from "./fixtures";

const GIB = 1024 ** 3;
const RSS_LIMIT = Number(process.env.LUMINA_BENCH_RSS_LIMIT_GIB ?? "16") * GIB;
const OUTPUT = join(REPO_DIR, "build/logs/material_bench.jsonl");
/** The helper Workers of the product's material routes (DEFAULT_CANDIDATE_BUILD_WORKERS on 16+ cores). */
const THREADS = Number(process.env.LUMINA_BENCH_THREADS ?? "16");

const CASES: Record<string, Record<string, unknown>> = {
  // Small checks of the measuring code.
  smoke_cand: { kind: "candidate", materialCount: 8, layerCount: 8, candidateBudget: 1_048_576 },
  smoke_dyn: { kind: "dynamic", materialCount: 8, minLayerCount: 5, maxLayerCount: 7, candidateBudget: 131_072, targetSide: 4 },
  // 8 ** 10 > budget: the streaming replacement branch.
  cand33m_10: { kind: "candidate", materialCount: 8, layerCount: 10, candidateBudget: 33_554_432 },
  cand67m_10: { kind: "candidate", materialCount: 8, layerCount: 10, candidateBudget: 67_108_864 },
  // 20 layers: layer DP.
  cand33m_20: { kind: "candidate", materialCount: 8, layerCount: 20, candidateBudget: 33_554_432 },
  cand67m_20: { kind: "candidate", materialCount: 8, layerCount: 20, candidateBudget: 67_108_864 },
  // Dynamic layers 5..20 with the product's budget (PREVIEW_SAFE_CANDIDATE_BUDGET), 16 ** 3 targets.
  dyn1m_5_20: { kind: "dynamic", materialCount: 8, minLayerCount: 5, maxLayerCount: 20, candidateBudget: 1_048_576, targetSide: 16 },
  // The same with an estimate of 64 MiB (a device with little memory) and of 1 MiB.
  dyn1m_5_20_low: {
    kind: "dynamic", materialCount: 8, minLayerCount: 5, maxLayerCount: 20, candidateBudget: 1_048_576, targetSide: 16,
    availableBytes: 64 * 1024 ** 2,
  },
  cand33m_10_low: {
    kind: "candidate", materialCount: 8, layerCount: 10, candidateBudget: 33_554_432, availableBytes: 1024 ** 2,
  },
};
const wanted = (process.env.LUMINA_BENCH_CASES ?? Object.keys(CASES).join(",")).split(",").filter(Boolean);

test.describe("material budgets", () => {
  test.skip(process.env.LUMINA_BENCH !== "1", "set LUMINA_BENCH=1");
  test.describe.configure({ mode: "serial", retries: 0 });

  for (const name of wanted) {
    test(name, async ({ page, site, browser, browserName }) => {
      expect(browserName).toBe("chromium");
      expect(Object.keys(CASES)).toContain(name);
      test.setTimeout(30 * 60_000);
      await openApp(page, site);
      const cdp = await browser.newBrowserCDPSession();
      let rssMax = 0;
      let overLimit = false;
      let pids: number[] = [];
      const sample = async () => {
        const info = (await cdp.send("SystemInfo.getProcessInfo")).processInfo;
        pids = info.map((entry) => entry.id);
        let out = "";
        try {
          out = execFileSync("ps", ["-o", "rss=", "-p", pids.join(",")], { encoding: "utf8" });
        } catch (error) {
          out = (error as { stdout?: string }).stdout ?? ""; // a process that just ended
        }
        const rss = out.split("\n").filter(Boolean).reduce((sum, line) => sum + Number(line.trim()) * 1024, 0);
        rssMax = Math.max(rssMax, rss);
        if (rss > RSS_LIMIT && !overLimit) {
          overLimit = true;
          await page.close();
        }
      };
      await sample();
      const rssStart = rssMax;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          await sample().catch(() => undefined);
          await new Promise((done) => setTimeout(done, 500));
        }
      })();
      await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__memMax = 0;
        w.__memSamples = 0;
        w.__memStop = false;
        void (async () => {
          while (!w.__memStop) {
            try {
              const memory = await (performance as unknown as {
                measureUserAgentSpecificMemory(): Promise<{ bytes: number }>;
              }).measureUserAgentSpecificMemory();
              w.__memMax = Math.max(w.__memMax as number, memory.bytes);
              w.__memSamples = (w.__memSamples as number) + 1;
            } catch (error) {
              w.__memError = String(error);
            }
            await new Promise((done) => setTimeout(done, 1000));
          }
        })();
      });
      const load = loadavg().map((value) => +value.toFixed(2));
      const started = Date.now();
      let status = 0;
      let text = "";
      try {
        ({ status, text } = await api(page, "POST", "/api/e2e/task", {
          task: "e2e.materialBench", payload: { ...CASES[name], cacheRoot: `bench/${name}` }, threads: THREADS,
        }));
      } catch (error) {
        text = String(error);
      }
      const wallS = (Date.now() - started) / 1000;
      sampling = false;
      await sampler;
      const memory = overLimit ? null : await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__memStop = true;
        return { max: w.__memMax, samples: w.__memSamples, error: w.__memError ?? null, isolated: crossOriginIsolated };
      });
      await cdp.detach();
      let result: unknown = null;
      try {
        result = (JSON.parse(text) as { result: unknown }).result ?? JSON.parse(text);
      } catch {
        result = text.slice(0, 2000);
      }
      const record = {
        name, case: CASES[name], requested_threads: THREADS, status, wall_s: wallS, load_before: load,
        rss_start_bytes: rssStart, rss_max_bytes: rssMax, rss_limit_hit: overLimit, process_count: pids.length,
        uasm_max_bytes: memory?.max ?? null, uasm_samples: memory?.samples ?? null, uasm_error: memory?.error ?? null,
        isolated: memory?.isolated ?? null,
        result,
      };
      mkdirSync(join(REPO_DIR, "build/logs"), { recursive: true });
      appendFileSync(OUTPUT, `${JSON.stringify(record)}\n`);
      console.log(JSON.stringify(record));
      expect(overLimit, "the browser's memory went over the limit").toBe(false);
      expect(status, text.slice(0, 2000)).toBe(200);
    });
  }
});
