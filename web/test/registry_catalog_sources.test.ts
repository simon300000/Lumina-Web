// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_registry.py, which runs core/resource_sources.py, core/public_resources.py and
// core/registry_transport.py of upstream ec3df716, and httpx for the error texts.
//
// Tolerance (set before any web result was seen): none. Every field must be identical, including error types and
// error texts, the int or float type of numbers, and the text of the saved settings file. Objects are compared by
// field. These cases are not compared, because a browser cannot cause them:
// - Redirects with a Location header. `redirect: "manual"` gives an opaque redirect that is reported as a 302 HTTPStatusError.
// - Environment variables. The reference runs without them.
// - Settings that are not UTF-8 (the settings are text in IndexedDB), and raw SSL and socket errors.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as http from "../src/core/http_client";
import * as resources from "../src/core/public_resources";
import { mapPackageUrl, readWithFallback, retryable, validBase } from "../src/core/registry_transport";
import * as sources from "../src/core/resource_sources";
import { getValue, setValue } from "../src/engine/db";
import * as errors from "../src/engine/errors";
import { type Dict, BASE, clearStorage, expectedOutcome, fixture, outcome, routes, startServer, stopServer } from "./registry_catalog_support";

const label = (value: unknown) => {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > 150 ? `${text.slice(0, 150)}… (${text.length})` : text;
};
const named = (cases: Dict[], key: string) => cases.map((item, index) => [`${index} ${label(item[key])}`, item] as const);

describe("resource_sources and public_resources", () => {
  const data = fixture("sources.json") as Dict;
  beforeEach(clearStorage);

  test.each(named(data.normalize, "args"))("normalizeSource %s", async (_name, item) => {
    const [mode, url] = item.args as [unknown, unknown];
    expect(await outcome(() => sources.normalizeSource(mode, url))).toEqual(expectedOutcome(item));
  });

  async function state(expected: Dict): Promise<Dict> {
    const isStatic: Dict = {};
    for (const url of Object.keys(expected.static as Dict)) isStatic[url] = await resources.isStaticCatalog(url);
    return {
      preferences: await outcome(sources.sourcePreferences),
      effective: await outcome(sources.effectivePreferences),
      status: await outcome(sources.sourceSettingsStatus),
      material_url: await resources.materialRegistryUrl(),
      lut_url: await resources.lutRegistryUrl(),
      providers: [await resources.resourceProvider("MATERIAL"), await resources.resourceProvider("LUT")],
      defaults: [resources.defaultRegistryUrl("MATERIAL"), resources.defaultRegistryUrl("LUT")],
      tokens: [
        resources.registryReadToken("MATERIAL"), resources.registryReadToken("LUT"),
        resources.registryReadToken("LUT", "https://other.test"),
      ],
      static: isStatic,
    };
  }

  test.each(named(data.files, "text"))("settings file %s", async (_name, item) => {
    if (item.text !== null) await setValue(sources.SOURCES_KEY, item.text);
    expect(await state(item.before)).toEqual(item.before);
    for (const step of item.saves as Dict[]) {
      const [mode, url] = step.args as [string, string | undefined];
      expect(await outcome(() => sources.saveSourcePreferences(mode, url))).toEqual(expectedOutcome(step));
      expect((await getValue(sources.SOURCES_KEY)) ?? null).toBe(step.text);
      expect(await state(step.after)).toEqual(step.after);
    }
  });

  test("constants", () => {
    const { public_catalog_url, workshop_mirror_url, ...constants } = data.constants as Dict;
    expect(resources).toMatchObject(constants);
    expect(resources.publicCatalogUrl()).toBe(public_catalog_url);
    expect(resources.workshopMirrorUrl()).toBe(workshop_mirror_url);
  });
});

const transport = fixture("transport.json") as Dict;

function makeError(spec: Dict, cause?: Error): Error {
  const text = (spec.text as string | undefined) ?? "reason";
  if (spec.type === "HTTPStatusError") {
    const error = http.statusError(spec.status as number, new Headers(spec.headers as HeadersInit), "https://mirror.test/a")!;
    if (cause) Object.defineProperty(error, "cause", { value: cause });
    return error;
  }
  const classes = { ...errors, ...http } as unknown as Record<string, new (text: string) => Error>;
  const error = new classes[spec.type as string](text);
  if (cause) Object.defineProperty(error, "cause", { value: cause });
  return error;
}

