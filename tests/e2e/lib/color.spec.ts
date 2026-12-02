// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/atan2.ts and color_diff.ts in a module Worker of each browser, with all data and cases of
// web/test/lib/{atan2,color_diff,color_branches}.test.ts. Nothing is sampled or regenerated.
//
// Pass criteria, the same as in those Node tests. They were fixed before this file was run for the first time,
// but after the Node tests had been run:
// - atan2 and atan2f: the same bits as the correctly rounded results (NaN only in the same place), on the normal
//   and on the exact path. Their number of differences from macOS is as stored.
// - Colour conversions: at most 1e-12, absolute or relative. Delta E: at most 1e-9, absolute. Hues: at most 1e-12,
//   absolute or relative. NaN in the same place and infinities with the same sign. -0 equals 0.
// - Branches, choices, order, rounded values, uint8 colours and errors (E): identical. Another branch is never a
//   numerical error.
// - The 30 known differences from macOS (see color_branches.test.ts) are not passed: "known differences: E: ..."
//   is skipped. "known differences: exactly the listed rows ..." checks, in every browser, that the differences
//   are exactly the listed rows, with the listed branches and results, so a new or a missing one fails.
// The test of the speed has no criterion. For a useful measurement, run it alone and with one worker.
import { createHash } from "node:crypto";
import { fixtureJson, fixtureNpz } from "../../../web/test/lib/fixtures";
import { check, test, valueOf, type Outcome } from "./library";

type Floats = Float64Array | Float32Array;
type Flags = [boolean, boolean];

const angles = fixtureNpz("atan2/cases.npz");
const angleData = fixtureJson("atan2/cases.json") as {
  groups: { name: string; n: number; macos_differs: number }[];
  lab8: Record<"float64" | "float32", { exact_sha256: string; macos_sha256: string; differences: [number, number, string, string][] }>;
  near_midpoints_float32_rounded_twice_differs: number;
};
const color = fixtureNpz("color/cases.npz");
const errors = fixtureJson("color/errors.json") as Record<string, Record<string, [string, string]>>;
const branches = fixtureNpz("color_branches/cases.npz");
const branchData = fixtureJson("color_branches/cases.json") as {
  groups: { name: string; n: number; known_differences: number; file?: string }[];
  known_differences: { group: string; row: number; exact_flags: Flags; exact_delta: number }[];
  lut_names: string[];
  merges: { key: string; threshold: number; exact_dupes: number; similar_removed: number; total_after: number }[];
  compare: { stats: Record<string, number>; order: number[]; delta_e00: number[] };
};

const close = (actual: number, want: number, abs: number, rel: number) => {
  if (Number.isNaN(want)) return Number.isNaN(actual);
  if (!Number.isFinite(want)) return actual === want;
  return Math.abs(actual - want) <= abs || Math.abs(actual - want) <= rel * Math.abs(want);
};

const bitsOf = (a: Floats) =>
  a instanceof Float64Array ? new BigUint64Array(a.buffer, a.byteOffset, a.length) : new Uint32Array(a.buffer, a.byteOffset, a.length);

/** The positions where the bits differ, except where both are NaN. */
function differences(a: Floats, b: Floats): number[] {
  check([a.constructor.name, a.length]).toEqual([b.constructor.name, b.length]);
  const [p, q] = [bitsOf(a), bitsOf(b)];
  const out: number[] = [];
  for (let i = 0; i < b.length; i++) if (p[i] !== q[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) out.push(i);
  return out;
}

const sha256 = (a: Floats) => createHash("sha256").update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)).digest("hex");

function parseHexFloat(text: string): number {
  const match = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  const value = (Number.parseInt(match[2], 16) + Number.parseInt(match[3], 16) / 16 ** match[3].length) * 2 ** Number(match[4]);
  return match[1] ? -value : value;
}

