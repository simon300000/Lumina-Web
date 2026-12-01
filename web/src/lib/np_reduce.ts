// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// numpy.sum, mean, std, average, add.reduceat, cross, dot, matmul, linalg.norm and
// einsum("ij,ij->i"). Results are bit-identical to NumPy 2.5.5 on macOS arm64, except for matmul() and for long vectors in dot() and
// norm() without an axis.
//
// The order of the additions is visible in the results. It depends on the memory layout of the
// input, not only on the axis, so pass the layout that the array has in NumPy.
//
// Ported from NumPy 2.5.5 (https://github.com/numpy/numpy), numpy/_core/src/:
// umath/{loops_utils.h.src,reduction.c,ufunc_object.c} and
// multiarray/{nditer_constr.c,nditer_api.c,einsum_sumprod.c.src};
// numpy/_core/_methods.py, numpy/lib/_function_base_impl.py and numpy/linalg/_linalg.py:
// Copyright (c) 2005-2025, NumPy Developers. BSD-3-Clause, see THIRD_PARTY_NOTICES.md.

import { fma } from "./fma.ts";
import type { NumberArray } from "./types.ts";

/** Strides and the offset count elements, not bytes. Without strides the array is in C order. */
export interface NdArray<T extends NumberArray = NumberArray> {
  data: T;
  shape: readonly number[];
  strides?: readonly number[];
  offset?: number;
}

type FloatArray = Float32Array | Float64Array;

// ------------------------------------------------------------------ pairwise summation

/** NumPy's pairwise sum of float64 values: data[start], data[start + stride], ... */
export function pairwiseSum(data: ArrayLike<number>, start = 0, n = data.length, stride = 1): number {
  if (n < 8) {
    let sum = -0;
    for (let i = 0; i < n; i++) sum += data[start + i * stride];
    return sum;
  }
  if (n > 128) {
    const half = (n >>> 1) - ((n >>> 1) % 8);
    return pairwiseSum(data, start, half, stride) + pairwiseSum(data, start + half * stride, n - half, stride);
  }
  let p = start;
  let r0 = data[p];
  let r1 = data[(p += stride)];
  let r2 = data[(p += stride)];
  let r3 = data[(p += stride)];
  let r4 = data[(p += stride)];
  let r5 = data[(p += stride)];
  let r6 = data[(p += stride)];
  let r7 = data[(p += stride)];
  let i = 8;
  for (; i < n - (n % 8); i += 8) {
    r0 += data[(p += stride)];
    r1 += data[(p += stride)];
    r2 += data[(p += stride)];
    r3 += data[(p += stride)];
    r4 += data[(p += stride)];
    r5 += data[(p += stride)];
    r6 += data[(p += stride)];
    r7 += data[(p += stride)];
  }
  let sum = r0 + r1 + (r2 + r3) + (r4 + r5 + (r6 + r7));
  for (; i < n; i++) sum += data[(p += stride)];
  return sum;
}

/** The same for float32: every addition is rounded to float32. */
function pairwiseSum32(data: ArrayLike<number>, start: number, n: number, stride: number): number {
  const f = Math.fround;
  if (n < 8) {
    let sum = -0;
    for (let i = 0; i < n; i++) sum = f(sum + data[start + i * stride]);
    return sum;
  }
  if (n > 128) {
    const half = (n >>> 1) - ((n >>> 1) % 8);
    return f(pairwiseSum32(data, start, half, stride)
      + pairwiseSum32(data, start + half * stride, n - half, stride));
  }
  let p = start;
  let r0 = f(data[p]);
  let r1 = f(data[(p += stride)]);
  let r2 = f(data[(p += stride)]);
  let r3 = f(data[(p += stride)]);
  let r4 = f(data[(p += stride)]);
  let r5 = f(data[(p += stride)]);
  let r6 = f(data[(p += stride)]);
  let r7 = f(data[(p += stride)]);
  let i = 8;
  for (; i < n - (n % 8); i += 8) {
    r0 = f(r0 + data[(p += stride)]);
    r1 = f(r1 + data[(p += stride)]);
    r2 = f(r2 + data[(p += stride)]);
    r3 = f(r3 + data[(p += stride)]);
    r4 = f(r4 + data[(p += stride)]);
    r5 = f(r5 + data[(p += stride)]);
    r6 = f(r6 + data[(p += stride)]);
    r7 = f(r7 + data[(p += stride)]);
  }
  let sum = f(f(f(r0 + r1) + f(r2 + r3)) + f(f(r4 + r5) + f(r6 + r7)));
  for (; i < n; i++) sum = f(sum + data[(p += stride)]);
  return sum;
}

