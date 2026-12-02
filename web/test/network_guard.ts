// SPDX-License-Identifier: AGPL-3.0-only
// Tests may only talk to servers on this machine. Importing this file refuses everything else in this
// thread, before any connection or DNS query, and it is never turned off. A refusal makes the test that is
// running fail (see `setup.ts`) and the whole run fail (see `network_guard_global.ts`), so requests outside
// of tests and after the last test count too.
//
// Not covered: worker threads and child processes, which load their own modules.
//
// `network_guard.test.ts` also runs this file directly in Node, so it may only use types that Node can strip.
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { LOG_VARIABLE } from "./network_guard_log.ts";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export interface Refusal { kind: string; target: string }

// Kept in `globalThis`, so that a second copy of this module does not install the guard again.
const STATE = Symbol.for("lumina.network_guard");
const scope = globalThis as typeof globalThis & { [STATE]?: { refused: Refusal[]; reported: number } };
const installed = scope[STATE] !== undefined;
const state = (scope[STATE] ??= { refused: [], reported: 0 });

/** Everything that was refused in this thread. */
export const refused: readonly Refusal[] = state.refused;

/** The refusals since the last call. */
export function takeNewRefusals(): Refusal[] {
  const refusals = state.refused.slice(state.reported);
  state.reported = state.refused.length;
  return refusals;
}

function refuse(kind: string, target: string): TypeError {
  const error = new TypeError(`network guard: ${kind} to a non-local address was refused (${target})`);
  state.refused.push({ kind, target });
  const log = process.env[LOG_VARIABLE];
  if (log) appendFileSync(log, `${JSON.stringify({ kind, target, stack: error.stack })}\n`);
  return error;
}

function isLocalHost(host: unknown): boolean {
  return typeof host === "string" && LOCAL_HOSTS.has(host.toLowerCase());
}

/** Throw if a URL names a host that is not this machine. URLs without a host have no network. */
function checkUrl(kind: string, url: string, method = ""): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return; // The real function reports it, or a test handles a relative URL.
  }
  if (/^(https?|wss?):$/.test(parsed.protocol) && !isLocalHost(parsed.hostname.replace(/^\[|\]$/g, ""))) {
    throw refuse(kind, `${method}${parsed.href}`);
  }
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

/** Replace a function, keeping its other properties (Node stores `util.promisify` data there). */
function wrap(target: object, name: string, makeWrapper: (original: AnyFunction) => AnyFunction): void {
  const functions = target as Record<string, AnyFunction>;
  const original = functions[name];
  const wrapper = makeWrapper(original);
  Object.defineProperties(wrapper, Object.getOwnPropertyDescriptors(original));
  functions[name] = wrapper;
}

/** The arguments of `Socket.prototype.connect`, as options. */
function connectOptions(args: unknown[]): Record<string, unknown> {
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (typeof first === "object" && first !== null) return first as Record<string, unknown>;
  if (typeof first === "string" && !(Number(first) >= 0)) return { path: first };
  return { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
}

function install(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const isRequest = input instanceof Request;
    const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    checkUrl("fetch", isRequest ? input.url : String(input), `${method} `);
    return realFetch(input, init);
  }) as typeof fetch;

  for (const name of ["WebSocket", "EventSource"] as const) {
    const Real = globalThis[name] as (new (...args: unknown[]) => object) | undefined;
    if (Real === undefined) continue;
    const Guarded = class extends Real {
      constructor(...args: unknown[]) {
        checkUrl(name, String(args[0]));
        super(...args);
      }
    };
    Object.defineProperty(Guarded, "name", { value: name });
    Object.defineProperty(globalThis, name, { value: Guarded, writable: true, configurable: true });
  }

  // Every TCP connection of Node starts here: net, tls, http, https, http2, fetch (also after a redirect),
  // WebSocket and EventSource. Unix sockets (`path`) stay on this machine.
  wrap(net.Socket.prototype, "connect", (original) => function (this: unknown, ...args) {
    const { path, host, lookup } = connectOptions(args);
    const name = host ?? "localhost";
    if (!path && !isLocalHost(name)) throw refuse("connect", String(name));
    // A custom lookup could turn `localhost` into another address.
    if (!path && lookup !== undefined && lookup !== dns.lookup && net.isIP(String(name)) === 0) {
      throw refuse("connect", `${String(name)} with a custom lookup`);
    }
    return original.apply(this, args);
  });

  wrap(dgram.Socket.prototype, "send", (original) => function (this: unknown, ...args) {
    // send(message, [offset, length,] [port] [, address] [, callback]); without an address it is this machine,
    // or the address of `connect`.
    const address = args.slice(1).find((arg) => typeof arg === "string");
    if (address !== undefined && !isLocalHost(address)) throw refuse("UDP send", address);
    return original.apply(this, args);
  });
  wrap(dgram.Socket.prototype, "connect", (original) => function (this: unknown, ...args) {
    if (typeof args[1] === "string" && !isLocalHost(args[1])) throw refuse("UDP connect", args[1]);
    return original.apply(this, args);
  });

  for (const [module, isPromise] of [[dns, false], [dns.promises, true]] as const) {
    const guardQueries = (target: object, isRefused: (name: string, host: unknown) => boolean) => {
      for (const name of Object.getOwnPropertyNames(target)) {
        if (!/^(lookup|resolve|reverse)/.test(name)) continue;
        wrap(target, name, (original) => function (this: unknown, ...args) {
          if (!isRefused(name, args[0])) return original.apply(this, args);
          const error = refuse(`dns.${name}`, String(args[0]));
          if (isPromise) return Promise.reject(error);
          throw error;
        });
      }
    };
    // `lookup` does not need the network for this machine. All other functions can ask a DNS server, even
    // for `localhost`.
    guardQueries(module, (name, host) => name !== "lookup" || (Boolean(host) && !isLocalHost(host)));
    guardQueries(module.Resolver.prototype, () => true);
  }
  // Also change `import { connect } from "node:net"`.
  syncBuiltinESMExports();
}

if (!installed) install();
