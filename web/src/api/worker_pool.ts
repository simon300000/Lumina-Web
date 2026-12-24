// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/worker_pool.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Compute Workers take the place of processes. A task that its caller cancelled must stop: it can stop itself
// at a checkpoint, otherwise its Worker is terminated and replaced. Session data stays in the engine.
import { TaskCancelled, checkTaskCancelled, taskCancellationScope } from "../core/task_cancellation";
import { BrokenProcessPool, ComputeWorker } from "../engine/compute_client";
import { RuntimeError, isMemoryError } from "../engine/errors";
import { ResourceLoadError, WasmMemoryReservationError } from "../engine/site_files";
import { TaskMemory } from "../engine/task_memory";
import { type TaskContext, type TaskName, type TaskPayload, type TaskResult, loadTask } from "../engine/tasks";
import { getLogger } from "./structured_logging";

const log = getLogger("api.worker_pool");

const MAX_TASKS_PER_CHILD = 20;
/** WASM memory does not shrink, so replace a Worker that used more than this. */
const MAX_RETAINED_WASM_BYTES = 256 * 1024 * 1024;
/** How long a cancelled task has to reach a checkpoint. */
const CANCEL_GRACE_MS = 1000;
const GIB = 1024 ** 3;

export interface SubmitOptions {
  /** Cancels the task. Pass `request.signal` if the work is useless once the caller cancels its request. */
  signal?: AbortSignal;
  /** Buffers to move to the Worker instead of copying them. They cannot be used here afterwards. */
  transfer?: Transferable[];
  /** The most threads that the task can use (default 1). It gets `context.threads`, which can be lower. */
  maxThreads?: number;
  /**
   * Memory that the task needs at the same time in any case. A running task counts with this or with the
   * memory it has registered, whichever is larger. Tasks wait if several of them would not fit together.
   */
  memoryBytes?: number;
}

interface Job {
  task: string;
  payload: unknown;
  options: SubmitOptions;
  cancelFlag: SharedArrayBuffer;
  memory: TaskMemory;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  cancelled: boolean;
  /** It already ran again after a `WasmMemoryReservationError`. */
  retried?: boolean;
}

function isReservationError(error: unknown): boolean {
  for (let item = error; item instanceof Error; item = item.cause) {
    if (item instanceof WasmMemoryReservationError) return true;
  }
  return false;
}

export interface WorkerPoolOptions {
  maxWorkers?: number;
  /** Limit for all Workers and their pthreads together. */
  maxThreads?: number;
  memoryBytes?: number;
  /** Without this, tasks run in the current thread. Only tests in Node do that. */
  createWorker?: (() => Worker) | null;
}

const cpuCount = (): number => navigator.hardwareConcurrency || 2;

/** Only Chromium reports the memory size, up to 8 GiB in most versions. Assume half is available to the app. */
function reportedMemoryBytes(): number | undefined {
  const { deviceMemory } = navigator as Navigator & { deviceMemory?: number };
  return deviceMemory === undefined ? undefined : (deviceMemory * GIB) / 2;
}

/** What a running task counts for. */
const memoryOf = ({ options, memory }: Job): number => Math.max(options.memoryBytes ?? 0, memory.registeredBytes);

/** Run CPU tasks in isolated Workers. Waiting tasks start in order. */
export class WorkerPoolManager {
  readonly maxWorkers: number;
  private readonly maxThreads: number;
  private readonly memoryBytes: number;
  /** Tasks only learn how much memory they can use if the size was given or reported. */
  private readonly isMemoryKnown: boolean;
  private readonly createWorker: (() => Worker) | null;

  private started = false;
  private readonly queue: Job[] = [];
  private readonly idle: ComputeWorker[] = [];
  private readonly runningJobs = new Set<Job>();
  private usedThreads = 0;
  /** Lower than `maxWorkers` after the browser ran out of memory. */
  private workerLimit: number;

  constructor(options: WorkerPoolOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? Math.min(cpuCount(), 4);
    this.maxThreads = Math.max(options.maxThreads ?? cpuCount(), this.maxWorkers);
    const memoryBytes = options.memoryBytes ?? reportedMemoryBytes();
    this.memoryBytes = memoryBytes ?? 2 * GIB;
    this.isMemoryKnown = memoryBytes !== undefined;
    this.createWorker = options.createWorker ?? null;
    this.workerLimit = this.maxWorkers;
  }

  start(): void {
    this.started = true;
  }

  get isAlive(): boolean {
    return this.started;
  }

  /** Running and waiting tasks. */
  get outstandingTasks(): number {
    return this.running + this.queue.length;
  }

  /**
   * Run a task from `engine/tasks.ts`. Rejects with the task's error, `TaskCancelled`, or
   * `BrokenProcessPool` if its Worker crashed. Other tasks are not affected.
   */
  submit<K extends TaskName>(
    task: K,
    payload: TaskPayload<K>,
    options: SubmitOptions = {},
  ): Promise<TaskResult<K>> {
    if (!this.started) return Promise.reject(new RuntimeError("WorkerPool not started"));
    if (options.signal?.aborted) return Promise.reject(new TaskCancelled());
    if (!this.createWorker) return runInline(task, payload, options) as Promise<TaskResult<K>>;
    return new Promise<unknown>((resolve, reject) => {
      const cancelFlag = new SharedArrayBuffer(4);
      this.queue.push({
        task, payload, options, cancelFlag, memory: new TaskMemory(), resolve, reject, cancelled: false,
      });
      const job = this.queue.at(-1)!;
      options.signal?.addEventListener("abort", () => this.cancel(job), { once: true });
      this.schedule();
    }) as Promise<TaskResult<K>>;
  }