// ------------------------------------------------------------------ iteration order

/** One iterator axis. `out` and `input` are the strides; `out` is 0 on a reduced axis. */
interface Axis {
  size: number;
  out: number;
  input: number;
  reduced: boolean;
  /** Position in the original shape. */
  index: number;
}

const BUFFER_SIZE = 8192;

/** npyiter_find_best_axis_ordering: the smallest stride first. Unclear cases stay in C order. */
function sortAxes(axes: Axis[]): void {
  for (let i = 1; i < axes.length; i++) {
    const axis = axes[i];
    let position = i;
    for (let j = i - 1; j >= 0; j--) {
      if (axis.input === 0 || axes[j].input === 0) continue;
      if (Math.abs(axes[j].input) <= Math.abs(axis.input)) break;
      position = j;
    }
    axes.splice(i, 1);
    axes.splice(position, 0, axis);
  }
}

/** npyiter_coalesce_axes. */
function coalesceAxes(axes: readonly Axis[]): Axis[] {
  const result = [{ ...axes[0] }];
  for (const next of axes.slice(1)) {
    const last = result[result.length - 1];
    const fits = (a: number, b: number) =>
      (last.size === 1 && a === 0) || (next.size === 1 && b === 0) || a * last.size === b;
    if (fits(last.out, next.out) && fits(last.input, next.input)) {
      last.size *= next.size;
      last.out ||= next.out;
      last.input ||= next.input;
    } else {
      result.push({ ...next });
    }
  }
  return result;
}

/**
 * npyiter_find_buffering_setup, for an output that never needs a buffer. `outer` is the axis that
 * the inner loops are repeated along, and `core` is the number of elements below it. With `cast`, NumPy
 * converts the input in its buffer.
 */
function planLoops(axes: readonly Axis[], cast: boolean) {
  let cost = cast ? 2 : 1;
  let size = axes[0].size;
  let outer = 0;
  let core = 1;
  let bestCost = cost;
  let bestSize = size;
  let reduceAxis = 0;
  let outSingle = 1; // the number of axes that one stride can cover
  let inputSingle = 1;
  for (let d = 1; d < axes.length && reduceAxis === 0 && (size < BUFFER_SIZE || cost === 1); d++) {
    const previous = axes[d - 1];
    const axis = axes[d];
    if (outSingle === d && previous.out * previous.size === axis.out) {
      outSingle++;
    } else {
      if (outSingle === d) cost++;
      if (axis.out === 0 || previous.out === 0) reduceAxis = d;
    }
    if (inputSingle === d) {
      if (previous.input * previous.size === axis.input) inputSingle++;
      else if (!cast) cost++;
    }
    const below = size;
    size *= axis.size;
    const bufferSize = cost > 1 ? Math.min(size, BUFFER_SIZE) : size;
    if (cost * bestSize <= bestCost * bufferSize) {
      bestCost = cost;
      core = below;
      bestSize = size;
      outer = d;
    }
  }
  const usesReduce = reduceAxis !== 0 && outer === reduceAxis;
  const inputRepeats = usesReduce
    && ((inputSingle === outer && !cast) || (axes[outer].input === 0 && inputSingle <= outer));
  const buffered = cast || inputSingle + (inputRepeats ? 1 : 0) <= outer;
  if (buffered && bestSize > BUFFER_SIZE) bestSize = core * Math.floor(BUFFER_SIZE / core);
  return { core, outer, usesReduce, buffered, loopSize: bestSize };
}

// ------------------------------------------------------------------ reduction

