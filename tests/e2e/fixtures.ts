// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import {
  cpSync, createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { MockServer } from "../../web/test/mocks/base";
import { LocalProxy, withLocalProxy } from "./local_proxy";

export { expect };
export type { Page };

export const REPO_DIR = resolve(import.meta.dirname, "../..");
/** Includes the test routes and tasks (`LUMINA_E2E=1`). */
export const E2E_DIST = join(REPO_DIR, "build/e2e-dist");
/** The test site with version 2 of `tests/e2e/wasm`. */
export const NEXT_DIST = join(REPO_DIR, "build/e2e-next-dist");
/** The published path of the machine data in a site, such as `/data/<version>/machine_registry/registry.json`. */
export function registryPath(directory: string): string {
  const versions = readdirSync(join(directory, "data")).filter((version) =>
    existsSync(join(directory, "data", version, "machine_registry/registry.json")));
  if (versions.length !== 1) throw new Error(`${directory}: expected one registry.json`);
  return `/data/${versions[0]}/machine_registry/registry.json`;
}

/** The normal site, without test routes and tasks. */
export const PRODUCTION_DIST = join(REPO_DIR, "build/e2e-production-dist");

const MIME: Record<string, string> = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".json": "application/json",
  ".png": "image/png", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".woff2": "font/woff2",
};

/** A static host without special headers. Like many hosts, it returns the page for unknown paths. */
export class Site {
  /** The ports of all sites of this process. They stay allowed in `LocalProxy`, as pages can outlive their server. */
  static readonly ports = new Set<number>();
  readonly requests: string[] = [];
  /**
   * Paths that fail on purpose: status 500, or a connection that is closed without an answer. This works for
   * every client, also the service worker, which Playwright cannot intercept in Firefox and WebKit.
   */
  readonly failures = new Map<string, "status 500" | "aborted">();
  /** Keeps the same origin while the server is stopped. */
  private port = 0;
  private server: Server | null = null;

  constructor(public directory: string) {}

