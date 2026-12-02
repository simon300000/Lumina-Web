// SPDX-License-Identifier: AGPL-3.0-only
// The optional reserve() callback of argsort() (web/src/lib/np_sort.ts) and connectedComponents()
// (web/src/lib/csgraph.ts). csgraph.ts is the port of scipy.sparse.csgraph, which the layered mesh uses
// (rastermesh, layered_meshing.ts). cv2.connectedComponents in web/src/wasm/opencv.ts is another
// function and is not changed.
//
// Rules, written before this was implemented. ReserveMemory and ReservedArrays are those of
// web/src/lib/reserve.ts, with the rules in reserve.test.ts.
// - Every JS array whose size depends on the input is reserved before it is created and released with the
//   same size as soon as it is not needed. The result stays reserved and belongs to the caller. After an
//   error nothing stays reserved. For n elements, in this order (sizes of 0 bytes make no call):
//   - argsort, at most 8 bytes per element as a number, or all 64-bit integers within 2**53:
//     +4n (result), +8n (keys), -8n.
//   - argsort of 64-bit integers with a value beyond 2**53: +4n (result), +8n (keys that cannot be used),
//     -8n, +8n (sorted values), +8n (keys), -8n (values), -8n (keys).
//   - connectedComponents: +4n (the labels, which are also the working array).
// - Not reserved: inputs, which belong to the caller; typed array views of the input, which share its
//   memory; introsort's stack, which has O(log n) entries; and memory that the JS engine uses by itself,
//   for example inside TypedArray.prototype.sort(). Nothing here uses WASM. So the reserved size is not
//   a limit for all the memory that the engine uses.
// - An array that cannot be created becomes a MemoryError without text, after its size was released.
//   NumPy's and SciPy's own texts were not checked for these arrays, so there is no new text. An error
//   thrown by reserve() is passed on. A negative or fractional vertex count is refused, before reserve()
//   is called, with the error the engine gives for a negative length.
// - Without reserve: the same results and the same errors as before, also when an array cannot be
//   created (the engine's RangeError).
// - The range does not change: Int32 indices and labels. There is no larger index and no new limit, and
//   the input is never shortened. Results do not depend on reserve: np_sort.test.ts and csgraph.test.ts
//   stay as they are and must still pass (NumPy and SciPy references, including ties and NaN).
// - A result can be transferred to another thread, if it is adopted before: the saved size is released.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryError } from '../../src/engine/errors.ts';
import * as csgraph from '../../src/lib/csgraph.ts';
import * as np from '../../src/lib/np_sort.ts';
import { ReservedArrays, type ReserveMemory } from '../../src/lib/reserve.ts';
import type { TypedArray } from '../../src/lib/types.ts';

const argsort: (a: TypedArray, reserve?: ReserveMemory) => Int32Array = np.argsort;
const connectedComponents: (n: number, first: ArrayLike<number>, second: ArrayLike<number>, reserve?: ReserveMemory) =>
  { count: number; labels: Int32Array } = csgraph.connectedComponents;

/** Records the calls. The positive call number `refuse` (from 0) throws `refused`. */
const refused = new Error('over budget');
function budget(refuse = -1) {
  const calls: number[] = [];
  let peak = 0;
  let total = 0;
  let positive = 0;
  const reserve: ReserveMemory = (bytes) => {
    expect(Number.isSafeInteger(bytes) && bytes !== 0).toBe(true);
    if (bytes > 0 && positive++ === refuse) throw refused;
    calls.push(bytes);
    total += bytes;
    peak = Math.max(peak, total);
  };
  return { calls, reserve, total: () => total, peak: () => peak };
}

function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (e) {
    return e;
  }
  throw new Error('nothing was thrown');
}

const N = 1000;
const BIG = 2n ** 60n;
/** Many equal values in a fixed order without a pattern */
const numbers = (n: number) => Array.from({ length: n }, (_, i) => (i * 7919) % 101 - 50);
const special = Float64Array.from(numbers(N), (v, i) => [NaN, Infinity, -Infinity, -0, 0][i % 23] ?? v / 8);

