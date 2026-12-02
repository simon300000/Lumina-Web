// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_color_recipes.py (the original utils/color_recipe_logger.py, NumPy 2.5.5,
// macOS arm64).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - Unique (colour, stack) pairs: values, counts and the order in which they are first seen, for every stored
//   dtype and shape, with and without the packed keys of upstream. Integers beyond 2^53 are compared exactly.
//   Error classes and messages, also for NaN, infinities and masks with another shape.
// - Colour names at all limits.
// - The text of the report byte by byte (UTF-8, "\n"): local time, padding, separators, names, stacks, order and
//   ties of equal pixel counts. The name of the report file. Error classes and messages.
// - The LUT index of each colour: the last equal row, otherwise the first nearest row. The nearest row uses
//   int64 differences, abs() and sums, which wrap like NumPy's. LUTs can have values for which they do, because
//   the dtype of an uploaded .npz is kept. Float LUTs beyond int64 are converted as on arm64; NumPy on x86_64
//   gives other values, which are not covered.
// - Inputs are not changed.
// The web version stores the file below another name, so it returns the path and the file name separately.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type RecipesFixture, run } from "../../tests/e2e/lib/cases/lut_color_recipes";

const fixture = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/lut_color/recipes.json", import.meta.url), "utf8"),
) as RecipesFixture;
const actual = (await run(fixture)) as RecipesFixture;

describe("color_recipe_logger", () => {
  it("has every reference case", () => {
    expect([
      fixture.counts.length, fixture.names.found.length, fixture.reports.length, fixture.direct.mappings.length,
    ]).toEqual([61, 2000, 45, 4]);
  });

  it.each(fixture.counts.map((item, i) => [i, item.rgb.dtype, item.stacks.dtype, item.stacks.shape.at(-1), item] as const))(
    "unique pairs %i: %s, %s x %s", (index, _rgb, _stacks, _layers, wanted) => {
      expect(actual.counts[index]!.result).toEqual(wanted.result);
    });

  it("finds the same colour names", () => {
    expect(actual.names.found).toBe(fixture.names.found);
  });

  it.each(fixture.reports.map((item, i) => [i, item.lut_rgb.dtype, item.model, item] as const))(
    "report %i: %s, %j", (index, _dtype, _model, wanted) => {
      expect(actual.reports[index]!.result).toEqual(wanted.result);
    });

  it("adds mappings without an image", () => {
    expect(actual.direct.records).toEqual(fixture.direct.records);
    expect(actual.direct.text).toBe(fixture.direct.text);
  });
});
