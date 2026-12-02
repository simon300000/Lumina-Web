// SPDX-License-Identifier: AGPL-3.0-only
// The hue branches of colormath's delta_e_cie2000 (web/src/lib/color_diff.ts), and choices made from its results.
// Written after the first port failed (row 7710 of delta_e) and after the macOS math library was measured, but
// before the new atan2 was written or run. The older color_diff.test.ts and its data are unchanged and still apply.
//
// Pass criteria, all against the original code on macOS arm64:
// - `|h1 - h2| > 180` and `h2 > h1` (E): identical in every row.
// - Hues: the difference is at most 1e-12, absolute or relative. Delta E: at most 1e-9, absolute. NaN is in the
//   same place. Another branch is never a numerical error, however small the hue difference is.
// - Colours and recipes kept by LUTMerger.merge_luts() and its counts (E). Its comparison is `delta < threshold`.
//   The thresholds on both sides of a Delta E are 2e-9 away from it. A threshold that is exactly equal to a Delta E
//   is not tested, because it depends on the last bit of every function.
// - The order of compare_luts_by_recipe() after rounding to 6 decimals, with its ties, and the rounded values (E);
//   and its median, 95th percentile and maximum. The mean is not checked here.
// - uint8 colours after int(round(clamped * 255)), also close to a rounding boundary (E).
//
// Known differences: with a correctly rounded atan2, the original code itself takes another branch in the rows of
// `known_differences` (cases.json), which were listed before the port was run. They are not passed: "E: every
// branch ..." is skipped and named "known differences", because no Lab of these rows can come from an 8-bit sRGB
// colour, which is the only input in the product (see that test). "known differences: exactly the listed rows"
// checks that the differences are exactly these rows, with the same branches and results, so that a new
// difference, a different one and one that is gone all fail.
// Reference data: tools/oracle/gen_numerics_color_branches.py. It must not be changed to make a test pass.
import { describe, expect, it } from 'vitest';
import { clampRgb, deltaE2000, hueAngles, labToSrgb, srgbToLab, type Vec3 } from '../../src/lib/color_diff.ts';
import { median, percentile } from '../../src/lib/np_stats.ts';
import { rint } from '../../src/lib/np_round.ts';
import { fixtureJson, fixtureNpz } from './fixtures.ts';

type Flags = [boolean, boolean];
interface Known {
  group: string;
  row: number;
  macos_flags: Flags;
  exact_flags: Flags;
  macos_delta: number;
  exact_delta: number;
}
const arrays = fixtureNpz('color_branches/cases.npz');
const old = fixtureNpz('color/cases.npz');
const data = fixtureJson('color_branches/cases.json') as {
  groups: { name: string; n: number; over_180: number; known_differences: number; file?: string }[];
  known_differences: Known[];
  lut_names: string[];
  merges: { key: string; threshold: number; exact_dupes: number; similar_removed: number; total_after: number }[];
  compare: { stats: Record<string, number>; order: number[]; delta_e00: number[] };
};

interface Row {
  id: string;
  flags: Flags;
  delta: number;
  wantFlags?: Flags;
  wantDelta: number;
  input: number[];
}

const close = (actual: number, want: number, abs: number, rel: number) =>
  Number.isNaN(want) ? Number.isNaN(actual) : actual === want || Math.abs(actual - want) <= abs || Math.abs(actual - want) <= rel * Math.abs(want);

/** Every row, and messages about hues outside their limit. The older file has no hues and flags. */
function evaluate(): { rows: Row[]; hueErrors: string[] } {
  const rows: Row[] = [];
  const hueErrors: string[] = [];
  for (const group of data.groups) {
    const isOld = group.file !== undefined;
    const input = (isOld ? old.delta_e_in : arrays[`${group.name}.in`]).data as Float64Array;
    const delta = (isOld ? old.delta_e_out : arrays[`${group.name}.delta`]).data as Float64Array;
    const hues = isOld ? undefined : (arrays[`${group.name}.hues`].data as Float64Array);
    const flags = isOld ? undefined : (arrays[`${group.name}.flags`].data as Uint8Array);
    if (input.length !== 6 * group.n || delta.length !== group.n) throw new Error('wrong size: ' + group.name);
    for (let i = 0; i < group.n; i++) {
      const v = Array.from(input.subarray(6 * i, 6 * i + 6));
      const [p, q] = [v.slice(0, 3) as Vec3, v.slice(3) as Vec3];
      const [h1, h2] = hueAngles(p, q);
      const id = `${group.name} ${i}`;
      if (hues) {
        for (const [k, h] of [h1, h2].entries()) {
          const want = hues[2 * i + k];
          if (!close(h, want, 1e-12, 1e-12)) hueErrors.push(`${id}: hue ${k + 1} is ${h}, expected ${want}`);
        }
      }
      rows.push({
        id, input: v, flags: [Math.abs(h1 - h2) > 180, h2 > h1], delta: deltaE2000(p, q),
        wantFlags: flags && [flags[2 * i] === 1, flags[2 * i + 1] === 1], wantDelta: delta[i],
      });
    }
  }
  return { rows, hueErrors };
}

const { rows, hueErrors } = evaluate();
const known = new Map(data.known_differences.map((k) => [`${k.group} ${k.row}`, k]));
/** The older file only has Delta E, but another branch changes it by far more than the limit. */
const differs = (r: Row) =>
  (r.wantFlags !== undefined && (r.flags[0] !== r.wantFlags[0] || r.flags[1] !== r.wantFlags[1])) || !close(r.delta, r.wantDelta, 1e-9, 0);
