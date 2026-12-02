// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/pow7.ts, and every delta_e_cie2000 row with it, in a module Worker of each browser. Same data, cases
// and pass criteria as web/test/lib/pow7.test.ts, fixed before pow7.ts was written. Nothing is sampled. Also written
// after the first browser run of color.spec.ts, which is unchanged and still applies, with its 30 known failures.
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, test } from "./library";

const arrays = fixtureNpz("pow7/cases.npz");
const { groups } = fixtureJson("pow7/cases.json") as {
  groups: { name: string; n: number; macos_differs: number; macos_largest_ulp: number }[];
};
const branches = fixtureNpz("color_branches/cases.npz");
const color = fixtureNpz("color/cases.npz");
const rowGroups = (fixtureJson("color_branches/cases.json") as { groups: { name: string; n: number; file?: string }[] }).groups;

const close = (actual: number, want: number, abs: number, rel: number) =>
  Number.isNaN(want) ? Number.isNaN(actual) : actual === want || Math.abs(actual - want) <= abs || Math.abs(actual - want) <= rel * Math.abs(want);

/** The positions and distances in ulp where the bits differ, except where both are NaN. */
function differences(a: Float64Array, b: Float64Array): [number, number][] {
  check([a.constructor.name, a.length]).toEqual([b.constructor.name, b.length]);
  const [p, q] = [a, b].map((v) => new BigInt64Array(v.buffer, v.byteOffset, v.length));
  const out: [number, number][] = [];
  for (let i = 0; i < b.length; i++) {
    if (p[i] !== q[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) out.push([i, Math.abs(Number(p[i] - q[i]))]);
  }
  return out;
}

for (const { name, n, macos_differs, macos_largest_ulp } of groups) {
  test(`${name} is correctly rounded`, async ({ run }) => {
    const [x, exact, macos] = ["x", "exact", "macos"].map((part) => arrays[`${name}.${part}`].data as Float64Array);
    check([x.length, exact.length, macos.length]).toEqual([n, n, n]);
    const result = await run("pow7", "values", x);
    console.log(`${test.info().project.name} ${name}: ${result.used} of ${n} used the exact path`);
    const describe = (values: Float64Array) => differences(values, exact).map(([i]) => [i, x[i], values[i], exact[i]]);
    check(describe(result.actual)).toEqual([]);
    check(describe(result.exact)).toEqual([]);
    check(Array.from(x.keys()).filter((i) => !close(result.actual[i], macos[i], 1e-12, 1e-12))).toEqual([]);
    const ulps = differences(result.actual, macos).map(([, ulp]) => ulp);
    check([ulps.length, Math.max(0, ...ulps)]).toEqual([macos_differs, macos_largest_ulp]);
  });
}

test("every delta_e_cie2000 row matches the original code with correctly rounded atan2 and x**7", async ({ run }) => {
  const wrong: unknown[] = [];
  let count = 0;
  for (const { name, n, file } of rowGroups) {
    const input = (file ? color.delta_e_in : branches[`${name}.in`]).data as Float64Array;
    const [hues, flags, delta] = ["hues", "flags", "delta"].map((part) => arrays[`both.${name}.${part}`].data);
    const found = await run("color", "pairs", input);
    check([input.length, hues.length, flags.length, delta.length]).toEqual([6 * n, 2 * n, 2 * n, n]);
    check([found.hues.length, found.delta.length]).toEqual([2 * n, n]);
    for (let i = 0; i < n; i++, count++) {
      const [h1, h2, d] = [found.hues[2 * i], found.hues[2 * i + 1], found.delta[i]];
      const ok = Number(Math.abs(h1 - h2) > 180) === flags[2 * i] && Number(h2 > h1) === flags[2 * i + 1] &&
        close(h1, hues[2 * i], 1e-12, 1e-12) && close(h2, hues[2 * i + 1], 1e-12, 1e-12) && close(d, delta[i], 1e-9, 0);
      if (!ok) wrong.push([name, i, Array.from(input.subarray(6 * i, 6 * i + 6)), h1, h2, d]);
    }
  }
  check(count).toBe(rowGroups.reduce((sum, g) => sum + g.n, 0));
  check(wrong).toEqual([]);
});
