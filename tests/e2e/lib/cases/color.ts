// SPDX-License-Identifier: AGPL-3.0-only
// atan2.ts and color_diff.ts. Choices made from their results are also made here, in the Worker.
import { atan2, atan2f, exactAtan2, exactPathCount } from "../../../../web/src/lib/atan2.ts";
import { clampRgb, deltaE2000, hueAngles, labToSrgb, srgbToLab, type Vec3 } from "../../../../web/src/lib/color_diff.ts";
import { rint } from "../../../../web/src/lib/np_round.ts";
import { median, percentile } from "../../../../web/src/lib/np_stats.ts";
import { attempt } from "../attempt.ts";

type Floats = Float64Array | Float32Array;

const triple = (data: ArrayLike<number>, i: number): Vec3 => [data[3 * i], data[3 * i + 1], data[3 * i + 2]];
const triples = (data: ArrayLike<number>): Vec3[] => Array.from({ length: data.length / 3 }, (_, i) => triple(data, i));

/** Results of the normal path, how often it used the exact path, and results of the exact path alone. */
export const atan2Values = (y: Floats, x: Floats, withExact: boolean) => {
  const single = y instanceof Float32Array;
  const before = exactPathCount();
  const actual = y.map((value, i) => (single ? atan2f(value, x[i]) : atan2(value, x[i])));
  const used = exactPathCount() - before;
  return { actual, used, exact: withExact ? y.map((value, i) => exactAtan2(value, x[i], single)) : null };
};

/** Float64 results, stored as float32. */
export const atan2RoundedTwice = (y: Float32Array, x: Float32Array) => y.map((value, i) => atan2(value, x[i]));

/** The same inputs as in the Node test. */
export const atan2Paths = (n: number) => {
  let state = 12345;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const wrong: number[][] = [];
  const before = exactPathCount();
  for (let i = 0; i < n; i++) {
    const scale = i % 4 === 0 ? 2 ** Math.floor(random() * 120 - 60) : 1;
    const y = (random() - 0.5) * 256 * scale;
    const x = (random() - 0.5) * 256;
    if (!Object.is(atan2(y, x), exactAtan2(y, x, false))) wrong.push([64, y, x]);
    const [y32, x32] = [Math.fround(y), Math.fround(x)];
    if (!Object.is(atan2f(y32, x32), exactAtan2(y32, x32, true))) wrong.push([32, y32, x32]);
  }
  return { wrong, used: exactPathCount() - before };
};

export const rgbToLab = (data: Float64Array) => triples(data).map((v) => attempt(() => srgbToLab(...v)));

/** The colour, and the colour clamped to 0..1. */
export const labToRgb = (data: Float64Array) =>
  triples(data).map((v) => attempt(() => {
    const rgb = labToSrgb(...v);
    return [...rgb, ...rgb.map(clampRgb)];
  }));

/** max(0, min(255, int(round(clamped * 255)))) */
export const labToRgb8 = (data: Float64Array) =>
  triples(data).map((v) => attempt(() =>
    labToSrgb(...v).map((value) => {
      const scaled = clampRgb(value) * 255;
      if (Number.isNaN(scaled)) throw new RangeError("cannot convert float NaN to integer");
      return Math.max(0, Math.min(255, rint(scaled)));
    })));

/** Both hues and Delta E of each row of two Labs. */
export const pairs = (data: Float64Array) => {
  const n = data.length / 6;
  const hues = new Float64Array(2 * n);
  const delta = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const [p, q] = [triple(data, 2 * i), triple(data, 2 * i + 1)];
    hues.set(hueAngles(p, q), 2 * i);
    delta[i] = deltaE2000(p, q);
  }
  return { hues, delta };
};

/** For each query: the first nearest candidate, and the candidates closer than 5 and 2.3. */
export const nearest = (queries: Float64Array, candidates: Float64Array) =>
  triples(queries).map((lab) => {
    let best = 0;
    let bestValue = Infinity;
    let under5 = 0;
    let under23 = 0;
    triples(candidates).forEach((candidate, c) => {
      const d = deltaE2000(lab, candidate);
      if (d < bestValue) [best, bestValue] = [c, d];
      if (d < 5) under5++;
      if (d < 2.3) under23++;
    });
    return [best, under5, under23];
  });

const labOf = (rgb: Uint8Array, i: number) => srgbToLab(rgb[3 * i] / 255, rgb[3 * i + 1] / 255, rgb[3 * i + 2] / 255);

/** For each threshold: the colours that merge_luts() keeps. The input has no duplicates. */
export const mergeKept = (rgb: Uint8Array, thresholds: number[]) => {
  const labs = Array.from({ length: rgb.length / 3 }, (_, i) => labOf(rgb, i));
  return thresholds.map((threshold) => {
    const kept: number[] = [];
    labs.forEach((lab, i) => {
      if (threshold <= 0 || !kept.some((j) => deltaE2000(lab, labs[j]) < threshold)) kept.push(i);
    });
    return kept;
  });
};

/** The order, the rounded Delta E in this order, and the median, 95th percentile and maximum. */
export const compareLuts = (a: Uint8Array, b: Uint8Array) => {
  const deltas = Array.from({ length: a.length / 3 }, (_, i) => Number(deltaE2000(labOf(a, i), labOf(b, i)).toFixed(6)));
  const order = deltas.map((_, i) => i).sort((p, q) => deltas[q] - deltas[p]);
  const values = Float64Array.from(deltas);
  const stats = [median(values), percentile(values, 95), Math.max(...values)].map((x) => Number(x.toFixed(6)));
  return { order, deltas: order.map((i) => deltas[i]), stats, unique: new Set(deltas).size };
};

/** Nanoseconds per call for each repetition. Only a measurement. */
export const speed = (y: Float64Array, x: Float64Array, labs: Float64Array, repetitions: number) => {
  const time = (n: number, call: (i: number) => number) =>
    Array.from({ length: repetitions }, () => {
      let sum = 0;
      const start = performance.now();
      for (let i = 0; i < n; i++) sum += call(i);
      const result = ((performance.now() - start) * 1e6) / n;
      return sum === 0.123 ? NaN : result; // uses `sum` (it may be NaN), so that the calls cannot be removed
    });
  const n = labs.length / 6;
  return {
    "Math.atan2": time(y.length, (i) => Math.atan2(y[i], x[i])),
    atan2: time(y.length, (i) => atan2(y[i], x[i])),
    atan2f: time(y.length, (i) => atan2f(y[i], x[i])),
    deltaE2000: time(n, (i) => deltaE2000(triple(labs, 2 * i), triple(labs, 2 * i + 1))),
  };
};
