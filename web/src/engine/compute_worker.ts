// SPDX-License-Identifier: AGPL-3.0-only

/** Entry of a compute Worker. */
import { setLogSink } from "../api/structured_logging";
import { checkTaskCancelled, taskCancellationScope } from "../core/task_cancellation";
import { wasmMemoryBytes } from "../wasm/loader";
import { type ComputeRequest, type ComputeResponse, ComputeWorker } from "./compute_client";
import { serializeError } from "./errors";
import { setEngineId } from "./storage";
import { TaskMemory } from "./task_memory";
import { type TaskContext, loadTask, resultTransferList } from "./tasks";

const scope = self as unknown as DedicatedWorkerGlobalScope;

function post(message: ComputeResponse, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

async function mapInHelpers(
  name: string,
  payloads: readonly unknown[],
  transfer: ((payload: never) => Transferable[]) | undefined,
  threads: number,
  cancelFlag: SharedArrayBuffer,
  memory: SharedArrayBuffer,
): Promise<unknown[]> {
  const results = new Array<unknown>(payloads.length);
  let next = 0;
  const helpers: ComputeWorker[] = [];
  const runHelper = async () => {
    // This file is already running as a Worker. Starting it by its own URL avoids a circular Worker import.
    const helper = new ComputeWorker(() => new Worker(scope.location.href, { type: "module" }));
    helpers.push(helper);
    while (next < payloads.length) {
      checkTaskCancelled();
      const index = next++;
      const payload = payloads[index];
      results[index] = await helper.run({
        task: name, payload, transfer: transfer?.(payload as never) ?? [], threads: 1, cancelFlag, memory,
      });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(threads, payloads.length) }, runHelper));
  } finally {
    for (const helper of helpers) helper.terminate();
  }
  return results;
}

function createContext(threads: number, cancelFlag: SharedArrayBuffer, memory: SharedArrayBuffer): TaskContext {
  const taskMemory = new TaskMemory(memory);
  const map = async (
    name: string,
    payloads: readonly unknown[],
    transfer?: (payload: never) => Transferable[],
    maxWorkers = threads,
  ): Promise<unknown[]> => {
    const helpers = Math.min(threads, maxWorkers);
    if (helpers > 1 && payloads.length > 1) {
      return mapInHelpers(name, payloads, transfer, helpers, cancelFlag, memory);
    }
    const task = await loadTask(name);
    const results: unknown[] = [];
    for (const payload of payloads) {
      checkTaskCancelled();
      results.push(await task(payload, createContext(1, cancelFlag, memory)));
    }
    return results;
  };
  return {
    threads,
    checkCancelled: checkTaskCancelled,
    get availableBytes() {
      return taskMemory.availableBytes;
    },
    reserve: taskMemory.reserve,
    map: map as TaskContext["map"],
  };
}

async function run(request: Extract<ComputeRequest, { type: "run" }>): Promise<void> {
  const flag = new Int32Array(request.cancelFlag);
  try {
    const task = await loadTask(request.task);
    const value = await taskCancellationScope(
      () => Atomics.load(flag, 0) === 0,
      async () => task(request.payload, createContext(request.threads, request.cancelFlag, request.memory)),
    );
    post({ type: "result", value, wasmBytes: wasmMemoryBytes() }, resultTransferList(value));
  } catch (error) {
    post({ type: "error", error: serializeError(error), wasmBytes: wasmMemoryBytes() });
  }
}

setLogSink((text, level) => post({ type: "log", text, level }));

let started: Promise<void> | null = null;

scope.onmessage = ({ data }: MessageEvent<ComputeRequest>) => {
  if (data.type === "run") {
    // Hold the lock first. Otherwise, nobody would notice if the task stopped this Worker.
    void started!.then(() => run(data));
    return;
  }
  setEngineId(data.engineId);
  started = new Promise((resolve) => {
    void navigator.locks.request(data.lockName, () => {
      post({ type: "ready" });
      resolve();
      return new Promise(() => undefined);
    });
  });
};
