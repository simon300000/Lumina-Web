// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How much memory a task has registered, and an estimate of what it can use. The engine, the task and
 * its helper Workers share this counter. Every task has its own, and the pool forgets it when the task
 * ends. So a Worker that stopped leaves nothing behind, and a late release cannot change another task.
 *
 * This only guides scheduling and the number of Workers. It never proves that an allocation will work
 * or fail. The share of the other tasks is updated when a task starts or ends, not at each allocation.
 */
export class TaskMemory {
  /** Registered bytes, and the share of the total estimate plus 1 (0: unknown). */
  readonly #cells: BigInt64Array;

  constructor(readonly buffer: SharedArrayBuffer = new SharedArrayBuffer(16)) {
    this.#cells = new BigInt64Array(buffer);
  }

  get registeredBytes(): number {
    return Number(Atomics.load(this.#cells, 0));
  }

  /** Positive before an allocation, and the same negative value after its release. */
  readonly reserve = (bytes: number): void => {
    Atomics.add(this.#cells, 0, BigInt(bytes));
  };

  /** Set what the other running tasks leave of the total estimate. */
  setShare(bytes: number | null): void {
    Atomics.store(this.#cells, 1, bytes === null ? 0n : BigInt(Math.max(0, Math.floor(bytes))) + 1n);
  }

  /** The share without what this task has registered, or undefined if it is unknown. */
  get availableBytes(): number | undefined {
    const share = Atomics.load(this.#cells, 1);
    return share === 0n ? undefined : Math.max(0, Number(share) - 1 - this.registeredBytes);
  }
}