describe("registry_transport", () => {
  test.each(named(transport.valid_base, "url"))("validBase %s", (_name, item) => {
    expect(validBase(item.url)).toBe(item.value);
  });

  test.each(named(transport.map_package_url, "args"))("mapPackageUrl %s", async (_name, item) => {
    const [url, source, target] = item.args as [unknown, string, string];
    expect(await outcome(() => mapPackageUrl(url, source, target))).toEqual(expectedOutcome(item));
  });

  test.each(named(transport.retryable, "chain"))("retryable %s", (_name, item) => {
    const error = (item.chain as Dict[]).reduceRight<Error | undefined>((cause, spec) => makeError(spec, cause), undefined);
    expect(retryable(error)).toBe(item.value);
  });

  describe("readWithFallback", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => void vi.useRealTimers());

    test.each(named(transport.read, "plan"))("%s", async (_name, item) => {
      const plan = item.plan as (Dict | null)[];
      const calls: string[] = [];
      const action = (source: string): Promise<string> => {
        calls.push(source);
        const spec = plan[calls.length - 1];
        return spec === null ? Promise.resolve(`result ${calls.length}`) : Promise.reject(makeError(spec));
      };
      const result = outcome(() => readWithFallback({ primary: BASE, fallback: null, action, retryPrimary: item.retry }));
      // Upstream waits before the second call, and not at all when there is no second call.
      await vi.advanceTimersByTimeAsync(249);
      expect(calls).toEqual(item.sleeps.length ? item.calls.slice(0, 1) : item.calls);
      expect(vi.getTimerCount()).toBe(item.sleeps.length);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual(expectedOutcome(item));
      expect(calls).toEqual(item.calls);
      expect(item.sleeps).toEqual(calls.length > 1 ? [0.25] : []);
    });
  });
});