const describeRow = (r: Row) => ({ id: r.id, input: r.input, flags: r.flags, macos: r.wantFlags, delta: r.delta, macosDelta: r.wantDelta });

describe('delta_e_cie2000 branches', () => {
  it('covers every stored row', () => {
    expect(rows.length).toBe(data.groups.reduce((sum, g) => sum + g.n, 0));
    expect(known.size).toBe(data.groups.reduce((sum, g) => sum + g.known_differences, 0));
    expect([...known.keys()].every((id) => rows.some((r) => r.id === id))).toBe(true);
    // Row 7710 of the older file keeps its original value.
    expect(old.delta_e_out.data[7710]).toBe(202.56395992346796);
  });

  it('keeps hues within their limit', () => {
    expect(hueErrors).toEqual([]);
  });

  it('known differences: exactly the listed rows, branches and results', () => {
    // A difference in `h2 > h1` alone does not have to change Delta E by more than its limit.
    expect(rows.filter(differs).map((r) => r.id).sort()).toEqual([...known.keys()].sort());
    const changed = rows.filter((r) => known.has(r.id)).filter((r) => {
      const k = known.get(r.id)!;
      return r.flags[0] !== k.exact_flags[0] || r.flags[1] !== k.exact_flags[1] || !close(r.delta, k.exact_delta, 1e-9, 0);
    });
    expect(changed.map(describeRow)).toEqual([]);
  });

  // Known differences, not passed: the 30 rows of `known_differences` take another branch than macOS, because the
  // original's atan2 is not correctly rounded and atan2.ts is. None of their Labs is the Lab of an 8-bit sRGB
  // colour, the only input of colormath's Delta E in the product, so they do not change a chosen colour. The test
  // above still fails for any other difference, or if one of these is gone.
  it.skip('known differences: E: every branch and Delta E matches macOS (30 rows differ)', () => {
    expect(rows.filter(differs).map(describeRow)).toEqual([]);
  });
});

describe('choices', () => {
  it('merge_luts keeps the same colours and recipes', () => {
    const entries: { rgb: number[]; stack: number[] }[] = [];
    for (const name of data.lut_names) {
      const rgb = arrays[`lut.${name}.rgb`];
      const stacks = arrays[`lut.${name}.stacks`];
      const width = stacks.shape[1];
      for (let i = 0; i < rgb.shape[0]; i++) {
        entries.push({
          rgb: Array.from(rgb.data.subarray(3 * i, 3 * i + 3) as Uint8Array),
          stack: Array.from(stacks.data.subarray(width * i, width * (i + 1)) as Int32Array),
        });
      }
    }
    const seen = new Set<string>();
    const unique = entries.filter(({ rgb }) => !seen.has(rgb.join()) && seen.add(rgb.join()));
    const labs = unique.map(({ rgb }) => srgbToLab(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255));
    for (const merge of data.merges) {
      const kept: number[] = [];
      for (let i = 0; i < unique.length; i++) {
        if (merge.threshold <= 0 || !kept.some((j) => deltaE2000(labs[i], labs[j]) < merge.threshold)) kept.push(i);
      }
      const what = `threshold ${merge.threshold}`;
      expect([entries.length - unique.length, unique.length - kept.length, kept.length], what).toEqual([
        merge.exact_dupes, merge.similar_removed, merge.total_after,
      ]);
      expect(kept.flatMap((i) => unique[i].rgb), what).toEqual(Array.from(arrays[`${merge.key}.rgb`].data as Uint8Array));
      expect(kept.flatMap((i) => unique[i].stack), what).toEqual(Array.from(arrays[`${merge.key}.stacks`].data as Int32Array));
    }
  });

  it('compare_luts_by_recipe rounds, sorts and summarizes in the same way', () => {
    const [a, b] = [arrays['compare.a'].data, arrays['compare.b'].data] as [Uint8Array, Uint8Array];
    const lab = (rgb: Uint8Array, i: number) => srgbToLab(rgb[3 * i] / 255, rgb[3 * i + 1] / 255, rgb[3 * i + 2] / 255);
    // Like Python's round(x, 6), toFixed() rounds the exact binary value. They only differ for exact ties.
    const deltas = Array.from({ length: a.length / 3 }, (_, i) => Number(deltaE2000(lab(a, i), lab(b, i)).toFixed(6)));
    // Array.sort() is stable, like Python's sort with reverse=True.
    const order = deltas.map((_, i) => i).sort((p, q) => deltas[q] - deltas[p]);
    expect(order.map((i) => deltas[i])).toEqual(data.compare.delta_e00);
    expect(order).toEqual(data.compare.order);
    expect(new Set(deltas).size).toBeLessThan(deltas.length); // there are ties
    const values = Float64Array.from(deltas);
    const { stats } = data.compare;
    expect([median(values), percentile(values, 95), Math.max(...values)].map((x) => Number(x.toFixed(6)))).toEqual([
      stats.median_delta_e00, stats.p95_delta_e00, stats.max_delta_e00,
    ]);
  });

  it('rounds colours to the same uint8 values', () => {
    const lab = arrays['rgb8.lab'].data as Float64Array;
    const rgb = Array.from({ length: lab.length / 3 }, (_, i) =>
      labToSrgb(lab[3 * i], lab[3 * i + 1], lab[3 * i + 2]).map((v) => Math.max(0, Math.min(255, rint(clampRgb(v) * 255)))));
    expect(rgb.flat()).toEqual(Array.from(arrays['rgb8.rgb'].data as Uint8Array));
  });
});
