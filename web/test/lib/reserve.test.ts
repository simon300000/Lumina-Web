// SPDX-License-Identifier: AGPL-3.0-only
// ReservedArrays of web/src/lib/reserve.ts, the shared bookkeeping for arrays with a memory budget.
//
// Rules agreed with the raster mesh module. They were added after an earlier ReservedArrays, which
// released arrays by their position, had been implemented and tested with label() and findObjects()
// (f6aeb78e, c03e6a0b). This file was written before the new interface existed. The rules and tests of
// label_wide.test.ts still apply without changes: label() and findObjects() make the same calls with the
// same sizes in the same order, and return the same results and errors. The only difference concerns
// "after the last reference to the array is gone": release(array) needs the array, so the caller's
// argument still refers to it during the callback. ReservedArrays itself does not any more, and the
// caller must not use the array again and drops its own references as soon as it can.
// - create(type, length, error?): as before. error defaults to () => new MemoryError(). If reserve()
//   throws, nothing is registered. If the array cannot be created, its size is released first, an error
//   from that callback is ignored, and then the error is thrown. Nothing stays registered.
// - release(array): takes the array out of the registry first and then calls reserve(-array.byteLength).
//   Arrays that are unknown, already released or kept are ignored. An error from reserve() is passed on,
//   and the array stays released. There is no callback for arrays of 0 bytes.
// - keep(array): takes the array out of the registry without calling reserve(). It stays reserved, and
//   whoever gets it must release it. Unknown arrays are ignored.
// - adopt(array): puts an array that is already reserved into the registry, as the newest one, without
//   calling reserve(). An array that is already there stays where it is. No other registry may hold it.
// - releaseAll(): releases everything once, newest first, and ignores errors from reserve().
// - To move an array: a.keep(x); b.adopt(x). Only arrays that own their whole ArrayBuffer may be
//   registered, never views.
// Whether the registry still holds an array is tested by releasing it again inside the callback. No test
// depends on garbage collection.
//
// Added after the review of 04b0ba7b, which had been implemented and tested with the rules above. No code
// for this had been written yet. Transferring a buffer to a Worker detaches the array, and its byteLength
// becomes 0, so the size must not be read when the array is released.
// - create() and adopt() save the size in bytes. release() and releaseAll() use the saved size, also if
//   the array has been detached since. Adopting an array again changes neither its place nor its size.
// - adopt() must be called before the buffer is transferred, or by the receiver for the new array it
//   gets. What is reserved across Workers is up to the engine; there is no protocol for it here.
// These rules replace "-array.byteLength" in the rule for release() above; nothing else changes.
import { describe, expect, it } from 'vitest';
import { MemoryError } from '../../src/engine/errors.ts';
import { ReservedArrays, type ReserveMemory } from '../../src/lib/reserve.ts';

/** Records the calls. `fail` may throw for a size. */
function budget(fail?: (bytes: number) => void) {
  const calls: number[] = [];
  const reserve: ReserveMemory = (bytes) => {
    expect(Number.isSafeInteger(bytes) && bytes !== 0).toBe(true);
    if (bytes > 0) fail?.(bytes);
    calls.push(bytes);
    if (bytes < 0) fail?.(bytes);
  };
  return { calls, reserve, total: () => calls.reduce((a, b) => a + b, 0) };
}

function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (e) {
    return e;
  }
  throw new Error('nothing was thrown');
}

/** An array type whose constructor throws. */
const failing = (error: Error) =>
  Object.assign(function () { throw error; }, { BYTES_PER_ELEMENT: 4 }) as unknown as Int32ArrayConstructor;

