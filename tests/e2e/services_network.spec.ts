// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Checks how the browsers of the tests use `LocalProxy`. Every browser here starts with the same settings as in
 * `fixtures.ts`, and the last test uses its fixtures. All pages and servers are part of this file. The other
 * hosts are reserved for tests and belong to nobody: `.invalid` names, 192.0.2.1 and 2001:db8::1.
 *
 * WebKit on macOS connects directly to this machine (see `withLocalProxy`). So not all connections use the
 * proxy, and it cannot refuse ports in WebKit.
 *
 * Not checked:
 * - WebKit: DNS lookups, link hints (such as preconnect), WebTransport, WebRTC, what happens when the proxy has
 *   stopped, and CORS preflights: Playwright's WebKit does not send any.
 * - Chromium: WebRTC. Firefox: WebRTC is turned off, but this is not checked.
 * - Link hints that Chromium and Firefox send to a server on this machine.
 * - Direct connections are only looked for at intervals (with lsof). There is no packet capture.
 * - Other operating systems, and Safari itself.
 */
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { test as base, expect, type BrowserContext, type LaunchOptions, type Page } from "@playwright/test";
import { test as sharedTest } from "./fixtures";
import { LocalProxy, localTarget, withLocalProxy } from "./local_proxy";

const PROBES = `
const element = (name, set, parent = document.body) => parent.append(Object.assign(document.createElement(name), set));
const PROBES = {
  fetch: (url) => fetch(url),
  preflight: (url) => fetch(url, { method: "PUT", headers: { "X-Test": "1" } }),
  https: (url) => fetch(url.replace("http", "https")),
  redirect: (url) => fetch("/redirect?" + encodeURIComponent(url), { mode: "no-cors" }),
  xhr: (url) => { const xhr = new XMLHttpRequest(); xhr.open("GET", url); xhr.send(); },
  websocket: (url) => new WebSocket(url.replace("http", "ws")),
  websockettls: (url) => new WebSocket(url.replace("http", "wss")),
  eventsource: (url) => { const source = new EventSource(url); source.onerror = () => source.close(); },
  importscripts: (url) => importScripts(url),
  moduleimport: (url) => import(url),
  beacon: (url) => navigator.sendBeacon(url, "x"),
  keepalive: (url) => fetch(url, { method: "POST", keepalive: true, mode: "no-cors", body: "x" }),
  image: (url) => { new Image().src = url; },
  script: (url) => element("script", { src: url }),
  stylesheet: (url) => element("link", { rel: "stylesheet", href: url }, document.head),
  font: (url) => new FontFace("probe", "url(" + url + ")").load(),
  video: (url) => element("video", { src: url, preload: "auto" }),
  iframe: (url) => element("iframe", { src: url }),
  form: (url) => {
    element("iframe", { name: url });
    element("form", { action: url, method: "POST", target: url });
    document.body.lastChild.submit();
  },
  popup: (url) => { open(url); },
};
async function probe([name, url]) {
  try { await PROBES[name](url); } catch { /* The request was refused. */ }
}
`;
const WORKER = `
importScripts("/probes.js");
onmessage = (event) => probe(event.data);
onconnect = (event) => { event.ports[0].onmessage = onmessage; };
oninstall = () => skipWaiting();
`;
const ANYWHERE = ["fetch", "preflight", "https", "redirect", "websocket", "websockettls", "eventsource"];
const PLACES = {
  page: [...ANYWHERE, "xhr", "moduleimport", "beacon", "keepalive", "image", "script", "stylesheet", "font", "video",
    "iframe", "form", "popup"],
  worker: [...ANYWHERE, "xhr", "importscripts", "moduleimport"],
  sharedworker: [...ANYWHERE, "xhr", "importscripts", "moduleimport"],
  serviceworker: ANYWHERE,
};
type Place = keyof typeof PLACES;
const ALL_PROBES = Object.entries(PLACES).flatMap(([place, names]) => names.map((name) => [place as Place, name] as const));

/** A server on this machine that records where its connections come from. */
class Target {
  readonly requests: { url: string; port: number }[] = [];
  readonly ports: number[] = [];
  private server: Server | null = null;

  constructor(private readonly address: string) {}

