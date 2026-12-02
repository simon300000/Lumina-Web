// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// NumPy sorting, searching and set functions. Results match NumPy 2.5.5 on macOS arm64.
//
// introsort, heapsort and introselect are ported from NumPy 2.5.5 (https://github.com/numpy/numpy),
// numpy/_core/src/npysort/{quicksort.hpp,npysort_heapsort.h,selection.cpp}:
// Copyright (c) 2005-2025, NumPy Developers. BSD-3-Clause, see THIRD_PARTY_NOTICES.md.
// Their order of equal elements is visible in the results, so do not replace them with another
// algorithm. On arm64 NumPy uses them for every argsort and argpartition dtype: the SIMD
// versions are only built for x86. Highway is only used to sort values, where ties do not show.
// Structured dtypes use NumPy's generic version, which makes the same moves.
//
// Indices and counts are Int32Array. Flat arrays are in C order.

import { ValueError } from "../engine/errors.ts";
import { ReservedArrays, type ReserveMemory } from "./reserve.ts";
import type { TypedArray } from "./types.ts";

type BigIntArray = BigInt64Array | BigUint64Array;

export interface UniqueOptions {
  index?: boolean;
  inverse?: boolean;
  counts?: boolean;
}

export interface UniqueResult<T, O extends UniqueOptions> {
  values: T;
  /** The first position of each value. */
  index: O["index"] extends true ? Int32Array : undefined;
  /** Flat, one entry per input element or row. */
  inverse: O["inverse"] extends true ? Int32Array : undefined;
  counts: O["counts"] extends true ? Int32Array : undefined;
}

const isBig = (a: TypedArray): a is BigIntArray => a instanceof BigInt64Array || a instanceof BigUint64Array;
const isFloat = (a: TypedArray): a is Float32Array | Float64Array =>
  a instanceof Float32Array || a instanceof Float64Array;

function create<T extends TypedArray>(like: T, length: number): T {
  return new (like.constructor as new (n: number) => T)(length);
}

function take<T extends TypedArray>(a: T, order: Int32Array): T {
  const out = create(a, order.length);
  for (let i = 0; i < order.length; i++) out[i] = a[order[i]];
  return out;
}

function concat<T extends TypedArray>(a: T, b: T): T {
  const out = create(a, a.length + b.length);
  (out as Uint8Array).set(a as Uint8Array);
  (out as Uint8Array).set(b as Uint8Array, a.length);
  return out;
}

function arange(n: number): Int32Array {
  const out = new Int32Array(n);
  for (let i = 0; i < n; i++) out[i] = i;
  return out;
}

/** NumPy's less-than: NaN is larger than everything else. */
function less(a: number, b: number): boolean {
  return a < b || (b !== b && a === a);
}

// ------------------------------------------------------------------ keys

/** A new array with the same values, or undefined if an int64/uint64 value is beyond 2**53. */
function toFloat64(a: TypedArray, arrays?: ReservedArrays): Float64Array | undefined {
  const n = a.length;
  if (!isBig(a)) {
    if (!arrays) return new Float64Array(a);
    const copy = arrays.create(Float64Array, n);
    copy.set(a);
    return copy;
  }
  const out = arrays ? arrays.create(Float64Array, n) : new Float64Array(n);
  // 32-bit halves avoid allocating a BigInt for every element.
  const low = new Uint32Array(a.buffer, a.byteOffset, n * 2);
  const high = a instanceof BigInt64Array ? new Int32Array(a.buffer, a.byteOffset, n * 2) : low;
  for (let i = 0; i < n; i++) {
    const h = high[2 * i + 1];
    if (h >= 0x200000 || h < -0x200000) {
      arrays?.release(out);
      return undefined;
    }
    out[i] = h * 4294967296 + low[2 * i];
  }
  return out;
}

/** Numbers that compare exactly like the values of `a`. The sorts only compare, so they make the same moves. */
function orderKeys(a: TypedArray, arrays?: ReservedArrays): Float64Array {
  const numbers = toFloat64(a, arrays);
  if (numbers) return numbers;
  const big = a as BigIntArray;
  const n = big.length;
  const type: { new (length: number): BigIntArray; readonly BYTES_PER_ELEMENT: number } =
    big instanceof BigInt64Array ? BigInt64Array : BigUint64Array;
  const values = arrays ? arrays.create(type, n) : new type(n);
  values.set(big as never);
  values.sort();
  let groups = 0;
  for (let i = 0; i < n; i++) if (i === 0 || values[i] !== values[i - 1]) values[groups++] = values[i];
  const out = arrays ? arrays.create(Float64Array, n) : new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let lo = 0;
    let hi = groups;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (values[mid] < big[i]) lo = mid + 1;
      else hi = mid;
    }
    out[i] = lo;
  }
  arrays?.release(values);
  return out;
}

