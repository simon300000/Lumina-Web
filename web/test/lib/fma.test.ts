// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/fma.ts against fma() of the C library (macOS arm64); tools/oracle/gen_numerics_fma.py.
//
// Limits, committed before the new fma() was written. They replace the earlier comment in fma.ts that
// its operands and results "must stay far from the overflow and underflow limits", after the review of
// np.interp (numerics-small, 189a4cfb) showed that this had been used to accept wrong results. At that
// point the old fma() and the results of the four "extreme" cases of np_math.test.ts were known; no
// result of this test was.
// - Level E for all float64 inputs: a * b + c, rounded once to nearest, ties to even, with the same
//   bits, including the sign of zero. This includes subnormal, huge and exactly cancelling values,
//   overflow and underflow, zeros and infinities. NaN only has to be NaN.
// - Every finite case is also checked without the reference: no float64 number may be nearer to the
//   exact a * b + c (as a BigInt), and a tie must give the even one.
// There is no numeric tolerance. Nothing here may be loosened, and no case may be removed.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fma } from '../../src/lib/fma.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

const { groups, formulas } = fixtureJson('fma/cases.json') as {
  groups: Record<string, number>;
  formulas: Record<string, { count: number; sha256: string }>;
};
const npz = fixtureNpz('fma/cases.npz');
const args = npz.args.data as BigUint64Array;
const wanted = npz.result.data as BigUint64Array;

const NAN_BITS = 0x7ff8000000000000n;
const f64 = new Float64Array(1);
const u64 = new BigUint64Array(f64.buffer);
const bitsOf = (x: number): bigint => {
  f64[0] = x;
  return x !== x ? NAN_BITS : u64[0];
};

/** A finite number as an integer multiple of 2**-1074. */
function units(x: number): bigint {
  f64[0] = Math.abs(x);
  const exponent = Number(u64[0] >> 52n);
  const fraction = u64[0] & 0xfffffffffffffn;
  const value = exponent === 0 ? fraction : (fraction | 0x10000000000000n) << BigInt(exponent - 1);
  return x < 0 ? -value : value;
}
const abs = (x: bigint) => (x < 0n ? -x : x);

/** Checks fma(a, b, c) = result from the exact value, in units of 2**-2148. */
function isCorrectlyRounded(a: number, b: number, c: number, result: number): boolean {
  const exact = units(a) * units(b) + (units(c) << 1074n);
  if (exact === 0n) {
    // x + y is -0 only if both are -0; an exactly cancelling sum is +0.
    const product = a * b;
    const zero = units(a) === 0n || units(b) === 0n ? product + c : 0;
    return Object.is(result, zero);
  }
  // The first magnitude that rounds to infinity, 2**1024 - 2**970.
  const limit = ((1n << 1024n) - (1n << 970n)) << 2148n;
  if (abs(exact) >= limit) return result === (exact > 0n ? Infinity : -Infinity);
  if (!Number.isFinite(result)) return false;
  if (result === 0) {
    // Underflow: at most half the smallest subnormal number (a tie, because 0 is even), with the sign kept.
    return abs(exact) <= 1n << 1073n && Object.is(result, exact > 0n ? 0 : -0);
  }
  if (result > 0 !== exact > 0n) return false;
  const size = abs(exact);
  f64[0] = Math.abs(result);
  const bits = u64[0];
  const at = (n: bigint): bigint => {
    u64[0] = n;
    return f64[0] === Infinity ? (1n << 1024n) << 2148n : units(f64[0]) << 1074n;
  };
  // Halfway to the neighbours, doubled so that it is an integer.
  const low = at(bits) + at(bits - 1n);
  const high = at(bits) + at(bits + 1n);
  const even = (bits & 1n) === 0n;
  return even ? 2n * size >= low && 2n * size <= high : 2n * size > low && 2n * size < high;
}