  /** Stop every task and Worker. */
  shutdown(): void {
    this.started = false;
    for (const job of this.queue.splice(0)) job.reject(new TaskCancelled());
    for (const worker of this.idle.splice(0)) worker.terminate();
  }

  private cancel(job: Job): void {
    job.cancelled = true;
    Atomics.store(new Int32Array(job.cancelFlag), 0, 1);
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
    // A running task keeps its place until its Worker is free or terminated (see `run`).
    job.reject(new TaskCancelled());
    this.schedule();
  }

  private get running(): number {
    return this.runningJobs.size;
  }

  private get usedMemory(): number {
    let total = 0;
    for (const job of this.runningJobs) total += memoryOf(job);
    return total;
  }

  /** Tell every running task what the others leave of the estimate. */
  private shareMemory(): void {
    if (!this.isMemoryKnown) return;
    const free = this.memoryBytes - this.usedMemory;
    for (const job of this.runningJobs) job.memory.setShare(free + memoryOf(job));
  }

  private schedule(): void {
    while (this.queue.length > 0 && this.running < this.workerLimit) {
      const job = this.queue[0];
      const memory = job.options.memoryBytes ?? 0;
      if (this.running > 0 && this.usedMemory + memory > this.memoryBytes) return;
      const available = this.maxThreads - this.usedThreads;
      if (available < 1) return;
      // Share the threads between the tasks that can run now, like upstream's outer demand.
      const demand = Math.min(this.outstandingTasks, this.workerLimit);
      const share = Math.max(1, Math.floor(this.maxThreads / demand));
      const threads = Math.max(1, Math.min(job.options.maxThreads ?? 1, share, available));
      this.queue.shift();
      void this.run(job, threads);
    }
  }

  private async run(job: Job, threads: number): Promise<void> {
    this.runningJobs.add(job);
    this.usedThreads += threads;
    this.shareMemory();
    let worker: ComputeWorker | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const stopWhenStuck = () => {
      graceTimer = setTimeout(() => worker?.terminate(), CANCEL_GRACE_MS);
    };
    let memoryFailure = false;
    let resourceFailure = false;
    let retry = false;
    try {
      worker = this.takeWorker();
      job.options.signal?.addEventListener("abort", stopWhenStuck, { once: true });
      job.resolve(await worker.run({
        task: job.task,
        payload: job.payload,
        transfer: job.options.transfer ?? [],
        threads,
        cancelFlag: job.cancelFlag,
        memory: job.memory.buffer,
      }));
    } catch (error) {
      memoryFailure = isMemoryError(error);
      resourceFailure = error instanceof ResourceLoadError;
      const broken = error instanceof BrokenProcessPool;
      // The module could not reserve its memory because other Workers hold theirs. Free the idle ones and run
      // the task once more. Transferred buffers are gone, so such a task cannot run again.
      retry = this.started && isReservationError(error) &&
        !job.cancelled && !job.retried && !job.options.transfer?.length;
      if (retry) {
        log.warning("A WASM module could not reserve its memory; the task runs again", {
          event: "worker_memory_reservation_retry",
          worker_name: job.task,
          idle_workers: this.idle.length,
        });
      } else if ((memoryFailure || broken) && !job.cancelled) {
        // Keep the result quality and run fewer tasks at the same time instead.
        if (this.running > 1) this.workerLimit = Math.max(1, Math.min(this.workerLimit, this.running - 1));
        log.warning("Worker executor failed and was removed from the slot", {
          event: "worker_process_failed",
          worker_name: job.task,
          worker_limit: this.workerLimit,
          error_type: (error as Error).name,
          error_message: (error as Error).message,
        });
      }
      if (!retry) job.reject(error);
    } finally {
      clearTimeout(graceTimer);
      job.options.signal?.removeEventListener("abort", stopWhenStuck);
      if (!retry) job.payload = null;
      this.runningJobs.delete(job);
      this.usedThreads -= threads;
      this.shareMemory();
      // A browser can remember a module that failed to load, so the next task needs a new Worker.
      if (worker) this.releaseWorker(worker, memoryFailure || resourceFailure);
      if (retry) {
        for (const idle of this.idle.splice(0)) idle.terminate();
        job.retried = true;
        // What the first run registered went away with its Worker.
        job.memory = new TaskMemory();
        this.queue.unshift(job);
      }
      this.schedule();
    }
  }

  private takeWorker(): ComputeWorker {
    for (let worker = this.idle.pop(); worker; worker = this.idle.pop()) {
      if (!worker.stopped) return worker;
    }
    return new ComputeWorker(this.createWorker!);
  }

  private releaseWorker(worker: ComputeWorker, retire: boolean): void {
    const reusable = this.started && !worker.stopped && !retire &&
      worker.completedTasks < MAX_TASKS_PER_CHILD && worker.wasmBytes <= MAX_RETAINED_WASM_BYTES;
    if (reusable) this.idle.push(worker);
    else worker.terminate();
  }
}

async function runInline(task: string, payload: unknown, options: SubmitOptions): Promise<unknown> {
  const isCurrent = () => options.signal?.aborted !== true;
  const { reserve } = new TaskMemory();
  const createContext = (): TaskContext => ({
    threads: 1,
    checkCancelled: checkTaskCancelled,
    reserve,
    map: (async (name: string, payloads: readonly unknown[]) => {
      const results: unknown[] = [];
      for (const item of payloads) results.push(await (await loadTask(name))(item, createContext()));
      return results;
    }) as TaskContext["map"],
  });
  const fn = await loadTask(task);
  // Copy the data like a Worker does, so tests notice values that cannot be copied.
  const input = structuredClone(payload, { transfer: options.transfer ?? [] });
  return structuredClone(await taskCancellationScope(isCurrent, async () => fn(input, createContext())));
}