/** numpy.add.reduce. The result is in C order, without the reduced axes. */
function addReduce(a: NdArray, reduced: readonly boolean[]): FloatArray {
  const { data, shape } = a;
  const ndim = shape.length;
  const total = shape.reduce((product, n) => product * n, 1);
  const length = shape.reduce((product, n, i) => (reduced[i] ? product : product * n), 1);
  const single = data instanceof Float32Array;
  const result = single ? new Float32Array(length) : new Float64Array(length);
  if (total === 0) return result;

  // The iterator starts with the last axis. Axes of size 1 have stride 0.
  let axes: Axis[] = [];
  for (let i = ndim - 1, step = 1; i >= 0; step *= shape[i--]) {
    const input = shape[i] === 1 ? 0 : a.strides ? a.strides[i] : step;
    axes.push({ size: shape[i], out: 0, input, reduced: reduced[i], index: i });
  }
  if (ndim === 0) axes = [{ size: 1, out: 0, input: 0, reduced: true, index: 0 }];
  sortAxes(axes);
  // NumPy allocates the result in the order of the iterator.
  let step = 1;
  for (const axis of axes) {
    if (axis.reduced || axis.size === 1) continue;
    axis.out = step;
    step *= axis.size;
  }
  const kept = axes.filter((axis) => axis.out !== 0);

  axes = coalesceAxes(axes);
  const { core, outer, usesReduce, buffered, loopSize } = planLoops(axes, !(data instanceof Float32Array || data instanceof Float64Array));
  const [inner] = axes;
  const origin = a.offset ?? 0;
  const inputAt = (index: number) => {
    let position = origin;
    for (const { size, input } of axes) {
      position += (index % size) * input;
      index = Math.floor(index / size);
    }
    return position;
  };
  const outAt = (index: number) => {
    let position = 0;
    for (const { size, out } of axes) {
      position += (index % size) * out;
      index = Math.floor(index / size);
    }
    return position;
  };
  const addLoop = (out: number, source: ArrayLike<number>, start: number, stride: number, n: number) => {
    if (inner.out === 0) {
      result[out] += single ? pairwiseSum32(source, start, n, stride) : pairwiseSum(source, start, n, stride);
    } else {
      for (let i = 0; i < n; i++) result[out + i * inner.out] += source[start + i * stride];
    }
  };

  const buffer = buffered ? new Float64Array(Math.min(loopSize, total)) : undefined;
  for (let index = 0; index < total;) {
    const outerIndex = Math.floor(index / core) % axes[outer].size;
    const count = Math.min(loopSize, core * (axes[outer].size - outerIndex));
    // With usesReduce there is one inner loop for each core, otherwise one for all elements.
    const n = usesReduce ? core : count;
    const out = outAt(index);
    if (buffer) {
      for (let i = 0; i < count;) {
        const run = Math.min(count - i, inner.size - ((index + i) % inner.size));
        const start = inputAt(index + i);
        for (let j = 0; j < run; j++) buffer[i + j] = data[start + j * inner.input];
        i += run;
      }
      for (let i = 0, k = 0; i < count; i += n, k++) addLoop(out + k * axes[outer].out, buffer, i, 1, n);
    } else {
      const start = inputAt(index);
      for (let i = 0, k = 0; i < count; i += n, k++) {
        addLoop(out + k * axes[outer].out, data, start + k * axes[outer].input, inner.input, n);
      }
    }
    index += count;
  }

  // Convert the result to C order if the iterator used another one.
  if (kept.every((axis, i) => i === 0 || kept[i - 1].index > axis.index)) return result;
  kept.sort((x, y) => y.index - x.index);
  const ordered = result.slice();
  for (let i = 0; i < length; i++) {
    let position = 0;
    let rest = i;
    for (const { size, out } of kept) {
      position += (rest % size) * out;
      rest = Math.floor(rest / size);
    }
    ordered[i] = result[position];
  }
  return ordered;
}

type Axes = number | readonly number[] | undefined;
type Result<A> = A extends undefined ? number : FloatArray;

const asArray = (a: NumberArray | NdArray): NdArray => ("shape" in a ? a : { data: a, shape: [a.length] });

function reducedAxes({ shape }: NdArray, axis: Axes): boolean[] {
  const list = typeof axis === "number" ? [axis] : axis;
  return shape.map((_, i) => list === undefined || list.includes(i) || list.includes(i - shape.length));
}

function meanOf(a: NdArray, reduced: readonly boolean[]): FloatArray {
  const out = addReduce(a, reduced);
  const count = a.shape.reduce((product, n, i) => (reduced[i] ? product * n : product), 1);
  for (let i = 0; i < out.length; i++) out[i] /= count;
  return out;
}

/** (a - means)**2, or a**2, as a new array with the axes in the order that NumPy chooses. */
function squares(a: NdArray, reduced: readonly boolean[], means?: FloatArray): NdArray {
  const { data, shape } = a;
  const total = shape.reduce((product, n) => product * n, 1);
  const out = data instanceof Float32Array ? new Float32Array(total) : new Float64Array(total);
  // From the last axis to the first, as in addReduce(). `out` is the stride in `means`.
  const axes: Axis[] = [];
  for (let i = shape.length - 1, step = 1, meanStep = 1; i >= 0; step *= shape[i--]) {
    const input = shape[i] === 1 ? 0 : a.strides ? a.strides[i] : step;
    axes.push({ size: shape[i], out: reduced[i] ? 0 : meanStep, input, reduced: reduced[i], index: i });
    if (!reduced[i]) meanStep *= shape[i];
  }
  sortAxes(axes);
  const strides = new Array<number>(shape.length);
  let step = 1;
  for (const { size, index } of axes) {
    strides[index] = step;
    step *= size;
  }
  const inner = axes[0] ?? { size: 1, out: 0, input: 0 };
  for (let start = 0; start < total; start += inner.size) {
    let position = a.offset ?? 0;
    let meanPosition = 0;
    let rest = start / inner.size;
    for (const { size, input, out: meanStride } of axes.slice(1)) {
      position += (rest % size) * input;
      meanPosition += (rest % size) * meanStride;
      rest = Math.floor(rest / size);
    }
    for (let i = 0; i < inner.size; i++) {
      // Storing the difference first rounds it to float32 if that is the type.
      out[start + i] = data[position + i * inner.input] - (means ? means[meanPosition + i * inner.out] : 0);
      out[start + i] *= out[start + i];
    }
  }
  return { data: out, shape, strides };
}

