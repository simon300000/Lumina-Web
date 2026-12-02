// SPDX-License-Identifier: AGPL-3.0-only
// Started by `network_guard.test.ts` in Node, without Vitest. Tries every way to leave this machine, only with
// addresses that are reserved for tests and documentation, and prints the results as JSON.
import { leaked } from "./sentinel.ts"; // Must come before the guard.
import { refused, takeNewRefusals } from "../network_guard.ts";
import { createSocket } from "node:dgram";
import dns, { lookup as namedLookup } from "node:dns";
import dnsPromises, { lookup as namedPromiseLookup } from "node:dns/promises";
import http, { createServer, request as namedRequest } from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net, { type AddressInfo, connect as namedConnect } from "node:net";
import tls from "node:tls";
import { promisify } from "node:util";

const hosts = [
  "guard.invalid", "192.0.2.1", "2001:db8::1", "127.0.0.1.guard.invalid", "localhost.guard.invalid", "0.0.0.0",
];
// Not one of the ports that `fetch` itself refuses.
const PORT = 47113;
const url = (protocol: string, host: string) => `${protocol}://${host.includes(":") ? `[${host}]` : host}:${PORT}/x`;

type Events = { on(event: string, listener: (...args: unknown[]) => void): unknown };
/** Wait for an event of a stream, request or event target. An error rejects. */
const until = (source: Events, event: string) => new Promise<void>((resolve, reject) => {
  source.on("error", reject);
  source.on(event, () => resolve());
});
const untilEvent = (source: EventTarget) => new Promise<void>((resolve, reject) => {
  source.addEventListener("open", () => resolve());
  source.addEventListener("error", (event) => reject(new Error((event as ErrorEvent).message || "error event")));
});
const callback = (start: (done: (error: unknown) => void) => unknown) => new Promise<void>((resolve, reject) => {
  start((error) => (error ? reject(error as Error) : resolve()));
});

const server = createServer((request, response) => {
  response.setHeader("connection", "close");
  const location = new URL(request.url!, "http://x").searchParams.get("to");
  if (location) response.writeHead(302, { location }).end();
  else response.writeHead(200, { "content-type": "text/event-stream" }).end("data: 1\n\n");
});
server.on("upgrade", (_request, socket) => socket.destroy());
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const { port } = server.address() as AddressInfo;

const external: Record<string, (host: string) => unknown> = {
  "fetch": (host) => fetch(url("http", host)),
  "fetch https PUT": (host) => fetch(new URL(url("https", host)), { method: "PUT", body: "x" }),
  "fetch Request": (host) => fetch(new Request(url("http", host))),
  "fetch with spaces": (host) => fetch(`  ${url("http", host)}`),
  "fetch redirect": (host) => fetch(`http://127.0.0.1:${port}/?to=${encodeURIComponent(url("http", host))}`),
  "fetch redirect https": (host) => fetch(`http://localhost:${port}/?to=${encodeURIComponent(url("https", host))}`),
  "WebSocket": (host) => untilEvent(new WebSocket(url("ws", host))),
  "WebSocket wss": (host) => untilEvent(new WebSocket(url("wss", host))),
  "WebSocket http": (host) => untilEvent(new WebSocket(url("https", host))),
  "EventSource": (host) => untilEvent(new EventSource(url("http", host))),
  "EventSource redirect": async (host) => {
    const source = new EventSource(`http://127.0.0.1:${port}/?to=${encodeURIComponent(url("http", host))}`);
    try { await untilEvent(source); } finally { source.close(); }
  },
  "http.request": (host) => until(http.request(url("http", host)).end(), "response"),
  "http.get": (host) => until(http.get({ host, port: PORT }), "response"),
  "http.request named": (host) => until(namedRequest({ hostname: host, port: PORT }).end(), "response"),
  "http.request own agent": (host) =>
    until(http.request({ host, port: PORT, agent: new http.Agent({ keepAlive: true }) }).end(), "response"),
  "http.request createConnection": (host) =>
    until(http.request({ createConnection: () => new net.Socket().connect(PORT, host) }).end(), "response"),
  "https.request": (host) => until(https.request(url("https", host)).end(), "response"),
  "http2.connect": (host) => until(http2.connect(url("https", host)), "connect"),
  "http2.connect plain": (host) => until(http2.connect(url("http", host)), "connect"),
  "tls.connect": (host) => until(tls.connect({ host, port: PORT }), "secureConnect"),
  "tls.connect port": (host) => until(tls.connect(PORT, host), "secureConnect"),
  "net.connect": (host) => until(net.connect(PORT, host), "connect"),
  "net.connect named": (host) => until(namedConnect({ host, port: PORT }), "connect"),
  "net.createConnection": (host) => until(net.createConnection({ host, port: PORT }), "connect"),
  "net.connect text port": (host) => until(net.connect({ host, port: String(PORT) as unknown as number }), "connect"),
  "Socket.connect": (host) => until(new net.Socket().connect(PORT, host), "connect"),
  "Socket.connect options": (host) => until(new net.Socket().connect({ host, port: PORT }), "connect"),
  "net.connect own lookup": (host) => until(net.connect({
    host: "localhost", port: PORT, lookup: (_name, _options, done) => done(null, host, 4),
  }), "connect"),
  "http.request own lookup": (host) => until(http.request({
    host: "localhost", port: PORT, lookup: (_name, _options, done) => done(null, host, 4),
  }).end(), "response"),
  "UDP send": async (host) => {
    const socket = createSocket("udp4");
    try { await callback((done) => socket.send("x", PORT, host, done)); } finally { socket.close(); }
  },
  "UDP send part": async (host) => {
    const socket = createSocket("udp4");
    try { await callback((done) => socket.send(new Uint8Array(4), 1, 2, PORT, host, done)); } finally { socket.close(); }
  },
  "UDP connect": async (host) => {
    const socket = createSocket("udp4");
    try { await callback((done) => socket.connect(PORT, host, () => done(null))); } finally { socket.close(); }
  },
  "dns.lookup": (host) => callback((done) => dns.lookup(host, done)),
  "dns.lookup named": (host) => callback((done) => namedLookup(host, { all: true }, done)),
  "dns.lookup promisify": (host) => promisify(dns.lookup)(host),
  "dns.promises.lookup": (host) => dns.promises.lookup(host),
  "dns/promises lookup": (host) => dnsPromises.lookup(host),
  "dns/promises lookup named": (host) => namedPromiseLookup(host),
};
// All queries, so that a new function of Node cannot be forgotten.
const queries = (target: object) => Object.getOwnPropertyNames(target).filter((name) => /^(resolve|reverse|lookupService)/.test(name));
const call = (target: object, name: string, args: unknown[]) =>
  (target as Record<string, (...args: unknown[]) => unknown>)[name](...args);
