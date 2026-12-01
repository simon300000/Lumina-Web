// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// np.linspace, np.interp, np.isclose and np.allclose in the forms Lumina-Layers calls them. Results match
// NumPy 2.5.5 (BSD-3-Clause, https://github.com/numpy/numpy): numpy/_core/function_base.py (linspace),
// numpy/_core/numeric.py (isclose, allclose), numpy/lib/_function_base_impl.py and
// numpy/_core/src/multiarray/compiled_base.c (interp). Arrays are flat typed arrays, as in the other np_*.ts.
//
// Not ported, because no call needs them: float32 start and stop of linspace, retstep, axis, array-valued
// start and stop; the `period` argument and complex fp of interp; 0-d (scalar) x of interp; shapes other than
// the (n, columns) / (n, 1) broadcast that native_svg_adapter.py uses with isclose.

import { ValueError } from "../engine/errors.ts";
import { fma } from "./fma.ts";

// ------------------------------------------------------------------ linspace

/**
 * np.linspace(start, stop, num, endpoint) for float64 start and stop (Python ints and floats, and numpy.float64).
 * The values are `i * step + start` with `step = (stop - start) / div`, the last one set to `stop`; a step
 * of 0 (equal ends, or an underflow) is handled as `(i / div) * delta`.
 */
export function linspace(start: number, stop: number, num = 50, endpoint = true): Float64Array {
  if (num < 0) throw new ValueError(`Number of samples, ${num}, must be non-negative.`);
  const div = endpoint ? num - 1 : num;
  const delta = stop - start;
  const y = new Float64Array(num);
  if (div > 0) {
    const step = delta / div;
    if (step === 0) {
      for (let i = 0; i < num; i++) y[i] = (i / div) * delta;
    } else {
      for (let i = 0; i < num; i++) y[i] = i * step;
    }
  } else {
    for (let i = 0; i < num; i++) y[i] = i * delta;
  }
  for (let i = 0; i < num; i++) y[i] += start;
  if (endpoint && num > 1) y[num - 1] = stop;
  return y;
}

const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

/**
 * np.linspace(start, stop, num, endpoint, dtype=np.int64): the floor of the float64 values, converted to int64
 * as the arm64 reference does: NaN gives 0 and values out of range saturate to -2**63 or 2**63 - 1. (x86 gives
 * -2**63 for both; NumPy also warns, which is not ported.) Python integers as ends must be converted with
 * Number() first, which rounds to nearest like NumPy.
 */
export function linspaceInt64(start: number, stop: number, num = 50, endpoint = true): BigInt64Array {
  const y = linspace(start, stop, num, endpoint);
  const out = new BigInt64Array(y.length);
  for (let i = 0; i < y.length; i++) {
    const value = Math.floor(y[i]);
    if (Number.isNaN(value)) out[i] = 0n;
    else if (value >= 9223372036854775808) out[i] = INT64_MAX;
    else if (value < -9223372036854775808) out[i] = INT64_MIN;
    else out[i] = BigInt(value);
  }
  return out;
}

/**
 * linspaceInt64 for results that are indices or counts: the same integers as Float64Array numbers. It throws a
 * RangeError (not a NumPy error) when a value is not a safe integer (|v| > 2**53 - 1), so it never returns a
 * rounded value. kmeans_quantizer.py:96 can only pass the pixel count of an array in memory and 500,000.
 */
export function linspaceInt64Safe(start: number, stop: number, num = 50, endpoint = true): Float64Array {
  const values = linspaceInt64(start, stop, num, endpoint);
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 9007199254740991n || values[i] < -9007199254740991n) {
      throw new RangeError(`linspaceInt64Safe: ${values[i]} is not a safe integer`);
    }
    out[i] = Number(values[i]);
  }
  return out;
}

// ------------------------------------------------------------------ interp

const LIKELY_IN_CACHE_SIZE = 8;

/** _linear_search of compiled_base.c */
function linearSearch(key: number, arr: Float64Array, len: number, i0: number): number {
  let i = i0;
  while (i < len && key >= arr[i]) i++;
  return i - 1;
}

