// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Correctly rounded atan2 for float64 and float32, with only + - * / and integers.
//
// Math.atan2 may differ in the last bit between browsers. This atan2 gives the same bits in all of them. It does
// NOT give the same bits as the original: upstream uses the macOS math library, whose atan2 is not correctly
// rounded and has no public source. A different last bit can select another branch or colour. Such a difference
// is a failure, not a rounding error (see web/test/lib/color_branches.test.ts).
//
// Each result comes from an interval that contains the exact value, and is only returned if both ends round to it.
// Rounding is monotonic, so the exact value then rounds to it as well. The fast path computes the interval with
// pairs of doubles. If it cannot decide, the exact path uses integers and doubles its precision until it can.
// That always ends: for finite y and x other than 0, y/x is a nonzero rational number, so the tangent of the
// result is algebraic and not 0. By the Lindemann-Weierstrass theorem, the result is then not algebraic, so it
// is neither a representable number nor the midpoint of two. Its distance to the nearest midpoint is above 0,
// and the interval becomes shorter than that. This also holds for subnormal results (see exactAtan2()).

// ------------------------------------------------------------------ integers

export const FLOAT64 = { precision: 53, smallest: -1074 };
const FLOAT32 = { precision: 24, smallest: -149 };
type Format = typeof FLOAT64;

const view = new DataView(new ArrayBuffer(8));

function bitLength(value: bigint): number {
  if (value === 0n) return 0;
  const hex = value.toString(16);
  return hex.length * 4 - Math.clz32(Number.parseInt(hex[0], 16)) + 28;
}

/** 2**exponent from its bits, for -1074 <= exponent <= 1023. */
export function powerOfTwo(exponent: number): number {
  view.setBigUint64(0, exponent >= -1022 ? BigInt(exponent + 1023) << 52n : 1n << BigInt(exponent + 1074));
  return view.getFloat64(0);
}

/** value * 2**-bits for value >= 0, rounded to nearest with ties to even. The result is exact as a double. */
export function roundTo(value: bigint, bits: number, { precision, smallest }: Format): number {
  const exponent = Math.max(bitLength(value) - bits - precision, smallest);
  const shift = bits + exponent;
  if (shift <= 0) return Number(value << BigInt(-shift)) * powerOfTwo(exponent);
  let result = value >> BigInt(shift);
  const rest = value - (result << BigInt(shift));
  const half = 1n << BigInt(shift - 1);
  if (rest > half || (rest === half && (result & 1n) === 1n)) result++;
  return Number(result) * powerOfTwo(exponent);
}

/** Integers with value = result[0] * 2**result[1], for finite value > 0. */
export function decode(value: number): [bigint, number] {
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const exponent = Number(bits >> 52n);
  const fraction = bits & 0xfffffffffffffn;
  return exponent === 0 ? [fraction, -1074] : [fraction | 0x10000000000000n, exponent - 1075];
}

function squareRoot(value: bigint, atLeastRoot: bigint): bigint {
  for (let root = atLeastRoot; ; ) {
    const next = (root + value / root) >> 1n;
    if (next >= root) return root;
    root = next;
  }
}

/**
 * atan(num/den) * 2**bits for 0 < num <= den, with an error of less than errorOf(bits).
 *
 * In units of 2**-bits: x has an error below 1. Halving the angle, x -> x / (1 + sqrt(1 + x*x)), has a derivative of
 * at most 1/2. The square root is less than 1 too small, which changes the new x by less than 1/4, and the
 * division by less than 1. If the error is below 2.5 before, it is below 1.25 + 0.25 + 1 = 2.5 afterwards. Seven halvings
 * are enough for x <= 2**-6, because tan(pi/4 / 2**7) is below 0.0062. In the series, the error of a power stays
 * below 2, because it is multiplied by x*x <= 2**-12, and each division adds less than 1. There are at most
 * bits/12 + 2 terms, with less than 3 each, and the omitted terms are below 3. With the error of x, the sum has an
 * error below 12 + bits/4, and the final shift multiplies it by at most 2**7.
 */
