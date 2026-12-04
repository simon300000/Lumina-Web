// SPDX-License-Identifier: AGPL-3.0-only
// Shared by the registry_catalog_*.test.ts files. The references are made by tools/oracle/gen_registry.py.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import { transaction } from "../src/engine/db";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Dict = Record<string, any>;

export const BASE = "https://mirror.test/public/v1";
export const START = Date.parse("2026-12-01T08:30:00.123Z");

/** Numbers keep their Python type (`1.0` is a `PyFloat`). */
export function fixture(name: string): any { // eslint-disable-line @typescript-eslint/no-explicit-any
  return pyJsonLoads(readFileSync(new URL(`../../tests/fixtures/registry/${name}`, import.meta.url), "utf8"));
}

/** `pack` in gen_registry.py: JSON text in which int and float stay different. */
export function pack(value: unknown): unknown {
  const text = pyJsonDumps(value, { sortKeys: true });
  return text.length <= 20_000 ? text : { length: text.length, sha256: createHash("sha256").update(text).digest("hex") };
}

/** `outcome` in gen_registry.py. A JavaScript error is a bug, even if Python has an error of the same name. */
export async function outcome(fn: () => unknown): Promise<Dict> {
  try {
    return { value: pack(await fn()) };
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError || !(error instanceof Error)) {
      throw error;
    }
    return { error: error.name, message: error.message };
  }
}

/** The part of a case that `outcome` made. */
export function expectedOutcome(item: Dict): Dict {
  return "error" in item ? { error: item.error, message: item.message } : { value: item.value };
}

export async function clearStorage(): Promise<void> {
  const stores = ["kv", "user_files", "catalog_cache"] as const;
  await transaction([...stores], "readwrite", async (tx) => {
    for (const store of stores) for (const key of await tx.getAllKeys(store)) await tx.delete(store, key);
  });
}

// --- The mock server -------------------------------------------------------------------------------

export const routes = new Map<string, Dict[]>();
export const requests: string[] = [];
export const sleeps: number[] = [];
export const hooks: { onRequest: (() => unknown) | null } = { onRequest: null };

function replyBytes(reply: Dict): Uint8Array<ArrayBuffer> {
  if ("b64" in reply) return new Uint8Array(Buffer.from(reply.b64 as string, "base64"));
  if ("repeat" in reply) {
    const [head, part, count, tail] = reply.repeat as [string, string, number, string];
    return new Uint8Array(Buffer.from(head + part.repeat(count) + tail));
  }
  return new Uint8Array(Buffer.from((reply.text as string | undefined) ?? ""));
}

async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  // Plan 5.2: anonymous, no redirects, and no request headers.
  expect(init).toEqual({
    method: "GET", cache: "no-cache", credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer",
    signal: expect.any(AbortSignal) as AbortSignal,
  });
  requests.push(url);
  const hook = hooks.onRequest;
  hooks.onRequest = null;
  await hook?.();
  const replies = routes.get(url) ?? [{ status: 404 }];
  const reply = replies.length > 1 ? replies.shift()! : replies[0];
  if (reply.fail === "connect") throw new TypeError(reply.reason as string);
  const body = replyBytes(reply);
  if (reply.fail === "read" || reply.fail === "timeout") {
    const error = reply.fail === "read"
      ? new TypeError(reply.reason as string)
      : new DOMException("The operation timed out.", "TimeoutError");
    let sent = false;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent) controller.error(error);
        else controller.enqueue(body);
        sent = true;
      },
    }, { highWaterMark: 0 }));
  }
  return new Response(body, { status: (reply.status as number | undefined) ?? 200, headers: reply.headers as HeadersInit });
}

/** Mock the clock and `fetch`. The wait of 250 ms before a retry is recorded instead. */
export function startServer(): void {
  routes.clear();
  requests.length = 0;
  sleeps.length = 0;
  hooks.onRequest = null;
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.stubGlobal("fetch", mockFetch);
  const realSetTimeout = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (fn: () => void, ms?: number) => {
    if (ms !== 250) return realSetTimeout(fn, ms);
    sleeps.push(0.25);
    return realSetTimeout(fn, 0);
  });
}

export function stopServer(): void {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export function setRoute(path: string, replies: Dict[]): void {
  routes.set(BASE + path, replies.map((reply) => ({ ...reply })));
}
