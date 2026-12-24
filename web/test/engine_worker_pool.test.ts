// SPDX-License-Identifier: AGPL-3.0-only
// The memory accounting of the Worker pool, with simulated Workers. The rules are in
// tests/e2e/task_memory.spec.ts, which uses real Workers. However a task ends, its counter is dropped. The case
// of a failed thread was added before its first run; the others had already run on an older main.
import { describe, expect, it } from "vitest";
import { WorkerPoolManager } from "../src/api/worker_pool.ts";
import { TaskCancelled } from "../src/core/task_cancellation.ts";
import { BrokenProcessPool, type ComputeRequest } from "../src/engine/compute_client.ts";
import { setEngineId } from "../src/engine/storage.ts";
import { TaskMemory } from "../src/engine/task_memory.ts";

setEngineId("worker-pool-test");

type RunRequest = Extract<ComputeRequest, { type: "run" }>;

class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { preventDefault(): void }) => void) | null = null;
  isTerminated = false;
  memory!: TaskMemory;

  constructor(private readonly started: FakeWorker[]) {}

  postMessage(message: ComputeRequest): void {
    if (message.type !== "run") return;
    this.memory = new TaskMemory((message as RunRequest).memory);
    this.started.push(this);
  }

  finish(): void {
    this.onmessage!({ data: { type: "result", value: "done", wasmBytes: 0 } });
  }

  fail(): void {
    const error = { registered: "ValueError", name: "ValueError", message: "bad", fields: {} };
    this.onmessage!({ data: { type: "error", error, wasmBytes: 0 } });
  }

  crash(): void {
    this.onerror!({ preventDefault: () => undefined });
  }

  /** A WASM module could not reserve its memory, as svg-core reports it. */
  reservation(): void {
    const cause = { registered: "WasmMemoryReservationError", name: "WasmMemoryReservationError", message: "Out of memory", fields: {} };
    const error = { registered: "MemoryError", name: "MemoryError", message: "Out of memory", fields: {}, cause };
    this.onmessage!({ data: { type: "error", error, wasmBytes: 0 } });
  }

  /** A thread of a WASM module failed. */
  thread(): void {
    this.onmessage!({ data: { type: "crashed" } });
  }

  terminate(): void {
    this.isTerminated = true;
  }
}

