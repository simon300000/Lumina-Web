// SPDX-License-Identifier: AGPL-3.0-only
// Tests may only talk to servers on this machine. Any other request is refused and recorded,
// and the test fails afterwards (see `setup.ts`). Nothing is ever sent to a real service.
import { afterEach, beforeEach } from "vitest";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Every request the code under test tried to make: allowed ones and refused ones. */
export const requested: { url: string; method: string; allowed: boolean }[] = [];

export function isLocalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && LOCAL_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

const realFetch = globalThis.fetch;

export function installNetworkGuard(): void {
  beforeEach(() => {
    requested.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      // Relative URLs stay inside the test thread (there is no network for them).
      const allowed = /^https?:/i.test(url) ? isLocalUrl(url) : true;
      requested.push({ url, method, allowed });
      if (!allowed) throw new TypeError(`network guard: request to a non-local address was refused (${new URL(url).host})`);
      return realFetch(input as RequestInfo, init);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    const refused = requested.filter((entry) => !entry.allowed);
    requested.length = 0;
    if (refused.length > 0) throw new Error(`Refused external requests: ${refused.map((r) => `${r.method} ${r.url}`).join(", ")}`);
  });
}
