// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_color_merger.py (the original core/color_merger.py, NumPy 2.5.5, macOS arm64).
//
// Pass criteria, fixed before the implementation was written:
// - E: every CIE76 distance (float64, the same text as repr()), the low-usage colours, merge targets (also with
//   equal distances and with limits at, just below and just above the distance), the order of the merge map,
//   merged pixels, log levels, messages and fields, error classes and messages. Inputs are not changed, and a
//   merged image is always a new uint8 array.
// - E: round(quality, 2), which the /merge-colors route returns.
// - N (float64_math_functions): the quality itself, 1e-12 absolute or relative, because it uses log and exp.
// Not compared: the time and the logger name of log lines.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type MergerFixture, run } from "../../tests/e2e/lib/cases/lut_color_merger";

const fixture = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/lut_color/merger.json", import.meta.url), "utf8"),
) as MergerFixture;
const actual = (await run(fixture)) as MergerFixture;

const isClose = (a: unknown, b: number) =>
  typeof a === "number" && (Math.abs(a - b) <= 1e-12 || Math.abs(a - b) <= 1e-12 * Math.abs(b));

describe("color_merger", () => {
  it("has every reference case", () => {
    expect([
      fixture.distances.length, fixture.distance_errors.length, fixture.builds.length, fixture.lookups.cases.length,
      fixture.applied.length, fixture.quality.cases.length,
    ]).toEqual([504, 3, 299, 5, 18, 9]);
  });

  it("calculates the same distances", () => {
    expect(actual.distances).toEqual(fixture.distances);
    expect(actual.distance_errors).toEqual(fixture.distance_errors);
  });

  it.each(fixture.builds.map((item, index) => [index, item] as const))("merge map %i", (index, wanted) => {
    const { quality, ...result } = actual.builds[index]!;
    const { quality: wantedQuality, ...rest } = wanted;
    expect(result).toEqual(rest);
    expect(isClose(quality, wantedQuality), `${quality}, expected ${wantedQuality}`).toBe(true);
  });

  it("finds the same targets", () => {
    expect(actual.lookups).toEqual(fixture.lookups);
  });

  it.each(fixture.applied.map((item, index) => [index, item] as const))("image %i", (index, wanted) => {
    expect(actual.applied[index]).toEqual(wanted);
  });

  it.each(fixture.quality.cases.map((item, index) => [index, item] as const))("quality %i", (index, wanted) => {
    const { result } = actual.quality.cases[index]!;
    if ("error" in wanted.result) expect(result).toEqual(wanted.result);
    else expect("value" in result && isClose(result.value, wanted.result.value as number), JSON.stringify(result)).toBe(true);
  });
});
