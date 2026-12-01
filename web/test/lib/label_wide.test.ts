// SPDX-License-Identifier: AGPL-3.0-only
// The size limits of web/src/lib/label.ts. References: tools/oracle/gen_numerics_label64.py.
//
// Rules, written before label.ts was changed. Everything is level E and nothing may be loosened.
// label() and find_objects() already matched SciPy for the small inputs of label.test.ts.
//
// Type. `dtype` is the type SciPy 1.18.1 chooses: int32 below 2**31 - 2 elements, int64 from there on.
//   The reference is SciPy's own decision, recorded without creating the array. `dtype` does not depend
//   on the type of the JavaScript array, and callers must not use that type to find out `dtype`.
// Values. labels and merge are Int32Array while every working label fits, otherwise Float64Array, which
//   is exact up to 2**53. Working labels start at elements without a selected neighbor before them. No
//   two of those are neighbors, so there are at most ceil(n / 2), and Int32Array is enough exactly when
//   n <= 2**32 - 2. Final labels never exceed working labels. The bounds of find_objects() are
//   Int32Array while every stop coordinate fits, that is while no side is longer than 2**31 - 1.
//   Counts, indices and lengths are Numbers below 2**53; nothing uses 32-bit operators.
// Same code. These tests replace only the module of array types and limits (Int8Array and 127 for
//   Int32Array and 2**31 - 1), so using a narrow array for too long really overflows. The values, order
//   and bounds must be identical to SciPy and to the normal run. The replacement is not part of the API.
// Memory. reserve(bytes) is called before each new labels, merge and bounds array with the full size of
//   that array; a larger merge array counts in full while the old one still exists. If it throws, the
//   error is passed on unchanged, nothing more is allocated and the input is unchanged. A size above
//   2**53 - 1 bytes cannot exist, so it fails like an allocation, before reserve() is called.
// Failed allocations. Only `new` for these arrays turns a RangeError into a memory error; any other error
//   is passed on.
//   - labels: the error of SciPy's label(), recorded from a real failure. Its Python class is
//     numpy._core._exceptions.MemoryError, a subclass of MemoryError whose name is also "MemoryError".
//     The message has the shape, type and size of SciPy's array, even if the port uses another type.
//   - merge and bounds: MemoryError without a message, like SciPy. SciPy does not check for failure when
//     it enlarges merge, and can crash; the port throws MemoryError instead (a deliberate difference).
//   These errors are still MemoryError, with the same name and message, after a Worker round trip.
// Not tested: SciPy and the port have never labeled an array near these limits, and no test creates one.
//   The real allocation limits of browsers are not known.
//
// Added later: releasing memory. The rules above had been implemented and run by then (dd22f908), with a
// reserve() that only received the sizes of new arrays. No code for releasing existed. Where the two
// differ, these rules replace the "Memory" rule above; nothing else changes.
// - reserve(bytes) gets a positive size before each allocation and the same size as a negative number
//   when that array is released. bytes is a safe integer and never 0: arrays of 0 bytes are not reported.
// - A size is reserved only once reserve() has returned. If it throws, that array is neither reserved nor
//   created, and the error is passed on unchanged after everything reserved before has been released.
// - label() and find_objects() release every temporary array, and after any error also the arrays that
//   will not be returned. Returned arrays stay reserved; the caller releases them. Each reservation is
//   released exactly once, after the last reference to the array is gone.
// - Enlarging merge: reserve and create the new array, copy, then release the old one. The last merge
//   array is released before label() returns.
// - If creating a reserved array fails, its size is released first and then the error is thrown. Only
//   a RangeError from `new` becomes a memory error.
// - reserve() must not throw when it releases. If it does anyway while another error is being handled, that
//   other error is still the one that is thrown, and the remaining arrays are still released.
// - After success the total of all calls is the size of the returned array; after any error it is 0.
//   Without reserve() nothing changes.
// - Not tested here: real budgets, cancelling, and keeping the session (rastermesh and the engine).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deserializeError, isMemoryError, MemoryError, serializeError } from '../../src/engine/errors.ts';
import { ArrayMemoryError, findObjects, label, labelDtype, type Shape3 } from '../../src/lib/label.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

