// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Correctly rounded float64 x**7 for x >= 0, with only + - * and integers. Only for colormath's delta_e_cie2000 in
// color_diff.ts: it is not a general pow, and other formulas must not use it without their own tests.
//
// Math.pow may differ in the last bits between browsers (WebKit does), and these bits can select another hue branch.
// This function gives the same bits in all of them, but NOT always those of the original: NumPy on macOS is not
// always correctly rounded. Such a difference must still not change any branch or choice.
import { decode, FLOAT64, powerOfTwo, productError, roundTo } from './atan2.ts';

const SMALLEST = powerOfTwo(-100);
const LARGEST = powerOfTwo(100);
const ERROR = powerOfTwo(-101);

/**
 * x**7 from integers, for x >= 0 or NaN. It has no loop: a finite x is m * 2**e, so m**7 * 2**(7*e) is exact, and it
 * is rounded once, with ties to even. roundTo() also handles subnormal results, and its final product gives
 * infinity if the rounded value is too large.
 */
export function exactPow7(x: number): number {
  if (x !== x || x === 0) return x;
  if (x > powerOfTwo(150)) return Infinity; // above 2**1050
  if (x < powerOfTwo(-160)) return 0; // below 2**-1120
  const [mantissa, exponent] = decode(x);
  const square = mantissa * mantissa;
  return roundTo(square * square * square * mantissa, -7 * exponent, FLOAT64);
}

let exactCalls = 0;

/** How often pow7() has used the exact path, for measurements. */
export const exactPow7Count = (): number => exactCalls;

/**
 * x**7 for x >= 0 or NaN, correctly rounded.
 *
 * The fast path is for 2**-100 <= x <= 2**100. Nothing overflows or becomes subnormal there, and the error of a
 * product is exact (productError()). u is 2**-53. Each power is a pair: `high` is the rounded sum of both parts, so
 * |low| <= u * high, and FastTwoSum gives `low` exactly, because the correction is smaller than the product. Errors
 * are relative to the result and rounded up, which covers terms in u**3.
 * 1. x**2: exact.
 * 2. x**3 = x**2 * x. low * x (rounded) has an error of u*u. Adding it to the product error (2*u together) adds
 *    2*u*u. Total: below 3.1*u*u.
 * 3. x**6 = (x**3)**2. The omitted low * low is below u*u, rounding 2 * high * low adds 2*u*u, and adding it to the
 *    product error (3*u together) adds 3*u*u. With twice the error of step 2 (6.2*u*u), the total is below 12.3*u*u.
 * 4. x**7 = x**6 * x, as in step 2. The total is below 15.5*u*u < 16*u*u = 2**-102.
 *
 * The limit used is 2**-101 * high. What is left of it (16*u*u) is far more than the rounding errors of
 * `low - error` and `low + error` (below 1.1*u*u). If both ends of the interval round to the same number, so does
 * the exact value, because rounding is monotonic. Otherwise, for example for every tie, exactPow7() is used.
 */
export function pow7(x: number): number {
  if (x >= SMALLEST && x <= LARGEST) {
    // x**2
    let high = x * x;
    let low = productError(x, x, high);
    // x**3
    let product = high * x;
    let rest = productError(high, x, product) + low * x;
    high = product + rest;
    low = rest - (high - product);
    // x**6
    product = high * high;
    rest = productError(high, high, product) + 2 * high * low;
    high = product + rest;
    low = rest - (high - product);
    // x**7
    product = high * x;
    rest = productError(high, x, product) + low * x;
    high = product + rest;
    low = rest - (high - product);

    const error = high * ERROR;
    const result = high + (low - error);
    if (result === high + (low + error)) return result;
  }
  exactCalls++;
  return exactPow7(x);
}