/** Converts both arrays to one element type that compares correctly. */
function comparable(a: TypedArray, b: TypedArray): [Float64Array, Float64Array] | [BigIntArray, BigIntArray] {
  const x = toFloat64(a);
  const y = toFloat64(b);
  if (x && y) return [x, y];
  if (isFloat(a) || isFloat(b)) {
    return [Float64Array.from(a as Float64Array, Number), Float64Array.from(b as Float64Array, Number)];
  }
  const big = (v: TypedArray): BigIntArray => (isBig(v) ? v : BigInt64Array.from(v as Int32Array as never, BigInt));
  return [big(a), big(b)];
}

// ------------------------------------------------------------------ stable sort

/**
 * Unsigned 32-bit words that sort like the values a[offset], a[offset + stride], ...
 * The least significant word is first.
 */
function* keyWords(a: TypedArray, offset: number, stride: number, n: number): Generator<Uint32Array> {
  const out = new Uint32Array(n);
  if (isBig(a)) {
    const halves = new Uint32Array(a.buffer, a.byteOffset, a.length * 2);
    for (let i = 0, p = offset * 2; i < n; i++, p += stride * 2) out[i] = halves[p];
    yield out;
    const sign = a instanceof BigInt64Array ? 0x80000000 : 0;
    for (let i = 0, p = offset * 2 + 1; i < n; i++, p += stride * 2) out[i] = halves[p] ^ sign;
    yield out;
  } else if (isFloat(a)) {
    const value = new Float64Array(1);
    const bits = new Uint32Array(value.buffer);
    const high = new Uint32Array(n);
    for (let i = 0, p = offset; i < n; i++, p += stride) {
      const x = a[p];
      value[0] = x + 0; // -0 becomes 0
      const flip = bits[1] >>> 31 ? 0xffffffff : 0;
      out[i] = x === x ? bits[0] ^ flip : 0xffffffff;
      high[i] = x === x ? bits[1] ^ (flip | 0x80000000) : 0xffffffff;
    }
    yield out;
    yield high;
  } else {
    let min = Infinity;
    for (let i = 0, p = offset; i < n; i++, p += stride) if (a[p] < min) min = a[p];
    for (let i = 0, p = offset; i < n; i++, p += stride) out[i] = a[p] - min;
    yield out;
  }
}

/** Stable sort of `order` by `words[order[i]]`. Returns the result in `order` or `spare`. */
function stablePass(order: Int32Array, spare: Int32Array, words: Uint32Array): [Int32Array, Int32Array] {
  const n = order.length;
  if (n <= 48) {
    for (let i = 1; i < n; i++) {
      const item = order[i];
      const word = words[item];
      let j = i;
      for (; j > 0 && words[order[j - 1]] > word; j--) order[j] = order[j - 1];
      order[j] = item;
    }
    return [order, spare];
  }
  const start = new Int32Array(2048);
  for (let shift = 0; shift < 32; shift += 11) {
    start.fill(0);
    for (let i = 0; i < n; i++) start[(words[i] >>> shift) & 2047]++;
    if (start[(words[0] >>> shift) & 2047] === n) continue;
    for (let d = 0, sum = 0; d < 2048; d++) {
      const count = start[d];
      start[d] = sum;
      sum += count;
    }
    for (let i = 0; i < n; i++) {
      const item = order[i];
      spare[start[(words[item] >>> shift) & 2047]++] = item;
    }
    [order, spare] = [spare, order];
  }
  return [order, spare];
}

/** Stable sort of the rows of a flat array; the first column is the most significant. */
function stableRowOrder(a: TypedArray, n: number, cols: number): Int32Array {
  let order: Int32Array = arange(n);
  let spare: Int32Array = new Int32Array(n);
  for (let c = cols - 1; c >= 0; c--) {
    for (const words of keyWords(a, c, cols, n)) [order, spare] = stablePass(order, spare, words);
  }
  return order;
}