const real = { NarrowArray: Int32Array as unknown, NARROW_MAX: 2 ** 31 - 1, WideArray: Float64Array as unknown };
const limits = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../../src/lib/label_limits.ts', () => ({
  get NarrowArray() { return limits.NarrowArray; },
  get NARROW_MAX() { return limits.NARROW_MAX; },
  get WideArray() { return limits.WideArray; },
}));
beforeEach(() => { Object.assign(limits, real); });
const useInt8 = () => Object.assign(limits, { NarrowArray: Int8Array, NARROW_MAX: 127 });

type Dtype = 'int32' | 'int64';
interface Labeling {
  name: string;
  shape: Shape3;
  count: number;
  provisional: number;
}
const { types, messages, real_error, labelings, objects } = fixtureJson('label64/cases.json') as {
  types: { shape: Shape3; dtype: Dtype }[];
  messages: { shape: Shape3; dtype: Dtype; message: string }[];
  real_error: { shape: Shape3; module: string; name: string; bases: string[]; message: string };
  labelings: Labeling[];
  objects: { name: string; shape: Shape3 }[];
};
const inputs = fixtureNpz('label64/inputs.npz');
const expected = fixtureNpz('label64/expected.npz');
const sizeOf = (shape: Shape3) => shape[0] * shape[1] * shape[2];
/** A mask without elements; label() only reads its length before it allocates. */
const imaginary = (length: number): ArrayLike<number> => ({ length });

function thrown(call: () => unknown): Error {
  try {
    call();
  } catch (e) {
    return e as Error;
  }
  throw new Error('nothing was thrown');
}

/** An array type that fails or succeeds depending on the length, and records the lengths. */
function arrayType(base: typeof Int32Array | typeof Float64Array, fails: (length: number, call: number) => Error | undefined) {
  const lengths: number[] = [];
  const type = function (length: number) {
    lengths.push(length);
    const error = fails(length, lengths.length);
    if (error) throw error;
    return new base(length);
  };
  return { lengths, type: Object.assign(type, { BYTES_PER_ELEMENT: base.BYTES_PER_ELEMENT }) };
}
const noMemory = () => new RangeError('Array buffer allocation failed');

describe('type of the result', () => {
  it.each(types.map((c) => [c.shape.join('x'), c] as const))('%s', (_name, { shape, dtype }) => {
    expect(labelDtype(sizeOf(shape))).toBe(dtype);
  });

  it('is returned separately from the array type', () => {
    const mask = Uint8Array.of(1, 0, 1);
    const normal = label(mask, [1, 1, 3]);
    expect([normal.dtype, normal.labels]).toEqual(['int32', Int32Array.of(1, 0, 2)]);
    Object.assign(limits, { NarrowArray: Int8Array, NARROW_MAX: 1 });
    const wide = label(mask, [1, 1, 3]);
    expect([wide.dtype, wide.labels]).toEqual(['int32', Float64Array.of(1, 0, 2)]);
  });
});

describe.each(['normal', 'small limits'] as const)('label and find_objects, %s', (mode) => {
  it.each(labelings.map((c) => [c.name, c] as const))('%s', (name, c) => {
    if (mode === 'small limits') useInt8();
    const mask = inputs[name].data;
    const before = mask.slice();
    const { labels, count, dtype } = label(mask, c.shape);
    expect(mask).toEqual(before);
    expect([count, dtype]).toEqual([c.count, 'int32']);
    const narrow = mode === 'normal' ? Int32Array : Int8Array;
    expect(labels).toBeInstanceOf(mode === 'normal' || Math.ceil(sizeOf(c.shape) / 2) <= 127 ? narrow : Float64Array);
    expect(Array.from(labels)).toEqual(Array.from(expected[name + '.labels'].data));
    if (!sizeOf(c.shape)) return;
    const bounds = findObjects(labels, c.shape);
    expect(bounds).toBeInstanceOf(mode === 'normal' || Math.max(...c.shape) <= 127 ? narrow : Float64Array);
    expect(Array.from(bounds)).toEqual(Array.from(expected[name + '.bounds'].data));
  });

  it.each(objects.map((c) => [c.name, c] as const))('find_objects: %s', (name, { shape }) => {
    if (mode === 'small limits') useInt8();
    expect(Array.from(findObjects(inputs['objects.' + name].data, shape))).toEqual(
      Array.from(expected['objects.' + name].data),
    );
  });
});