function atanInteger(num: bigint, den: bigint, bits: number): bigint {
  const shift = BigInt(bits);
  const one = 1n << shift;
  let x = (num << shift) / den;
  let halvings = 0n;
  while (x > one >> 6n) {
    const root = squareRoot((one << shift) + x * x, one << 1n);
    x = (x << shift) / (one + root);
    halvings++;
  }
  const square = (x * x) >> shift;
  let sum = 0n;
  let power = x;
  for (let n = 1n; power !== 0n; n += 2n) {
    sum += (n & 2n) === 0n ? power / n : -(power / n);
    power = (power * square) >> shift;
  }
  return sum << halvings;
}

/** 2**7 * (16 + bits/4), which is above the 2**7 * (12 + bits/4) needed */
const errorOf = (bits: number): bigint => BigInt(2048 + 32 * bits);

const piCache = new Map<number, bigint>();

/** pi * 2**bits, with an error below 4 * errorOf(bits). */
function piInteger(bits: number): bigint {
  let pi = piCache.get(bits);
  if (pi === undefined) {
    pi = 4n * atanInteger(1n, 1n, bits);
    piCache.set(bits, pi);
  }
  return pi;
}

/** pi * numerator / 4, correctly rounded. */
function quarterPi(numerator: bigint, format: Format): number {
  for (let bits = 128; ; bits *= 2) {
    const value = (piInteger(bits) * numerator) >> 2n;
    const error = errorOf(bits) * numerator + 1n;
    const low = roundTo(value - error, bits, format);
    if (low === roundTo(value + error, bits, format)) return low;
  }
}

const QUARTERS_64 = [1n, 2n, 3n, 4n].map((k) => quarterPi(k, FLOAT64));
const QUARTERS_32 = [1n, 2n, 3n, 4n].map((k) => quarterPi(k, FLOAT32));

/** The result for |y| and finite y and x other than 0. */
function exactMagnitude(y: number, x: number, format: Format): number {
  let [a, yExponent] = decode(Math.abs(y));
  let [b, xExponent] = decode(Math.abs(x));
  if (yExponent > xExponent) a <<= BigInt(yExponent - xExponent);
  else b <<= BigInt(xExponent - yExponent);
  const steep = a > b;
  const [num, den] = steep ? [b, a] : [a, b];
  // A result that is close to 0 needs more bits to have any significant bits at all. If y/x is exactly a midpoint
  // between two subnormal numbers q, the result is below q by less than q**3, and this needs about 3300 bits.
  let bits = 128 + (steep || x < 0 ? 0 : Math.max(0, bitLength(den) - bitLength(num)));
  for (; ; bits *= 2) {
    let angle = atanInteger(num, den, bits);
    // Enough for the angle (1), pi (4) or pi/2 (2, and less than 1 unit for its shift).
    const error = 6n * errorOf(bits);
    if (steep) angle = (piInteger(bits) >> 1n) + (x < 0 ? angle : -angle);
    else if (x < 0) angle = piInteger(bits) - angle;
    const low = roundTo(angle > error ? angle - error : 0n, bits, format);
    if (low === roundTo(angle + error, bits, format)) return low;
  }
}

/** atan2 for the inputs that IEEE 754 and C list separately: NaN, zeros and infinities. Otherwise undefined. */
function special(y: number, x: number, single: boolean): number | undefined {
  if (y !== y || x !== x) return NaN;
  const finite = y - y === 0 && x - x === 0;
  if (finite && y !== 0 && x !== 0) return undefined;
  const [quarter, half, threeQuarters, pi] = single ? QUARTERS_32 : QUARTERS_64;
  const negativeX = x < 0 || Object.is(x, -0);
  let result: number;
  if (y === 0) result = negativeX ? pi : 0;
  else if (x === 0 || x - x === 0) result = half;
  else if (y - y === 0) result = negativeX ? pi : 0;
  else result = negativeX ? threeQuarters : quarter;
  return y < 0 || Object.is(y, -0) ? -result : result;
}

/** atan2(y, x), always on the exact path. For `single`, y and x are float32 values and the result is too. */
export function exactAtan2(y: number, x: number, single: boolean): number {
  const known = special(y, x, single);
  if (known !== undefined) return known;
  const result = exactMagnitude(y, x, single ? FLOAT32 : FLOAT64);
  return y < 0 ? -result : result;
}

// ------------------------------------------------------------------ fast path
// u is 2**-53. The sum, product and quotient of two doubles have a relative error of at most u, because none of
// them overflows or is subnormal here: both inputs are between 2**-300 and 2**300, and their quotient is at least
// 2**-60. "Exact" sums and products (TwoSum, FastTwoSum, TwoProduct) return the rounding error as a second double.