test.describe("atan2", () => {
  for (const { name, n, macos_differs } of angleData.groups) {
    test(`${name} is correctly rounded`, async ({ run }) => {
      const [y, x, exact, macos] = ["y", "x", "exact", "macos"].map((part) => angles[`${name}.${part}`].data as Floats);
      check([y.length, x.length, exact.length, macos.length]).toEqual([n, n, n, n]);
      const result = await run("color", "atan2Values", y, x, true);
      console.log(`${test.info().project.name} ${name}: ${result.used} of ${n} used the exact path`);
      const describe = (values: Floats) => differences(values, exact).map((i) => [i, y[i], x[i], values[i], exact[i]]);
      check(describe(result.actual)).toEqual([]);
      check(describe(result.exact)).toEqual([]);
      check(differences(result.actual, macos).length).toBe(macos_differs);
    });
  }

  for (const type of ["float64", "float32"] as const) {
    test(`every 8-bit (a, b), ${type}`, async ({ run }) => {
      const n = 65536;
      const [b, a] = type === "float64" ? [new Float64Array(n), new Float64Array(n)] : [new Float32Array(n), new Float32Array(n)];
      for (let i = 0; i < n; i++) {
        b[i] = (i >> 8) - 128;
        a[i] = (i & 255) - 128;
      }
      const { actual, used } = await run("color", "atan2Values", b, a, false);
      console.log(`${test.info().project.name} 8-bit (a, b), ${type}: ${used} of ${n} used the exact path`);
      const want = angleData.lab8[type];
      check([actual.constructor, actual.length]).toEqual([b.constructor, n]);
      check(sha256(actual)).toBe(want.exact_sha256);
      const macos = actual.slice();
      for (const [y, x, exact, stored] of want.differences) {
        const i = (y + 128) * 256 + x + 128;
        check([b[i], a[i], macos[i]]).toEqual([y, x, parseHexFloat(exact)]);
        macos[i] = parseHexFloat(stored);
      }
      check(sha256(macos)).toBe(want.macos_sha256);
    });
  }

  test("rounds float32 results once", async ({ run }) => {
    const [y, x, exact] = ["y", "x", "exact"].map((part) => angles[`near_midpoints.float32.${part}`].data as Float32Array);
    const twice = await run("color", "atan2RoundedTwice", y, x);
    check(differences(twice, exact).length).toBe(angleData.near_midpoints_float32_rounded_twice_differs);
  });

  test("gives the same results on the fast and the exact path for more inputs", async ({ run }) => {
    const { wrong, used } = await run("color", "atan2Paths", 20000);
    console.log(`${test.info().project.name} random inputs: ${used} of 40000 used the exact path`);
    check(wrong).toEqual([]);
  });
});