function createPool(memoryBytes?: number) {
  const started: FakeWorker[] = [];
  const pool = new WorkerPoolManager({
    maxWorkers: 4, memoryBytes, createWorker: () => new FakeWorker(started) as unknown as Worker,
  });
  pool.start();
  const submit = (needed?: number, signal?: AbortSignal) =>
    pool.submit("e2e.add", { a: new Float32Array(1), b: 1 }, { memoryBytes: needed, signal });
  return { started, submit, pool };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("task memory", () => {
  it("is unknown until a share is set, and 0 is a known share", () => {
    const memory = new TaskMemory();
    expect(memory.availableBytes).toBeUndefined();
    memory.setShare(0);
    expect(memory.availableBytes).toBe(0);
    memory.setShare(-5);
    expect(memory.availableBytes).toBe(0);
    memory.setShare(100);
    memory.reserve(30);
    expect([memory.registeredBytes, memory.availableBytes]).toEqual([30, 70]);
    memory.reserve(100);
    expect(memory.availableBytes).toBe(0);
    memory.reserve(-130);
    memory.setShare(null);
    expect([memory.registeredBytes, memory.availableBytes]).toEqual([0, undefined]);
    memory.setShare(2 ** 52);
    expect(memory.availableBytes).toBe(2 ** 52);
  });

  it("adds the registrations of helper Workers to their task", () => {
    const memory = new TaskMemory();
    memory.setShare(100);
    const helper = new TaskMemory(memory.buffer);
    memory.reserve(20);
    helper.reserve(30);
    expect([memory.availableBytes, helper.availableBytes]).toEqual([50, 50]);
    // The task releases what its helper returned.
    memory.reserve(-30);
    expect(helper.registeredBytes).toBe(20);
  });
});

describe("Worker pool", () => {
  it("does not guess the memory of browsers that do not report it", async () => {
    const { started, submit } = createPool();
    const result = submit();
    expect((navigator as { deviceMemory?: number }).deviceMemory).toBeUndefined();
    expect(started[0].memory.availableBytes).toBeUndefined();
    started[0].memory.reserve(2 ** 40); // never refused
    started[0].finish();
    await expect(result).resolves.toBe("done");
  });

  it("shares the estimate and follows tasks that start and end", async () => {
    const { started, submit } = createPool(1000);
    const first = submit(300);
    // The minimum of a task is not subtracted twice: only its registered arrays are.
    expect(started[0].memory.availableBytes).toBe(1000);
    started[0].memory.reserve(250);
    expect(started[0].memory.availableBytes).toBe(750);
    const second = submit(200);
    expect(started.map(({ memory }) => memory.availableBytes)).toEqual([550, 700]);
    // More than the minimum counts as soon as another task starts or ends.
    started[0].memory.reserve(250);
    const third = submit(100);
    expect(started.map(({ memory }) => memory.availableBytes)).toEqual([200, 400, 300]);
    started[1].finish();
    await second;
    await settled();
    expect(started[0].memory.availableBytes).toBe(400);
    expect(started[2].memory.availableBytes).toBe(500);
    started[0].finish();
    started[2].finish();
    await Promise.all([first, third]);
  });

  it("runs a task that is larger than the estimate, and only makes the next one wait", async () => {
    const { started, submit } = createPool(100);
    const first = submit(500);
    const second = submit(1);
    expect(started.length).toBe(1);
    expect(started[0].memory.availableBytes).toBe(100);
    started[0].finish();
    await first;
    await settled();
    expect(started.length).toBe(2);
    expect(started[1].memory.availableBytes).toBe(100);
    started[1].finish();
    await second;
  });

  it("counts registered arrays instead of the smaller minimum when it starts tasks", async () => {
    const { started, submit } = createPool(100);
    const first = submit(10);
    started[0].memory.reserve(95);
    const second = submit(10);
    expect(started.length).toBe(1);
    started[0].finish();
    await first;
    await settled();
    expect(started.length).toBe(2);
    started[1].finish();
    await second;
  });

  it("forgets everything when a task succeeds, fails or its Worker stops, even after a late release", async () => {
    for (const end of ["finish", "fail", "crash", "thread"] as const) {
      const isStopped = end === "crash" || end === "thread";
      const { started, submit } = createPool(1000);
      const first = submit(100);
      const outcome = first.then(() => "done", (error: unknown) => error);
      started[0].memory.reserve(600);
      const second = submit(100);
      expect(started[1].memory.availableBytes).toBe(400);
      started[0][end]();
      const result = await outcome;
      if (end === "finish") expect(result).toBe("done");
      if (end === "fail") expect((result as Error).message).toBe("bad");
      if (isStopped) expect(result).toBeInstanceOf(BrokenProcessPool);
      expect(started[0].isTerminated).toBe(isStopped);
      await settled();
      expect(started[1].memory.availableBytes).toBe(1000);
      // Its old counter is not used any more, also when the same Worker runs the next task.
      const oldMemory = new TaskMemory(started[0].memory.buffer);
      const third = submit(100);
      oldMemory.reserve(-600);
      oldMemory.reserve(5000);
      expect(started[1].memory.availableBytes).toBe(isStopped ? 1000 : 900);
      if (isStopped) {
        // After a crash with two tasks, the pool only runs one at a time.
        expect(started.length).toBe(2);
        started[1].finish();
        await second;
        await settled();
      }
      expect(started.length).toBe(3);
      expect(started[2].memory.registeredBytes).toBe(0);
      expect(started[2].memory.availableBytes).toBe(isStopped ? 1000 : 900);
      if (!isStopped) started[1].finish();
      started[2].finish();
      await Promise.all([second, third]);
    }
  });

  it("counts a cancelled task until its Worker stops, and then drops it", async () => {
    const { started, submit, pool } = createPool(1000);
    const controller = new AbortController();
    const first = submit(100, controller.signal);
    started[0].memory.reserve(700);
    const second = submit(100);
    const rejected = expect(first).rejects.toBeInstanceOf(TaskCancelled);
    controller.abort();
    // A release at the same time as the cancellation is still for this task.
    started[0].memory.reserve(-200);
    await rejected;
    expect(pool.outstandingTasks).toBe(2);
    const third = submit(100);
    expect(started[2].memory.availableBytes).toBe(400);
    // This Worker never reaches a checkpoint, so the pool ends it after a second.
    await expect.poll(() => started[0].isTerminated, { timeout: 3000 }).toBe(true);
    await settled();
    expect(pool.outstandingTasks).toBe(2);
    started[0].memory.reserve(-500);
    expect(started.slice(1).map(({ memory }) => memory.availableBytes)).toEqual([900, 900]);
    started[1].finish();
    started[2].finish();
    await Promise.all([second, third]);
  });

  it("runs a task once more on a new Worker if a WASM module could not reserve its memory", async () => {
    const { started, submit } = createPool();
    const first = submit();
    const second = submit();
    started[1].finish();
    await expect(second).resolves.toBe("done");
    // started[1] is idle and holds memory. It is stopped, and the task runs again in a new Worker.
    started[0].reservation();
    await settled();
    expect([started[0].isTerminated, started[1].isTerminated, started.length]).toEqual([true, true, 3]);
    started[2].finish();
    await expect(first).resolves.toBe("done");

    // Only once.
    const third = submit();
    started[3].reservation();
    await settled();
    started[4].reservation();
    await expect(third).rejects.toMatchObject({ name: "MemoryError" });
  });

  it("drops what the first run registered when a task runs again", async () => {
    const { started, submit } = createPool(1000);
    const first = submit();
    const other = submit();
    const { memory } = started[0];
    memory.reserve(600);
    started[0].reservation();
    await settled();
    expect([started[2].memory.registeredBytes, started[2].memory.availableBytes]).toEqual([0, 1000]);
    // A late change by the stopped Worker does not reach the new run.
    memory.reserve(-600);
    expect(started[2].memory.registeredBytes).toBe(0);
    started[1].finish();
    started[2].finish();
    await expect(Promise.all([first, other])).resolves.toEqual(["done", "done"]);
  });

  it("does not run a task again after a shutdown or a cancellation", async () => {
    const { started, submit, pool } = createPool();
    const controller = new AbortController();
    const cancelled = submit(undefined, controller.signal);
    started[0].reservation();
    controller.abort();
    await expect(cancelled).rejects.toBeInstanceOf(TaskCancelled);
    await settled();
    expect([started.length, pool.outstandingTasks]).toEqual([1, 0]);

    const stopped = submit();
    const failed = expect(stopped).rejects.toMatchObject({ name: "MemoryError" });
    pool.shutdown();
    started[1].reservation();
    await settled();
    expect([started.length, pool.outstandingTasks, started[1].isTerminated]).toEqual([2, 0, true]);
    await failed;
  });
});