  get port(): number {
    return (this.server!.address() as AddressInfo).port;
  }

  async start(): Promise<this> {
    const files: Record<string, [string, string]> = {
      "/": ["text/html", "<!doctype html><link rel=icon href=data:,><body>"],
      "/probes.js": ["text/javascript", PROBES],
      "/worker.js": ["text/javascript", WORKER],
    };
    const server = createServer((request, response) => {
      const url = request.url!;
      this.requests.push({ url, port: request.socket.remotePort! });
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Access-Control-Allow-Headers", "*");
      response.setHeader("Access-Control-Allow-Methods", "*");
      if (url.startsWith("/redirect?")) {
        response.writeHead(302, { Location: decodeURIComponent(url.slice("/redirect?".length)) }).end();
        return;
      }
      const [type, text] = files[url] ?? ["text/plain", "x"];
      response.setHeader("Content-Type", type);
      response.end(text);
    });
    server.on("connection", (socket) => this.ports.push(socket.remotePort!));
    server.on("upgrade", (request, socket) => {
      this.requests.push({ url: request.url!, port: request.socket.remotePort! });
      socket.destroy();
    });
    await new Promise<void>((done) => server.listen(0, this.address, done));
    this.server = server;
    return this;
  }

  async stop(): Promise<void> {
    this.server!.closeAllConnections();
    await new Promise((done) => this.server!.close(done));
  }
}

const test = base.extend<{
  localProxy: LocalProxy;
  /** The proxy may connect to `v4` and `v6`, but not to `other`. */
  targets: { v4: Target; v6: Target; other: Target };
  open: (options: LaunchOptions) => Promise<BrowserContext>;
}>({
  // eslint-disable-next-line no-empty-pattern
  localProxy: async ({}, use) => {
    const proxy = new LocalProxy();
    await proxy.start();
    await use(proxy);
    await proxy.stop();
  },
  targets: async ({ localProxy }, use) => {
    const targets = {
      v4: await new Target("127.0.0.1").start(), v6: await new Target("::1").start(),
      other: await new Target("127.0.0.1").start(),
    };
    localProxy.allowedPorts.add(targets.v4.port).add(targets.v6.port);
    await use(targets);
    await Promise.all(Object.values(targets).map((target) => target.stop()));
  },
  // Start a new browser, like in `fixtures.ts`: WebKit needs a profile directory.
  open: async ({ playwright, browserName }, use, info) => {
    const opened: { close(): Promise<void> }[] = [];
    await use(async (options) => {
      if (browserName === "webkit") {
        const context = await playwright.webkit.launchPersistentContext(info.outputPath("profile"), options);
        opened.push(context);
        return context;
      }
      const browser = await playwright[browserName].launch(options);
      opened.push(browser);
      return browser.newContext();
    });
    for (const item of opened) await item.close();
  },
});

/** Open the test page and return a function that starts a request there or in one of its workers. */
async function openProbes(context: BrowserContext, port: number) {
  const page = await context.newPage();
  await page.goto(`http://localhost:${port}/`);
  await page.addScriptTag({ url: "/probes.js" });
  await page.evaluate(async () => {
    const worker = new Worker("/worker.js");
    const shared = new SharedWorker("/worker.js");
    await navigator.serviceWorker.register("/worker.js");
    const service = (await navigator.serviceWorker.ready).active!;
    const scope = window as unknown as Record<string, (data: unknown) => void>;
    scope.page = (data) => void scope.probe!(data);
    scope.worker = (data) => worker.postMessage(data);
    scope.sharedworker = (data) => shared.port.postMessage(data);
    scope.serviceworker = (data) => service.postMessage(data);
  });
  const start = (place: Place, name: string, url: string) =>
    page.evaluate(([where, ...data]) => (window as unknown as Record<string, (data: unknown) => void>)[where!]!(data),
      [place, name, url]);
  return { page, start };
}

/** Sockets on this computer that are connected to this address. Only macOS is supported. */
function socketsTo(...addresses: string[]): Promise<string[]> {
  return new Promise((done) => {
    execFile("/usr/sbin/lsof", ["-nP", ...addresses.flatMap((address) => ["-i", `@${address}`])], (_error, output) => {
      done(output.split("\n").slice(1).filter(Boolean));
    });
  });
}

