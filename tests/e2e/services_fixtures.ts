// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for the feedback, community and system services. The browser may only reach this machine:
// from its start, it sends all requests to other hosts through `LocalProxy`, which refuses other hosts. The test fails if one
// was requested. `services_network.spec.ts` checks that the browsers do not go around the proxy.
import { test as base, expect } from "./fixtures";
import { LocalProxy, withLocalProxy } from "./local_proxy";

export { expect };
export { openApp, api, apiJson } from "./fixtures";
export type { Page, Site, ApiResult } from "./fixtures";

const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const test = base.extend<{ externalRequests: string[] }, { localProxy: LocalProxy }>({
  // eslint-disable-next-line no-empty-pattern
  localProxy: [async ({}, use) => {
    const proxy = new LocalProxy();
    await proxy.start();
    await use(proxy);
    // The browser has closed. This also covers requests that it made between tests.
    const refused = proxy.takeRefused();
    await proxy.stop();
    expect(refused, "the proxy refused requests to other hosts").toEqual([]);
  }, { scope: "worker" }],
  launchOptions: [async ({ launchOptions, browserName, localProxy }, use) => {
    await use(withLocalProxy(browserName, launchOptions, localProxy.url));
  }, { scope: "worker" }],
  externalRequests: [async ({ context, browserName, localProxy }, use) => {
    const attempted: string[] = [];
    // This also sees requests that the browser refused itself, before they reached the proxy.
    context.on("request", (request) => {
      const url = new URL(request.url());
      if (/^https?:$/.test(url.protocol) && !LOCAL.has(url.hostname)) attempted.push(request.url());
    });
    const before = localProxy.forwarded.length;
    await use(attempted);
    // WebKit connects directly to this machine (see `withLocalProxy`), so there is nothing to count.
    if (browserName !== "webkit") expect(localProxy.forwarded.length, "the browser did not use the proxy").toBeGreaterThan(before);
    // The first test of a browser also includes the requests made while it started.
    expect(localProxy.takeRefused(), "the proxy refused requests to other hosts").toEqual([]);
    expect(attempted, "requests to other hosts were attempted").toEqual([]);
  }, { auto: true }],
});
