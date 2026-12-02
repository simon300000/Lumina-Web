// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * 3x3 matrices, stored row by row, with the rounding of NumPy 2.5.5 on macOS arm64 (Accelerate). The formulas
 * were found by comparing every candidate with the reference, and tests compare all bits:
 * - matrix @ matrix: fma(a2, b2, fma(a1, b1, a0 * b0));
 * - matrix @ vector: a0 * b0 + a1 * b1 + a2 * b2 without fused operations;
 * - matrix @ points (3 rows): the columns are calculated in groups of four without fused operations, and the
 *   remaining columns as for a matrix. A single column is a vector;
 * - inv: LU decomposition with row exchanges. The rows below a pivot are multiplied by its reciprocal, unless
 *   it is subnormal, and updated with fused operations. The forward substitution has none. The backward
 *   substitution first adds up all products with fused operations, subtracts the sum, and multiplies by the
 *   reciprocal of the pivot.
 */

import { LinAlgError } from "../../engine/errors.ts";
import { fma } from "../../lib/fma.ts";
import { pyFloatFromString, pyStrip } from "../../lib/py_builtins.ts";
import { numpyCos, numpySin, radians } from "../../lib/py_math.ts";
import { GEOSException, type Geometry, Polygon, affineTransform } from "../../wasm/geos.ts";
import { WS, splitNumbers } from "./legacy_support.ts";

export type Matrix3 = Float64Array;

export const identity = (): Matrix3 => Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1);

const bits = new DataView(new ArrayBuffer(8));

/** A finite number as an integer times a power of two. */
function decompose(value: number): [bigint, number] {
  bits.setFloat64(0, value);
  const word = bits.getBigUint64(0);
  const exponent = Number((word >> 52n) & 0x7ffn);
  const fraction = word & 0xfffffffffffffn;
  const size = exponent === 0 ? fraction : fraction | (1n << 52n);
  return [word >> 63n ? -size : size, Math.max(exponent, 1) - 1075];
}

/** fma() for values that are too large or too small for the fast version. All must be finite. */
function exactFma(a: number, b: number, c: number): number {
  const [am, ae] = decompose(a);
  const [bm, be] = decompose(b);
  const [cm, ce] = decompose(c);
  const exponent = Math.min(ae + be, ce);
  const sum = am * bm * (1n << BigInt(ae + be - exponent)) + cm * (1n << BigInt(ce - exponent));
  if (sum === 0n) return a * b + c;
  let size = sum < 0n ? -sum : sum;
  const drop = Math.max(size.toString(2).length - 53, -1074 - exponent);
  if (drop > 0) {
    const shift = BigInt(drop);
    const rest = size & ((1n << shift) - 1n);
    const half = 1n << (shift - 1n);
    size >>= shift;
    if (rest > half || (rest === half && (size & 1n) === 1n)) size += 1n;
  } else if (drop < 0) {
    size <<= BigInt(-drop);
  }
  const power = exponent + drop;
  // Two factors, because 2 ** power alone can overflow or underflow.
  const result = power > 900 ? Number(size) * 2 ** 900 * 2 ** (power - 900) : Number(size) * 2 ** power;
  return sum < 0n ? -result : result;
}

const inRange = (value: number): boolean => value > 1e-250 && value < 1e250;

