// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/atan2.ts. Written after the first colour port failed (row 7710 of delta_e) and after the macOS math
// library was measured, but before atan2.ts was written or run.
//
// Pass criteria:
// - atan2() must return the correctly rounded float64 result and atan2f() the correctly rounded float32 result for
//   every stored input, bit for bit, including subnormal numbers, the sign of zero and results next to a rounding
//   midpoint. NaN only has to be in the same place. atan2f() rounds once, from the exact value. There is no
//   tolerance. The expected values come from integers only (tools/oracle/exact_atan2.py).
// - The fast path must give the same result as the exact path, and the share of inputs that need the exact path
//   is reported.
// - The number of results that differ from macOS must be as stored. These differences are not allowed
//   differences: whatever is chosen with these angles must still match macOS (class E, see
//   color_branches.test.ts). A correctly rounded atan2 gives the same result in every browser, not the same
//   result as the original.
// Reference data: tools/oracle/gen_numerics_atan2.py. It must not be changed to make a test pass.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { atan2, atan2f, exactAtan2, exactPathCount } from '../../src/lib/atan2.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

type Floats = Float64Array | Float32Array;

const arrays = fixtureNpz('atan2/cases.npz');
const { groups, lab8, near_midpoints_float32_rounded_twice_differs: roundedTwice } = fixtureJson('atan2/cases.json') as {
  groups: { name: string; n: number; macos_differs: number }[];
  lab8: Record<'float64' | 'float32', { exact_sha256: string; macos_sha256: string; differences: [number, number, string, string][] }>;
  near_midpoints_float32_rounded_twice_differs: number;
};

const bitsOf = (a: Floats): BigUint64Array | Uint32Array =>
  a instanceof Float64Array ? new BigUint64Array(a.buffer, a.byteOffset, a.length) : new Uint32Array(a.buffer, a.byteOffset, a.length);

/** The positions where the bits differ, except where both are NaN. */
function differences(a: Floats, b: Floats): number[] {
  const [p, q] = [bitsOf(a), bitsOf(b)];
  const out: number[] = [];
  for (let i = 0; i < a.length; i++) if (p[i] !== q[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) out.push(i);
  return out;
}

const run = (y: Floats, x: Floats): Floats => {
  const single = y instanceof Float32Array;
  return y.map((value, i) => (single ? atan2f(value, x[i]) : atan2(value, x[i])));
};

describe('atan2', () => {
  it.each(groups.map((g) => [g.name, g] as const))('%s is correctly rounded', (name, g) => {
    const [y, x, exact, macos] = ['y', 'x', 'exact', 'macos'].map((part) => arrays[`${name}.${part}`].data as Floats);
    expect([y.length, x.length, exact.length, macos.length]).toEqual([g.n, g.n, g.n, g.n]);
    const before = exactPathCount();
    const actual = run(y, x);
    console.log(`${name}: ${exactPathCount() - before} of ${g.n} used the exact path`);
    expect(actual.constructor).toBe(exact.constructor);
    expect(differences(actual, exact).map((i) => [i, y[i], x[i], actual[i], exact[i]])).toEqual([]);
    expect(differences(actual, macos).length).toBe(g.macos_differs);
    const slow = y.map((value, i) => exactAtan2(value, x[i], y instanceof Float32Array));
    expect(differences(slow, exact).map((i) => [i, y[i], x[i], slow[i], exact[i]])).toEqual([]);
  });

  it.each(['float64', 'float32'] as const)('every 8-bit (a, b), %s', (type) => {
    const n = 65536;
    const [b, a] = type === 'float64' ? [new Float64Array(n), new Float64Array(n)] : [new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) {
      b[i] = (i >> 8) - 128;
      a[i] = (i & 255) - 128;
    }
    const before = exactPathCount();
    const actual = run(b, a);
    console.log(`8-bit (a, b), ${type}: ${exactPathCount() - before} of ${n} used the exact path`);
    const digest = (values: Floats) =>
      createHash('sha256').update(new Uint8Array(values.buffer, values.byteOffset, values.byteLength)).digest('hex');
    const want = lab8[type];
    expect(digest(actual)).toBe(want.exact_sha256);
    // With the stored macOS values in the listed positions, the result must be what macOS gives.
    const macos = actual.slice();
    for (const [y, x, exact, stored] of want.differences) {
      const i = (y + 128) * 256 + x + 128;
      expect([b[i], a[i], macos[i]]).toEqual([y, x, parseHexFloat(exact)]);
      macos[i] = parseHexFloat(stored);
    }
    expect(digest(macos)).toBe(want.macos_sha256);
  });

  it('rounds float32 results once', () => {
    const [y, x, exact] = ['y', 'x', 'exact'].map((part) => arrays[`near_midpoints.float32.${part}`].data as Float32Array);
    const twice = y.map((value, i) => atan2(value, x[i])); // stored as float32 by map()
    expect(differences(twice, exact).length).toBe(roundedTwice);
  });

  it('gives the same results on the fast and the exact path for more inputs', () => {
    let state = 12345;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const wrong: number[][] = [];
    const before = exactPathCount();
    const n = 20000;
    for (let i = 0; i < n; i++) {
      const scale = i % 4 === 0 ? 2 ** Math.floor(random() * 120 - 60) : 1;
      const y = (random() - 0.5) * 256 * scale;
      const x = (random() - 0.5) * 256;
      if (!Object.is(atan2(y, x), exactAtan2(y, x, false))) wrong.push([64, y, x]);
      const [y32, x32] = [Math.fround(y), Math.fround(x)];
      if (!Object.is(atan2f(y32, x32), exactAtan2(y32, x32, true))) wrong.push([32, y32, x32]);
    }
    // exactAtan2() itself is not counted.
    console.log(`random inputs: ${exactPathCount() - before} of ${2 * n} used the exact path`);
    expect(wrong).toEqual([]);
  });
});

/** A hexadecimal number as printed by Python's float.hex(). */
function parseHexFloat(text: string): number {
  const match = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  const value = (Number.parseInt(match[2], 16) + Number.parseInt(match[3], 16) / 16 ** match[3].length) * 2 ** Number(match[4]);
  return match[1] ? -value : value;
}
