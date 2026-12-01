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
