// SPDX-License-Identifier: AGPL-3.0-only

/** Starts one compute Worker, runs one task at a time in it, and notices when it stops. */
import { forwardLogLine, type LogLevel } from "../api/structured_logging";
import { RuntimeError, type SerializedError, deserializeError, registerError } from "./errors";
import { getEngineId } from "./storage";

/** Python's `BrokenProcessPool`: the Worker stopped, for example because the browser ran out of memory. */
export class BrokenProcessPool extends RuntimeError {
  constructor() {
    super("A process in the process pool was terminated abruptly while the future was running or pending.");
  }
}
registerError("BrokenProcessPool", BrokenProcessPool);

export type ComputeRequest =
  | { type: "init"; engineId: string; lockName: string }
  | {
    type: "run"; task: string; payload: unknown; threads: number; cancelFlag: SharedArrayBuffer;
    memory: SharedArrayBuffer;
  };

export type ComputeResponse =
  | { type: "ready" }
  | { type: "result"; value: unknown; wasmBytes: number }
  | { type: "error"; error: SerializedError; wasmBytes: number }
  | { type: "log"; text: string; level: LogLevel }
  /** A thread of a WASM module failed, so this Worker must stop. */
  | { type: "crashed" };

export interface ComputeJob {
  task: string;
  payload: unknown;
  transfer: Transferable[];
  threads: number;
  cancelFlag: SharedArrayBuffer;
  /** The buffer of the task's `TaskMemory`. */
  memory: SharedArrayBuffer;
}

// Compute Workers replace `Worker` to watch the threads of WASM modules. Helpers have their own checks below.
const NativeWorker = globalThis.Worker;

/**
 * Start a compute Worker from the URL of `compute_entry.ts`. In tests with WebKit 27.2, when several Workers
 * started with the same URL at the same time, the service worker controlled only one of them. The others load
 * files without isolation headers, the integrity check and offline support. With a different URL for every
 * Worker, it controlled all of them. The service worker ignores the query, so the cache does not grow.
 */
export function startComputeWorker(url: string): Worker {
  const target = new URL(url, location.href);
  target.searchParams.set("instance", crypto.randomUUID());
  return new NativeWorker(target, { type: "module" });
}

export class ComputeWorker {
  /** The Worker stopped or was terminated and cannot be used again. */
  stopped = false;
  completedTasks = 0;
  wasmBytes = 0;

  private readonly worker: Worker;
  private readonly watch = new AbortController();
  private settle: { resolve: (value: unknown) => void; reject: (error: Error) => void } | null = null;

  constructor(createWorker: () => Worker) {
    this.worker = createWorker();
    const lockName = `lumina-compute:${crypto.randomUUID()}`;
    this.worker.onmessage = ({ data }: MessageEvent<ComputeResponse>) => {
      if (data.type === "ready") {
        // Browsers do not report every Worker crash. A Worker holds its lock as long as it runs, so getting
        // the same lock means that it stopped.
        navigator.locks
          .request(lockName, { signal: this.watch.signal }, () => this.terminate())
          .catch(() => undefined);
      } else if (data.type === "log") {
        forwardLogLine(data.text, data.level);
      } else if (data.type === "crashed") {
        this.terminate();
      } else {
        this.completedTasks += 1;
        this.wasmBytes = data.wasmBytes;
        const settle = this.settle;
        this.settle = null;
        if (data.type === "result") settle?.resolve(data.value);
        else settle?.reject(deserializeError(data.error));
      }
    };
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.terminate();
    };
    this.worker.onmessageerror = () => this.terminate();
    this.post({ type: "init", engineId: getEngineId(), lockName });
  }

  run(job: ComputeJob): Promise<unknown> {
    if (this.stopped) return Promise.reject(new BrokenProcessPool());
    if (this.settle) return Promise.reject(new Error("The compute Worker is busy"));
    return new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
      try {
        const { transfer, ...request } = job;
        this.post({ type: "run", ...request }, transfer);
      } catch (error) {
        this.settle = null;
        reject(error as Error);
      }
    });
  }

  terminate(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.watch.abort();
    this.worker.terminate();
    this.settle?.reject(new BrokenProcessPool());
    this.settle = null;
  }

  private post(message: ComputeRequest, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }
}