const near: [string, TypedArray][] = [
  ['float64 with ties, NaN, infinities and -0', special],
  ['float32', Float32Array.from(special)],
  ['int8', Int8Array.from(numbers(N))],
  ['uint32', Uint32Array.from(numbers(N), (v) => v + 4294967000)],
  ['int64 within 2**53', BigInt64Array.from(numbers(N), BigInt)],
  ['uint64 within 2**53', BigUint64Array.from(numbers(N), (v) => BigInt(v + 50))],
];
const far: [string, TypedArray][] = [
  ['int64 beyond 2**53', BigInt64Array.from(numbers(N), (v) => (v % 2 ? BIG : -BIG) + BigInt(v))],
  ['uint64 beyond 2**53', BigUint64Array.from(numbers(N), (v) => BIG * 15n + BigInt(v + 50))],
  // Only the last value is too large
  ['int64 with one value beyond 2**53', BigInt64Array.from(numbers(N), (v, i) => (i === N - 1 ? BIG : BigInt(v)))],
];
const NEAR_CALLS = [4 * N, 8 * N, -8 * N];
const FAR_CALLS = [4 * N, 8 * N, -8 * N, 8 * N, 8 * N, -8 * N, -8 * N];

afterEach(() => void vi.unstubAllGlobals());

/** The `index`-th creation of this array type with a length of N (from 0) fails. */
function failCreation(type: 'Int32Array' | 'Float64Array' | 'BigInt64Array' | 'BigUint64Array', index: number) {
  let seen = 0;
  const error = new RangeError('Array buffer allocation failed');
  const real = globalThis[type] as unknown as new (...args: unknown[]) => object;
  vi.stubGlobal(type, new Proxy(real, {
    construct(target, args, newTarget) {
      const length = typeof args[0] === 'number' ? args[0] : (args[0] as { length?: number }).length;
      if (length === N && seen++ === index) throw error;
      return Reflect.construct(target, args, newTarget === globalThis[type] ? target : newTarget);
    },
  }));
  return error;
}

describe('argsort with reserve', () => {
  it.each([...near.map((c) => [...c, NEAR_CALLS, 12 * N] as const), ...far.map((c) => [...c, FAR_CALLS, 20 * N] as const)])(
    '%s: calls, total, peak, result and input', (_name, a, calls, peak) => {
      const before = a.slice();
      const b = budget();
      const order = argsort(a, b.reserve);
      expect(b.calls).toEqual(calls);
      expect([b.total(), b.peak()]).toEqual([4 * N, peak]);
      expect(order).toBeInstanceOf(Int32Array);
      expect(order).toEqual(argsort(a));
      expect(a).toEqual(before);
    });

  it.each(far)('%s: ties in the order of NumPy for these ranks', (_name, a) => {
    // The sort only compares. Ranks compare like the values, so equal values must be moved in the same way.
    const { inverse } = np.unique(a, { inverse: true });
    const ranks = Float64Array.from(inverse);
    expect(argsort(a, budget().reserve)).toEqual(argsort(ranks));
    expect(argsort(a)).toEqual(argsort(ranks));
  });

  it.each([
    ['float64', new Float64Array(0)], ['int64', new BigInt64Array(0)],
  ] as [string, TypedArray][])('empty %s: no calls', (_name, a) => {
    const b = budget();
    expect(argsort(a, b.reserve)).toEqual(new Int32Array(0));
    expect(b.calls).toEqual([]);
  });

  it.each([
    ...[0, 1].map((i) => ['float64', i, near[0][1]] as const),
    ...[0, 1, 2, 3].map((i) => ['int64 beyond 2**53', i, far[0][1]] as const),
  ])('%s: reserve() refuses (%i)', (_name, index, a) => {
    const b = budget(index);
    expect(thrown(() => argsort(a, b.reserve))).toBe(refused);
    expect(b.total()).toBe(0);
  });

  it.each([
    ['float64', 'Int32Array', 0, near[0][1]], ['float64', 'Float64Array', 0, near[0][1]],
    ['int64', 'Int32Array', 0, far[0][1]], ['int64', 'Float64Array', 0, far[0][1]],
    ['int64', 'BigInt64Array', 0, far[0][1]], ['int64', 'Float64Array', 1, far[0][1]],
    ['uint64', 'BigUint64Array', 0, far[1][1]],
  ] as const)('%s: an array cannot be created (%s, %i)', (_name, type, index, a) => {
    failCreation(type, index);
    const b = budget();
    const error = thrown(() => argsort(a, b.reserve));
    expect(error).toBeInstanceOf(MemoryError);
    expect((error as Error).message).toBe('');
    expect(b.total()).toBe(0);
  });

  it.each([['Int32Array', 0], ['Float64Array', 0]] as const)('without reserve: the RangeError of the engine (%s)', (type, index) => {
    const error = failCreation(type, index);
    expect(thrown(() => argsort(special))).toBe(error);
  });
});