describe('fma', () => {
  let start = 0;
  const ranges = Object.entries(groups).map(([name, count]) => {
    start += count;
    return [name, start - count, start] as const;
  });

  it.each(ranges)('%s', (_name, from, to) => {
    const values = new Float64Array(args.buffer, args.byteOffset, args.length);
    let finite = 0;
    for (let i = from; i < to; i++) {
      const [a, b, c] = [values[3 * i], values[3 * i + 1], values[3 * i + 2]];
      const result = fma(a, b, c);
      if (bitsOf(result) !== wanted[i]) {
        expect.fail(`fma(${a}, ${b}, ${c}) is ${result}, not bits ${wanted[i].toString(16)} (case ${i})`);
      }
      if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
        finite++;
        if (!isCorrectlyRounded(a, b, c, result)) expect.fail(`fma(${a}, ${b}, ${c}) = ${result} is not correctly rounded`);
      }
    }
    expect(finite).toBeGreaterThan(400);
  });

  it('uses every case', () => {
    expect(start).toBe(wanted.length);
    expect(args.length).toBe(3 * wanted.length);
    expect(Object.keys(groups)).toEqual(['special', 'cancel', 'cancel_tiny', 'ties', 'overflow']);
    expect(Object.keys(formulas)).toEqual(['any', 'near', 'tiny', 'huge']);
  });

  it.each(Object.entries(formulas))('formula %s', (name, { count, sha256 }) => {
    const operands = formulaOperands(name, count);
    const values = new Float64Array(operands.buffer);
    const out = new BigUint64Array(count);
    for (let i = 0; i < count; i++) {
      const [a, b, c] = [values[3 * i], values[3 * i + 1], values[3 * i + 2]];
      const result = fma(a, b, c);
      out[i] = bitsOf(result);
      // The BigInt check is slow, so it covers every 20th case; the digest covers all of them.
      if (i % 20 === 0 && Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
        if (!isCorrectlyRounded(a, b, c, result)) expect.fail(`fma(${a}, ${b}, ${c}) = ${result} is not correctly rounded`);
      }
    }
    expect(createHash('sha256').update(new Uint8Array(out.buffer)).digest('hex')).toBe(sha256);
  });
});

/** uint32 values, as in gen_numerics_fma.py. */
function hashed(n: number, seed: number): Uint32Array {
  return Uint32Array.from({ length: n }, (_, i) => {
    let x = (i + seed) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 15), 0xc2b2ae35);
    return x ^ (x >>> 16);
  });
}

/** operands() of gen_numerics_fma.py. */
function formulaOperands(name: string, n: number): BigUint64Array {
  const out = new BigUint64Array(3 * n);
  const words = new Uint32Array(out.buffer); // little-endian: low word first
  for (let k = 0; k < 3; k++) {
    const high = hashed(n, 1_000_000 * (2 * k + 1));
    const low = hashed(n, 1_000_000 * (2 * k + 2));
    for (let i = 0; i < n; i++) {
      words[6 * i + 2 * k] = low[i];
      words[6 * i + 2 * k + 1] = high[i];
    }
  }
  if (name === 'any') return out;
  const clip = (x: number) => Math.min(Math.max(x, 0), 2046);
  const pick = hashed(n, 9_000_000);
  for (let i = 0; i < n; i++) {
    const p = pick[i];
    const ea = 1 + (p % 2046);
    const total =
      name === 'near' ? 1023 + ((p >>> 11) % 1800) - 900 : name === 'tiny' ? -60 + ((p >>> 11) % 130) : 2046 - 60 + ((p >>> 11) % 64);
    const eb = clip(total - ea + 1023);
    const ec = clip(ea + eb - 1023 + ((p >>> 23) % 220) - 110);
    for (const [k, e] of [ea, eb, ec].entries()) {
      const at = 6 * i + 2 * k + 1;
      words[at] = (words[at] & 0x800fffff) | (e << 20);
    }
  }
  return out;
}
