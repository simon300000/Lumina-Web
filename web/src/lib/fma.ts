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

/**
 * a * b + c with a single rounding, as C's fma(). Compilers for arm64 fuse such expressions, so the
 * reference builds of some libraries differ from plain arithmetic in the last bit. Follows Boldo and
 * Melquiond, "Emulation of a FMA and correctly rounded sums" (2008). The operands and results must stay
 * far from the overflow and underflow limits.
 */
export function fma(a: number, b: number, c: number): number {
  // Exact product: high + low (Dekker, with Veltkamp splitting)
  const high = a * b;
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
