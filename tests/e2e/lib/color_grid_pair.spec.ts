// SPDX-License-Identifier: AGPL-3.0-only
// One pair of 8-bit colours in a module Worker of each browser: sRGB (0, 159, 0) and (0, 128, 0), in both orders.
// With the original's Labs, `h2 > h1` of colormath's delta_e_cie2000 differs for this pair (macOS: true, atan2.ts:
// false), and Delta E is the same. Written after Node gave, from RGB, exactly the original's Labs, both flags false
// and the original's Delta E. Pass criteria, against these values: the same bits for each Lab and Delta E, and the
// same flags. Then no threshold, rounding or order can change.
import { check, test, valueOf, type Outcome } from "./library";

const RGB = [[0, 159, 0], [0, 128, 0]];
// The original's Labs (colormath on macOS, build/oracle/data/color-rgb-1), the same as those of Node.
const LAB = [
  [56.87495460295162, -60.54444841858791, 58.434518530558634],
  [46.22759969315215, -51.69863529056651, 49.896975541092225],
];
// The original's Delta E (grid call 1026), and that of Node in both orders.
const DELTA = 10.91273815806143;

test("sRGB (0, 159, 0) and (0, 128, 0) from RGB", async ({ run }) => {
  const outcomes: Outcome[] = await run("color", "rgbToLab", Float64Array.from(RGB.flat(), (v) => v / 255));
  const labs = outcomes.map((o, i) => valueOf(o, `colour ${i}`) as number[]);
  const { hues, delta } = await run("color", "pairs", Float64Array.from([...labs[0], ...labs[1], ...labs[1], ...labs[0]]));
  const flags = [0, 1].map((i) => [Math.abs(hues[2 * i] - hues[2 * i + 1]) > 180, hues[2 * i + 1] > hues[2 * i]]);
  console.log(`${test.info().project.name}: Labs ${JSON.stringify(labs)}, hues ${Array.from(hues)}, flags ${JSON.stringify(flags)}, Delta E ${Array.from(delta)}`);
  check(labs.map((lab, i) => lab.every((v, k) => Object.is(v, LAB[i][k])))).toEqual([true, true]);
  check(flags).toEqual([[false, false], [false, false]]);
  check(Array.from(delta)).toEqual([DELTA, DELTA]);
});
