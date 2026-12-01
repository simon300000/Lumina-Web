// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for the feedback, community and system services. The page may only reach this machine:
// every request to another host is refused, and the test fails if one was attempted.
import { test as base, expect } from "./fixtures";

export { expect };
export { openApp, api, apiJson } from "./fixtures";
export type { Page, Site, ApiResult } from "./fixtures";

const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const test = base.extend<{ externalRequests: string[] }>({
  externalRequests: [async ({ context }, use) => {
    const attempted: string[] = [];
    const seen = (url: string) => {
      try {
        const parsed = new URL(url);
        if (/^https?:$/.test(parsed.protocol) && !LOCAL.has(parsed.hostname)) attempted.push(url);
      } catch { /* not a URL */ }
    };
    await context.route("**/*", (route) => {
      const url = route.request().url();
      seen(url);
      return LOCAL.has(safeHost(url)) || !/^https?:/.test(url) ? route.fallback() : route.abort("blockedbyclient");
    });
    context.on("request", (request) => seen(request.url()));
    await use(attempted);
    expect(attempted, "requests to other hosts were attempted").toEqual([]);
  }, { auto: true }],
});

function safeHost(url: string): string {
  try { return new URL(url).hostname === "::1" ? "[::1]" : new URL(url).hostname; } catch { return ""; }
}