const queryArgs = (name: string, host: string) => (name === "lookupService" ? [host, PORT] : [host]);
for (const [label, target] of [["dns", dns], ["dns.Resolver", new dns.Resolver()]] as const) {
  for (const name of queries(label === "dns" ? target : dns.Resolver.prototype)) {
    external[`${label}.${name}`] = (host) => callback((done) => call(target, name, [...queryArgs(name, host), done]));
  }
}
for (const [label, target] of [["dns.promises", dnsPromises], ["promises.Resolver", new dnsPromises.Resolver()]] as const) {
  for (const name of queries(label === "dns.promises" ? target : dnsPromises.Resolver.prototype)) {
    external[`${label}.${name}`] = (host) => call(target, name, queryArgs(name, host));
  }
}

async function attempt(start: () => unknown): Promise<string | null> {
  try {
    await start();
    return null;
  } catch (error) {
    const cause = (error as Error).cause;
    return `${(error as Error).message}${cause instanceof Error ? ` | ${cause.message}` : ""}`;
  }
}

const refusedResults: { name: string; host: string; error: string | null; refusals: number; leaked: string[] }[] = [];
for (const [name, start] of Object.entries(external)) {
  for (const host of hosts) {
    const error = await attempt(() => start(host));
    refusedResults.push({ name, host, error, refusals: takeNewRefusals().length, leaked: leaked.splice(0) });
  }
}

const base = `127.0.0.1:${port}`;
const allowed: Record<string, () => unknown> = {
  "fetch": async () => (await fetch(`http://${base}/`)).text(),
  "fetch localhost": async () => (await fetch(`http://localhost:${port}/`)).text(),
  "fetch redirect": async () => (await fetch(`http://${base}/?to=${encodeURIComponent(`http://localhost:${port}/`)}`)).text(),
  "fetch data": async () => (await fetch("data:text/plain,x")).text(),
  "EventSource": async () => {
    const source = new EventSource(`http://${base}/`);
    try { await untilEvent(source); } finally { source.close(); }
  },
  "http.get": () => until(http.get(`http://localhost:${port}/`), "response"),
  "net.connect": async () => {
    const socket = net.connect(port);
    try { await until(socket, "connect"); } finally { socket.destroy(); }
  },
  "dns.lookup": () => promisify(dns.lookup)("localhost"),
  "dns.promises.lookup": () => dns.promises.lookup("127.0.0.1"),
  "UDP send": async () => {
    const socket = createSocket("udp4");
    try { await callback((done) => socket.send("x", port, "127.0.0.1", done)); } finally { socket.close(); }
  },
};
const allowedResults: { name: string; error: string | null; refusals: number; leaked: string[] }[] = [];
for (const [name, start] of Object.entries(allowed)) {
  allowedResults.push({ name, error: await attempt(start), refusals: takeNewRefusals().length, leaked: leaked.splice(0) });
}
// The server closes this connection, so it ends with an error, but the guard must not refuse it.
const webSocket = { error: await attempt(() => untilEvent(new WebSocket(`ws://${base}/`))), refusals: takeNewRefusals().length };

server.closeAllConnections();
server.close();
process.stdout.write(JSON.stringify({ refused: refusedResults, allowed: allowedResults, webSocket, total: refused.length }));
