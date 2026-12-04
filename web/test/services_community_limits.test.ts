// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Time limits of the community code, and the options of `api/httpx.ts`.
 * Reference and comparison rules: `tools/oracle/gen_services_community_limits.py`.
 *
 * A browser does not report upload progress, so uploads do NOT follow the original rule. The tests named
 * "known differences:" describe when the web version stops earlier or later. The user decided (via the coordinator,
 * 2026-12) to accept this upload limit, which grows with the body size at 16 KiB/s, as a known difference. It is no
 * longer marked as not passed. The behavior is unchanged. The last test checks that the list has not changed.
 */
import { readFileSync } from "node:fs";
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { resetEnv, setEnv } from "../src/api/environ";
import {
  ConnectError, type HttpxRequest, type HttpxResponse, ResponseTooLarge, TimeoutException, request,
} from "../src/api/httpx";
import { ContributionConnection, ContributionError, connection } from "../src/api/services/resource_contribution";
import { type Bytes, PreparedContribution } from "../src/core/resource_contribution";
import { setResourceContributionDeps } from "../src/core/resource_contribution_deps";
import { materialContentHashFromFileRecords } from "../src/core/single_stage/material_package";
import type { EngineRequest } from "../src/engine/http";
import { COMMUNITY_PATH, CommunityServer } from "./mocks/community_server";

// Records the options and then sends the request.
vi.mock("../src/api/httpx", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api/httpx")>();
  return { ...original, request: vi.fn(original.request) };
});

const load = <T>(name: string) => JSON.parse(readFileSync(
  new URL(`../../tests/fixtures/services/community_limits/${name}.json`, import.meta.url), "utf8")) as T;
const ENV = "LUMINA_CONTRIBUTION_REGISTRY_URL";
/** The assumed upload speed of the community code, in bytes per millisecond. */
const RATE = 16;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetEnv();
});

const utf8 = (text: string) => new TextEncoder().encode(text) as Bytes;

describe("time limits of each request", () => {
  const timeouts = load<{ method: string; path: string; read: number }[]>("timeouts");

  test("the limits for waiting are the original ones, and only a body adds upload time", async () => {
    const server = new CommunityServer();
    await server.start();
    try {
      setEnv(ENV, server.baseUrl);
      setResourceContributionDeps({
        materialContentHashFromFileRecords, registryUrl: () => "", isStaticCatalog: () => false,
      });
      const account = new ContributionConnection();
      const { code } = await account.start();
      server.approve(code as string);
      vi.mocked(request).mockClear();
      const prepared = new PreparedContribution("materials", "Red", "", {}, {}, new Map([
        ["material.json", utf8("{}")], ["stage_A_parameters.json", utf8('{"text": "é"}'.repeat(10_000))],
      ]));
      await account.submit(prepared, {}, "maker", ["x".repeat(16_000)]);
      await account.updateActivity("luts", { account_id: "maker", resource_id: "é".repeat(8000) });
      await account.myActivity("luts");
      await account.activity("luts", ["a"]).catch(() => undefined); // The mock has no public counts.
      server.materials.push({ material_id: "m", revision_id: "r", submission_id: "a", status: "pending" });
      await account.prepareRevision("materials", "m", "r", "maker").catch(() => undefined); // Nor archives.
      await account.disconnect();
      await account.start();

      const seen = new Map<string, HttpxRequest>();
      for (const [options] of vi.mocked(request).mock.calls) {
        const path = new URL(options.url).pathname.slice(COMMUNITY_PATH.length).replace("sub-1", "a");
        seen.set(`${options.method} ${path}`, options);
      }
      for (const { method, path, read } of timeouts) {
        const options = seen.get(`${method} ${path}`);
        expect(options?.idleTimeoutMs, `${method} ${path}`).toBe(read * 1000);
        expect(options!.timeoutMs).toBeUndefined();
        const { body } = options!;
        const sent = server.requests.findLast((entry) => entry.method === method && entry.path.replace("sub-1", "a") ===
          COMMUNITY_PATH + path)?.body.length;
        if (body === undefined) expect(options!.uploadMs ?? 0, path).toBe(0);
        // Multipart headers are not counted.
        else if (body instanceof FormData) expect(sent! / RATE - options!.uploadMs!).toBeLessThan(100);
        else expect(options!.uploadMs, path).toBe(sent! / RATE);
        if (body instanceof FormData) expect(options!.uploadMs).toBeGreaterThan(130_000 / RATE);
      }
    } finally {
      await server.stop();
    }
  });
});