/** The host and port of a request that the proxy refused. WebKit leaves out the brackets in tunnel requests. */
const hostOf = (request: string) =>
  (/^\S+ (?:\w+:\/\/)?([^/]+)/.exec(request)?.[1] ?? request).replace(/^2001:db8::1:/, "[2001:db8::1]:");

interface NetLog {
  constants: { logEventTypes: Record<string, number> };
  events: { type: number; params?: { address?: string; host?: string } }[];
}

/** Chromium's own log: the only connections are to the proxy, and no name was looked up. */
function checkChromiumLog(path: string, proxy: LocalProxy): void {
  const { constants, events } = JSON.parse(readFileSync(path, "utf8")) as NetLog;
  const eventsOf = (name: string) => {
    expect(constants.logEventTypes, `${name} is a known event`).toHaveProperty(name);
    return events.filter((event) => event.type === constants.logEventTypes[name]);
  };
  const addresses = eventsOf("TCP_CONNECT_ATTEMPT").flatMap((event) => event.params?.address ?? []);
  expect([...new Set(addresses)]).toEqual([`127.0.0.1:${proxy.port}`]);
  // These are only logged when the browser starts a real lookup.
  for (const name of ["HOST_RESOLVER_MANAGER_JOB", "HOST_RESOLVER_SYSTEM_TASK", "HOST_RESOLVER_DNS_TASK", "DNS_TRANSACTION"]) {
    expect(eventsOf(name), name).toEqual([]);
  }
  // Chromium connects a UDP socket to find out if IPv6 works. This sends nothing.
  expect(eventsOf("UDP_BYTES_SENT")).toEqual([]);
}

/** Firefox's own log: every socket uses the proxy, and no name was looked up. */
function checkFirefoxLog(path: string, proxy: LocalProxy): void {
  const log = readFileSync(path, "utf8");
  const all = (pattern: RegExp) => [...new Set([...log.matchAll(pattern)].map((match) => match[1]))];
  expect(all(/nsSocketTransport::Init \[.* proxy=([^\]]*)\]/g)).toEqual([`127.0.0.1:${proxy.port}`]);
  expect(all(/trying address: (\S+)/g)).toEqual(["127.0.0.1"]);
  expect(all(/Resolving host \[([^\]]*)\]/g)).toEqual(["127.0.0.1"]);
}