/** binary_search_with_guess of compiled_base.c: -1 below arr[0], len above arr[len - 1]. */
function binarySearchWithGuess(key: number, arr: Float64Array, len: number, guessIn: number): number {
  let imin = 0;
  let imax = len;
  if (key > arr[len - 1]) return len;
  if (key < arr[0]) return -1;
  if (len <= 4) return linearSearch(key, arr, len, 1);
  let guess = guessIn;
  if (guess > len - 3) guess = len - 3;
  if (guess < 1) guess = 1;
  if (key < arr[guess]) {
    if (key < arr[guess - 1]) {
      imax = guess - 1;
      if (guess > LIKELY_IN_CACHE_SIZE && key >= arr[guess - LIKELY_IN_CACHE_SIZE]) imin = guess - LIKELY_IN_CACHE_SIZE;
    } else {
      return guess - 1;
    }
  } else if (key < arr[guess + 1]) {
    return guess;
  } else if (key < arr[guess + 2]) {
    return guess + 1;
  } else {
    imin = guess + 2;
    if (guess < len - LIKELY_IN_CACHE_SIZE - 1 && key < arr[guess + LIKELY_IN_CACHE_SIZE]) imax = guess + LIKELY_IN_CACHE_SIZE;
  }
  while (imin < imax) {
    const imid = imin + ((imax - imin) >> 1);
    if (key >= arr[imid]) imin = imid + 1;
    else imax = imid;
  }
  return imin - 1;
}

/**
 * a * b + c as the reference's compiler computes `slope * (x - xp[j]) + fp[j]`: one fused multiply-add
 * on arm64. The emulation in fma.ts is exact only for finite operands of moderate size, and falls back to
 * the separate operations elsewhere (within 1 ulp of the fused result unless the two terms cancel).
 */
function fusedMultiplyAdd(a: number, b: number, c: number): number {
  const plain = a * b + c;
  if (!Number.isFinite(plain) || !Number.isFinite(c)) return plain;
  const [p, q] = [Math.abs(a), Math.abs(b)];
  if (p === 0 || q === 0) return plain;
  if (p > 1e120 || p < 1e-120 || q > 1e120 || q < 1e-120 || p * q < 1e-280 || p * q > 1e280) return plain;
  return fma(a, b, c);
}

type Input = ArrayLike<number> | BigInt64Array;

/** numpy.asarray(a, dtype=float64): an int64 array (np.arange) is converted, rounding as C does above 2**53. */
const toFloat64 = (a: Input): Float64Array => (a instanceof BigInt64Array ? Float64Array.from(a, Number) : Float64Array.from(a));

/** np.interp(x, xp, fp, left, right): the results of x for the points xp in ascending order (not checked). */
export function interp(
  x: Input,
  xp: Input,
  fp: Input,
  left?: number,
  right?: number,
): Float64Array {
  const dx = toFloat64(xp);
  const dy = toFloat64(fp);
  const dz = toFloat64(x);
  const lenxp = dx.length;
  const lenx = dz.length;
  if (lenxp === 0 && lenx !== 0) throw new ValueError("array of sample points is empty");
  if (dy.length !== lenxp) throw new ValueError("fp and xp are not of the same length.");
  const out = new Float64Array(lenx);
  if (lenx === 0) return out;
  const lval = left ?? dy[0];
  const rval = right ?? dy[lenxp - 1];
  if (lenxp === 1) {
    for (let i = 0; i < lenx; i++) out[i] = dz[i] < dx[0] ? lval : dz[i] > dx[0] ? rval : dy[0];
    return out;
  }
  let j = 0;
  for (let i = 0; i < lenx; i++) {
    const xv = dz[i];
    if (Number.isNaN(xv)) {
      out[i] = xv;
      continue;
    }
    j = binarySearchWithGuess(xv, dx, lenxp, j);
    if (j === -1) {
      out[i] = lval;
    } else if (j === lenxp) {
      out[i] = rval;
    } else if (j === lenxp - 1) {
      out[i] = dy[j];
    } else if (dx[j] === xv) {
      out[i] = dy[j];
    } else {
      const slope = (dy[j + 1] - dy[j]) / (dx[j + 1] - dx[j]);
      let result = fusedMultiplyAdd(slope, xv - dx[j], dy[j]);
      if (Number.isNaN(result)) {
        result = fusedMultiplyAdd(slope, xv - dx[j + 1], dy[j + 1]);
        if (Number.isNaN(result) && dy[j] === dy[j + 1]) result = dy[j];
      }
      out[i] = result;
    }
  }
  return out;
}

// ------------------------------------------------------------------ isclose, allclose

/** A Python float (a number), or a float64, float32 or int64 array. */
export type Operand = number | ArrayLike<number> | BigInt64Array;

