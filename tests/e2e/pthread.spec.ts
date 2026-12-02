// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Smallest reproduction of a problem that was first seen in WebKit with svg-core: a pthread Worker is
 * blocked by Cross-Origin-Embedder-Policy (COEP), and the module then never finishes loading. Uses no code
 * of the app: a small module, a static server without special headers, and a service worker (SW) that adds
 * the same headers as the app's.
 *
 * Rules, fixed before this test was run for the first time. They are the same in all browsers:
 *  - Every outer Worker is cross-origin isolated and controlled by the SW, and finishes with the right value
 *    ("stuck" after 15 s is a failure). No Worker reports an error, and nothing is blocked by COEP.
 *  - Every request to the server comes from the SW, except the first page, the SW script and its updates.
 *
 * The first three cases are like the app. The others test possible causes and fixes; passing only means
 * that a change avoids the problem here, not that it is ready for the app:
 *  - "other URL": pthread Workers use another URL than import(), so no response can be used for both.
 *  - "COEP on all responses": the import() response can also be used for a Worker.
 *  - "blob": one blob URL for all pthreads of a module, from a script checked with Subresource Integrity.
 *  - "different outer URLs": each outer Worker has its own ?instance=, and its pthreads still share one URL.
 *
 * Known differences, not passed: in WebKit, the five cases that start 6 outer Workers with the same URL at once
 * fail, because only one of them is controlled by the SW. These tests check the browser directly. The app uses
 * shell's fix instead (a different URL for each compute Worker, see startComputeWorker), which the last case and
 * svg_core_workers.spec.ts check. In WebKit, those five are skipped as "known differences: ...", and "known
 * differences: in WebKit, ..." passes only while each of them still fails in that way.
 *    Added after the first run (54 tests, 15 failures, all in WebKit: every case that starts 6 outer Workers
 *    at once). In those, only one outer Worker was controlled by the SW. The rules were not changed.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { expect, REPO_DIR, test as base, type Page } from "./fixtures";

type Mode = "plain" | "url" | "other-url" | "blob";

interface Report {
  outcome: number | string;
  controlled: string;
  isolated: boolean;
  started: number;
  ended: number;
  events: { id: number; type: string; detail: string; time: number }[];
}

const SOURCE = join(REPO_DIR, "tests/e2e/pthread");
const THREADS = [1, 4, 2, 4, 1, 4];
const MIME: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm" };

/** Files of this Playwright worker, so that parallel workers do not overwrite each other's. */
let directory = "";
let integrity = "";