test("requests to other hosts always reach the proxy", async ({ browserName, launchOptions, open, localProxy: proxy, targets }, info) => {
  test.setTimeout(240_000);
  const logPath = info.outputPath("network-log");
  const options = withLocalProxy(browserName, launchOptions, proxy.url);
  if (browserName === "chromium") options.args!.push(`--log-net-log=${logPath}`);
  if (browserName === "firefox") {
    // `env` replaces the whole environment. Keep the folders that tools/e2e.sh sets.
    options.env = {
      ...(process.env as Record<string, string>), ...options.env,
      MOZ_LOG: "sync,nsHostResolver:5,nsSocketTransport:5", MOZ_LOG_FILE: logPath,
    };
    // This dialog would block the form.
    options.firefoxUserPrefs!["security.warn_submit_secure_to_insecure"] = false;
  }
  const context = await open(options);
  const { page, start } = await openProbes(context, targets.v4.port);

  const direct = new Set<string>();
  let watching = process.platform === "darwin";
  const watcher = (async () => {
    while (watching) for (const line of await socketsTo("192.0.2.1", "[2001:db8::1]")) direct.add(line);
  })();

  // Every request has its own port, because a tunnel request only contains the host and the port.
  const waiting = new Map<string, string>();
  const received: string[] = [];
  let port = 20_000;
  const probe = async (place: Place, name: string, host: string) => {
    port += 1;
    waiting.set(`${host}:${port}`, `${place} ${name}`);
    await start(place, name, `http://${host}:${port}/${place}-${name}`);
  };
  for (const [place, name] of ALL_PROBES) {
    for (const host of [`${place}-${name}.blocked.invalid`, "192.0.2.1", "[2001:db8::1]"]) await probe(place, name, host);
  }
  // Names that only look local.
  for (const host of ["localhost.blocked.invalid", "127.0.0.1.blocked.invalid"]) await probe("page", "fetch", host);
  // The browser must not reuse a direct connection to this machine for other hosts.
  for (let count = 0; count < 20; count += 1) {
    await start("page", "fetch", `http://localhost:${targets.v4.port}/mixed`);
    await start("page", "fetch", `http://127.0.0.1:${targets.v4.port}/mixed`);
    await probe("page", "fetch", "192.0.2.1");
  }
  await expect.poll(() => {
    for (const request of proxy.takeRefused()) {
      received.push(request);
      waiting.delete(hostOf(request));
    }
    return [...waiting].map(([host, name]) => `${name} ${host}`);
  }, { timeout: 150_000 }).toEqual([]);

  // The address bar, and a redirect from this machine.
  for (const url of ["http://192.0.2.1:19998/", `http://localhost:${targets.v4.port}/redirect?${encodeURIComponent("http://192.0.2.1:19999/")}`]) {
    const tab = await context.newPage();
    expect((await tab.goto(url))!.status()).toBe(403);
    await tab.close();
  }
  expect(proxy.takeRefused().map(hostOf)).toEqual(expect.arrayContaining(["192.0.2.1:19998", "192.0.2.1:19999"]));

  if (browserName !== "webkit") await checkHints(page);
  if (watching) expect(await socketsTo(`127.0.0.1:${proxy.port}`), "lsof works").not.toEqual([]);
  watching = false;
  await watcher;
  expect([...direct], "direct connections").toEqual([]);

  // A server on this machine never receives a request for another host.
  expect([...targets.v4.requests, ...targets.v6.requests].filter((request) => !request.url.startsWith("/"))).toEqual([]);
  // All refused requests were made by this test, and none by the browser itself.
  expect(received.filter((request) => !/\.blocked\.invalid|192\.0\.2\.1|2001:db8::1/.test(request))).toEqual([]);

  // The logs are complete when the browser has closed.
  await (context.browser() ?? context).close();
  if (browserName === "chromium") checkChromiumLog(logPath, proxy);
  if (browserName === "firefox") checkFirefoxLog(`${logPath}.moz_log`, proxy);
});

/** Link hints may connect or look up a name early. They need not reach the proxy, but the logs show the rest. */
async function checkHints(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const rel of ["dns-prefetch", "preconnect", "prefetch", "preload"]) {
      for (const origin of [`http://${rel}.blocked.invalid`, `https://${rel}.blocked.invalid`, "https://192.0.2.1:19997"]) {
        document.head.append(Object.assign(document.createElement("link"), { rel, href: `${origin}/`, as: "script" }));
      }
    }
    try { new WebTransport("https://192.0.2.1:19996/").ready.catch(() => undefined); } catch { /* not supported */ }
  });
  await page.waitForTimeout(2000);
}

test("requests to this machine use the proxy, except in WebKit", async ({ browserName, launchOptions, open, localProxy: proxy, targets }) => {
  test.setTimeout(240_000);
  const context = await open(withLocalProxy(browserName, launchOptions, proxy.url));
  const { start } = await openProbes(context, targets.v4.port);
  const { v4, v6 } = targets;
  const waiting = new Set<string>();
  for (const [place, name] of ALL_PROBES) {
    for (const [index, origin] of [`localhost:${v4.port}`, `127.0.0.1:${v4.port}`, `[::1]:${v6.port}`].entries()) {
      const path = `/${place}-${name}-${index}`;
      // These servers have no TLS, so there is a connection but no request.
      if (!["https", "websockettls"].includes(name)) waiting.add(path);
      await start(place, name, `http://${origin}${path}`);
    }
  }
  await expect.poll(() => {
    for (const { url } of [...v4.requests, ...v6.requests]) waiting.delete(url);
    return [...waiting];
  }, { timeout: 150_000 }).toEqual([]);

  const ports = [...v4.ports, ...v6.ports];
  expect(v6.ports).not.toEqual([]);
  if (browserName === "webkit") {
    expect(ports.filter((port) => proxy.clientPorts.has(port))).toEqual([]);
    expect(proxy.forwarded).toEqual([]);
  } else {
    expect(ports.filter((port) => !proxy.clientPorts.has(port))).toEqual([]);
  }
  expect(proxy.takeRefused()).toEqual([]);
});

