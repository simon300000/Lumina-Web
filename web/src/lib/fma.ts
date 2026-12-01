// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

const f64 = new Float64Array(1);
const u64 = new BigUint64Array(f64.buffer);

/** Adds two numbers and rounds an inexact result to the neighbor whose last bit is odd. */
function addRoundToOdd(a: number, b: number): number {
  const sum = a + b;
  const t = sum - a;
  const error = a - (sum - t) + (b - t);
  if (error === 0) return sum;
  f64[0] = sum;
  if (u64[0] & 1n) return sum;
  // Step toward the exact value: away from zero when the error has the sign of the sum.
  u64[0] += error > 0 === sum > 0 ? 1n : -1n;
  return f64[0];
}

// ------------------------------------------------------------------ exact, for every finite input

const FRACTION = 0xfffffffffffffn;
const HIDDEN_BIT = 0x10000000000000n;

/** |x| of a finite x as integer * 2**scale. */
function split(x: number): [integer: bigint, scale: number] {
  f64[0] = Math.abs(x);
  const bits = u64[0];
  const exponent = Number(bits >> 52n);
  return exponent === 0 ? [bits, -1074] : [(bits & FRACTION) | HIDDEN_BIT, exponent - 1075];
}

/** 2**e for -1074 <= e <= 1023. */
function powerOfTwo(e: number): number {
  u64[0] = e >= -1022 ? BigInt(e + 1023) << 52n : 1n << BigInt(e + 1074);
  return f64[0];
}

/** The number of bits of x > 0. */
function bitLength(x: bigint): number {
  const hex = x.toString(16);
  return hex.length * 4 + 28 - Math.clz32(parseInt(hex[0], 16));
}

/** fma() of finite numbers with an integer sum, rounded once. The exact a * b must not be 0. */
function exactFma(a: number, b: number, c: number): number {
  const [aInteger, aScale] = split(a);
  const [bInteger, bScale] = split(b);
  const [cInteger, cScale] = split(c);
  const productScale = aScale + bScale;
  let scale = Math.min(productScale, cScale);
  const product = (aInteger * bInteger) << BigInt(productScale - scale);
  const term = cInteger << BigInt(cScale - scale);
  const sum = (a < 0 === b < 0 ? product : -product) + (c < 0 ? -term : term);
  // Terms that cancel exactly give +0.
  if (sum === 0n) return 0;
  let integer = sum < 0n ? -sum : sum;

  // Keep 53 bits, or fewer for a subnormal result. Round to nearest, ties to even.
  const drop = Math.max(bitLength(integer) - 53, -1074 - scale);
  if (drop > 0) {
    const shift = BigInt(drop);
    const half = 1n << (shift - 1n);
    const rest = integer & ((1n << shift) - 1n);
    integer >>= shift;
    if (rest > half || (rest === half && (integer & 1n) === 1n)) integer += 1n;
    scale += drop;
  }
  // integer <= 2**53 and scale >= -1074, so this product is exact or overflows to infinity.
  const size = scale > 1023 ? Infinity : Number(integer) * powerOfTwo(scale);
  return sum < 0n ? -size : size;
}

// ------------------------------------------------------------------ fma

const MIN = 2 ** -900;
const MAX = 2 ** 990;

/**
 * a * b + c with a single rounding: the same as C's fma() (IEEE 754 fusedMultiplyAdd) for every float64
 * input. Compilers for arm64 fuse such expressions, so the reference builds of some libraries differ
 * from plain arithmetic in the last bit.
 *
 * If |a|, |b| and |a * b| are in 2**-900 ... 2**990, and |c| is too or c is 0, this follows Boldo and
 * Melquiond, "Emulation of a FMA and correctly rounded sums" (2008). Inside these limits nothing
 * overflows (the splitting multiplies by 2**27 + 1), and nothing is lost to underflow: the last bit of
 * the exact product is at least 2**-1006 and that of c at least 2**-952, so every error term is exact
 * and a result other than 0 is at least 2**-1006. Other finite inputs use integers, which is much slower.
 */
export function fma(a: number, b: number, c: number): number {
  const high = a * b;
  const aSize = Math.abs(a);
  const bSize = Math.abs(b);
  const cSize = Math.abs(c);
  const size = Math.abs(high);
  // Written so that NaN is outside the limits.
  if (
    !(aSize >= MIN && aSize <= MAX && bSize >= MIN && bSize <= MAX && size >= MIN && size <= MAX &&
      ((cSize >= MIN && cSize <= MAX) || c === 0))
  ) {
    // Without a finite product other than 0, plain arithmetic gives the same zero, infinity or NaN.
    if (a === 0 || b === 0 || !Number.isFinite(a) || !Number.isFinite(b)) {
      // The sum of a product that is exactly 0 and c is exact.
      return high + c;
    }
    // A finite product does not change an infinity or NaN, even if a * b overflows.
    if (!Number.isFinite(c)) return c;
    return exactFma(a, b, c);
  }
  // Exact product: high + low (Dekker, with Veltkamp splitting)
  let t = 134217729 * a;
  const aHigh = t - (t - a);
  const aLow = a - aHigh;
  t = 134217729 * b;
  const bHigh = t - (t - b);
  const bLow = b - bHigh;
  const low = aLow * bLow - (high - aHigh * bHigh - aLow * bHigh - aHigh * bLow);
  // Exact sums, then the final rounding
  const s = c + low;
  t = s - c;
  const sError = c - (s - t) + (low - t);
  const sum = high + s;
  t = sum - high;
  const sumError = high - (sum - t) + (s - t);
  return sum + addRoundToOdd(sError, sumError);
}