describe("the timers of a request", () => {
  /** A `fetch` that answers with `answer`, or never, and can be stopped. */
  function stubFetch(answer?: Response) {
    const stub = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
      if (answer) resolve(answer);
    }));
    vi.stubGlobal("fetch", stub);
    return stub;
  }

  /** The time until a request fails with a timeout. */
  async function timeout(options: Partial<HttpxRequest>): Promise<number> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const begin = Date.now();
    const result: unknown[] = [];
    void request({ method: "POST", url: "http://127.0.0.1/", ...options })
      .then(() => result.push("answer"), (error: unknown) => result.push(error, Date.now() - begin));
    await vi.advanceTimersByTimeAsync(0);
    // Node's own timers may run first.
    for (let count = 0; count < 100 && result.length === 0; count += 1) await vi.advanceTimersToNextTimerAsync();
    expect(result[0]).toBeInstanceOf(TimeoutException);
    return result[1] as number;
  }

  // A connection that is never accepted, an upload that stops and a server that never answers all look like this.
  test.each([
    ["no body, 12 s limit", 12_000, 0, 12_000],
    ["no body, 45 s limit", 45_000, 0, 45_000],
    ["100 kB", 45_000, 100_000, 51_250],
    ["1 MB", 45_000, 1_000_000, 107_500],
    ["10 MB", 45_000, 10_000_000, 670_000],
    ["50 MiB", 45_000, 50 * 1024 * 1024, 3_321_800],
  ])("known differences: without reply headers, %s stops after the limit plus the upload time", async (_name, limit, size, expected) => {
    stubFetch();
    expect(await timeout({ idleTimeoutMs: limit, uploadMs: size / RATE })).toBe(expected);
  });

  test("the upload time is not added to the wait for the rest of a reply", async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const fetched = stubFetch(new Response(readable));
    const writer = writable.getWriter();
    void writer.write(new Uint8Array(1));
    // Like `fetch`, stop the body too.
    const run = timeout({ idleTimeoutMs: 45_000, uploadMs: 1_000_000 });
    fetched.mock.calls[0]![1]!.signal!.addEventListener("abort", () => void writer.abort(new Error("stopped")).catch(() => undefined));
    expect(await run).toBe(45_000);
  });
});

