// SPDX-License-Identifier: AGPL-3.0-only

/** Starts this tab's engine Worker and sends API requests to it. */
import type { ApiRequestMessage, ApiResponseMessage, EngineInput, EngineOutput } from "../engine/protocol";
import { engineLockName } from "../engine/storage";

/** The engine stopped before it answered. The result of the request is unknown. */
export class EngineStoppedError extends Error {}

interface Pending {
  resolve: (response: ApiResponseMessage) => void;
  reject: (error: unknown) => void;
}

export class EngineClient {
  private worker: Worker | null = null;
  private starting: Promise<Worker> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  /** Start the engine. Rejects with a message for the user if it cannot start. */
  async start(): Promise<void> {
    await this.ready();
  }

  /** Send a request. If the engine stopped earlier, a new one starts without its sessions. */
  async request(request: ApiRequestMessage, signal?: AbortSignal | null): Promise<ApiResponseMessage> {
    signal?.throwIfAborted();
    const worker = await this.ready();
    signal?.throwIfAborted();
    const id = this.nextId++;
    const result = new Promise<ApiResponseMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    const onAbort = () => {
      if (!this.pending.delete(id)) return;
      this.post(worker, { type: "abort", id });
      rejectAborted();
    };
    let rejectAborted = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAborted = () => reject(signal!.reason as Error);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      this.post(worker, { type: "request", id, request });
      return await Promise.race([result, aborted]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.pending.delete(id);
    }
  }

  /** Send a request without waiting for its result, for example while the page is closing. */
  notify(request: ApiRequestMessage): void {
    if (this.worker) this.post(this.worker, { type: "request", id: this.nextId++, request });
  }

  private post(worker: Worker, message: EngineInput): void {
    worker.postMessage(message);
  }

  private ready(): Promise<Worker> {
    this.starting ??= this.launch().catch((error: unknown) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  private launch(): Promise<Worker> {
    const worker = new Worker(new URL("../engine/engine_worker.ts", import.meta.url), { type: "module" });
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<EngineOutput>) => {
        if (data.type === "response") {
          this.pending.get(data.id)?.resolve(data.response);
          this.pending.delete(data.id);
        } else if (data.type === "failed") {
          worker.terminate();
          reject(new Error(data.message));
        } else {
          this.worker = worker;
          // The engine holds this lock as long as it runs. Getting it means that the engine stopped, which
          // browsers do not always report as an error.
          void navigator.locks.request(engineLockName(data.engineId), () => this.stopped(worker));
          resolve(worker);
        }
      };
      worker.onerror = (event) => {
        if (this.worker === worker) return;
        worker.terminate();
        reject(new Error(event.message || "The engine could not be loaded."));
      };
    });
  }

  private stopped(worker: Worker): void {
    worker.terminate();
    if (this.worker !== worker) return;
    this.worker = null;
    this.starting = null;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const { reject } of pending) reject(new EngineStoppedError("The engine stopped unexpectedly."));
  }
}
