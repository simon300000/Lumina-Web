// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

// Temporary: the same interface as lib/reserve.ts. Delete this file and import that one once it is in main.

import { MemoryError } from "../engine/errors.ts";

/**
 * Called with the size of a large array in bytes before it is created, and with the negative size after
 * it is released. It may throw to refuse an array, but must never throw for a negative size.
 */
export type ReserveMemory = (bytes: number) => void;

interface ArrayType<T> {
  new (length: number): T;
  readonly BYTES_PER_ELEMENT: number;
}

/** The arrays that one function has reserved. They must own their whole buffer. */
export class ReservedArrays {
  readonly #reserve: ReserveMemory | undefined;
  readonly #arrays = new Set<ArrayBufferView>();

  constructor(reserve?: ReserveMemory) {
    this.#reserve = reserve;
  }

  create<T extends ArrayBufferView>(
    type: ArrayType<T>, length: number, error: () => Error = () => new MemoryError(),
  ): T {
    const bytes = length * type.BYTES_PER_ELEMENT;
    if (!Number.isSafeInteger(bytes)) throw error();
    if (bytes > 0) this.#reserve?.(bytes);
    try {
      const array = new type(length);
      this.#arrays.add(array);
      return array;
    } catch (cause) {
      try {
        if (bytes > 0) this.#reserve?.(-bytes);
      } catch {
        // Keep the original error.
      }
      throw cause instanceof RangeError ? error() : cause;
    }
  }

  /** Release an array. Arrays that are not reserved here are ignored. */
  release(array: ArrayBufferView): void {
    if (this.#arrays.delete(array) && array.byteLength > 0) this.#reserve?.(-array.byteLength);
  }

  /** Hand a reserved array to the caller, who releases it. */
  keep(array: ArrayBufferView): void {
    this.#arrays.delete(array);
  }

  /** Take over an array that is already reserved and that nobody else will release. */
  adopt(array: ArrayBufferView): void {
    this.#arrays.add(array);
  }

  /** Release everything, newest first, without replacing the error that is being handled. */
  releaseAll(): void {
    for (const array of [...this.#arrays].reverse()) {
      try {
        this.release(array);
      } catch {
        // reserve() must not throw here.
      }
    }
  }
}