/** numpy.argsort(a, kind="stable"). */
export function argsortStable(a: TypedArray): Int32Array {
  return stableRowOrder(a, a.length, 1);
}

/** numpy.lexsort(keys): the last key is the most significant. */
export function lexsort(keys: readonly TypedArray[]): Int32Array {
  const n = keys[0].length;
  let order: Int32Array = arange(n);
  let spare: Int32Array = new Int32Array(n);
  for (const key of keys) {
    for (const words of keyWords(key, 0, 1, n)) [order, spare] = stablePass(order, spare, words);
  }
  return order;
}

// ------------------------------------------------------------------ default argsort
// NumPy reads v[tosort[i]]. Here the keys move together with the indices, which is faster.

/** aheapsort_ on k[offset + 1 ... offset + n] (one-based, as in NumPy). */
function heapsort(k: Float64Array, t: Int32Array, offset: number, n: number): void {
  const siftDown = (key: number, item: number, from: number) => {
    let i = from;
    let j = from * 2;
    while (j <= n) {
      if (j < n && less(k[offset + j], k[offset + j + 1])) j++;
      if (!less(key, k[offset + j])) break;
      k[offset + i] = k[offset + j];
      t[offset + i] = t[offset + j];
      i = j;
      j += j;
    }
    k[offset + i] = key;
    t[offset + i] = item;
  };
  for (let l = n >> 1; l > 0; l--) siftDown(k[offset + l], t[offset + l], l);
  while (n > 1) {
    const key = k[offset + n];
    const item = t[offset + n];
    k[offset + n] = k[offset + 1];
    t[offset + n] = t[offset + 1];
    n--;
    siftDown(key, item, 1);
  }
}

function swap(k: Float64Array, t: Int32Array, i: number, j: number): void {
  const key = k[i];
  k[i] = k[j];
  k[j] = key;
  const item = t[i];
  t[i] = t[j];
  t[j] = item;
}

/** aquicksort_: sorts k and moves t with it. */
function introsort(k: Float64Array, t: Int32Array): void {
  const n = k.length;
  if (n <= 1) return;
  const stack: number[] = [];
  let pl = 0;
  let pr = n - 1;
  let depth = (31 - Math.clz32(n)) * 2;
  for (;;) {
    if (depth < 0) {
      heapsort(k, t, pl - 1, pr - pl + 1);
    } else {
      while (pr - pl > 15) {
        const pm = pl + ((pr - pl) >> 1);
        if (less(k[pm], k[pl])) swap(k, t, pm, pl);
        if (less(k[pr], k[pm])) swap(k, t, pr, pm);
        if (less(k[pm], k[pl])) swap(k, t, pm, pl);
        const pivot = k[pm];
        let pi = pl;
        let pj = pr - 1;
        swap(k, t, pm, pj);
        for (;;) {
          do pi++; while (less(k[pi], pivot));
          do pj--; while (less(pivot, k[pj]));
          if (pi >= pj) break;
          swap(k, t, pi, pj);
        }
        swap(k, t, pi, pr - 1);
        depth--;
        // The larger part waits on the stack.
        if (pi - pl < pr - pi) {
          stack.push(pi + 1, pr, depth);
          pr = pi - 1;
        } else {
          stack.push(pl, pi - 1, depth);
          pl = pi + 1;
        }
      }
      for (let i = pl + 1; i <= pr; i++) {
        const key = k[i];
        const item = t[i];
        let j = i;
        for (; j > pl && less(key, k[j - 1]); j--) {
          k[j] = k[j - 1];
          t[j] = t[j - 1];
        }
        k[j] = key;
        t[j] = item;
      }
    }
    if (stack.length === 0) return;
    depth = stack.pop()!;
    pr = stack.pop()!;
    pl = stack.pop()!;
  }
}

/** numpy.argsort(a), also with kind="quicksort". `reserve` does not count what the JS engine uses to sort. */
export function argsort(a: TypedArray, reserve?: ReserveMemory): Int32Array {
  if (!reserve) {
    const order = arange(a.length);
    introsort(orderKeys(a), order);
    return order;
  }
  const arrays = new ReservedArrays(reserve);
  try {
    const order = arrays.create(Int32Array, a.length);
    for (let i = 0; i < order.length; i++) order[i] = i;
    const keys = orderKeys(a, arrays);
    introsort(keys, order);
    arrays.release(keys);
    arrays.keep(order);
    return order;
  } catch (e) {
    arrays.releaseAll();
    throw e;
  }
}

