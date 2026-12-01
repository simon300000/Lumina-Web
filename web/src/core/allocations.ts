// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

import { MemoryError } from "../engine/errors.ts";
import type { TypedArray } from "../lib/types.ts";

/**
 * Keeps a caller informed about large arrays. Positive bytes are registered before an allocation and may
 * throw to stop it. The same amount is passed as a negative number once, after the last reference is gone.
 * That call must never throw, or it could replace the error that is being handled. The browser frees the
 * memory later, when it wants to, and a registered allocation can still fail.
 */
export type ReserveMemory = (bytes: number) => void;

/** Counts registered bytes. Without a limit it only measures; a limit must be known to be correct. */
export class MemoryTracker {
  used = 0;
  peak = 0;

  constructor(private readonly limit: number | null = null) {}

  readonly reserve: ReserveMemory = (bytes) => {
    if (bytes > 0 && this.limit !== null && this.used + bytes > this.limit) throw new MemoryError();
    this.used += bytes;
    this.peak = Math.max(this.peak, this.used);
  };
}

/** The registered arrays of one calculation. Call `releaseAll` in a `finally`. */
export class Allocations {
  private readonly sizes = new Map<ArrayBufferView, number>();

  constructor(private readonly reserve?: ReserveMemory) {}

  create<T extends TypedArray>(type: { new (length: number): T; BYTES_PER_ELEMENT: number }, length: number): T {
    const bytes = length * type.BYTES_PER_ELEMENT;
    if (!Number.isSafeInteger(bytes)) throw new MemoryError();
    if (bytes > 0) this.reserve?.(bytes);
    let array: T;
    try {
      array = new type(length);
    } catch (error) {
      if (bytes > 0) this.reserve?.(-bytes);
      if (error instanceof RangeError) throw new MemoryError();
      throw error;
    }
    this.sizes.set(array, bytes);
    return array;
  }

  /** Take over an array that the caller of this calculation, or a library, allocated without registering it. */
  track<T extends TypedArray>(array: T): T {
    if (array.byteLength > 0) this.reserve?.(array.byteLength);
    this.sizes.set(array, array.byteLength);
    return array;
  }

  /** Copy an array into a larger one. Both exist during the copy. */
  grow<T extends TypedArray>(array: T, length: number): T {
    const larger = this.create(array.constructor as { new (length: number): T; BYTES_PER_ELEMENT: number }, length);
    (larger as Uint8Array).set(array as Uint8Array);
    this.release(array);
    return larger;
  }

  release(...arrays: ArrayBufferView[]): void {
    for (const array of arrays) {
      const bytes = this.sizes.get(array);
      this.sizes.delete(array);
      if (bytes) this.reserve?.(-bytes);
    }
  }

  /** Make another set of allocations responsible for a registered array. */
  move(array: ArrayBufferView, target: Allocations): void {
    const bytes = this.sizes.get(array);
    if (bytes === undefined) return;
    this.sizes.delete(array);
    target.sizes.set(array, bytes);
  }

  /** Hand registered arrays to the caller, who releases them. */
  keep(...arrays: ArrayBufferView[]): void {
    for (const array of arrays) this.sizes.delete(array);
  }

  releaseAll(): void {
    this.release(...this.sizes.keys());
  }
}