describe("http_client", () => {
  test("HTTPStatusError texts of all status codes", () => {
    const actual = (transport.status_errors as Dict[]).map(({ status }) => ({
      status: status as number, message: http.statusError(status as number, new Headers(), "https://mirror.test/a")!.message,
    }));
    expect(actual).toEqual(transport.status_errors);
    for (let status = 200; status < 300; status += 1) expect(http.statusError(status, new Headers(), BASE)).toBeNull();
  });

  test.each(named(transport.status_error_urls, "url"))("HTTPStatusError address %s", (_name, item) => {
    expect(http.statusError(404, new Headers(), item.url)!.message).toBe(item.message);
  });

  describe("publicGet", () => {
    const url = `${BASE}/x`;
    const reply = (value: Dict) => void routes.set(url, [value]);
    beforeEach(startServer);
    afterEach(stopServer);

    /** A body that ends only when it is cancelled. */
    function endless(chunks: number[]): { response: Response; state: { pulled: number; cancelled: boolean } } {
      const state = { pulled: 0, cancelled: false };
      const response = new Response(new ReadableStream({
        pull(controller) {
          if (state.pulled < chunks.length) controller.enqueue(new Uint8Array(chunks[state.pulled]));
          state.pulled += 1;
          return state.pulled > chunks.length ? new Promise<void>(() => undefined) : undefined;
        },
        cancel() {
          state.cancelled = true;
        },
      }, { highWaterMark: 0 }));
      return { response, state };
    }

    test("returns the body, the headers and the status", async () => {
      reply({ text: "é", headers: { "X-Test": "1" } });
      const result = await http.publicGet(url, { maxBytes: 2 });
      expect([result.status, result.url, result.headers.get("x-test"), [...result.body]]).toEqual([200, url, "1", [0xc3, 0xa9]]);
    });

    test.each([
      [{ fail: "connect", reason: "Failed to fetch" }, http.ConnectError, "Failed to fetch"],
      [{ fail: "read", reason: "network error", text: "a" }, http.ReadError, "network error"],
      [{ fail: "timeout", text: "a" }, http.ReadTimeout, "The read operation timed out"],
      [{ status: 503 }, http.HTTPStatusError, `Server error '503 Service Unavailable' for url '${url}'\n` +
        "For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/503"],
    ])("%j", async (value, type, message) => {
      reply(value);
      const error = await http.publicGet(url).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(type);
      expect((error as Error).message).toBe(message);
      expect((error as Error).name).toBe(type.name);
    });

    test("stops and cancels at the first chunk that is too large", async () => {
      const { response, state } = endless([2, 3, 4]);
      const progress: number[] = [];
      vi.stubGlobal("fetch", () => Promise.resolve(response));
      const error = await http.publicGet(url, { maxBytes: 4, onProgress: (total) => progress.push(total) }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(http.ResponseTooLargeError);
      expect(error).toBeInstanceOf(errors.ValueError);
      expect(progress).toEqual([2, 5]);
      expect(state).toEqual({ pulled: 2, cancelled: true });
    });

    test("an opaque redirect is a non-retryable 3xx HTTPStatusError, like httpx", async () => {
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, "type", { value: "opaqueredirect" });
      Object.defineProperty(response, "status", { value: 0 });
      vi.stubGlobal("fetch", () => Promise.resolve(response));
      const error = await http.publicGet(url).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(http.HTTPStatusError);
      expect((error as http.HTTPStatusError).response.status_code).toBe(302);
      expect((error as Error).message).toMatch(/^Redirect response '302 Found' for url /);
      expect(retryable(error)).toBe(false);
    });

    test("an error of onResponse cancels the body and is not changed", async () => {
      const { response, state } = endless([1]);
      vi.stubGlobal("fetch", () => Promise.resolve(response));
      const reason = new errors.ValueError("declared size");
      await expect(http.publicGet(url, { onResponse: () => { throw reason; } })).rejects.toBe(reason);
      expect(state).toEqual({ pulled: 0, cancelled: true });
    });

    describe("time limits", () => {
      beforeEach(() => {
        stopServer();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });

      /** `fetch` that only ends when its signal does, in its body if `response` is given. */
      const hang = (chunks: [delay: number][] | null) =>
        vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => {
          if (chunks === null) {
            return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason as Error)));
          }
          let index = 0;
          let timer: ReturnType<typeof setTimeout> | undefined;
          return Promise.resolve(new Response(new ReadableStream({
            start: (controller) => signal!.addEventListener("abort", () => {
              clearTimeout(timer);
              controller.error(signal!.reason);
            }),
            pull: (controller) => new Promise<void>((resolve) => {
              if (index >= chunks.length) return;
              timer = setTimeout(() => {
                controller.enqueue(new Uint8Array(1));
                resolve();
              }, chunks[index++][0]);
            }),
          }, { highWaterMark: 0 })));
        });

      /** When the request ended, in milliseconds, and its error. */
      async function run(options: http.GetOptions): Promise<[number, unknown]> {
        let ended: [number, unknown] | null = null;
        let now = 0;
        void http.publicGet(url, options).then(() => (ended = [now, null]), (error: unknown) => (ended = [now, error]));
        for (; ended === null && now < 1000; now += 10) await vi.advanceTimersByTimeAsync(10);
        expect(vi.getTimerCount()).toBe(0);
        return ended!;
      }

      test("no answer", async () => {
        hang(null);
        const [at, error] = await run({ timeoutMs: 200 });
        expect([at, (error as Error).name]).toEqual([190, "ConnectTimeout"]);
        expect(retryable(error)).toBe(true);
      });

      test("the wait starts again at every chunk", async () => {
        hang([[150], [150], [150]]);
        const [at, error] = await run({ timeoutMs: 200 });
        expect([at, (error as Error).name]).toEqual([640, "ReadTimeout"]);
      });

      test("the deadline of the whole request", async () => {
        hang([[150], [150], [150], [150]]);
        const [at, error] = await run({ timeoutMs: 200, deadlineMs: 400 });
        expect([at, (error as Error).name, (error as Error).message]).toEqual([390, "ReadTimeout", "The request deadline was exceeded"]);
      });

      test("the caller cancels", async () => {
        hang(null);
        const controller = new AbortController();
        setTimeout(() => controller.abort(new errors.RuntimeError("cancelled")), 50);
        const [at, error] = await run({ timeoutMs: 200, signal: controller.signal });
        expect([at, (error as Error).message]).toEqual([40, "cancelled"]);
        expect(retryable(error)).toBe(false);
        vi.stubGlobal("fetch", () => expect.unreachable());
        await expect(http.publicGet(url, { signal: controller.signal })).rejects.toThrow("cancelled");
      });
    });
  });
});