  get url(): string {
    return `http://localhost:${this.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      const path = decodeURIComponent(new URL(request.url!, "http://localhost").pathname);
      this.requests.push(`${request.method} ${path}`);
      const failure = this.failures.get(path);
      if (failure === "aborted") {
        request.socket.destroy();
        return;
      }
      if (failure === "status 500") {
        response.writeHead(500, { "Content-Type": "text/plain" }).end("error");
        return;
      }
      let file = join(this.directory, path === "/" ? "index.html" : path);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(this.directory, "index.html");
      response.setHeader("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
      createReadStream(file).pipe(response);
    });
    await new Promise<void>((done) => this.server!.listen(this.port, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
    Site.ports.add(this.port);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    server?.closeAllConnections();
    await new Promise((done) => (server ? server.close(done) : done(null)));
  }
}

/** Copy the test site as a newer version, with a different title. Returns its directory. */
export function createNextVersion(): string {
  const next = mkdtempSync(join(tmpdir(), "lumina-e2e-"));
  cpSync(E2E_DIST, next, { recursive: true });
  const integrity = (text: string) => `sha256-${createHash("sha256").update(text).digest("base64")}`;
  const html = readFileSync(join(next, "index.html"), "utf8");
  const nextHtml = html.replace("<title>Lumina Web</title>", "<title>Lumina Web 2</title>");
  const worker = readFileSync(join(next, "sw.js"), "utf8");
  expect(worker).toContain(integrity(html));
  writeFileSync(join(next, "index.html"), nextHtml);
  writeFileSync(join(next, "sw.js"), worker.replace(integrity(html), integrity(nextHtml)));
  return next;
}

const siteTest = base.extend<{ site: Site }>({
  context: async ({ context, contextOptions, browserName, playwright }, use) => {
    if (browserName !== "webkit") return use(context);
    // Playwright's WebKit only supports OPFS with a profile directory, so use a new one for each test.
    const profile = mkdtempSync(join(tmpdir(), "lumina-e2e-webkit-"));
    const persistent = await playwright.webkit.launchPersistentContext(profile, contextOptions);
    await use(persistent);
    await persistent.close();
    rmSync(profile, { recursive: true, force: true });
  },
  // eslint-disable-next-line no-empty-pattern
  site: async ({}, use) => {
    const site = new Site(E2E_DIST);
    await site.start();
    await use(site);
    await site.stop();
    // Only static machine images may be requested below /api.
    const leaked = site.requests.filter((request) =>
      / \/api(\/|$)/.test(request) && !request.startsWith("GET /api/system/machine-registry/assets/"));
    expect(leaked).toEqual([]);
  },
});

function isTestPort(port: number): boolean {
  const development = process.env.LUMINA_DEV_URL;
  return Site.ports.has(port) || MockServer.ports.has(port) ||
    (development !== undefined && Number(new URL(development).port) === port);
}

/** Requests to other hosts or ports in this Playwright worker. Each one also fails its test or the worker. */
let refusedCount = 0;
let attemptedCount = 0;

/**
 * The browser may only use the servers of its tests. From its start, it sends its requests through `LocalProxy`,
 * which refuses other hosts, and all ports on this machine except those of `Site`, `MockServer` and the
 * development server of `global-setup.ts`. The test fails if there was such a request. Other servers of a test
 * must be added to `localProxy.allowedPorts`. `services_network.spec.ts` checks which
 * requests the proxy sees, and lists what is not checked.
 *
 * WebKit connects directly to this machine (see `withLocalProxy`), so the proxy cannot refuse ports there. Only
 * the less complete `externalRequests` can find them.
 */
export const test = siteTest.extend<{ externalRequests: string[] }, { localProxy: LocalProxy }>({
  localProxy: [async ({ browserName }, use) => {
    const proxy = new LocalProxy(isTestPort);
    await proxy.start();
    await use(proxy);
    // The browser has closed. This also covers requests that it made between tests.
    const refused = proxy.takeRefused();
    refusedCount += refused.length;
    await proxy.stop();
    console.log(`[local proxy] ${browserName}: ${proxy.forwarded.length} forwarded requests, ` +
      `${refusedCount} refused and ${attemptedCount} attempted requests to other hosts or ports`);
    expect(refused, "the proxy refused requests between the tests").toEqual([]);
  }, { scope: "worker" }],
  launchOptions: [async ({ launchOptions, browserName, localProxy }, use) => {
    await use(withLocalProxy(browserName, launchOptions, localProxy.url));
  }, { scope: "worker" }],
  /** Also has requests that the browser refused itself, and ports that WebKit used directly. No WebSockets. */
  // eslint-disable-next-line no-empty-pattern
  externalRequests: async ({}, use) => use([]),
  // Tests without a page do not start a browser, so the checks are part of the context.
  context: async ({ context, browserName, localProxy, externalRequests }, use, testInfo) => {
    context.on("request", (request) => {
      const url = new URL(request.url());
      if (!/^https?:$/.test(url.protocol)) return;
      if (!localProxy.target(url.host, url.protocol === "https:" ? 443 : 80)) externalRequests.push(request.url());
    });
    const before = localProxy.forwarded.length;
    await use(context);
    // The first test of a browser also includes the requests made while it started.
    const refused = localProxy.takeRefused();
    refusedCount += refused.length;
    attemptedCount += externalRequests.length;
    // WebKit connects directly to this machine, so there is nothing to count. A test that is skipped after its
    // page was created may not have loaded anything. The checks below still apply to it.
    if (browserName !== "webkit" && testInfo.status !== "skipped") expect(localProxy.forwarded.length, "the browser did not use the proxy").toBeGreaterThan(before);
    expect(refused, "the proxy refused requests to other hosts or ports").toEqual([]);
    expect(externalRequests, "requests to other hosts or ports were attempted").toEqual([]);
  },
});

/**
 * Open the app and wait for the main interface. The beginner tutorial counts as completed: on a first visit it
 * covers the page after the announcement and cannot be skipped. `tutorial.spec.ts` tests it with `firstVisit`.
 */
export async function openApp(page: Page, site: Site, { firstVisit = false } = {}): Promise<void> {
  if (!firstVisit) {
    await page.addInitScript(() => {
      localStorage.setItem("lumina-beginner-tutorial", JSON.stringify({ outcome: "completed", updatedAt: "" }));
    });
  }
  await page.goto(site.url);
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => window.crossOriginIsolated && navigator.serviceWorker.controller !== null);
}

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  text: string;
}

/** The answer to an unexpected error, as upstream's to_http_exception gives it (for toMatchObject). */
function errorAnswer(status: number, code: string) {
  return { status, text: expect.stringContaining(`"code":"${code}"`) as unknown as string };
}
/** The Worker of the task stopped, or one of its threads failed (BrokenProcessPool). */
export const WORKER_STOPPED = errorAnswer(503, "processing_worker_unavailable");
export const OUT_OF_MEMORY = errorAnswer(507, "processing_out_of_memory");
export const CORE_VALIDATION = errorAnswer(422, "core_validation_error");

/** Send a request from the page. It goes through the same fetch that upstream uses. */
export function api(page: Page, method: string, url: string, json?: unknown): Promise<ApiResult> {
  return page.evaluate(async ([requestMethod, requestUrl, body]) => {
    const response = await fetch(requestUrl as string, {
      method: requestMethod as string,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      text: await response.text(),
    };
  }, [method, url, json] as unknown[]);
}

export async function apiJson<T>(page: Page, method: string, url: string, json?: unknown): Promise<T> {
  const result = await api(page, method, url, json);
  expect(result.status, result.text).toBe(200);
  return JSON.parse(result.text) as T;
}
