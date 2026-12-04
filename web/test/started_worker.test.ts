// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StartedWorker } from "../src/engine/started_worker";

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  received: unknown[] = [];
  terminated = false;
  postMessage(message: unknown): void {
    this.received.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  answer(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe("StartedWorker", () => {
  let created: FakeWorker[];
  const start = (restarts: number[] = []) =>
    new StartedWorker(() => {
      const worker = new FakeWorker();
      created.push(worker);
      return worker as unknown as Worker;
    }, (count) => restarts.push(count));

  beforeEach(() => {
    vi.useFakeTimers();
    created = [];
  });
  afterEach(() => vi.useRealTimers());

  it("creates a Worker again if it does not answer, and sends the kept messages", () => {
    const restarts: number[] = [];
    const worker = start(restarts);
    const answers: unknown[] = [];
    worker.onmessage = ({ data }) => answers.push(data);
    worker.postMessage("load");
    const buffer = new ArrayBuffer(4);
    worker.postMessage("run", [buffer]);
    worker.postMessage("after");
    expect(created[0].received).toEqual(["load"]);

    vi.advanceTimersByTime(5000);
    expect(restarts).toEqual([1]);
    expect(created[0].terminated).toBe(true);
    expect(created[1].received).toEqual(["load"]);

    created[0].answer("late");
    created[1].answer("loaded");
    expect(answers).toEqual(["loaded"]);
    expect(created[1].received).toEqual(["load", "run", "after"]);
    worker.postMessage("later");
    expect(created[1].received.at(-1)).toBe("later");
    vi.advanceTimersByTime(60_000);
    expect(created).toHaveLength(2);
  });

  it("stops creating Workers after three new ones", () => {
    start();
    vi.advanceTimersByTime(60_000);
    expect(created).toHaveLength(4);
  });

  it("forwards errors of the current Worker only", () => {
    const worker = start();
    const errors: unknown[] = [];
    worker.onerror = (event) => errors.push(event);
    vi.advanceTimersByTime(5000);
    created[0].onerror?.({} as ErrorEvent);
    created[1].onerror?.({} as ErrorEvent);
    expect(errors).toHaveLength(1);
    worker.terminate();
    expect(created[1].terminated).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(created).toHaveLength(2);
  });
});