test("other ports on this machine are refused, except in WebKit", async ({ browserName, launchOptions, open, localProxy: proxy, targets }) => {
  const context = await open(withLocalProxy(browserName, launchOptions, proxy.url));
  const { start } = await openProbes(context, targets.v4.port);
  const { other } = targets;
  const waiting = new Set<string>();
  for (const place of Object.keys(PLACES) as Place[]) {
    for (const name of ["fetch", "redirect", "websocket"]) {
      for (const host of ["localhost", "127.0.0.1"]) {
        const path = `/${place}-${name}-${host}`;
        // A refused WebSocket is a tunnel request, which only contains the host and the port.
        if (browserName === "webkit") waiting.add(path);
        else waiting.add(name === "websocket" ? `CONNECT ${host}:${other.port}` : `GET http://${host}:${other.port}${path}`);
        await start(place, name, `http://${host}:${other.port}${path}`);
      }
    }
  }
  const refused: string[] = [];
  await expect.poll(() => {
    refused.push(...proxy.takeRefused());
    for (const item of browserName === "webkit" ? other.requests.map(({ url }) => url) : refused) waiting.delete(item);
    return [...waiting];
  }, { timeout: 30_000 }).toEqual([]);
  if (browserName === "webkit") {
    // The proxy did not see any of these requests.
    expect(refused).toEqual([]);
  } else {
    expect(other.ports).toEqual([]);
    expect(refused.filter((request) => !request.includes(`:${other.port}`))).toEqual([]);
  }
});

/** Chromium and Firefox with the default settings for this machine. All other hosts still use the proxy. */
function withDefaultLocalSettings(options: LaunchOptions): LaunchOptions {
  const prefs = options.firefoxUserPrefs;
  return {
    ...options,
    args: options.args?.map((arg) => (arg.startsWith("--proxy-bypass-list=") ? "--proxy-bypass-list=" : arg))
      .filter((arg) => arg !== "--disable-quic"),
    firefoxUserPrefs: prefs && { ...prefs, "network.proxy.allow_hijacking_localhost": false, "network.http.http3.enable": true },
  };
}

test("without the settings, these checks find direct connections", async ({ browserName, launchOptions, open, localProxy: proxy, targets }) => {
  test.skip(browserName === "webkit", "WebKit always connects directly to this machine");
  const context = await open(withDefaultLocalSettings(withLocalProxy(browserName, launchOptions, proxy.url)));
  await (await context.newPage()).goto(`http://127.0.0.1:${targets.v4.port}/`);
  expect(targets.v4.ports.filter((port) => !proxy.clientPorts.has(port))).not.toEqual([]);
  expect(proxy.forwarded).toEqual([]);
});

test("a stopped proxy does not cause direct connections", async ({ browserName, launchOptions, open, localProxy: proxy, targets }) => {
  test.skip(browserName === "webkit", "WebKit always connects directly to this machine");
  const context = await open(withLocalProxy(browserName, launchOptions, proxy.url));
  const page = await context.newPage();
  await page.goto(`http://localhost:${targets.v4.port}/`);
  const before = targets.v4.ports.length;
  await proxy.stop();
  for (const host of ["localhost", "127.0.0.1"]) {
    await expect(page.goto(`http://${host}:${targets.v4.port}/`)).rejects.toThrow();
  }
  expect(targets.v4.ports).toHaveLength(before);
});

test("WebTransport does not send packets around the proxy", async ({ browserName, launchOptions, open, localProxy: proxy, targets }) => {
  test.skip(browserName === "webkit", "WebKit always connects directly to this machine");
  const socket = createSocket("udp4");
  let packets = 0;
  socket.on("message", () => { packets += 1; });
  await new Promise<void>((done) => socket.bind(0, "127.0.0.1", done));
  const countPackets = async (options: LaunchOptions) => {
    packets = 0;
    const page = await (await open(options)).newPage();
    await page.goto(`http://127.0.0.1:${targets.v4.port}/`);
    await page.evaluate((port) => {
      new WebTransport(`https://127.0.0.1:${port}/`).ready.catch(() => undefined);
    }, socket.address().port);
    await page.waitForTimeout(2000);
    return packets;
  };
  const options = withLocalProxy(browserName, launchOptions, proxy.url);
  expect(await countPackets(options)).toBe(0);
  expect(await countPackets(withDefaultLocalSettings(options)), "packets are sent without the settings").toBeGreaterThan(0);
  socket.close();
});

