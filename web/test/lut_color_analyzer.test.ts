// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_color_analyzer.py (the original core/color_analyzer.py, OpenCV 5.1.0.95,
// Pillow 13.0.0 and NumPy 2.5.5, macOS arm64).
//
// Pass criteria, fixed before the implementation was written:
// - E: every field of the result except width_factor, also for JPEG and lossy WebP files; which errors return the
//   default result (OSError, ValueError, cv2.error) and which are thrown (such as OverflowError for an infinite
//   width), with their class and message.
// - E: every step: size and pixels (SHA-256) after INTER_AREA, the number of colours, hue bins and ratio, the top
//   4/8/16 ratios (only + and / on integers), and the share of Canny edges. All scores, the limits and the values
//   next to them, and ties of the common colour counts.
// - E: int(base * width factor) for every base, at widths where the product is an integer, and 2 steps around.
// - N (float64_math_functions): the width factor (width / 60) ** 0.5, 1e-12 absolute or relative.
// - E: log levels and messages, where all times are replaced. The logger name is not compared.
// - Files are passed as bytes. A missing file is null. The image is not changed.
// HEIC and RAW are not covered: there is no decoder for them yet.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type AnalyzerFixture, type Outcome, run } from "../../tests/e2e/lib/cases/lut_color_analyzer";

const root = new URL("../../tests/fixtures/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("lut_color/analyzer.json", root), "utf8")) as AnalyzerFixture;
const images = new URL("common/images/", root);
const common = Object.fromEntries(
  readdirSync(images).map((name) => [name, new Uint8Array(readFileSync(new URL(name, images)))]),
);
const actual = (await run(fixture, common)) as AnalyzerFixture;

const isClose = (a: number, b: number) => Math.abs(a - b) <= 1e-12 || Math.abs(a - b) <= 1e-12 * Math.abs(b);

function expectSame(result: Outcome, wanted: Outcome): void {
  const split = ({ value: { width_factor = 1, ...value } = {}, ...rest }: Outcome) => [width_factor, { value, rest }] as const;
  const [factor, others] = split(result);
  const [wantedFactor, wantedOthers] = split(wanted);
  expect(others).toEqual(wantedOthers);
  expect(isClose(factor, wantedFactor), `${factor}, expected ${wantedFactor}`).toBe(true);
}

describe("color_analyzer", () => {
  it("has every reference case", () => {
    expect([
      fixture.formulas.length, fixture.files.length, fixture.factors.length,
      Object.values(fixture.rounding).join("").length,
    ]).toEqual([205, 46, 139, 6465]);
  });

  it.each(fixture.formulas.map((item, i) => [i, item.spec.kind, item.width, item] as const))(
    "formula %i %s %s", (index, _kind, _width, wanted) => expectSame(actual.formulas[index]!, wanted));

  it.each(fixture.files.map((item, i) => [i, item.name, item.width, item] as const))(
    "file %i %s %s", (index, _name, _width, wanted) => expectSame(actual.files[index]!, wanted));

  it("returns the default result without a file", () => {
    expect(actual.missing).toEqual(fixture.missing);
  });

  it("can skip the log", () => expectSame(actual.quiet, fixture.quiet));

  it.each(["hue", "concentration", "edge", "unique", "colors", "align"] as const)("has the same %s scores", (name) => {
    expect(actual.scores[name]).toEqual(fixture.scores[name]);
  });

  it("calculates the same width factors", () => {
    for (const [index, [width, wanted]] of fixture.factors.entries()) {
      expect(isClose(actual.factors[index]![1], wanted), `${width}: ${actual.factors[index]![1]}, expected ${wanted}`).toBe(true);
    }
  });

  it.each(Object.entries(fixture.rounding))("rounds %s * factor in the same way", (base, wanted) => {
    expect(actual.rounding[base]).toBe(wanted);
  });
});
