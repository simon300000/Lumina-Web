// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

import { MemoryError, registerError } from '../engine/errors.ts';

/**
 * Keeps track of memory for a caller with a budget. Called with the size in bytes before each large array
 * is created, and with the negative size after it is released. Sizes are safe integers and never 0. It may
 * throw to refuse an array (nothing is reserved then), but must not throw for a negative size. Arrays that
 * are returned stay reserved until the caller releases them.
 */
export type ReserveMemory = (bytes: number) => void;

type ArrayType<T> = { new (length: number): T; readonly BYTES_PER_ELEMENT: number };

/**
 * The reserved arrays that one owner still has to release. Every array must own its whole ArrayBuffer:
 * never register a view. To move an array to another owner: `a.keep(x); b.adopt(x)`.
 */
export class ReservedArrays {
  readonly #reserve: ReserveMemory | undefined;
  /** In the order in which they were added. */
  readonly #arrays = new Set<ArrayBufferView>();

  constructor(reserve: ReserveMemory | undefined) {
    this.#reserve = reserve;
  }

  /** Reserves, creates and registers an array. `error` makes the error for an array that cannot be allocated. */
  create<T extends ArrayBufferView>(type: ArrayType<T>, length: number, error: () => Error = () => new MemoryError()): T {
    const bytes = length * type.BYTES_PER_ELEMENT;
    if (!Number.isSafeInteger(bytes)) throw error();
    if (bytes) this.#reserve?.(bytes);
    let array: T;
    try {
      array = new type(length);
    } catch (e) {
      this.#quietly(() => this.#released(bytes));
      // The length is a valid integer, so a RangeError can only mean that the engine cannot provide the array.
      throw e instanceof RangeError ? error() : e;
    }
    this.#arrays.add(array);
    return array;
  }

  /**
   * Releases a registered array and ignores others. The registry forgets it before it calls reserve(). The
   * caller must not use it again and should drop its own references.
   */
  release(array: ArrayBufferView): void {
    if (this.#arrays.delete(array)) this.#released(array.byteLength);
  }

  /** Forgets an array that stays reserved, usually because it is returned. Its new owner must release it. */
  keep(array: ArrayBufferView): void {
    this.#arrays.delete(array);
  }

  /** Registers an array that is already reserved and that no other registry holds. */
  adopt(array: ArrayBufferView): void {
    this.#arrays.add(array);
  }

  /** Releases everything after an error, newest first. That error must stay the one that is thrown. */
  releaseAll(): void {
    while (this.#arrays.size) {
      let newest!: ArrayBufferView;
      for (const array of this.#arrays) newest = array;
      this.#quietly(() => this.release(newest));
    }
  }

  #released(bytes: number): void {
    if (bytes) this.#reserve?.(-bytes);
  }

  /** reserve() must not throw when memory is released. The error that is being handled is more useful. */
  #quietly(release: () => void): void {
    try {
      release();
    } catch {
      // See above
    }
  }
}

/**
 * numpy._core._exceptions._ArrayMemoryError. NumPy gives the class the name of its base class, so in
 * Python its name is "MemoryError" too.
 */
export class ArrayMemoryError extends MemoryError {
  constructor(shape: readonly number[], dtype: 'int32' | 'int64') {
    const bytes = shape.reduce((a, b) => a * BigInt(b), dtype === 'int32' ? 4n : 8n);
    super(`Unable to allocate ${sizeToString(bytes)} for an array with shape (${shape.join(', ')}${shape.length === 1 ? ',' : ''}) and data type ${dtype}`);
  }
}
registerError('numpy._core._exceptions.MemoryError', ArrayMemoryError);

/** _ArrayMemoryError._size_to_string: three digits, rounded half to even. */
function sizeToString(bytes: bigint): string {
  const round = (a: bigint, b: bigint): bigint => {
    const q = a / b;
    const twice = 2n * (a - q * b);
    return twice > b || (twice === b && q % 2n === 1n) ? q + 1n : q;
  };
  let unit = Math.floor(Math.max(bytes.toString(2).length - 1, 1) / 10);
  // Python divides as float64
  const value = BigInt(Number(bytes));
  if (unit > 0 && round(value, 1n << BigInt(10 * unit)) === 1024n) unit++;
  if (unit === 0) return bytes + ' bytes';
  const divisor = 1n << BigInt(10 * unit);
  let decimals = 2;
  while (decimals > 0 && round(value * 10n ** BigInt(decimals), divisor) >= 1000n) decimals--;
  const digits = String(round(value * 10n ** BigInt(decimals), divisor));
  const point = digits.length - decimals;
  return `${digits.slice(0, point)}.${digits.slice(point)} ${['bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'][unit]}`;
}
