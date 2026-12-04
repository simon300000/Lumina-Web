// SPDX-License-Identifier: AGPL-3.0-only

/** The code of a compute Worker, loaded by `compute_entry.ts`. */
import { getLogger, setLogSink } from "../api/structured_logging";
import { checkTaskCancelled, taskCancellationScope } from "../core/task_cancellation";
import { wasmMemoryBytes } from "../wasm/loader";
import { type ComputeRequest, type ComputeResponse, ComputeWorker, startComputeWorker } from "./compute_client";
import { serializeError } from "./errors";
import { StartedWorker } from "./started_worker";
import { setEngineId } from "./storage";
import { TaskMemory } from "./task_memory";
import { type TaskContext, loadTask, resultTransferList } from "./tasks";

const scope = self as unknown as DedicatedWorkerGlobalScope & { Worker: typeof Worker };
const log = getLogger("engine.compute_worker");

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
    const helper = new ComputeWorker(() => startComputeWorker(scope.location.href));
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

/**
 * Watch the threads of WASM modules from the moment they are created. Emscripten creates them before it sets
 * their error handlers, ignores `messageerror`, and waits forever for a thread that failed. A module cannot
 * continue after that, so stop this whole Worker. The task then cannot handle it as one of its own errors.
 * A thread whose script never starts is created again (see `StartedWorker`).
 */
function watchThreads(): void {
  const NativeWorker = scope.Worker;
  let crashed = false;
  // This only changes `Worker` in this compute Worker, so it only sees threads that were created here.
  scope.Worker = class extends StartedWorker {
    /** The module stopped this thread, so its late events do not matter. */
    private readonly state: { terminated: boolean };

    constructor(url: string | URL, options?: WorkerOptions) {
      const state = { terminated: false };
      const fail = (event: Event) => {
        if (state.terminated || crashed) return;
        crashed = true;
        log.error("A thread of a WASM module failed", {
          event: "worker_thread_failed",
          url: String(url),
          error_type: event.type,
          error_message: event instanceof ErrorEvent ? event.message : "",
        });
        post({ type: "crashed" });
      };
      super(() => {
        const worker = new NativeWorker(url, options);
        worker.addEventListener("error", fail);
        worker.addEventListener("messageerror", fail);
        return worker;
      }, (restarts) => log.warning("A thread of a WASM module did not start and was started again", {
        event: "worker_thread_restarted", url: String(url), restarts,
      }));
      this.state = state;
    }

    override terminate(): void {
      this.state.terminated = true;
      super.terminate();
    }
  } as unknown as typeof Worker;
}

function handleMessage({ data }: MessageEvent<ComputeRequest>): void {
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
}

/** Called once by `compute_entry.ts`, with the messages that arrived while this file was loading. */
export function startWorker(early: MessageEvent<ComputeRequest>[]): void {
  watchThreads();
  scope.onmessage = handleMessage;
  early.forEach(handleMessage);
}