it('has cases on both sides of every limit', () => {
  const sizes = labelings.map((c) => sizeOf(c.shape));
  for (const size of [253, 254, 255, 256]) expect(sizes).toContain(size);
  expect(labelings.some((c) => c.count < c.provisional && c.provisional > 127 && c.count <= 127)).toBe(true);
  expect(labelings.some((c) => c.provisional >= 8 * 1024)).toBe(true); // merge is enlarged several times
  expect(labelings.every((c) => c.provisional <= Math.ceil(sizeOf(c.shape) / 2))).toBe(true);
});

describe('reserve', () => {
  it('is called with the full size of each array', () => {
    const c = labelings.find((item) => item.name === 'random_2')!;
    const size = sizeOf(c.shape);
    const sizes: number[] = [];
    const { labels, count } = label(inputs.random_2.data, c.shape, (bytes) => sizes.push(bytes));
    const merges: number[] = [];
    for (let n = 1024; ; n *= 2) {
      merges.push(n * 4);
      if (n >= c.provisional + 1) break;
    }
    expect(sizes).toEqual([size * 4, ...merges]);
    sizes.length = 0;
    findObjects(labels, c.shape, (bytes) => sizes.push(bytes));
    expect(sizes).toEqual([count * 6 * 4]);
  });

  it('never asks for more merge elements than working labels can use', () => {
    const sizes: number[] = [];
    label(inputs.checkerboard_1_1_5000.data, [1, 1, 5000], (bytes) => sizes.push(bytes));
    expect(sizes).toEqual([5000 * 4, 1024 * 4, 2048 * 4, 2501 * 4]);
  });

  it.each([
    [2 ** 31 - 3, 4], [2 ** 31 - 2, 4], [2 ** 31 - 1, 4], [2 ** 32 - 2, 4], [2 ** 32 - 1, 8], [99990 * 99990, 8],
    [(2 ** 53 - 8) / 8, 8],
  ])('gets the size of the labels of %i elements', (size, bytes) => {
    const stop = new Error('stop');
    const sizes: number[] = [];
    expect(thrown(() => label(imaginary(size), [1, 1, size], (b) => { sizes.push(b); throw stop; }))).toBe(stop);
    expect(sizes).toEqual([size * bytes]);
  });

  it('passes its error on and nothing more is allocated', () => {
    const mask = inputs.checkerboard_1_1_5000.data;
    const before = mask.slice();
    const stop = new TypeError('stop');
    for (let failing = 1; failing <= 4; failing++) {
      const { lengths, type } = arrayType(Int32Array, () => undefined);
      limits.NarrowArray = type;
      let calls = 0;
      const error = thrown(() => label(mask, [1, 1, 5000], () => { if (++calls === failing) throw stop; }));
      expect(error).toBe(stop);
      expect([calls, lengths.length]).toEqual([failing, failing - 1]);
    }
    const { lengths, type } = arrayType(Int32Array, () => undefined);
    limits.NarrowArray = type;
    expect(thrown(() => findObjects(Int32Array.of(1), [1, 1, 1], () => { throw stop; }))).toBe(stop);
    expect(lengths).toEqual([]);
    expect(mask).toEqual(before);
  });

  it('is not called for sizes that are not exact', () => {
    const reserve = vi.fn();
    const size = 2 ** 53 - 1;
    const error = thrown(() => label(imaginary(size), [1, 1, size], reserve));
    expect(error).toBeInstanceOf(ArrayMemoryError);
    const labels = Float64Array.of(2 ** 53 - 1);
    const objectsError = thrown(() => findObjects(labels, [1, 1, 1], reserve));
    expect([objectsError.constructor, objectsError.message]).toEqual([MemoryError, '']);
    expect(reserve).not.toHaveBeenCalled();
  });
});