test("the proxy only accepts exact local names", async ({ localProxy: proxy, targets }) => {
  expect(localTarget("LOCALHOST:81")).toEqual({ address: "127.0.0.1", port: 81 });
  expect(localTarget("[::1]", 80)).toEqual({ address: "::1", port: 80 });
  const send = (head: string) => new Promise<string>((done, fail) => {
    const socket = connect(proxy.port, "127.0.0.1", () => socket.write(`${head} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
    socket.on("data", (data) => { done(data.toString("latin1").slice(0, 12)); socket.destroy(); });
    socket.on("error", fail);
    socket.on("close", () => done("closed"));
  });
  const { port } = targets.v4;
  const hosts = [
    "blocked.invalid", "192.0.2.1", "[2001:db8::1]", "0.0.0.0", "[::]", "127.1", "2130706433", "0x7f000001", "127.0.0.2",
    "[::ffff:127.0.0.1]", "localhost.", "a.localhost", "localhost.blocked.invalid", "127.0.0.1.blocked.invalid",
    "localhost@blocked.invalid", "blocked.invalid@localhost", "localhost:80@blocked.invalid", "",
  ];
  for (const host of hosts) {
    expect(localTarget(`${host}:${port}`), host).toBeNull();
    for (const head of [`GET http://${host}:${port}/`, `CONNECT ${host}:${port}`]) {
      expect(await send(head), head).toBe("HTTP/1.1 403");
      expect(proxy.takeRefused(), head).toEqual([head]);
    }
  }
  for (const head of ["GET /", "GET https://localhost/", `GET ftp://localhost:${port}/`, "CONNECT localhost", "CONNECT localhost:0", "CONNECT localhost:65536"]) {
    expect(await send(head), head).toBe("HTTP/1.1 403");
    expect(proxy.takeRefused(), head).toEqual([head]);
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    for (const head of [`GET http://${host}:${targets.other.port}/`, `CONNECT ${host}:${targets.other.port}`, `GET http://${host}/`]) {
      expect(await send(head), head).toBe("HTTP/1.1 403");
      expect(proxy.takeRefused(), head).toEqual([head]);
    }
  }
  expect(targets.other.ports).toEqual([]);
  expect(proxy.forwarded).toEqual([]);
  expect(await send(`GET http://localhost:${port}/`)).toBe("HTTP/1.1 200");
  expect(await send(`CONNECT 127.0.0.1:${port}`)).toBe("HTTP/1.1 200");
});

sharedTest("the shared fixtures find requests to other hosts and ports", async ({ page, browserName, localProxy, externalRequests }) => {
  const allowed = await new Target("127.0.0.1").start();
  const other = await new Target("127.0.0.1").start();
  localProxy.allowedPorts.add(allowed.port);
  await page.goto(`http://localhost:${allowed.port}/`);
  expect(localProxy.takeRefused()).toEqual([]);
  expect(externalRequests).toEqual([]);

  const hosts = ["http://shared-fixtures.invalid/", "http://192.0.2.1/"];
  const ports = [`http://localhost:${other.port}/`, `http://127.0.0.1:${other.port}/`];
  // Wait for each answer, so that the requests have ended when they are taken from the lists.
  await page.evaluate((list) => Promise.all(list.map((url) =>
    fetch(url, { mode: "no-cors" }).then(() => undefined, () => undefined))), [...hosts, ...ports]);
  const seenByProxy = browserName === "webkit" ? hosts : [...hosts, ...ports];
  expect([...new Set(localProxy.takeRefused())].sort()).toEqual(seenByProxy.map((url) => `GET ${url}`).sort());
  expect([...new Set(externalRequests.splice(0))].sort()).toEqual([...hosts, ...ports].sort());
  expect(other.ports.length > 0).toBe(browserName === "webkit");
  await allowed.stop();
  await other.stop();
});