/** Throws if the numbers added for a result can exceed 2**53, so that it might not be exact. */
function checkExact(a: NdArray, reduced: readonly boolean[]): void {
  const { data, shape } = a;
  if (data instanceof Float32Array || data instanceof Float64Array) return;
  const count = shape.reduce((product, n, i) => (reduced[i] ? product * n : product), 1);
  if (count * 2 ** (8 * data.BYTES_PER_ELEMENT) <= 2 ** 53) return;
  if (addReduce({ ...a, data: Float64Array.from(data, Math.abs) }, reduced).some((x) => x >= 2 ** 53)) {
    throw new RangeError("the integer sum may be too large for a number");
  }
}

const toResult = <A extends Axes>(out: FloatArray, axis: A) => (axis === undefined ? out[0] : out) as Result<A>;

/**
 * numpy.sum(a, axis). A flat array is contiguous and one-dimensional. Without an axis the result is
 * a number. Otherwise it is in C order: Float32Array for float32 input, Float64Array for the rest.
 * Integer and bool (0 or 1) sums that might not be exact as a number throw a RangeError.
 */
export function sum<A extends Axes = undefined>(a: NumberArray | NdArray, axis?: A): Result<A> {
  const array = asArray(a);
  const reduced = reducedAxes(array, axis);
  checkExact(array, reduced);
  return toResult(addReduce(array, reduced), axis as A);
}

/** numpy.mean(a, axis), with the same arguments and result types as sum(). Empty input gives NaN. */
export function mean<A extends Axes = undefined>(a: NumberArray | NdArray, axis?: A): Result<A> {
  const array = asArray(a);
  return toResult(meanOf(array, reducedAxes(array, axis)), axis as A);
}

/** numpy.std(a, axis), with the same arguments and result types as sum(). Not for bool. Empty input gives NaN. */
export function std<A extends Axes = undefined>(a: NumberArray | NdArray, axis?: A): Result<A> {
  const array = asArray(a);
  const reduced = reducedAxes(array, axis);
  const out = meanOf(squares(array, reduced, meanOf(array, reduced)), reduced);
  for (let i = 0; i < out.length; i++) out[i] = Math.sqrt(out[i]);
  return toResult(out, axis as A);
}

/** numpy.average(a, weights=weights) of two flat arrays. The weights must not sum to 0. */
export function average(a: Float64Array, weights: Float64Array): number {
  const total = sum(weights);
  return sum(a.map((x, i) => x * weights[i])) / total;
}

/**
 * numpy.dot(a, b) of two contiguous vectors, float32 if both are Float32Array. Vectors of 2 or 3 values
 * are added in the order of Apple's Accelerate, which NumPy uses. Longer ones can differ in the last digits.
 */
export function dot(a: NumberArray, b: NumberArray): number {
  if (a instanceof Float32Array && b instanceof Float32Array) {
    const f = Math.fround;
    if (a.length === 3) return f(f(f(a[0] * b[0]) + f(a[2] * b[2])) + f(a[1] * b[1]));
    let total = 0;
    for (let i = 0; i < a.length; i++) total = f(total + f(a[i] * b[i]));
    return total;
  }
  let total = 0;
  for (let i = 0; i < a.length; i++) total += a[i] * b[i];
  return total;
}

/**
 * numpy.linalg.norm(a) of a contiguous vector, as a number (see dot()), or numpy.linalg.norm(a, axis=axis)
 * with the same result types as sum(). Not for bool. Squares of integers must stay below 2**53.
 */
export function norm(a: NumberArray): number;
export function norm(a: NdArray, axis: number): FloatArray;
export function norm(a: NumberArray | NdArray, axis?: number): number | FloatArray {
  if (!("shape" in a)) {
    const result = Math.sqrt(dot(a, a));
    return a instanceof Float32Array ? Math.fround(result) : result;
  }
  const reduced = reducedAxes(a, axis);
  const out = addReduce(squares(a, reduced), reduced);
  for (let i = 0; i < out.length; i++) out[i] = Math.sqrt(out[i]);
  return out;
}