const test = base.extend<{ server: { url: string; requests: string[] } }>({
  // Its own server, so the shared local proxy must allow its port.
  server: async ({ localProxy }, use) => {
    const requests: string[] = [];
    const server: Server = createServer((request, response) => {
      const url = new URL(request.url!, "http://localhost");
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/") {
        response.setHeader("Content-Type", "text/html");
        return response.end("<!doctype html><title>pthread test</title>");
      }
      if (url.pathname === "/whoami") return response.end('"server"');
      if (!["/host.js", "/plain.js", "/probe.js", "/probe.wasm", "/sw.js"].includes(url.pathname)) {
        response.statusCode = 404;
        return response.end();
      }
      response.setHeader("Content-Type", MIME[extname(url.pathname)]!);
      response.end(readFileSync(join(directory, url.pathname)));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    localProxy.allowedPorts.add(port);
    await use({ url: `http://localhost:${port}`, requests });
    localProxy.allowedPorts.delete(port);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  },
});

// eslint-disable-next-line no-empty-pattern
test.beforeAll(({}, testInfo) => {
  directory = join(REPO_DIR, `build/e2e/pthread/${testInfo.parallelIndex}`);
  mkdirSync(directory, { recursive: true });
  // The same thread, module and memory options as svg-core.
  execFileSync("emcc", [
    join(SOURCE, "probe.c"), "-O2", "-pthread", "-o", join(directory, "probe.js"), "--no-entry",
    "-sMODULARIZE=1", "-sEXPORT_ES6=1", "-sENVIRONMENT=web,worker,node", "-sPTHREAD_POOL_SIZE=Module['threads']-1",
    "-sPTHREAD_POOL_SIZE_STRICT=2", "-sALLOW_MEMORY_GROWTH=1", "-sMAXIMUM_MEMORY=4GB",
    "-sINCOMING_MODULE_JS_API=locateFile,wasmBinary,mainScriptUrlOrBlob",
  ], { stdio: ["ignore", "inherit", "inherit"] });
  for (const name of ["host.js", "sw.js"]) copyFileSync(join(SOURCE, name), join(directory, name));
  writeFileSync(join(directory, "plain.js"), "postMessage(crossOriginIsolated ? 'isolated' : 'not isolated');\n");
  integrity = `sha256-${createHash("sha256").update(readFileSync(join(directory, "probe.js"))).digest("base64")}`;
});

const CASES: { name: string; mode: Mode; parallel: boolean; coep?: "all"; instances?: boolean }[] = [
  { name: "plain nested Workers, 6 at once", mode: "plain", parallel: true },
  { name: "pthreads, one after another", mode: "url", parallel: false },
  { name: "pthreads, 6 at once", mode: "url", parallel: true },
  { name: "pthreads with another URL, 6 at once", mode: "other-url", parallel: true },
  { name: "pthreads with COEP on all responses, 6 at once", mode: "url", parallel: true, coep: "all" },
  { name: "pthreads from a blob, 6 at once", mode: "blob", parallel: true },
  { name: "pthreads with different outer URLs, 6 at once", mode: "url", parallel: true, instances: true },
];

const KNOWN = (browserName: string, instances?: boolean, parallel?: boolean) =>
  browserName === "webkit" && parallel === true && instances !== true;

async function runCase(
  page: Page, server: { url: string; requests: string[] }, browserName: string,
  { name, mode, parallel, coep, instances }: (typeof CASES)[number],
) {
  {
    const blocked: string[] = [];
    page.on("console", (message) => {
      if (/embedder/i.test(message.text())) blocked.push(message.text());
    });
    await page.goto(server.url);
    await page.evaluate(async (script) => {
      await navigator.serviceWorker.register(script);
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        });
      }
    }, `/sw.js${coep ? `?coep=${coep}` : ""}`);
    await page.reload(); // now with the headers
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);
    const first = server.requests.length;

    const reports: Report[] = await page.evaluate(async ({ list, task, together, separate }) => {
      const run = (threads: number) => new Promise<Report>((resolve, reject) => {
        const worker = new Worker(`/host.js${separate ? `?instance=${crypto.randomUUID()}` : ""}`, { type: "module" });
        worker.onmessage = ({ data }) => {
          resolve(data as Report);
          worker.terminate();
        };
        worker.onerror = (event) => reject(new Error(`outer Worker: ${event.message}`));
        worker.postMessage({ ...task, threads });
      });
      if (together) return Promise.all(list.map(run));
      const results: Report[] = [];
      for (const threads of list) results.push(await run(threads));
      return results;
    }, { list: THREADS, task: { mode, integrity }, together: parallel, separate: instances === true });
    const swLog = await page.evaluate(async () => (await fetch("/log")).json()) as {
      time: number; path: string; destination: string; mode: string; client: string;
    }[];

    const direct = server.requests.slice(first)
      .filter((request) => !request.includes("via=sw") && !request.startsWith("/sw.js"));
    const start = Math.min(...reports.map((report) => report.started));
    const details = {
      browser: browserName, case: name, outcomes: reports.map((report) => report.outcome),
      controlled: reports.map((report) => report.controlled), isolated: reports.map((report) => report.isolated),
      blocked, direct,
      workers: reports.map((report) => report.events.map(
        (event) => `${event.id} ${event.type} ${event.detail} +${Math.round(event.time - start)}`.replace(/ +/g, " "))),
      sw: swLog.filter((entry) => entry.time > start - 50).map(
        (entry) => `${entry.path} ${entry.destination || "-"} ${entry.client.slice(0, 8)} +${Math.round(entry.time - start)}`),
    };
    console.log(`PTHREAD ${JSON.stringify(details)}`);

    const expected = mode === "plain"
      ? THREADS.map(() => "isolated")
      : THREADS.map((threads) => (threads * (threads + 1)) / 2);
    const errors = reports.flatMap((report) => report.events).filter((event) => event.type.includes("error"));
    return { details, expected, errors, blocked, direct };
  }
}

for (const testCase of CASES) {
  test(testCase.name, async ({ page, server, browserName }) => {
    test.skip(KNOWN(browserName, testCase.instances, testCase.parallel),
      "known differences: WebKit lets the SW control only one of 6 outer Workers started at once with one URL");
    test.setTimeout(150_000);
    const { details, expected, errors, blocked, direct } = await runCase(page, server, browserName, testCase);
    expect(details.outcomes).toEqual(expected);
    expect(details.controlled).toEqual(THREADS.map(() => "sw"));
    expect(details.isolated).toEqual(THREADS.map(() => true));
    expect(errors).toEqual([]);
    expect(blocked).toEqual([]);
    expect(direct).toEqual([]);
  });
}

test.describe(() => {
  // Before the page and its context are created, which check the proxy in other browsers.
  test.skip(({ browserName }) => browserName !== "webkit", "the differences are only in WebKit");

  test("known differences: in WebKit, exactly the listed cases fail, with one controlled outer Worker",
  async ({ page, server, browserName }) => {
    test.setTimeout(600_000);
    const known = CASES.filter((testCase) => KNOWN(browserName, testCase.instances, testCase.parallel));
    expect(known.map((testCase) => testCase.name)).toHaveLength(5);
    for (const testCase of known) {
      const { details, expected } = await runCase(page, server, browserName, testCase);
      expect(details.controlled.filter((value) => value === "sw"), testCase.name).toHaveLength(1);
      // From a blob, the threads start (the first run showed it), but the outer Workers are still not controlled.
      if (testCase.mode === "blob") expect(details.outcomes, testCase.name).toEqual(expected);
      else expect(details.outcomes, testCase.name).not.toEqual(expected);
    }
  });
});