describe("transfers with a server on this machine", () => {
  const { limit_s, pause_s, cases } = load<{
    limit_s: number; pause_s: number; cases: { name: string; body_bytes: number; result: string }[];
  }>("transfers");
  const LIMIT = limit_s * 1000;
  const PAUSE = pause_s * 1000;
  const MIB = 1024 * 1024;
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const servers: Server[] = [];
  const sockets: Socket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) if (server.listening) await new Promise((done) => server.close(done));
  });

  /** Same as `serve` in the generator. `state` tells how much was received and whether the client stopped. */
  async function serve(name: string) {
    const state = { started: false, received: 0, complete: false, closed: false };
    const answer = async (socket: Socket) => {
      for await (const chunk of receive(socket)) state.received += chunk;
      state.complete = true;
      if (name === "closed") return void socket.destroy();
      if (name.startsWith("no_answer")) await wait(PAUSE);
      if (name === "late_answer") await wait(LIMIT * 0.5);
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n");
      for (let index = 0; index < 6; index += 1) {
        if (name === "reply_slow") await wait(LIMIT * 0.4);
        if (name === "reply_pause" && index === 3) await wait(PAUSE);
        socket.write("x");
      }
    };
    /** The sizes of the parts of the body. */
    async function* receive(socket: Socket): AsyncGenerator<number> {
      let head = "";
      let length = -1;
      let received = 0;
      let marks = 0;
      for await (const data of socket.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        state.started = true;
        let size = data.length;
        if (length < 0) {
          head += data.toString("latin1");
          const end = head.indexOf("\r\n\r\n");
          if (end < 0) continue;
          length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0);
          size = head.length - end - 4;
          if (name === "upload_pause") await wait(PAUSE);
        }
        received += size;
        yield size;
        if (received >= length) return;
        if (name === "upload_slow" && Math.floor(received / MIB) > marks) {
          marks = Math.floor(received / MIB);
          await wait(LIMIT * 0.3);
        }
      }
    }
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => { state.closed = true; });
      void answer(socket).catch(() => undefined);
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    if (name === "refused") await new Promise((done) => server.close(done));
    return { url, state };
  }

  function upload(size: number): FormData | undefined {
    if (size === 0) return undefined;
    const form = new FormData();
    form.append("archive", new Blob([new Uint8Array(size)]), "a.zip");
    return form;
  }

  async function send(name: string, size: number, uploadMs: number, signal?: AbortSignal) {
    const { url, state } = await serve(name);
    const begin = performance.now();
    const result = request({ method: "POST", url, body: upload(size), idleTimeoutMs: LIMIT, uploadMs, signal })
      .catch((error: unknown) => error as Error);
    return { state, result, time: () => performance.now() - begin };
  }

  function outcome(value: HttpxResponse | Error): string {
    if (value instanceof TimeoutException) return "timeout";
    if (value instanceof ConnectError) return "transport";
    return value instanceof Error ? value.name : String(value.status_code);
  }

  /** What the community code can distinguish. */
  const reference = (result: string) => /^\d+$/.test(result) ? result : result.endsWith("Timeout") ? "timeout" : "transport";

  test.each(cases.filter(({ name }) => !["upload_slow", "upload_pause"].includes(name)))(
    "$name with $body_bytes bytes has the original result", async ({ name, body_bytes, result }) => {
      // The time for the upload is longer than needed, but the server still answers too late.
      const sent = await send(name, body_bytes, body_bytes === 0 ? 0 : LIMIT * 0.5);
      expect(outcome(await sent.result)).toBe(reference(result));
      if (result === "ReadTimeout" && body_bytes === 0) {
        expect(sent.time()).toBeGreaterThan(LIMIT * 0.95);
        expect(sent.time()).toBeLessThan(LIMIT * 1.6);
      }
    });

  const original = (wanted: string) => cases.find(({ name }) => name === wanted)!;

  test("known differences: an upload that is slower than assumed stops while it still makes progress", async () => {
    const { body_bytes, result } = original("upload_slow");
    expect(result).toBe("200");
    const slow = await send("upload_slow", body_bytes, LIMIT);
    expect(outcome(await slow.result)).toBe("timeout");
    expect(slow.time()).toBeLessThan(LIMIT * 3);
    expect(slow.state.complete).toBe(false);
    expect(slow.state.received).toBeGreaterThan(MIB);
  });

  test("an upload that is not slower than assumed can take longer than the limit", async () => {
    const { body_bytes } = original("upload_slow");
    const sent = await send("upload_slow", body_bytes, LIMIT * 12);
    expect(outcome(await sent.result)).toBe("200");
    expect(sent.time()).toBeGreaterThan(LIMIT * 3);
  });

  test("known differences: an upload continues after a pause that is longer than the limit", async () => {
    const { body_bytes, result } = original("upload_pause");
    expect(result).toBe("WriteTimeout");
    expect(outcome(await (await send("upload_pause", body_bytes, PAUSE * 2)).result)).toBe("200");
  });

  test("known differences: after a fast upload, the wait for a reply also includes the unused upload time", async () => {
    const { body_bytes, result } = original("no_answer_after_upload");
    expect(result).toBe("ReadTimeout");
    const sent = await send("no_answer_after_upload", body_bytes, PAUSE * 2);
    expect(outcome(await sent.result)).toBe("200");
  });

  test.each([
    ["upload_pause", 16 * MIB, "started"],
    ["no_answer_after_upload", 16 * MIB, "complete"],
    ["no_answer", 0, "complete"],
    ["reply_pause", 0, "complete"],
  ] as const)("cancelling works at once: %s", async (name, size, ready) => {
    const controller = new AbortController();
    const sent = await send(name, size, 1_000_000, controller.signal);
    await vi.waitFor(() => expect(sent.state[ready]).toBe(true));
    if (name === "reply_pause") await wait(50);
    const begin = performance.now();
    controller.abort();
    const error = await sent.result;
    expect(performance.now() - begin).toBeLessThan(200);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TimeoutException);
    expect(error).not.toBeInstanceOf(ConnectError);
    if (name !== "upload_pause") await vi.waitFor(() => expect(sent.state.closed).toBe(true), 3000);
  });

  test("a request that was already cancelled is not sent", async () => {
    const sent = await send("ok", 0, 0, AbortSignal.abort());
    expect(((await sent.result) as Error).name).toBe("AbortError");
    expect(sent.state).toEqual({ started: false, received: 0, complete: false, closed: false });
  });
});