/** The constant as a pair of doubles, high and low. Its error is at most u times the low part, plus 2**-180. */
function pair(value: bigint, bits: number): [number, number] {
  const high = roundTo(value, bits, FLOAT64);
  const [mantissa, exponent] = decode(high);
  const rest = value - (mantissa << BigInt(bits + exponent));
  const low = roundTo(rest < 0n ? -rest : rest, bits, FLOAT64);
  return [high, rest < 0n ? -low : low];
}

const CONSTANT_BITS = 200;
const [PI_HIGH, PI_LOW] = pair(piInteger(CONSTANT_BITS), CONSTANT_BITS);
const [HALF_PI_HIGH, HALF_PI_LOW] = pair(piInteger(CONSTANT_BITS) >> 1n, CONSTANT_BITS);
/** atan(i / 64) */
const TABLE_HIGH = new Float64Array(65);
const TABLE_LOW = new Float64Array(65);
for (let i = 1; i <= 64; i++) {
  [TABLE_HIGH[i], TABLE_LOW[i]] = pair(atanInteger(BigInt(i), 64n, CONSTANT_BITS), CONSTANT_BITS);
}

const LARGEST = powerOfTwo(300);
const SMALLEST = powerOfTwo(-300);
const SMALLEST_QUOTIENT = powerOfTwo(-60);
const RELATIVE_ERROR = powerOfTwo(-63);
const ABSOLUTE_ERROR = powerOfTwo(-96);
const BELOW_ONE = 1 - powerOfTwo(-52);
const ABOVE_ONE = 1 + powerOfTwo(-52);

/** The exact value of a * b - product, for product = a * b as a double (Dekker and Veltkamp). */
export function productError(a: number, b: number, product: number): number {
  const p = 134217729 * a;
  const a1 = p - (p - a);
  const a2 = a - a1;
  const q = 134217729 * b;
  const b1 = q - (q - b);
  const b2 = b - b1;
  return a1 * b1 - product + a1 * b2 + a2 * b1 + a2 * b2;
}

/**
 * The correctly rounded result for |y| and |x|, or -1 if it cannot be decided.
 *
 * With n = min, d = max and c = i/64 closest to n/d: atan(n/d) = atan(c) + atan(t) with t = (n - c*d) / (d + c*n).
 * As |n/d - c| <= 2**-7 + 2**-52, |t| < 2**-6.99 and t*t < 2**-13.98. All errors below are upper limits.
 *
 * 1. n - c*d. The product and the difference are exact pairs. Only the sum of their two small parts, which are
 *    below 2*u*d together, is rounded: an error of 2*u*u*d. After division by at least d, it is 2*u*u for t.
 *    For i = 0, n is exact.
 * 2. d + c*n. In the same way, the error is 3*u*u*d, so t has a relative error of 3*u*u.
 * 3. t = q1 + q2. q1 is the rounded quotient of the high parts, so its remainder is a double and is computed
 *    exactly. Adding the two low parts gives an error of 12*u*u relative to the numerator. With the rounded
 *    q2 (4*u*u) and the low part of the denominator missing in q2 (8*u*u), t has a relative error below 40*u*u
 *    with step 2, and 2*u*u from step 1. FastTwoSum is exact because |q2| <= |q1|.
 * 4. atan(t) = t + t*z*(-1/3 + z/5 - z*z/7 + z*z*z/9) - ... with z = t*t. The first omitted term, t * z**5 / 11, is
 *    below 2**-73 * |t| and limits the error of the alternating series. The correction is below 2**-15.5 * |t|.
 *    Its relative error is below 9*u: 3*u from z, 1*u from using the high part of t, 3*u from the polynomial
 *    (its terms after -1/3 are below 2**-14) and 2*u from the two products. This is below 2**-65.3 * |t|.
 * 5. The sums. Adding the high parts is exact. Up to five sums of small parts are rounded. These parts are below
 *    2**-15.5 * |t| + 2**-49, so the errors are below 2**-66.1 * |t| + 2**-99.6. The constants add less than
 *    2**-103. With i = 0 and neither pi nor pi/2, no constant is used: each sum with 0 is exact, and only
 *    the relative part remains, because the small parts are then below 2**-15.4 * |t|.
 *
 * The total is below 2**-64.6 * |t| + 2**-99.4, and below 2**-64.6 * |t| if there are no constants. The limits
 * used are 2**-63 * |t| + 2**-96, and 2**-63 * |t|. What is left of them is far more than the rounding errors
 * of `low - error` and `low + error`, which are below 2**-104, or below 2**-105 * |t| without constants
 * (|low| is at most half a unit in the last place of `high`).
 *
 * float32: `from` and `to` are the ends of the interval, rounded to float64. Multiplied by 1 -+ 2**-52, they are
 * outside the interval. If both round to the same float32, so does the exact value, and it is only rounded
 * once. Without this step, the exact value could be rounded to a float32 midpoint first.
 */