/** numpy.argsort(a, axis=1) of a (rows, cols) array. */
export function argsortRows(a: TypedArray, rows: number, cols: number): Int32Array {
  const out = new Int32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    const order = out.subarray(r * cols, (r + 1) * cols);
    for (let c = 0; c < cols; c++) order[c] = c;
    introsort(orderKeys(a.subarray(r * cols, (r + 1) * cols)), order);
  }
  return out;
}

/** numpy.argsort(records) for records with `cols` fields of one type, compared field by field. */
export function argsortRecords(a: TypedArray, cols: number): Int32Array {
  const n = a.length / cols;
  const sorted = stableRowOrder(a, n, cols);
  const ranks = new Float64Array(n);
  for (let i = 1, rank = 0; i < n; i++) {
    if (!sameRow(a, cols, sorted[i], sorted[i - 1])) rank++;
    ranks[sorted[i]] = rank;
  }
  const order = arange(n);
  introsort(ranks, order);
  return order;
}

// ------------------------------------------------------------------ argpartition

/** Moves the pivot to low and the smallest of the three to low + 1. */
function median3(k: Float64Array, t: Int32Array, low: number, mid: number, high: number): void {
  if (less(k[high], k[mid])) swap(k, t, high, mid);
  if (less(k[high], k[low])) swap(k, t, high, low);
  if (less(k[low], k[mid])) swap(k, t, low, mid);
  swap(k, t, mid, low + 1);
}

/** Returns the position (0 to 4) of the median of the five elements at p. */
function median5(k: Float64Array, t: Int32Array, p: number): number {
  if (less(k[p + 1], k[p])) swap(k, t, p + 1, p);
  if (less(k[p + 4], k[p + 3])) swap(k, t, p + 4, p + 3);
  if (less(k[p + 3], k[p])) swap(k, t, p + 3, p);
  if (less(k[p + 4], k[p + 1])) swap(k, t, p + 4, p + 1);
  if (less(k[p + 2], k[p + 1])) swap(k, t, p + 2, p + 1);
  if (less(k[p + 3], k[p + 2])) return less(k[p + 3], k[p + 1]) ? 1 : 3;
  return 2;
}

/** introselect_ on the `num` elements at `base`, without stored pivots (NumPy only needs them for several kth). */
function introselect(
  k: Float64Array, t: Int32Array, base: number, num: number, kth: number, inexact: boolean,
): void {
  let low = base;
  let high = base + num - 1;
  kth += base;
  if (kth - low < 3) {
    for (let i = low; i <= kth; i++) {
      let min = i;
      for (let j = i + 1; j <= high; j++) if (less(k[j], k[min])) min = j;
      swap(k, t, i, min);
    }
    return;
  }
  if (inexact && kth === high) {
    let max = low;
    for (let j = low + 1; j <= high; j++) if (!less(k[j], k[max])) max = j;
    swap(k, t, kth, max);
    return;
  }
  let depth = (31 - Math.clz32(num)) * 2;
  while (low + 1 < high) {
    let ll = low + 1;
    let hh = high;
    if (depth > 0 || hh - ll < 5) {
      median3(k, t, low, low + ((high - low) >> 1), high);
    } else {
      const count = Math.floor((hh - ll) / 5);
      for (let i = 0; i < count; i++) swap(k, t, ll + i * 5 + median5(k, t, ll + i * 5), ll + i);
      const middle = count >> 1;
      if (count > 2) introselect(k, t, ll, count, middle, inexact);
      swap(k, t, ll + middle, low);
      ll--;
      hh++;
    }
    depth--;
    const pivot = k[low];
    for (;;) {
      do ll++; while (less(k[ll], pivot));
      do hh--; while (less(pivot, k[hh]));
      if (hh < ll) break;
      swap(k, t, ll, hh);
    }
    swap(k, t, low, hh);
    if (hh >= kth) high = hh - 1;
    if (hh <= kth) low = ll;
  }
  if (high === low + 1 && less(k[high], k[low])) swap(k, t, high, low);
}

/** `size` is the size of the whole array: NumPy does not check kth if it is 0. */
function checkKth(kth: number, n: number, size: number): number {
  if (kth < 0) kth += n;
  if (size !== 0 && (kth < 0 || kth >= n)) throw new ValueError(`kth(=${kth}) out of bounds (${n})`);
  return kth;
}

