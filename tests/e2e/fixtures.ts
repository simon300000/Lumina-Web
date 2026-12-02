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
  readonly requests: string[] = [];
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
      let file = join(this.directory, path === "/" ? "index.html" : path);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(this.directory, "index.html");
      response.setHeader("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
      createReadStream(file).pipe(response);
    });
    await new Promise<void>((done) => this.server!.listen(this.port, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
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
  const nextHtml = html.replace("<title>Lumina Studio</title>", "<title>Lumina Studio 2</title>");
  const worker = readFileSync(join(next, "sw.js"), "utf8");
  expect(worker).toContain(integrity(html));
  writeFileSync(join(next, "index.html"), nextHtml);
  writeFileSync(join(next, "sw.js"), worker.replace(integrity(html), integrity(nextHtml)));
  return next;
}

export const test = base.extend<{ site: Site }>({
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

/** Open the app and wait for the main interface. */
export async function openApp(page: Page, site: Site): Promise<void> {
  await page.goto(site.url);
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => window.crossOriginIsolated && navigator.serviceWorker.controller !== null);
}

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  text: string;
}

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
