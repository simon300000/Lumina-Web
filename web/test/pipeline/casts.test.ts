// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for images that are not uint8 in P04 and in extract_color_palette, written and committed
// before the implementation existed. Added after the first version, after review.
//
// Upstream converts such an image with np.asarray(x, dtype=np.uint8) (original_matched_rgb and
// height_identity_rgb of P04, and the image in extract_color_palette) and with the assignment
// preview_rgba[mask, :3] = matched_rgb[mask] (the preview of P04). The reference runs the real P04 and
// extract_color_palette for the dtypes uint8, int8/16/32/64, uint16/32/64, float32 and float64, with
// negative values, 255, 256, large values, fractions, values out of range, NaN and +-Inf.
// Everything is level E: the same values, dtype, shape, keys, key order and the same objects:
// a uint8 image is returned as the same array, every other dtype gives a new uint8 array, and the cache
// keeps the matched_rgb that it was given (not converted).
// An image that is not uint8 is { dtype, shape, data } (the dtype is the field); a uint8 image can also be
// an ImageArray. The converted image is an ImageArray.
// Casts of NaN, infinities and values out of range are undefined in C, so they depend on the platform:
// THE REFERENCE IS NUMPY ON macOS arm64 ONLY. It says nothing about x86, Windows or Linux.
// Not compared: NumPy's RuntimeWarning "invalid value encountered in cast" (the reference lists it in
// "warnings"; TypeScript has no warnings).
// Reference data: tests/fixtures/rasterpipe/utils/casts.json, from tools/oracle/gen_rasterpipe_utils.py.
// It must not be changed to make a test pass.
import { describe, expect, test } from "vitest";
import { run as runP04 } from "../../src/core/pipeline/p04_cache_building.ts";
import { extractColorPalette } from "../../src/core/pipeline/pipeline_utils.ts";
import {
  SECONDS, type Case, castCases, expectError, expectSame, expected, groups, input, pool,
} from "./utils_reference.ts";

function check(c: Case): void {
  const ctx = input(c.args[0]);
  const before = pool("in", ctx);
  let result: any;
  let thrown: any;
  try {
    result = c.fn === "p04.run" ? runP04(ctx) : extractColorPalette(ctx);
  } catch (error) {
    thrown = error;
  }
  if (c.error) {
    expectError(thrown, c.error);
    expectSame(ctx, expected(c.args_after), "ctx after the error");
    return;
  }
  if (thrown) throw thrown;
  if (c.fn !== "p04.run") return expectSame(result, expected(c.result));

  expect(result === ctx).toBe(true);
  const timings = Object.fromEntries(Object.keys(result._preview_timings).map((k) => [k, SECONDS]));
  expect(typeof result._preview_timings.p04_s).toBe("number");
  expectSame({ ...result, _preview_timings: timings }, expected(c.result));
  const after = pool("out", { preview_rgba: result.preview_rgba });
  for (const [name, object] of pool("cache", result.cache)) after.set(name, object);
  expect(groups(new Map([...before, ...after]))).toEqual(c.identity);
}

describe("images that are not uint8", () => {
  test("has cases", () => expect(castCases.length).toBeGreaterThan(0));
  test.each(castCases.map((c, i) => [`${i} ${c.name}`, c] as const))("%s", (_, c) => check(c));
});