/** numpy.argpartition(a, kth) for one kth. */
export function argpartition(a: TypedArray, kth: number): Int32Array {
  kth = checkKth(kth, a.length, a.length);
  const order = arange(a.length);
  if (a.length > 1) introselect(orderKeys(a), order, 0, a.length, kth, isFloat(a));
  return order;
}

/** numpy.argpartition(a, kth, axis=1)[:, :kth] of a (rows, cols) array, for kth >= 0. */
export function argpartitionRows(a: TypedArray, rows: number, cols: number, kth: number): Int32Array {
  checkKth(kth, cols, rows * cols);
  kth = Math.min(kth, cols);
  const out = new Int32Array(rows * kth);
  const order = new Int32Array(cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) order[c] = c;
    introselect(orderKeys(a.subarray(r * cols, (r + 1) * cols)), order, 0, cols, kth, isFloat(a));
    out.set(order.subarray(0, kth), r * kth);
  }
  return out;
}

// ------------------------------------------------------------------ sorting values

/** numpy.sort(a, axis=1) of a (rows, cols) array. For numpy.sort() of a flat array use a.slice().sort(). */
export function sortRows<T extends TypedArray>(a: T, rows: number, cols: number): T {
  const out = a.slice() as T;
  if (cols === 2) {
    for (let i = 0; i < out.length; i += 2) {
      const x = out[i];
      const y = out[i + 1];
      if (less(y as number, x as number)) {
        out[i] = y;
        out[i + 1] = x;
      }
    }
  } else {
    for (let r = 0; r < rows; r++) out.subarray(r * cols, (r + 1) * cols).sort();
  }
  return out;
}

/** numpy.sort(a, axis=0) of a (rows, cols) array. */
export function sortColumns<T extends TypedArray>(a: T, rows: number, cols: number): T {
  const out = create(a, a.length);
  const column = create(a, rows);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) column[r] = a[r * cols + c];
    column.sort();
    for (let r = 0; r < rows; r++) out[r * cols + c] = column[r];
  }
  return out;
}

/** -a in the same type. Integers wrap, so that unsigned counts sort as they do in NumPy. */
export function negative<T extends TypedArray>(a: T): T {
  const out = create(a, a.length);
  for (let i = 0; i < a.length; i++) out[i] = -a[i];
  return out;
}

// ------------------------------------------------------------------ searchsorted

/** numpy.searchsorted(a, keys, side). `a` must be sorted. */
export function searchsorted(a: TypedArray, keys: TypedArray, side: "left" | "right" = "left"): Int32Array {
  // Both elements have the same type, but TypeScript cannot compare a union of pairs.
  const [x, y] = comparable(a, keys) as [Float64Array, Float64Array];
  const out = new Int32Array(y.length);
  const left = side === "left";
  for (let i = 0; i < y.length; i++) {
    const key = y[i];
    let lo = 0;
    let hi = x.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (left ? less(x[mid], key) : !less(key, x[mid])) lo = mid + 1;
      else hi = mid;
    }
    out[i] = lo;
  }
  return out;
}

/** numpy.searchsorted(records, keys) for sorted records with `cols` fields of one type. */
export function searchsortedRecords<T extends TypedArray>(a: T, keys: T, cols: number): Int32Array {
  const out = new Int32Array(keys.length / cols);
  for (let i = 0; i < out.length; i++) {
    let lo = 0;
    let hi = a.length / cols;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      let c = 0;
      while (c < cols - 1 && a[mid * cols + c] === keys[i * cols + c]) c++;
      if (less(a[mid * cols + c] as number, keys[i * cols + c] as number)) lo = mid + 1;
      else hi = mid;
    }
    out[i] = lo;
  }
  return out;
}

// ------------------------------------------------------------------ unique and sets

function sameRow(a: TypedArray, cols: number, i: number, j: number): boolean {
  for (let c = 0; c < cols; c++) if (a[i * cols + c] !== a[j * cols + c]) return false;
  return true;
}