const first = Int32Array.from({ length: N / 2 }, (_, i) => (i * 37) % N);
const second = Int32Array.from({ length: N / 2 }, (_, i) => (i * 91 + 5) % N);

describe('connectedComponents with reserve', () => {
  it('calls, total, peak, result and input', () => {
    const inputs = [first.slice(), second.slice()];
    const b = budget();
    const result = connectedComponents(N, first, second, b.reserve);
    expect(b.calls).toEqual([4 * N]);
    expect([b.total(), b.peak()]).toEqual([4 * N, 4 * N]);
    expect(result.labels).toBeInstanceOf(Int32Array);
    expect(result).toEqual(connectedComponents(N, first, second));
    expect([first, second]).toEqual(inputs);
  });

  it('no vertices: no calls', () => {
    const b = budget();
    expect(connectedComponents(0, [], [], b.reserve)).toEqual({ count: 0, labels: new Int32Array(0) });
    expect(b.calls).toEqual([]);
  });

  it('reserve() refuses, or the array cannot be created', () => {
    const b = budget(0);
    expect(thrown(() => connectedComponents(N, first, second, b.reserve))).toBe(refused);
    expect(b.calls).toEqual([]);
    failCreation('Int32Array', 0);
    const c = budget();
    const error = thrown(() => connectedComponents(N, first, second, c.reserve));
    expect(error).toBeInstanceOf(MemoryError);
    expect((error as Error).message).toBe('');
    expect(c.calls).toEqual([4 * N, -4 * N]);
  });

  it('without reserve: the RangeError of the engine', () => {
    const error = failCreation('Int32Array', 0);
    expect(thrown(() => connectedComponents(N, first, second))).toBe(error);
  });

  it('releases everything after other errors, which stay the same', () => {
    const outside = [0, N];
    const b = budget();
    expect(() => connectedComponents(N, [0, 1], outside, b.reserve)).toThrow('edge outside the graph');
    expect(b.calls).toEqual([4 * N, -4 * N]);
    const read = new TypeError('read');
    const edges = new Proxy({ length: 1 } as ArrayLike<number>, { get: (t, k) => { if (k === '0') throw read; return (t as any)[k]; } });
    const c = budget();
    expect(thrown(() => connectedComponents(N, edges, [0], c.reserve))).toBe(read);
    expect(c.total()).toBe(0);
    const d = budget();
    expect(() => connectedComponents(N, [0], [], d.reserve)).toThrow('edges must have two ends');
    expect(d.calls).toEqual([]);
  });

  it.each([-1, -0.5, 1.5, NaN])('refuses %d vertices before reserve() is called', (n) => {
    const b = budget();
    const error = thrown(() => connectedComponents(n, [], [], b.reserve));
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(`Invalid typed array length: ${n}`);
    expect(b.calls).toEqual([]);
  });
});

describe('results', () => {
  it.each([
    ['argsort', (reserve: ReserveMemory) => argsort(special, reserve)],
    ['connectedComponents', (reserve: ReserveMemory) => connectedComponents(N, first, second, reserve).labels],
  ] as const)('%s: the size is released after a transfer', (_name, call) => {
    const b = budget();
    const array = call(b.reserve);
    const owner = new ReservedArrays(b.reserve);
    owner.adopt(array);
    const moved = structuredClone(array, { transfer: [array.buffer as ArrayBuffer] });
    expect([array.byteLength, moved.byteLength]).toEqual([0, 4 * N]);
    expect(b.total()).toBe(4 * N);
    owner.release(array);
    expect(b.calls.at(-1)).toBe(-4 * N);
    expect(b.total()).toBe(0);
  });
});