/** `a * b + c` with one rounding, for all values. */
export function fused(a: number, b: number, c: number): number {
  if (a === 0 || b === 0 || !Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return a * b + c;
  const size = Math.abs(c);
  if (inRange(Math.abs(a * b)) && inRange(Math.abs(a)) && inRange(Math.abs(b)) && (size === 0 || inRange(size))) {
    return fma(a, b, c);
  }
  return exactFma(a, b, c);
}

/** `a @ b`. */
export function multiply(a: Matrix3, b: Matrix3): Matrix3 {
  const out = new Float64Array(9);
  for (let i = 0; i < 9; i += 3) {
    for (let j = 0; j < 3; j += 1) {
      out[i + j] = fused(a[i + 2]!, b[6 + j]!, fused(a[i + 1]!, b[3 + j]!, a[i]! * b[j]!));
    }
  }
  return out;
}

/** `a @ np.array([x, y, 1.0])`, without the last value. */
export function transformPoint(a: Matrix3, x: number, y: number): [number, number] {
  return [a[0]! * x + a[1]! * y + a[2]!, a[3]! * x + a[4]! * y + a[5]!];
}

/** `(a @ points.T).T` for rows [x, y, w]. */
export function transformRows(a: Matrix3, rows: Float64Array): Float64Array {
  const count = rows.length / 3;
  const plain = count === 1 ? 1 : count - (count % 4);
  const out = new Float64Array(rows.length);
  for (let k = 0; k < count; k += 1) {
    const x = rows[3 * k]!;
    const y = rows[3 * k + 1]!;
    const w = rows[3 * k + 2]!;
    for (let i = 0; i < 3; i += 1) {
      const [p, q, r] = [a[3 * i]!, a[3 * i + 1]!, a[3 * i + 2]!];
      out[3 * k + i] = k < plain ? p * x + q * y + r * w : fused(r, w, fused(q, y, p * x));
    }
  }
  return out;
}

/** `np.linalg.inv(matrix)`. */
export function inverse(matrix: Matrix3): Matrix3 {
  const a = Array.from({ length: 3 }, (_, i) => Array.from(matrix.subarray(3 * i, 3 * i + 3)));
  const b = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let k = 0; k < 3; k += 1) {
    let pivot = k;
    for (let i = k + 1; i < 3; i += 1) if (Math.abs(a[i]![k]!) > Math.abs(a[pivot]![k]!)) pivot = i;
    if (a[pivot]![k] === 0) throw new LinAlgError("Singular matrix");
    [a[k], a[pivot]] = [a[pivot]!, a[k]!];
    [b[k], b[pivot]] = [b[pivot]!, b[k]!];
    const value = a[k]![k]!;
    const subnormal = Math.abs(value) < 2 ** -1022;
    for (let i = k + 1; i < 3; i += 1) {
      const factor = subnormal ? a[i]![k]! / value : a[i]![k]! * (1 / value);
      a[i]![k] = factor;
      for (let j = k + 1; j < 3; j += 1) a[i]![j] = fused(-factor, a[k]![j]!, a[i]![j]!);
    }
  }
  const out = new Float64Array(9);
  for (let j = 0; j < 3; j += 1) {
    const x = [b[0]![j]!, b[1]![j]!, b[2]![j]!];
    for (let k = 0; k < 3; k += 1) {
      for (let i = k + 1; i < 3; i += 1) x[i] = x[i]! - a[i]![k]! * x[k]!;
    }
    for (let k = 2; k >= 0; k -= 1) {
      let sum = 0;
      for (let i = k + 1; i < 3; i += 1) sum = fused(a[k]![i]!, x[i]!, sum);
      x[k] = (x[k]! - sum) * (1 / a[k]![k]!);
      out[3 * k + j] = x[k]!;
    }
  }
  return out;
}

/** Shapely makes new rings, and GEOS does not accept a ring whose first point has NaN. */
function checkRings(geometry: Geometry): void {
  if (geometry instanceof Polygon) {
    if (geometry.rings.some((ring) => Number.isNaN(ring[0]) || Number.isNaN(ring[1]))) {
      throw new GEOSException("IllegalArgumentException: Points of LinearRing do not form a closed linestring");
    }
  } else if ("geoms" in geometry) {
    geometry.geoms.forEach(checkRings);
  }
}

/** `affinity.affine_transform` with the matrix. */
export function transform(geometry: Geometry, m: Matrix3): Geometry {
  const result = affineTransform(geometry, [m[0]!, m[1]!, m[3]!, m[4]!, m[2]!, m[5]!]);
  checkRings(result);
  return result;
}

const TRANSFORM = new RegExp(`(matrix|translate|scale|rotate|skewX|skewY)[${WS}]*\\(([^)]*)\\)`, "g");

/** Parse an SVG `transform` attribute into a 3x3 affine matrix. */
export function parseSvgTransform(text: string | null): Matrix3 {
  let result = identity();
  if (!text) return result;
  for (const [, name, list] of text.matchAll(TRANSFORM)) {
    const args = splitNumbers(pyStrip(list!)).map(pyFloatFromString);
    const [first, second, third] = args;
    const m = identity();
    if (name === "translate") {
      m[2] = first ?? 0;
      m[5] = second ?? 0;
    } else if (name === "scale") {
      m[0] = first ?? 1;
      m[4] = second ?? m[0];
    } else if (name === "rotate") {
      const angle = radians(first ?? 0);
      const cos = numpyCos(angle);
      const sin = numpySin(angle);
      m[0] = cos;
      m[1] = -sin;
      m[3] = sin;
      m[4] = cos;
      if (third !== undefined) {
        m[2] = second! - cos * second! + sin * third;
        m[5] = third - sin * second! - cos * third;
      }
    } else if (name === "matrix" && args.length >= 6) {
      [m[0], m[3], m[1], m[4], m[2], m[5]] = args as [number, number, number, number, number, number];
    } else if (name === "skewX" && first !== undefined) {
      m[1] = Math.tan(radians(first));
    } else if (name === "skewY" && first !== undefined) {
      m[3] = Math.tan(radians(first));
    }
    result = multiply(result, m);
  }
  return result;
}