/**
 * numpy.cross(a, b) of contiguous rows of 3 values. One vector of 3 values is used for all rows of the
 * other array. Float32Array if both are, as in NumPy.
 */
export function cross(a: FloatArray, b: FloatArray): FloatArray {
  const length = Math.max(a.length, b.length);
  const single = a instanceof Float32Array && b instanceof Float32Array;
  const out = single ? new Float32Array(length) : new Float64Array(length);
  const round = single ? Math.fround : (x: number) => x;
  const stepA = a.length === 3 ? 0 : 3;
  const stepB = b.length === 3 ? 0 : 3;
  for (let i = 0, p = 0, q = 0; i < length; i += 3, p += stepA, q += stepB) {
    out[i] = round(a[p + 1] * b[q + 2]) - round(a[p + 2] * b[q + 1]);
    out[i + 1] = round(a[p + 2] * b[q]) - round(a[p] * b[q + 2]);
    out[i + 2] = round(a[p] * b[q + 1]) - round(a[p + 1] * b[q]);
  }
  return out;
}

/**
 * a @ b, where `inner` is the last size of `a` and the first size of `b`. Both are flat and in C order,
 * and so is the result: Float32Array if both are, as in NumPy. A vector counts as one row of `a` or
 * one column of `b`. Only the last digits can differ from Apple's Accelerate, which NumPy uses: its order
 * depends on the shape. This is its usual one, with fused products. Integers are not supported.
 */
export function matmul(a: FloatArray, b: FloatArray, inner: number): FloatArray {
  const rows = a.length / inner;
  const cols = b.length / inner;
  const single = a instanceof Float32Array && b instanceof Float32Array;
  const out = single ? new Float32Array(rows * cols) : new Float64Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let total = a[r * inner] * b[c];
      if (single) total = Math.fround(total);
      for (let k = 1; k < inner; k++) {
        const x = a[r * inner + k];
        const y = b[k * cols + c];
        // A product of two float32 values is exact in float64.
        total = single ? Math.fround(x * y + total) : fma(x, y, total);
      }
      out[r * cols + c] = total;
    }
  }
  return out;
}

/**
 * numpy.einsum("ij,ij->i", a, b) of contiguous float64 rows of 2 or 3 values. One row is used for all rows
 * of the other array. For "ijk,ijk->ij", pass the flat rows. Other sizes and types are not supported.
 */
export function rowDots(a: Float64Array, b: Float64Array, cols: 2 | 3): Float64Array {
  if (cols !== 2 && cols !== 3) throw new RangeError("rowDots() only supports rows of 2 or 3 values");
  const out = new Float64Array(Math.max(a.length, b.length) / cols);
  const stepA = a.length === cols ? 0 : cols;
  const stepB = b.length === cols ? 0 : cols;
  for (let i = 0, p = 0, q = 0; i < out.length; i++, p += stepA, q += stepB) {
    // NumPy adds in two lanes: values 0 and 2, and value 1.
    const first = a[p] * b[q];
    out[i] = (cols === 3 ? fma(a[p + 2], b[q + 2], first) : first) + a[p + 1] * b[q + 1];
  }
  return out;
}

/**
 * numpy.add.reduceat(a, starts, axis=0) of a float64 (N, cols) array in C order. Each segment goes from its
 * start to the next one, and the last segment to the end. The starts must increase strictly and be valid rows.
 */
export function addReduceat(a: Float64Array, starts: ArrayLike<number>, cols: number): Float64Array {
  const rows = a.length / cols;
  if (!(a instanceof Float64Array) || !Number.isInteger(rows) || starts.length === 0) {
    throw new RangeError("addReduceat() needs float64 rows and at least one start");
  }
  for (let s = 0, previous = -1; s < starts.length; previous = starts[s++]) {
    if (!(Number.isInteger(starts[s]) && starts[s] > previous && starts[s] < rows)) {
      throw new RangeError("addReduceat() needs starts that increase strictly and are valid rows");
    }
  }
  const out = new Float64Array(starts.length * cols);
  for (let s = 0; s < starts.length; s++) {
    const start = starts[s];
    const others = (s + 1 < starts.length ? starts[s + 1] : rows) - start - 1;
    for (let c = 0; c < cols; c++) {
      // Not one pairwise sum: the first value is added last.
      out[s * cols + c] = a[start * cols + c] + pairwiseSum(a, (start + 1) * cols + c, others, cols);
    }
  }
  return out;
}