export interface CloseOptions {
  rtol?: Operand;
  atol?: Operand;
  equalNan?: boolean;
  /**
   * The arrays are shaped (n, columns). An operand with n values is shaped (n, 1) and applies to every column,
   * like `atol=tolerance[:, np.newaxis]` in native_svg_adapter.py.
   */
  columns?: number;
}

/** The types NumPy computes in: a Python float is weak and takes the type of the array it meets. */
type Kind = "py" | "f32" | "f64" | "int";

interface Source {
  kind: Kind;
  length: number;
  scalar: boolean;
  at(i: number): number;
}

function source(value: Operand): Source {
  if (typeof value === "number") return { kind: "py", length: 1, scalar: true, at: () => value };
  if (value instanceof BigInt64Array) return { kind: "int", length: value.length, scalar: false, at: (i) => Number(value[i]) };
  const kind: Kind = value instanceof Float32Array ? "f32" : "f64";
  return { kind, length: value.length, scalar: false, at: (i) => value[i] };
}

/** The type of a binary operation. */
function promote(a: Kind, b: Kind): Kind {
  if (a === "py") return b === "py" ? "py" : b === "int" ? "f64" : b;
  if (b === "py") return a === "int" ? "f64" : a;
  if (a === "f32" && b === "f32") return "f32";
  return "f64";
}

const toKind = (v: number, kind: Kind): number => (kind === "f32" ? Math.fround(v) : v);

interface Typed {
  v: number;
  k: Kind;
}

function binary(a: Typed, b: Typed, op: (x: number, y: number) => number): Typed {
  const k = promote(a.k, b.k);
  return { v: toKind(op(toKind(a.v, k), toKind(b.v, k)), k), k };
}

const sub = (a: Typed, b: Typed) => binary(a, b, (x, y) => x - y);
const mul = (a: Typed, b: Typed) => binary(a, b, (x, y) => x * y);
const add = (a: Typed, b: Typed) => binary(a, b, (x, y) => x + y);
const abs = (a: Typed): Typed => ({ v: Math.abs(a.v), k: a.k });

/**
 * np.isclose(a, b, rtol, atol, equal_nan) as `abs(x - y) <= atol + rtol * abs(y)`, finite y, or x == y. Each
 * operation runs in the type NumPy chooses, so float32 arrays are computed in float32. Returns 1 or 0 per
 * element of the broadcast shape.
 */
export function isclose(a: Operand, b: Operand, options: CloseOptions = {}): Uint8Array {
  const { rtol = 1e-5, atol = 1e-8, equalNan = false, columns = 1 } = options;
  const [x, yRaw, tolA, tolR] = [source(a), source(b), source(atol), source(rtol)];
  // y is made inexact: an integer array becomes float64.
  const y: Source = yRaw.kind === "int" ? { ...yRaw, kind: "f64" } : yRaw;
  const sources = [x, y, tolA, tolR];
  const anyArray = sources.some((s) => !s.scalar);
  const size = anyArray ? Math.max(...sources.filter((s) => !s.scalar).map((s) => s.length)) : 1;
  const rows = size / columns;
  const index = (s: Source, i: number): number => {
    if (s.scalar || s.length === 1) return 0;
    if (s.length === size) return i;
    if (columns > 1 && s.length === rows) return Math.floor(i / columns);
    throw new ValueError("operands could not be broadcast together");
  };
  const result = new Uint8Array(anyArray ? size : 1);
  for (let i = 0; i < result.length; i++) {
    const xv: Typed = { v: x.at(index(x, i)), k: x.kind };
    const yv: Typed = { v: y.at(index(y, i)), k: y.kind };
    const av: Typed = { v: tolA.at(index(tolA, i)), k: tolA.kind };
    const rv: Typed = { v: tolR.at(index(tolR, i)), k: tolR.kind };
    const left = abs(sub(xv, yv));
    const right = add(av, mul(rv, abs(yv)));
    const k = promote(left.k, right.k);
    let close = toKind(left.v, k) <= toKind(right.v, k) && Number.isFinite(yv.v);
    const k2 = promote(xv.k, yv.k);
    close = close || toKind(xv.v, k2) === toKind(yv.v, k2);
    if (equalNan) close = close || (Number.isNaN(xv.v) && Number.isNaN(yv.v));
    result[i] = close ? 1 : 0;
  }
  return result;
}

/** np.allclose(a, b, rtol=1e-5, atol=1e-8, equal_nan=False) */
export function allclose(a: Operand, b: Operand, options: CloseOptions = {}): boolean {
  return isclose(a, b, options).every((v) => v === 1);
}