test.describe("colormath", () => {
  /** Compares every row with the stored result or error. Returns the rows that are wrong. */
  function rows(name: string, outcomes: Outcome[], wrongValue: (value: any, row: number) => boolean): string[] {
    const bad: string[] = [];
    outcomes.forEach((outcome, row) => {
      const want = errors[name][String(row)];
      const { error } = outcome;
      if (want) {
        // The original raises Python's ValueError for int(round(NaN)), which the port leaves to its callers.
        const isNaNCast = name === "lab_to_rgb8" && want[0] !== "OverflowError";
        const ok = isNaNCast
          ? error?.message === "cannot convert float NaN to integer"
          : error?.registered === want[0] && error.name === want[0] && error.message === want[1] && error.instances.join() === want[0];
        if (!ok) bad.push(`row ${row}: ${JSON.stringify(outcome)}, expected ${want}`);
      } else if (wrongValue(valueOf(outcome, `${name} row ${row}`), row)) {
        bad.push(`row ${row}: ${JSON.stringify(outcome.value)}`);
      }
    });
    return bad;
  }

  test("srgbToLab", async ({ run }) => {
    const [input, output] = [color.rgb_to_lab_in, color.rgb_to_lab_out];
    const outcomes: Outcome[] = await run("color", "rgbToLab", input.data);
    check(outcomes.length).toBe(input.shape[0]);
    check(rows("rgb_to_lab", outcomes, (v, row) =>
      v.length !== 3 || v.some((x: number, c: number) => !close(x, output.data[3 * row + c], 1e-12, 1e-12)))).toEqual([]);
  });

  test("labToSrgb, also clamped", async ({ run }) => {
    const [input, output] = [color.lab_to_rgb_in, color.lab_to_rgb_out];
    const outcomes: Outcome[] = await run("color", "labToRgb", input.data);
    check(outcomes.length).toBe(input.shape[0]);
    check(rows("lab_to_rgb", outcomes, (v, row) =>
      v.length !== 6 || v.some((x: number, c: number) => !close(x, output.data[6 * row + c], 1e-12, 1e-12)))).toEqual([]);
  });

  test("E: labToSrgb as uint8", async ({ run }) => {
    const [input, output] = [color.lab_to_rgb_in, color.lab_to_rgb8_out];
    const outcomes: Outcome[] = await run("color", "labToRgb8", input.data);
    check(outcomes.length).toBe(input.shape[0]);
    const want = (row: number) => Array.from(output.data.subarray(3 * row, 3 * row + 3), Number).join();
    check(rows("lab_to_rgb8", outcomes, (v, row) => v.join() !== want(row))).toEqual([]);
  });

  test("delta_e_cie2000, all older rows", async ({ run }) => {
    const { delta } = await run("color", "pairs", color.delta_e_in.data);
    const want = color.delta_e_out.data as Float64Array;
    check([delta.length, want[7710]]).toEqual([color.delta_e_in.shape[0], 202.56395992346796]);
    check(Array.from(want.keys()).filter((i) => !close(delta[i], want[i], 1e-9, 0)).map((i) => [i, delta[i], want[i]])).toEqual([]);
  });

  test("E: nearest colours and counts below a threshold", async ({ run }) => {
    const found = await run("color", "nearest", color.nearest_query.data, color.nearest_candidates.data);
    check(found.length).toBe(color.nearest_query.shape[0]);
    check(found.flat()).toEqual(Array.from(color.nearest_expected.data as BigInt64Array, Number));
  });
});

