// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/pow7.ts (x**7 for colormath's delta_e_cie2000). Written after the first run in three browsers, in which
// WebKit's Math.pow led to another hue branch in two more rows, and after NumPy's x**7 on macOS was found not to be
// correctly rounded. Also written before pow7.ts. The older tests, data and the list of 30 known differences are
// unchanged.
//
// Pass criteria (no new tolerance):
// - pow7() and exactPow7() give the correctly rounded result for every stored input, bit for bit (E), including
//   ties, subnormal numbers, underflow, overflow, 0 and infinity. NaN only has to be in the same place. The
//   expected values come from integers only.
// - Compared with macOS, every result is within the limit for float64 math functions (1e-12, absolute or relative),
//   and the number of different results and the largest difference in ulp are as stored. These differences are
//   only reported. Branches and choices must still match macOS (E, see color_branches.test.ts).
// - Every stored row of delta_e_cie2000 has the same branches (E) as the original code with both atan2 and x**7
//   replaced by correctly rounded versions. Hues are within 1e-12, absolute or relative, and Delta E within 1e-9.
//   This does not say that they are the same as on macOS: that is checked by color_branches.test.ts, where 30 rows
//   still fail.
// Reference data: tools/oracle/gen_numerics_pow7.py. It must not be changed to make a test pass.
import { describe, expect, it } from 'vitest';
import { deltaE2000, hueAngles, type Vec3 } from '../../src/lib/color_diff.ts';
import { exactPow7, exactPow7Count, pow7 } from '../../src/lib/pow7.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

const arrays = fixtureNpz('pow7/cases.npz');
const { groups } = fixtureJson('pow7/cases.json') as {
  groups: { name: string; n: number; macos_differs: number; macos_largest_ulp: number }[];
};
const branches = fixtureNpz('color_branches/cases.npz');
const color = fixtureNpz('color/cases.npz');
const rowGroups = (fixtureJson('color_branches/cases.json') as { groups: { name: string; n: number; file?: string }[] }).groups;

const close = (actual: number, want: number, abs: number, rel: number) =>
  Number.isNaN(want) ? Number.isNaN(actual) : actual === want || Math.abs(actual - want) <= abs || Math.abs(actual - want) <= rel * Math.abs(want);

/** The positions and distances in ulp where the bits differ, except where both are NaN. */
function differences(a: Float64Array, b: Float64Array): [number, number][] {
  const [p, q] = [a, b].map((v) => new BigInt64Array(v.buffer, v.byteOffset, v.length));
  const out: [number, number][] = [];
  for (let i = 0; i < b.length; i++) {
    if (p[i] !== q[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) out.push([i, Math.abs(Number(p[i] - q[i]))]);
  }
  return out;
}

describe('pow7', () => {
  it.each(groups.map((g) => [g.name, g] as const))('%s is correctly rounded', (name, g) => {
    const [x, exact, macos] = ['x', 'exact', 'macos'].map((part) => arrays[`${name}.${part}`].data as Float64Array);
    expect([x.length, exact.length, macos.length]).toEqual([g.n, g.n, g.n]);
    const before = exactPow7Count();
    const actual = x.map(pow7);
    console.log(`${name}: ${exactPow7Count() - before} of ${g.n} used the exact path`);
    const describeAll = (values: Float64Array) => differences(values, exact).map(([i]) => [i, x[i], values[i], exact[i]]);
    expect(describeAll(actual)).toEqual([]);
    expect(describeAll(x.map(exactPow7))).toEqual([]);
    expect(Array.from(x.keys()).filter((i) => !close(actual[i], macos[i], 1e-12, 1e-12))).toEqual([]);
    const ulps = differences(actual, macos).map(([, ulp]) => ulp);
    expect([ulps.length, Math.max(0, ...ulps)]).toEqual([g.macos_differs, g.macos_largest_ulp]);
  });

  it('every delta_e_cie2000 row matches the original code with correctly rounded atan2 and x**7', () => {
    const wrong: unknown[] = [];
    let count = 0;
    for (const { name, n, file } of rowGroups) {
      const input = (file ? color.delta_e_in : branches[`${name}.in`]).data as Float64Array;
      const [hues, flags, delta] = ['hues', 'flags', 'delta'].map((part) => arrays[`both.${name}.${part}`].data);
      expect([input.length, hues.length, flags.length, delta.length]).toEqual([6 * n, 2 * n, 2 * n, n]);
      for (let i = 0; i < n; i++, count++) {
        const v = Array.from(input.subarray(6 * i, 6 * i + 6));
        const [p, q] = [v.slice(0, 3) as Vec3, v.slice(3) as Vec3];
        const [h1, h2] = hueAngles(p, q);
        const d = deltaE2000(p, q);
        const ok = Number(Math.abs(h1 - h2) > 180) === flags[2 * i] && Number(h2 > h1) === flags[2 * i + 1] &&
          close(h1, hues[2 * i], 1e-12, 1e-12) && close(h2, hues[2 * i + 1], 1e-12, 1e-12) && close(d, delta[i], 1e-9, 0);
        if (!ok) wrong.push([name, i, v, h1, h2, d]);
      }
    }
    expect(count).toBe(rowGroups.reduce((sum, g) => sum + g.n, 0));
    expect(wrong).toEqual([]);
  });
});
