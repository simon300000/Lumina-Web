// SPDX-License-Identifier: AGPL-3.0-only

/** Tasks for the browser tests. They are only included with `LUMINA_E2E=1`. */
import { CoreValidationError } from "../core/errors";
import { type EmscriptenModule, loadWasm } from "../wasm/loader";
import { BuiltinError } from "./errors";
import { siteFileUrl } from "./site_files";
import { checkTaskCancelled } from "../core/task_cancellation";
import { openFileWriter } from "./storage";
import type { TaskContext } from "./tasks";

const tasks = {
  "e2e.add": async () => (values: { a: Float32Array; b: number }) => values.a.map((value) => value + values.b),
  "e2e.fail": async () => (): null => {
    throw new CoreValidationError("e2e validation error");
  },
  /** Stops at a checkpoint when it is cancelled. */
  "e2e.spin": async () => (payload: { ms: number }) => {
    const end = performance.now() + payload.ms;
    while (performance.now() < end) checkTaskCancelled();
    return "done";
  },
  /** Cannot be cancelled, like a synchronous WASM call. */
  "e2e.block": async () => (payload: { ms: number }) => {
    const end = performance.now() + payload.ms;
    while (performance.now() < end);
    return "done";
  },
  /** Stops without an answer or an error event, like a Worker that the browser ended. */
  "e2e.crash": async () => (): Promise<null> => {
    self.close();
    return new Promise(() => undefined);
  },
  "e2e.memory": async () => (): number => new ArrayBuffer(Number.MAX_SAFE_INTEGER).byteLength,
  "e2e.map": async () => async (
    payload: { count: number },
    context: TaskContext,
  ): Promise<{ threads: number; values: number[] }> => {
    const payloads = Array.from({ length: payload.count }, (_, index) => ({ a: new Float32Array([index]), b: 0.5 }));
    const results = await context.map("e2e.add", payloads, (item) => [item.a.buffer as ArrayBuffer]);
    return { threads: context.threads, values: results.map((result) => result[0]) };
  },
  "e2e.decode": async () => (await import("./e2e_decoders")).decodeForTest,
  /** Analyzes an SVG with svg-core in this Worker and returns a hash of the complete result. */
  "e2e.svgCore": async () => async (
    payload: { svg: string; width?: number; replayThreads?: string },
    context: TaskContext,
  ) => {
    const core = await import("../wasm/svg_core");
    await core.initSvgCore({ threads: context.threads });
    core.setSvgCoreEnv("LUMINA_SVG_REPLAY_THREADS", payload.replayThreads ?? null);
    const started = performance.now();
    const result = core.analyzeSvg(new TextEncoder().encode(payload.svg), payload.width ?? 100, 0.02);
    const milliseconds = performance.now() - started;
    const parts: Uint8Array[] = [];
    for (const collection of [result.raw, result.visible, result.silhouette, result.unprintableFragments]) {
      for (const value of Object.values(collection)) {
        if (ArrayBuffer.isView(value)) parts.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      }
    }
    const digest = await crypto.subtle.digest("SHA-256", await new Blob(parts as BlobPart[]).arrayBuffer());
    return {
      status: result.status,
      reason: result.reasonCode,
      workers: result.replayWorkerCount,
      threads: context.threads,
      isolated: crossOriginIsolated,
      milliseconds,
      memoryBytes: core.svgCoreMemoryBytes(),
      hash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    };
  },
  /** Uses the adapter, which decides between svg-core and the legacy parser. */
  "e2e.nativeSvg": async () => async (payload: { svg: string }, context: TaskContext): Promise<string> => {
    const adapter = await import("../core/native_svg_adapter");
    await (await import("../wasm/geos")).initGeos();
    const native = await adapter.loadNativeModule(context.threads);
    const outcome = adapter.analyzeNativeSvg(new TextEncoder().encode(payload.svg), 100, 0.02, { native });
    return outcome instanceof adapter.NativeSvgFallback ? `fallback: ${outcome.reasonCode}` : "native";
  },
  "e2e.raster": async () => (await import("./e2e_raster")).runRaster,
  "e2e.vectorMaterial": async () => (await import("./e2e_vector_material")).runVectorMaterial,
  "e2e.materialBench": async () => (await import("./e2e_material_bench")).runMaterialBench,
  /** Reads a cached file and then keeps its Worker busy, so that the next task needs another Worker. */
  "e2e.fetch": async () => async (payload: { id: string; ms: number }) => {
    const response = await fetch(`${siteFileUrl("data/machine_registry/registry.json")}?id=${payload.id}`);
    await response.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, payload.ms));
    // Only the service worker adds this header. Without it, the request did not go through the service worker.
    const controlled = response.headers.get("cross-origin-resource-policy") === "same-origin";
    return { ok: response.ok, isolated: crossOriginIsolated, controlled };
  },
  "e2e.fetchMap": async () => async (
    payload: { ids: string[]; ms: number },
    context: TaskContext,
  ): Promise<{ ok: boolean; isolated: boolean; controlled: boolean }[]> =>
    context.map("e2e.fetch", payload.ids.map((id) => ({ id, ms: payload.ms }))),
  /** Like Emscripten when a thread cannot start: it throws again in `onerror` and never finishes loading. */
  "e2e.threadFailure": async () => async (
    payload: {
      kind: "missing" | "missing-late" | "throw" | "messageerror" | "repeated" | "silent" | "terminated";
      /** Start more threads with the same problem at the same time, like a module with a thread pool. */
      count?: number;
    },
  ): Promise<string> => {
    for (let index = 1; index < (payload.count ?? 1); index++) {
      if (payload.kind === "missing") new Worker("/wasm/missing/missing.js", { type: "module" });
    }
    const url = payload.kind.startsWith("missing") ? "/wasm/missing/missing.js"
      : URL.createObjectURL(new Blob(
        [payload.kind === "throw" ? 'throw new Error("thread failed")' : ""], { type: "text/javascript" },
      ));
    const worker = new Worker(url, { type: "module" });
    // Emscripten creates its threads first and only sets `onerror` when the WASM module is ready.
    if (payload.kind === "missing-late") await new Promise((resolve) => setTimeout(resolve, 1500));
    worker.onerror = (event) => {
      throw event;
    };
    if (payload.kind === "messageerror") {
      setTimeout(() => worker.dispatchEvent(new MessageEvent("messageerror")), 100);
    }
    if (payload.kind === "repeated") {
      for (const delay of [100, 100, 150, 400]) {
        setTimeout(() => worker.dispatchEvent(new MessageEvent("messageerror")), delay);
      }
    }
    if (payload.kind === "terminated") {
      // The module stopped this thread itself, so a late event must not affect this or a later task.
      worker.onerror = null;
      worker.terminate();
      for (const delay of [50, 600]) {
        setTimeout(() => worker.dispatchEvent(new MessageEvent("messageerror")), delay);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      return "done";
    }
    return new Promise(() => undefined);
  },
  /**
   * Loads a small WASM module and returns the versions of its JavaScript and WASM. Like upstream code, it treats
   * the usual Python errors as a problem with the user's file. A resource that cannot be loaded is not one.
   */
  "e2e.lazy": async () => async (payload: { name: string; ms?: number }): Promise<number[] | string> => {
    try {
      const module = await loadWasm<EmscriptenModule & { versions: number[] }>(payload.name);
      await new Promise((resolve) => setTimeout(resolve, payload.ms ?? 0));
      return module.versions;
    } catch (error) {
      if (error instanceof BuiltinError) return "the image is damaged";
      throw error;
    }
  },
  /** Registers memory, and then ends in one way. Returns the estimates from before and after that. */
  "e2e.register": async () => async (
    payload: {
      bytes: number;
      end: "finish" | "fail" | "spin" | "block" | "crash" | "thread" | "helpers" | "helper-crash" | "helper-thread";
    },
    context: TaskContext,
  ): Promise<(number | null)[]> => {
    const { bytes, end } = payload;
    const estimates = [context.availableBytes ?? null];
    context.reserve!(bytes);
    estimates.push(context.availableBytes ?? null);
    if (end === "fail") throw new CoreValidationError("e2e validation error");
    if (end === "spin") for (;;) checkTaskCancelled();
    if (end === "block") {
      const stop = performance.now() + 20_000;
      while (performance.now() < stop);
    }
    if (end === "crash") {
      self.close();
      return new Promise(() => undefined);
    }
    if (end === "thread") {
      new Worker("/wasm/missing/missing.js", { type: "module" });
      return new Promise(() => undefined);
    }
    if (end.startsWith("helper")) {
      const helperEnd = end === "helper-crash" ? "crash" : end === "helper-thread" ? "thread" : "finish";
      const payloads = [0, 1, 2, 3].map((index) => (
        { bytes, end: index === 3 ? helperEnd : "finish" } as const
      ));
      await context.map("e2e.register", payloads);
      estimates.push(context.availableBytes ?? null);
    }
    return estimates;
  },
  "e2e.workerId": async () => async (index: number): Promise<{ index: number; worker: string }> => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { index, worker: self.location.href };
  },
  "e2e.helperCount": async () => async (
    payload: { count: number; maxWorkers: number },
    context: TaskContext,
  ): Promise<{ order: number[]; workers: string[] }> => {
    const indices = Array.from({ length: payload.count }, (_, index) => index);
    const results = await context.map("e2e.workerId", indices, () => [], payload.maxWorkers);
    return { order: results.map(({ index }) => index), workers: results.map(({ worker }) => worker) };
  },
  /**
   * Like svg-core: load a module, then start `count` threads from the same script. Emscripten throws in
   * `onerror`. The threads are stopped after `ms`.
   */
  "e2e.moduleThreads": async () => async (payload: { count: number; ms: number }): Promise<string> => {
    await loadWasm("e2e_other");
    const threads = Array.from({ length: payload.count }, () => {
      const thread = new Worker(siteFileUrl("wasm/e2e_other/e2e_other.js"), { type: "module" });
      thread.onerror = (event) => {
        throw event;
      };
      return thread;
    });
    await new Promise((resolve) => setTimeout(resolve, payload.ms));
    for (const thread of threads) thread.terminate();
    return "done";
  },
  "e2e.geos": async () => (await import("./e2e_geos")).runGeosCheck,
  "e2e.legacysvg": async () => (await import("./e2e_legacysvg")).runLegacySvgCheck,
  "e2e.svgelements": async () => (await import("./e2e_svgelements")).runSvgelementsCheck,
  "e2e.threemf": async () => async () => (await import("./e2e_threemf")).runThreemfCheck(),
  "e2e.singleStageKit": async () => async () => (await import("./e2e_kit")).runKitCheck(),
  /** Leaves an unfinished file open until its Worker is stopped. */
  "e2e.partialWrite": async () => async (payload: { bytes: number }) => {
    const writer = await openFileWriter();
    writer.write(new Uint8Array(payload.bytes));
    await new Promise(() => undefined);
    return writer.path;
  },
  /** Counts several times at once. `abort` makes each transaction fail after its write. */
  "e2e.stats": async () => {
    const { Stats } = await import("../utils/stats");
    return async (payload: { key: string; count: number; abort?: boolean }) => {
      const prototype = IDBObjectStore.prototype;
      const put = prototype.put;
      if (payload.abort) {
        prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
          const request = put.apply(this, args);
          this.transaction.abort();
          return request;
        };
      }
      try {
        const values = await Promise.all(Array.from({ length: payload.count }, () => Stats.increment(payload.key)));
        // Each Worker has its own time origin. It tells the Workers apart.
        return { values, script: globalThis.location?.href ?? "", started: performance.timeOrigin };
      } finally {
        prototype.put = put;
      }
    };
  },
  /** The same from helper Workers. */
  "e2e.statsMap": async () => async (
    payload: { key: string; count: number; parts: number },
    context: TaskContext,
  ): Promise<{ threads: number; values: number[]; scripts: string[] }> => {
    const parts = Array.from({ length: payload.parts }, () => ({ key: payload.key, count: payload.count }));
    const results = await context.map("e2e.stats", parts);
    return {
      threads: context.threads,
      values: results.flatMap((result) => result.values),
      scripts: results.map((result) => result.script),
    };
  },
};

export const e2eTasks = (__LUMINA_E2E__ ? tasks : {}) as typeof tasks;