test.describe("delta_e_cie2000", () => {
  interface Row {
    id: string;
    input: number[];
    flags: Flags;
    macosFlags?: Flags;
    delta: number;
    macosDelta: number;
  }

  /** Every row, and the hues outside their limit. The older file has no hues and flags. */
  async function evaluate(run: (module: string, name: string, ...args: unknown[]) => Promise<any>) {
    const result: Row[] = [];
    const hueErrors: string[] = [];
    for (const { name, n, file } of branchData.groups) {
      const input = (file ? color.delta_e_in : branches[`${name}.in`]).data as Float64Array;
      const want = (file ? color.delta_e_out : branches[`${name}.delta`]).data as Float64Array;
      const wantHues = file ? undefined : (branches[`${name}.hues`].data as Float64Array);
      const wantFlags = file ? undefined : (branches[`${name}.flags`].data as Uint8Array);
      const { hues, delta } = await run("color", "pairs", input);
      check([input.length, want.length, hues.length, delta.length], name).toEqual([6 * n, n, 2 * n, n]);
      for (let i = 0; i < n; i++) {
        const [h1, h2] = [hues[2 * i], hues[2 * i + 1]];
        if (wantHues && !(close(h1, wantHues[2 * i], 1e-12, 1e-12) && close(h2, wantHues[2 * i + 1], 1e-12, 1e-12))) {
          hueErrors.push(`${name} ${i}: ${h1}, ${h2}, expected ${wantHues[2 * i]}, ${wantHues[2 * i + 1]}`);
        }
        result.push({
          id: `${name} ${i}`, input: Array.from(input.subarray(6 * i, 6 * i + 6)),
          flags: [Math.abs(h1 - h2) > 180, h2 > h1], macosFlags: wantFlags && [wantFlags[2 * i] === 1, wantFlags[2 * i + 1] === 1],
          delta: delta[i], macosDelta: want[i],
        });
      }
    }
    check(result.length).toBe(branchData.groups.reduce((sum, g) => sum + g.n, 0));
    return { result, hueErrors };
  }
  const differs = (r: Row) =>
    (r.macosFlags !== undefined && r.flags.join() !== r.macosFlags.join()) || !close(r.delta, r.macosDelta, 1e-9, 0);
  const known = new Map(branchData.known_differences.map((k) => [`${k.group} ${k.row}`, k]));

  test("hues are within their limit", async ({ run }) => {
    check((await evaluate(run)).hueErrors).toEqual([]);
  });

  test("known differences: exactly the listed rows, branches and results", async ({ run }) => {
    const { result } = await evaluate(run);
    check(known.size).toBe(branchData.groups.reduce((sum, g) => sum + g.known_differences, 0));
    check(result.filter(differs).map((r) => r.id).sort()).toEqual([...known.keys()].sort());
    const listed = result.filter((r) => known.has(r.id));
    check(listed.length).toBe(known.size);
    check(listed.filter((r) => {
      const k = known.get(r.id)!;
      return r.flags.join() !== k.exact_flags.join() || !close(r.delta, k.exact_delta, 1e-9, 0);
    })).toEqual([]);
  });

  // Known differences, not passed: see color_branches.test.ts. "known differences: exactly the listed rows ..."
  // above still fails for any other difference, or if one of these is gone.
  test.skip("known differences: E: every branch and Delta E matches macOS (30 rows differ)", async ({ run }) => {
    check((await evaluate(run)).result.filter(differs)).toEqual([]);
  });

  test("E: merge_luts keeps the same colours and recipes", async ({ run }) => {
    const entries: { rgb: number[]; stack: number[] }[] = [];
    for (const name of branchData.lut_names) {
      const [rgb, stacks] = [branches[`lut.${name}.rgb`], branches[`lut.${name}.stacks`]];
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
    const all: number[][] = await run(
      "color", "mergeKept", Uint8Array.from(unique.flatMap((e) => e.rgb)), branchData.merges.map((m) => m.threshold));
    check(all.length).toBe(branchData.merges.length);
    branchData.merges.forEach((merge, k) => {
      const kept = all[k];
      const what = `threshold ${merge.threshold}`;
      check([entries.length - unique.length, unique.length - kept.length, kept.length], what).toEqual([
        merge.exact_dupes, merge.similar_removed, merge.total_after,
      ]);
      check(kept.flatMap((i) => unique[i].rgb), what).toEqual(Array.from(branches[`${merge.key}.rgb`].data as Uint8Array));
      check(kept.flatMap((i) => unique[i].stack), what).toEqual(Array.from(branches[`${merge.key}.stacks`].data as Int32Array));
    });
  });

  test("E: compare_luts_by_recipe rounds, sorts and summarizes in the same way", async ({ run }) => {
    const { compare } = branchData;
    const [a, b] = [branches["compare.a"].data, branches["compare.b"].data];
    const found = await run("color", "compareLuts", a, b);
    check(found.deltas).toEqual(compare.delta_e00);
    check(found.order).toEqual(compare.order);
    check(found.unique).toBeLessThan(a.length / 3); // there are ties
    check(found.stats).toEqual([compare.stats.median_delta_e00, compare.stats.p95_delta_e00, compare.stats.max_delta_e00]);
  });

  test("E: rounds colours close to a boundary to the same uint8 values", async ({ run }) => {
    const outcomes: Outcome[] = await run("color", "labToRgb8", branches["rgb8.lab"].data);
    check(outcomes.flatMap((o, i) => valueOf(o, `row ${i}`))).toEqual(Array.from(branches["rgb8.rgb"].data as Uint8Array));
  });
});

test("speed (no criterion)", async ({ run }) => {
  const y = new Float64Array(65536).map((_, i) => (i >> 8) - 127.9);
  const x = new Float64Array(65536).map((_, i) => (i & 255) - 128.1);
  const times: Record<string, number[]> = await run("color", "speed", y, x, color.delta_e_in.data, 7);
  for (const [name, values] of Object.entries(times)) {
    const sorted = values.map((v) => Math.round(v)).sort((p, q) => p - q);
    console.log(`${test.info().project.name} ${name}: median ${sorted[3]} ns per call, ${sorted[0]} to ${sorted[6]}`);
  }
});