/** Fills the optional results. `starts[g]` is where group g begins in `order`. */
function uniqueExtras(order: Int32Array | undefined, starts: Int32Array, n: number, options: UniqueOptions) {
  const groups = starts.length;
  const out: { index?: Int32Array; inverse?: Int32Array; counts?: Int32Array } = {};
  if (options.index) out.index = take(order!, starts);
  if (options.inverse) out.inverse = new Int32Array(n);
  if (options.counts) out.counts = new Int32Array(groups);
  for (let g = 0; g < groups; g++) {
    const end = g + 1 < groups ? starts[g + 1] : n;
    if (out.counts) out.counts[g] = end - starts[g];
    if (out.inverse) for (let i = starts[g]; i < end; i++) out.inverse[order![i]] = g;
  }
  return out;
}

/**
 * numpy.unique(a), flattened. All NaN values count as one value.
 * If both 0 and -0 occur, either may be returned.
 */
export function unique<T extends TypedArray, O extends UniqueOptions = object>(
  a: T, options?: O,
): UniqueResult<T, O> {
  const n = a.length;
  const order = options?.index || options?.inverse ? argsortStable(a) : undefined;
  const sorted = order ? take(a, order) : (a.slice().sort() as T);
  const starts = new Int32Array(n);
  let groups = 0;
  for (let i = 0; i < n; i++) {
    const x = sorted[i];
    if (i === 0 || (x !== sorted[i - 1] && (x === x || sorted[i - 1] === sorted[i - 1]))) starts[groups++] = i;
  }
  const used = starts.slice(0, groups);
  return { values: take(sorted, used), ...uniqueExtras(order, used, n, options ?? {}) } as UniqueResult<T, O>;
}

/**
 * numpy.unique(a, axis=0) for rows of `cols` > 0 values. Rows that contain NaN are never equal.
 * For void records, pass the bytes and their number per record: NumPy compares them as bytes.
 */
export function uniqueRows<T extends TypedArray, O extends UniqueOptions = object>(
  a: T, cols: number, options?: O,
): UniqueResult<T, O> {
  const n = a.length / cols;
  const order = stableRowOrder(a, n, cols);
  const starts = new Int32Array(n);
  let groups = 0;
  for (let i = 0; i < n; i++) if (i === 0 || !sameRow(a, cols, order[i], order[i - 1])) starts[groups++] = i;
  const used = starts.slice(0, groups);
  const values = create(a, groups * cols);
  for (let g = 0; g < groups; g++) {
    const row = order[used[g]] * cols;
    for (let c = 0; c < cols; c++) values[g * cols + c] = a[row + c];
  }
  return { values, ...uniqueExtras(order, used, n, options ?? {}) } as UniqueResult<T, O>;
}

/** numpy.union1d(a, b) for arrays of one type. */
export function union1d<T extends TypedArray>(a: T, b: T): T {
  return unique(concat(a, b)).values;
}

/** numpy.intersect1d(a, b, assume_unique=True) for arrays of one type. */
export function intersect1dUnique<T extends TypedArray>(a: T, b: T): T {
  const all = concat(a, b).sort() as T;
  const out = create(a, Math.min(a.length, b.length));
  let n = 0;
  for (let i = 0; i + 1 < all.length; i++) if (all[i] === all[i + 1]) out[n++] = all[i];
  return out.slice(0, n) as T;
}

/** numpy.isin(a, test) as 0 or 1. NaN is never found. */
export function isin(a: TypedArray, test: TypedArray): Uint8Array {
  const [x, y] = comparable(a, test) as [Float64Array, Float64Array];
  // Not a Set: V8 limits a Set to 2**24 elements.
  const sorted = y.slice().sort();
  let n = sorted.length;
  while (n > 0 && sorted[n - 1] !== sorted[n - 1]) n--; // NaN is last
  const out = new Uint8Array(x.length);
  for (let i = 0; i < out.length; i++) {
    const value = x[i];
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo < n && sorted[lo] === value) out[i] = 1;
  }
  return out;
}

/** numpy.bincount(a, minlength=minlength) for integers. */
export function bincount(a: TypedArray, minlength = 0): Int32Array {
  const x = (isBig(a) ? Float64Array.from(a as never, Number) : a) as Float64Array;
  let max = -1;
  for (let i = 0; i < x.length; i++) {
    if (x[i] < 0) throw new ValueError("'list' argument must have no negative elements");
    if (x[i] > max) max = x[i];
  }
  const out = new Int32Array(Math.max(max + 1, minlength));
  for (let i = 0; i < x.length; i++) out[x[i]]++;
  return out;
}
