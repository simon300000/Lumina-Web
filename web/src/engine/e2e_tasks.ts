// SPDX-License-Identifier: AGPL-3.0-only

/** Tasks for the browser tests. They are only included with `LUMINA_E2E=1`. */
import { CoreValidationError } from "../core/errors";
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
  /** Reads a cached file and then keeps its Worker busy, so that the next task needs another Worker. */
  "e2e.fetch": async () => async (payload: { id: string; ms: number }) => {
    const response = await fetch(`/data/machine_registry/registry.json?id=${payload.id}`);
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
    payload: { kind: "missing" | "missing-late" | "throw" | "messageerror" | "repeated" | "silent" | "terminated" },
  ): Promise<string> => {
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
  "e2e.geos": async () => (await import("./e2e_geos")).runGeosCheck,
  /** Leaves an unfinished file open until its Worker is stopped. */
  "e2e.partialWrite": async () => async (payload: { bytes: number }) => {
    const writer = await openFileWriter();
    writer.write(new Uint8Array(payload.bytes));
    await new Promise(() => undefined);
    return writer.path;
  },
};

export const e2eTasks = (__LUMINA_E2E__ ? tasks : {}) as typeof tasks;