describe('failed allocations', () => {
  it.each(messages.map((c) => [c.message, c] as const))('%s', (message, { shape, dtype }) => {
    expect(new ArrayMemoryError(shape, dtype).message).toBe(message);
  });

  it('labels: the error of SciPy, also after a Worker round trip', () => {
    const { shape, module, name, bases, message } = real_error;
    expect([module, name, bases[0]]).toEqual(['numpy._core._exceptions', 'MemoryError', 'MemoryError']);
    const { lengths, type } = arrayType(Float64Array, noMemory);
    limits.WideArray = type;
    const error = thrown(() => label(imaginary(sizeOf(shape)), shape));
    expect(lengths).toEqual([]); // 2**54 bytes, so no array is tried
    for (const e of [error, deserializeError(structuredClone(serializeError(error)))]) {
      expect(e).toBeInstanceOf(ArrayMemoryError);
      expect(e).toBeInstanceOf(MemoryError);
      expect(isMemoryError(e)).toBe(true);
      expect([e.name, e.message]).toEqual([name, message]);
    }
  });

  it('labels: the same error when creating the wide array fails', () => {
    const { lengths, type } = arrayType(Float64Array, noMemory);
    limits.WideArray = type;
    const error = thrown(() => label(imaginary(99990 * 99990), [1, 99990, 99990]));
    expect(lengths).toEqual([99990 * 99990]); // no merge array
    expect(error).toBeInstanceOf(ArrayMemoryError);
    expect(error.message).toBe(messages.find((m) => m.shape[1] === 99990 && m.dtype === 'int64')!.message);
  });

  it('labels: the message has the type and size of SciPy, not of the port', () => {
    const size = 2 ** 31 - 2;
    const { lengths, type } = arrayType(Int32Array, noMemory);
    limits.NarrowArray = type;
    const error = thrown(() => label(imaginary(size), [62, 49981, 693]));
    expect(lengths).toEqual([size]);
    expect(error.message).toBe(messages.find((m) => m.shape[1] === 49981 && m.dtype === 'int64')!.message);
  });

  it.each([2, 3, 4])('merge: MemoryError without a message when allocation %i fails', (failing) => {
    const { lengths, type } = arrayType(Int32Array, (_length, call) => (call === failing ? noMemory() : undefined));
    limits.NarrowArray = type;
    const error = thrown(() => label(inputs.checkerboard_1_1_5000.data, [1, 1, 5000]));
    expect(lengths.length).toBe(failing);
    for (const e of [error, deserializeError(structuredClone(serializeError(error)))]) {
      expect([e.constructor, e.name, e.message, isMemoryError(e)]).toEqual([MemoryError, 'MemoryError', '', true]);
    }
  });

  it('bounds: MemoryError without a message', () => {
    limits.NarrowArray = arrayType(Int32Array, noMemory).type;
    const error = thrown(() => findObjects(Int32Array.of(1, 0, 2), [1, 1, 3]));
    expect([error.constructor, error.message]).toEqual([MemoryError, '']);
  });

  it('other errors are passed on', () => {
    const bug = new TypeError('bug');
    limits.NarrowArray = arrayType(Int32Array, () => bug).type;
    expect(thrown(() => label(Uint8Array.of(1), [1, 1, 1]))).toBe(bug);
    Object.assign(limits, real);
    // A RangeError outside the allocation, here from reading the mask
    const read = new RangeError('Array buffer allocation failed');
    const mask = { length: 1, get 0(): number { throw read; } };
    expect(thrown(() => label(mask, [1, 1, 1]))).toBe(read);
  });
});
