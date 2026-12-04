// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A Worker that is created again if its script never starts.
 *
 * In Firefox 159, some threads that a compute Worker created while the service worker was updated never started:
 * no request reached the server, no error event came, and the thread never answered. A new Worker with the same
 * URL, created later in the same compute Worker, started normally. Emscripten waits for the first message of a
 * thread without a time limit, so such a task never ended (svg_core_workers.spec.ts, "while a new version
 * waits": 14 of 47 runs with threads that were a subclass of `Worker`, 7 of 24 with plain Workers).
 *
 * With this class, the case passed in 40 of 40 runs and no thread had to be created again: the Worker gets its
 * handlers as soon as it is created, which seems to avoid the problem. The cause in Firefox is not known, so the
 * time limit stays as a safety net.
 *
 * Until the first message arrives, messages without transferred objects are kept, so that they can be sent again
 * to a new Worker. A message with transferred objects is held until then, and so is every later message.
 */

/** No message for this long means that the script did not start. Loading from the cache takes milliseconds. */
const START_TIMEOUT_MS = 5000;
/** After this many new Workers, it waits without a limit. A script that fails to load reports an error. */
const MAX_RESTARTS = 3;

type Pending = { message: unknown; transfer: Transferable[]; sent: boolean };

export class StartedWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;

  private worker: Worker;
  private pending: Pending[] | null = [];
  private holding = false;
  private restarts = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly create: () => Worker,
    private readonly onRestart: (restarts: number) => void,
  ) {
    this.worker = this.start();
  }

  postMessage(message: unknown, transfer: Transferable[] | StructuredSerializeOptions = []): void {
    const list = Array.isArray(transfer) ? transfer : (transfer.transfer ?? []);
    if (this.pending === null) return this.worker.postMessage(message, list);
    if (list.length > 0) this.holding = true;
    const sent = !this.holding;
    if (sent) this.worker.postMessage(message, list);
    this.pending.push({ message, transfer: list, sent });
  }

  /** An event for the current Worker, as on a native Worker. Tests use it for errors that a Worker reports late. */
  dispatchEvent(event: Event): boolean {
    return this.worker.dispatchEvent(event);
  }

  terminate(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.pending = null;
    this.worker.terminate();
  }

  private start(): Worker {
    const worker = this.create();
    worker.onmessage = (event) => {
      if (worker !== this.worker) return;
      this.started();
      this.onmessage?.(event);
    };
    worker.onerror = (event) => {
      if (worker === this.worker) this.onerror?.(event);
    };
    worker.onmessageerror = (event) => {
      if (worker === this.worker) this.onmessageerror?.(event);
    };
    if (this.restarts < MAX_RESTARTS) this.timer = setTimeout(() => this.restart(), START_TIMEOUT_MS);
    return worker;
  }

  private started(): void {
    const pending = this.pending;
    if (pending === null) return;
    clearTimeout(this.timer);
    this.pending = null;
    for (const item of pending) if (!item.sent) this.worker.postMessage(item.message, item.transfer);
  }

  private restart(): void {
    if (this.stopped || this.pending === null) return;
    this.worker.terminate();
    this.restarts += 1;
    this.onRestart(this.restarts);
    this.worker = this.start();
    for (const item of this.pending) if (item.sent) this.worker.postMessage(item.message, item.transfer);
  }
}