function fastMagnitude(y: number, x: number, negativeX: boolean, single: boolean): number {
  const steep = y > x;
  const n = steep ? x : y;
  const d = steep ? y : x;
  if (!(n >= SMALLEST && d <= LARGEST && n >= d * SMALLEST_QUOTIENT)) return -1;
  const i = Math.floor((n / d) * 64 + 0.5);

  let numHigh = n;
  let numLow = 0;
  let denHigh = d;
  let denLow = 0;
  if (i !== 0) {
    const c = i / 64;
    // n - c*d
    let product = c * d;
    let sum = n - product;
    let part = sum - n;
    let rest = n - (sum - part) - (product + part) - productError(c, d, product);
    numHigh = sum + rest;
    part = numHigh - sum;
    numLow = sum - (numHigh - part) + (rest - part);
    // d + c*n
    product = c * n;
    sum = d + product;
    part = sum - d;
    rest = d - (sum - part) + (product - part) + productError(c, n, product);
    denHigh = sum + rest;
    denLow = rest - (denHigh - sum);
  }

  const q1 = numHigh / denHigh;
  const product = q1 * denHigh;
  const remainder = numHigh - product - productError(q1, denHigh, product);
  const q2 = (remainder + numLow - q1 * denLow) / denHigh;
  const t = q1 + q2;
  const tLow = q2 - (t - q1);

  const z = t * t;
  const correction = t * z * (-1 / 3 + z * (1 / 5 + z * (-1 / 7 + z * (1 / 9))));

  // atan(c) + atan(t)
  let high = TABLE_HIGH[i] + t;
  let part = high - TABLE_HIGH[i];
  let low = TABLE_HIGH[i] - (high - part) + (t - part) + (TABLE_LOW[i] + (tLow + correction));
  let constants = i !== 0;
  if (steep || negativeX) {
    // pi/2 - angle (x > 0), pi/2 + angle (x < 0), or pi - angle
    constants = true;
    const base = steep ? HALF_PI_HIGH : PI_HIGH;
    const baseLow = steep ? HALF_PI_LOW : PI_LOW;
    if (!(steep && negativeX)) {
      high = -high;
      low = -low;
    }
    const sum = base + high;
    part = sum - base;
    low = base - (sum - part) + (high - part) + (baseLow + low);
    high = sum;
  }
  const result = high + low;
  low -= result - high;

  const error = Math.abs(t) * RELATIVE_ERROR + (constants ? ABSOLUTE_ERROR : 0);
  const from = result + (low - error);
  const to = result + (low + error);
  if (!single) return from === to ? from : -1;
  const rounded = Math.fround(from * BELOW_ONE);
  return rounded === Math.fround(to * ABOVE_ONE) ? rounded : -1;
}

let exactCalls = 0;

/** How often atan2() and atan2f() have used the exact path, for measurements. */
export const exactPathCount = (): number => exactCalls;

function compute(y: number, x: number, single: boolean): number {
  const known = special(y, x, single);
  if (known !== undefined) return known;
  let result = fastMagnitude(Math.abs(y), Math.abs(x), x < 0, single);
  if (result < 0) {
    exactCalls++;
    result = exactMagnitude(y, x, single ? FLOAT32 : FLOAT64);
  }
  return y < 0 ? -result : result;
}

/** The correctly rounded float64 atan2(y, x). */
export function atan2(y: number, x: number): number {
  return compute(y, x, false);
}

/** The correctly rounded float32 atan2(y, x) of two float32 values. */
export function atan2f(y: number, x: number): number {
  return compute(Math.fround(y), Math.fround(x), true);
}