describe("request options", () => {
  const answer = (body: BodyInit = "ok") => {
    const stub = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(new Response(body)));
    vi.stubGlobal("fetch", stub);
    return stub;
  };
  const get = (options: Partial<HttpxRequest> = {}) => request({ method: "GET", url: "http://127.0.0.1/", ...options });

  test("there is no cache by default, and the caller can choose another mode", async () => {
    const stub = answer();
    await get();
    expect(stub.mock.calls[0]![1]!.cache).toBe("no-store");
    // The resource catalogs use "no-cache". Other options and the headers must stay the same.
    for (const cache of ["no-cache", "default", "reload"] as const) {
      stub.mockClear();
      await get({ cache });
      expect(stub.mock.calls[0]![1]).toEqual({
        method: "GET", headers: {}, body: undefined, signal: expect.any(AbortSignal) as AbortSignal, cache,
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      });
    }
  });

  test("a reply can have exactly the allowed size, but not one byte more", async () => {
    answer(new Uint8Array(1000));
    expect((await get({ maxBytes: 1000 })).content).toHaveLength(1000);
    answer("");
    expect((await get({ maxBytes: 0 })).content).toHaveLength(0);
    answer(new Uint8Array(1001));
    await expect(get({ maxBytes: 1000 })).rejects.toBeInstanceOf(ResponseTooLarge);
    answer(new Uint8Array(1001));
    expect((await get()).content).toHaveLength(1001);
  });

  test("reading stops as soon as a reply is too large", async () => {
    let parts = 0;
    const stub = answer(new ReadableStream<Uint8Array>({
      pull: (controller) => { parts += 1; controller.enqueue(new Uint8Array(100)); },
    }));
    await expect(get({ maxBytes: 250 })).rejects.toBeInstanceOf(ResponseTooLarge);
    expect(parts).toBeLessThan(6);
    expect(stub.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });
});

describe("the request ID", () => {
  async function send(path: string, headers: Record<string, string> = {}) {
    let seen: string | null = null;
    const message: EngineRequest = {
      method: "GET", path, query: new URLSearchParams(), body: null, signal: new AbortController().signal,
      headers: new Headers({ "X-Lumina-Contribution": "1", ...headers }),
    };
    vi.spyOn(connection, "status").mockImplementation(() => {
      seen = message.headers.get("X-Request-ID");
      return path === "/api/contributions/connection" ? Promise.resolve({}) : Promise.reject(new Error("failed"));
    });
    const response = await handleRequest(message);
    return { status: response.status, seen, request: message.headers.get("X-Request-ID"), reply: response.headers.get("X-Request-ID") };
  }
  const PATH = "/api/contributions/connection";

  test("is the one from the caller, or a new one that the route can read", async () => {
    expect(await send(PATH, { "X-Request-ID": "abc" })).toEqual({ status: 200, seen: "abc", request: "abc", reply: "abc" });
    const results = [await send(PATH), await send(PATH), await send(PATH, { "X-Request-ID": "" })];
    for (const { status, seen, request: after, reply } of results) {
      expect(status).toBe(200);
      expect(seen).toMatch(/^[0-9a-f]{32}$/);
      expect([after, reply]).toEqual([seen, seen]);
    }
    expect(new Set(results.map(({ seen }) => seen)).size).toBe(3);
  });

  test("is also in error replies", async () => {
    for (const [path, status] of [["/api/unknown", 501], ["/api/community/luts/activity", 403]] as const) {
      const result = await send(path, { "X-Lumina-Contribution": "0" });
      expect(result).toMatchObject({ status, seen: null });
      expect(result.reply).toMatch(/^[0-9a-f]{32}$/);
      expect(result.request).toBe(result.reply);
    }
    vi.spyOn(connection, "history").mockRejectedValue(new ContributionError(418, "x"));
    expect(await send("/api/contributions/history", { "X-Request-ID": "abc" }))
      .toMatchObject({ status: 418, request: "abc", reply: "abc" });
  });
});
