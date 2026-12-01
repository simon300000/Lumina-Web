// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Float operations of CPython 3.12, including the errors they raise. */

import { OverflowError, ValueError, ZeroDivisionError } from "../engine/errors.ts";

export const TAU = 2 * Math.PI;
/** `math.ulp(1.0)`. */
export const ULP_ONE = 2 ** -52;

const DEGREES_TO_RADIANS = Math.PI / 180;
const RADIANS_TO_DEGREES = 180 / Math.PI;
const DBL_MIN = 2.2250738585072014e-308;

const domainError = () => new ValueError("math domain error");

/** `a / b` for floats. */
export function floatDiv(a: number, b: number): number {
  if (b === 0) throw new ZeroDivisionError("float division by zero");
  return a / b;
}

/** `a % b` for floats. */
export function floatMod(a: number, b: number): number {
  if (b === 0) throw new ZeroDivisionError("float modulo by zero");
  const mod = a % b;
  if (mod === 0) return b < 0 ? -0 : 0;
  return (mod < 0) !== (b < 0) ? mod + b : mod;
}

export const radians = (x: number): number => x * DEGREES_TO_RADIANS;
export const degrees = (x: number): number => x * RADIANS_TO_DEGREES;

export function sqrt(x: number): number {
  if (x < 0) throw domainError();
  return Math.sqrt(x);
}

export function sin(x: number): number {
  if (x === Infinity || x === -Infinity) throw domainError();
  return Math.sin(x);
}

export function cos(x: number): number {
  if (x === Infinity || x === -Infinity) throw domainError();
  return Math.cos(x);
}

export function tan(x: number): number {
  if (x === Infinity || x === -Infinity) throw domainError();
  return Math.tan(x);
}

export function asin(x: number): number {
  if (x < -1 || x > 1) throw domainError();
  return Math.asin(x);
}

export function acos(x: number): number {
  if (x < -1 || x > 1) throw domainError();
  return Math.acos(x);
}

export const atan = (x: number): number => Math.atan(x);
export const atan2 = (y: number, x: number): number => Math.atan2(y, x);

/** `np.sin` and `np.cos`, which return NaN for infinity. */
export const numpySin = (x: number): number => Math.sin(x);
export const numpyCos = (x: number): number => Math.cos(x);

export function log(x: number): number {
  if (x <= 0) throw domainError();
  return Math.log(x);
}

/** Checks what `int(x)`, `round(x)` and `math.ceil(x)` check for a float. */
export function requireFinite(x: number): number {
  if (Number.isNaN(x)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(x)) throw new OverflowError("cannot convert float infinity to integer");
  return x;
}

/** `math.ceil(x)`. */
export const ceil = (x: number): number => Math.ceil(requireFinite(x));

const bits = new DataView(new ArrayBuffer(8));

/** The exponent returned by C `frexp` for a positive finite value. */
function frexpExponent(x: number): number {
  bits.setFloat64(0, x);
  const exponent = (bits.getUint16(0) >> 4) & 0x7ff;
  if (exponent !== 0) return exponent - 1022;
  return frexpExponent(x * 2 ** 64) - 64;
}

/** `ldexp(1.0, e)` for -1074 <= e <= 1023. */
function powerOfTwo(e: number): number {
  bits.setBigUint64(0, e >= -1022 ? BigInt(e + 1023) << 52n : 1n << BigInt(e + 1074));
  return bits.getFloat64(0);
}

/** The upper half of the bits of `x` (Veltkamp). */
function upperHalf(x: number): number {
  const t = x * 134217729;
  return t - (t - x);
}

/** The rounding error of `x * x`, given `square = x * x` (Dekker). */
function squareError(x: number, square: number): number {
  const high = upperHalf(x);
  const low = x - high;
  return high * high - square + 2 * high * low + low * low;
}

/** The rounding error of `a + b`, given `sum = a + b` (Knuth). */
function sumError(a: number, b: number, sum: number): number {
  const part = sum - a;
  return a - (sum - part) + (b - part);
}

/**
 * `a * b + c` with one rounding, as compiled C code calculates it on arm64 (Boldo and Melquiond). Results that
 * are not finite, and products that underflow or overflow, are rounded twice.
 */
export function fma(a: number, b: number, c: number): number {
  const product = a * b;
  const aHigh = upperHalf(a);
  const aLow = a - aHigh;
  const bHigh = upperHalf(b);
  const bLow = b - bHigh;
  const productError = aHigh * bHigh - product + aHigh * bLow + aLow * bHigh + aLow * bLow;
  const middle = c + productError;
  const high = product + middle;
  const low1 = sumError(c, productError, middle);
  const low2 = sumError(product, middle, high);
  let low = low1 + low2;
  const error = sumError(low1, low2, low);
  if (!Number.isFinite(high + low + error)) return product + c;
  if (error !== 0) {
    // Round the sum of the low parts to odd, so that the last addition rounds correctly.
    bits.setFloat64(0, low);
    const value = bits.getBigInt64(0);
    if ((value & 1n) === 0n) {
      bits.setBigInt64(0, value + (error > 0 === low > 0 ? 1n : -1n));
      low = bits.getFloat64(0);
    }
  }
  return high + low;
}

/** `math.hypot(x, y)`: the compensated algorithm of CPython 3.10 and later. `Math.hypot` rounds differently. */
export function hypot(x: number, y: number): number {
  let a = Math.abs(x);
  let b = Math.abs(y);
  if (a === Infinity || b === Infinity) return Infinity;
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  const max = a > b ? a : b;
  if (max === 0) return max;
  const exponent = frexpExponent(max);
  if (exponent < -1023) return DBL_MIN * hypot(a / DBL_MIN, b / DBL_MIN);
  const scale = powerOfTwo(-exponent);
  a *= scale;
  b *= scale;

  const aSquare = a * a;
  const sum1 = 1 + aSquare;
  let fraction1 = squareError(a, aSquare);
  let fraction2 = 1 - sum1 + aSquare;
  const bSquare = b * b;
  const sum2 = sum1 + bSquare;
  fraction1 += squareError(b, bSquare);
  fraction2 += sum1 - sum2 + bSquare;

  const h = Math.sqrt(sum2 - 1 + (fraction1 + fraction2));
  const minusSquare = -h * h;
  const sum3 = sum2 + minusSquare;
  fraction1 -= squareError(h, h * h);
  fraction2 += sum2 - sum3 + minusSquare;
  const correction = sum3 - 1 + (fraction1 + fraction2);
  return (h + correction / (2 * h)) / scale;
}

/** `abs(complex(re, im))`. */
export function complexAbs(re: number, im: number): number {
  const result = hypot(re, im);
  if (result === Infinity && Number.isFinite(re) && Number.isFinite(im)) {
    throw new OverflowError("absolute value too large");
  }
  return result;
}