describe('ReservedArrays', () => {
  it('reserves, releases and does not release twice', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Int32Array, 3);
    const y = arrays.create(Float64Array, 2);
    expect([x, y]).toEqual([new Int32Array(3), new Float64Array(2)]);
    arrays.release(x);
    arrays.release(x);
    arrays.release(new Int32Array(3)); // unknown
    expect(b.calls).toEqual([12, 16, -12]);
    arrays.releaseAll();
    arrays.releaseAll();
    arrays.release(y);
    expect(b.calls).toEqual([12, 16, -12, -16]);
    expect(b.total()).toBe(0);
  });

  it('releases everything, newest first, also after arrays in between are gone', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const all = [1, 2, 3, 4].map((n) => arrays.create(Uint8Array, n));
    arrays.release(all[2]);
    arrays.keep(all[0]);
    b.calls.length = 0;
    arrays.releaseAll();
    expect(b.calls).toEqual([-4, -2]);
  });

  it('keeps arrays reserved without a callback', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Int32Array, 3);
    const y = arrays.create(Int32Array, 5);
    arrays.keep(x);
    arrays.keep(x);
    arrays.keep(new Int32Array(1)); // unknown
    arrays.release(x);
    arrays.releaseAll();
    expect(b.calls).toEqual([12, 20, -20]);
    expect(b.total()).toBe(x.byteLength);
    arrays.release(y);
    expect(b.total()).toBe(x.byteLength);
  });

  it('adopts reserved arrays once, without a callback', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    b.reserve(12);
    const x = new Int32Array(3);
    arrays.adopt(x);
    arrays.adopt(x);
    expect(b.calls).toEqual([12]);
    arrays.release(x);
    arrays.release(x);
    expect(b.calls).toEqual([12, -12]);
    expect(b.total()).toBe(0);
  });

  it('adopted arrays are the newest; adopting again does not change the order', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Uint8Array, 1);
    b.reserve(2);
    const y = new Uint8Array(2);
    arrays.adopt(y);
    arrays.create(Uint8Array, 3);
    arrays.adopt(x);
    arrays.adopt(y);
    b.calls.length = 0;
    arrays.releaseAll();
    expect(b.calls).toEqual([-3, -2, -1]);
  });

  it('moves arrays between registries with keep() and adopt()', () => {
    const b = budget();
    const a = new ReservedArrays(b.reserve);
    const other = new ReservedArrays(b.reserve);
    const x = a.create(Int32Array, 3);
    a.keep(x);
    other.adopt(x);
    a.releaseAll();
    expect(b.calls).toEqual([12]);
    other.releaseAll();
    expect(b.calls).toEqual([12, -12]);
    expect(b.total()).toBe(0);
  });

  it('does not report arrays of 0 bytes', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Int32Array, 0);
    const y = arrays.create(Int32Array, 0);
    arrays.adopt(new Int32Array(0));
    arrays.release(x);
    arrays.keep(y);
    arrays.releaseAll();
    expect(x.length).toBe(0);
    expect(b.calls).toEqual([]);
  });

  it('works without a callback', () => {
    const arrays = new ReservedArrays(undefined);
    const x = arrays.create(Int32Array, 2);
    arrays.keep(x);
    arrays.adopt(x);
    arrays.release(x);
    arrays.releaseAll();
    expect(x).toEqual(new Int32Array(2));
  });

  it('passes on an error from reserving and registers nothing', () => {
    const stop = new TypeError('stop');
    const b = budget((bytes) => { if (bytes === 20) throw stop; });
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Int32Array, 3);
    let created = 0;
    const counting = Object.assign(function (n: number) { created++; return new Int32Array(n); },
      { BYTES_PER_ELEMENT: 4 }) as unknown as Int32ArrayConstructor;
    expect(thrown(() => arrays.create(counting, 5))).toBe(stop);
    expect([created, b.calls]).toEqual([0, [12]]);
    arrays.releaseAll();
    expect(b.calls).toEqual([12, -12]);
    expect(x.length).toBe(3);
  });

  it.each([
    ['a RangeError becomes MemoryError', new RangeError('Array buffer allocation failed'), undefined],
    ['a RangeError becomes the given error', new RangeError('Array buffer allocation failed'), new MemoryError('given')],
    ['other errors stay the same', new TypeError('bug'), new MemoryError('given')],
  ])('releases an array that cannot be created: %s', (_name, error, given) => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Int32Array, 2);
    const caught = thrown(() => arrays.create(failing(error), 4, given && (() => given)));
    if (!(error instanceof RangeError)) expect(caught).toBe(error);
    else if (given) expect(caught).toBe(given);
    else expect([(caught as Error).constructor, (caught as Error).message]).toEqual([MemoryError, '']);
    expect(b.calls).toEqual([8, 16, -16]); // already released when create() throws
    arrays.releaseAll();
    expect(b.calls).toEqual([8, 16, -16, -8]);
    expect(x.length).toBe(2);
  });

  it('keeps the allocation error when releasing fails as well', () => {
    const b = budget((bytes) => { if (bytes < 0) throw new Error('release failed'); });
    const arrays = new ReservedArrays(b.reserve);
    const given = new MemoryError('given');
    expect(thrown(() => arrays.create(failing(new RangeError('x')), 4, () => given))).toBe(given);
    expect(b.calls).toEqual([16, -16]);
    arrays.releaseAll();
    expect(b.calls).toEqual([16, -16]);
  });

  it('fails without a callback when the size is not exact', () => {
    const b = budget();
    const arrays = new ReservedArrays(b.reserve);
    const caught = thrown(() => arrays.create(Float64Array, 2 ** 51)) as Error;
    expect([caught.constructor, caught.message]).toEqual([MemoryError, '']);
    arrays.releaseAll();
    expect(b.calls).toEqual([]);
  });

  it('passes on an error from release(), and the array stays released', () => {
    const stop = new Error('release failed');
    let fail = true;
    const b = budget((bytes) => { if (bytes < 0 && fail) throw stop; });
    const arrays = new ReservedArrays(b.reserve);
    const x = arrays.create(Int32Array, 3);
    expect(thrown(() => arrays.release(x))).toBe(stop);
    fail = false;
    arrays.release(x);
    arrays.releaseAll();
    expect(b.calls).toEqual([12, -12]);
  });

  it('releaseAll() releases the rest if a callback throws', () => {
    const b = budget((bytes) => { if (bytes === -8) throw new Error('release failed'); });
    const arrays = new ReservedArrays(b.reserve);
    for (const n of [1, 2, 3]) arrays.create(Int32Array, n);
    arrays.releaseAll();
    arrays.releaseAll();
    expect(b.calls).toEqual([4, 8, 12, -12, -8, -4]);
    expect(b.total()).toBe(0);
  });

  describe('after the buffer has been transferred', () => {
    /** Detaches the array, as postMessage() with a transfer list does. */
    const detach = (array: Int32Array<ArrayBuffer>) => {
      structuredClone(array, { transfer: [array.buffer] });
      expect(array.byteLength).toBe(0);
    };

    it('create(), then release()', () => {
      const b = budget();
      const arrays = new ReservedArrays(b.reserve);
      const x = arrays.create(Int32Array, 3) as Int32Array<ArrayBuffer>;
      detach(x);
      arrays.release(x);
      arrays.release(x);
      expect(b.calls).toEqual([12, -12]);
    });

    it('create(), then releaseAll()', () => {
      const b = budget();
      const arrays = new ReservedArrays(b.reserve);
      const x = arrays.create(Int32Array, 3) as Int32Array<ArrayBuffer>;
      arrays.create(Int32Array, 5);
      detach(x);
      arrays.releaseAll();
      expect(b.calls).toEqual([12, 20, -20, -12]);
    });

    it('adopt(), then release(), also if it is adopted again when detached', () => {
      const b = budget();
      const arrays = new ReservedArrays(b.reserve);
      b.reserve(12);
      const x = new Int32Array(3);
      arrays.adopt(x);
      detach(x);
      arrays.adopt(x);
      arrays.release(x);
      arrays.releaseAll();
      expect(b.calls).toEqual([12, -12]);
    });
  });

  it('no longer holds an array when reserve() is called for its release', () => {
    for (const all of [false, true]) {
      const calls: number[] = [];
      const held: Int32Array[] = [];
      const arrays: ReservedArrays = new ReservedArrays((bytes) => {
        calls.push(bytes);
        // Releasing the same array again here would call reserve() again if it were still registered.
        if (bytes < 0) arrays.release(held.find((x) => x.byteLength === -bytes)!);
      });
      for (const n of [1, 2]) held.push(arrays.create(Int32Array, n));
      if (all) arrays.releaseAll();
      else for (const x of held) arrays.release(x);
      expect(calls).toEqual(all ? [4, 8, -8, -4] : [4, 8, -4, -8]);
    }
  });
});
