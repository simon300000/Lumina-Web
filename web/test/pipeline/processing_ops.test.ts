// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for color_histogram, bilateral_filter, median_filter, dynamic_range_compressor and
// isolated_pixel_cleanup, written and committed before any of these modules existed in TypeScript.
//
// Everything is level E: the same values, order, shape, reasons and error text as upstream ec3df716.
// There is no numeric tolerance. This is stricter than tests/fixtures/tolerances.json for the
// bilateral filter (which allows a difference of 1). The dynamic range uses exp(), but its result is
// truncated to uint8, so a different last bit can change a pixel: that is a failure, not a rounding error.
// - Counts are int64 in upstream. Each pixel is counted once, so a Float64Array holds them exactly.
// - Recipe codes are int64 in upstream and can be larger than 2^53. The cases with 26 to 40 layers are
//   on both sides of 2^53 and of 2^63, where upstream changes to ids within each tile.
// - Material arrays may use a smaller integer type if all values fit. The input must not change.
// - If no pixel changes, cleanup returns the input arrays and does not copy them ("copied" is false).
// Reference data: tools/oracle/gen_rasterpipe_ops.py (synthetic input). It must not be changed to make a
// test pass. Not covered: the log texts, and arrays with other dimensions, which ImageArray cannot hold.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  cleanupIsolatedPixels,
  cleanupIsolatedPixelsWithTargetMap,
} from "../../src/core/isolated_pixel_cleanup.ts";
import { applyBilateralFilter } from "../../src/core/pipeline/processing_ops/bilateral_filter.ts";
import { countVisibleRgb } from "../../src/core/pipeline/processing_ops/color_histogram.ts";
import {
  applyAutoDynamicRange,
  applyAutoDynamicRangeToColors,
  computeTargetLRange,
} from "../../src/core/pipeline/processing_ops/dynamic_range_compressor.ts";
import { applyMedianFilter } from "../../src/core/pipeline/processing_ops/median_filter.ts";
import { ValueError } from "../../src/engine/errors.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/ops/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const { cases } = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as { cases: any[] };
const cv = await loadOpenCV();

const array = (ref: { array: string }): any => npz.get(ref.array);
const values = (ref: { array: string }): number[] => Array.from(array(ref).data as ArrayLike<number>, Number);

/** A copy, so that no case can change the input of another one. */
function image(ref: { array: string }): ImageArray<any> {
  const { data, shape } = array(ref);
  return { data: data.slice(), height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
}

function expectImage(actual: ImageArray<any>, ref: { array: string }): void {
  const { shape } = array(ref);
  expect([actual.height, actual.width, actual.channels]).toEqual([shape[0], shape[1], shape[2] ?? 1]);
  expect(Array.from(actual.data, Number)).toEqual(values(ref));
}

const of = (fn: string): [string, any][] => cases.filter((c) => c.fn === fn).map((c) => [c.name, c]);

describe("count_visible_rgb", () => {
  test.each(of("count_visible_rgb"))("%s", (_, { args, result }) => {
    const { colors, counts } = countVisibleRgb(image(args.rgb), image(args.mask));
    expect(colors).toBeInstanceOf(Uint8Array);
    expect(Array.from(colors)).toEqual(values(result.colors));
    expect(Array.from(counts)).toEqual(values(result.counts));
  });
});

describe("filters", () => {
  test.each(of("bilateral"))("bilateral %s", (_, { args, result }) => {
    const rgb = image(args.rgb);
    expectImage(applyBilateralFilter(cv, rgb, args.sigma), result.rgb);
    expectImage(rgb, args.rgb);
  });
  test.each(of("median"))("median %s", (_, { args, result }) => {
    const rgb = image(args.rgb);
    expectImage(applyMedianFilter(cv, rgb, args.kernel), result.rgb);
    expectImage(rgb, args.rgb);
  });
});

describe("dynamic range", () => {
  test.each(of("dynamic_range"))("%s", (_, { args, result }) => {
    const rgb = image(args.rgb);
    const actual = applyAutoDynamicRange(cv, rgb, args.low, args.high);
    expect(actual.info).toEqual(result.info);
    expectImage(actual.rgb, result.rgb);
    expectImage(rgb, args.rgb);
  });
  test.each(of("dynamic_range_colors"))("colours: %s", (_, { args, result }) => {
    const actual = applyAutoDynamicRangeToColors(cv, args.colors, args.low, args.high);
    expect(actual).toEqual(result);
  });
  test.each(of("target_l_range"))("target range: %s", (_, { args, result }) => {
    expect(computeTargetLRange(array(args.lab).data)).toEqual(result.range);
  });
  test("no LUT has no target range", () => expect(computeTargetLRange(null)).toBeNull());
});

describe("isolated pixels", () => {
  test.each(of("cleanup"))("%s", (_, { args, result }) => {
    const material = image(args.material);
    const rgb = image(args.rgb);
    const actual = cleanupIsolatedPixels(material, rgb);
    expectImage(actual.rgb, result.rgb);
    expectImage(actual.materialMatrix, result.material);
    expect(actual.rgb !== rgb).toBe(result.copied);
    expect(actual.materialMatrix !== material).toBe(result.copied);
    expectImage(material, args.material);
    expectImage(rgb, args.rgb);
  });
  test.each(of("cleanup_target"))("with target map: %s", (_, { args, result }) => {
    const actual = cleanupIsolatedPixelsWithTargetMap(image(args.material), image(args.rgb), image(args.target));
    expectImage(actual.rgb, result.rgb);
    expectImage(actual.materialMatrix, result.material);
    expectImage(actual.targetRgbMap, result.target);
  });
  test.each(of("cleanup_target_error"))("error: %s", (_, { args, result }) => {
    const call = () =>
      cleanupIsolatedPixelsWithTargetMap(image(args.material), image(args.rgb), image(args.target));
    expect(call).toThrow(ValueError);
    expect(call).toThrow(new ValueError(result.message).message);
  });
});

test("every case is used", () => {
  const used = [
    "count_visible_rgb", "bilateral", "median", "dynamic_range", "dynamic_range_colors", "target_l_range",
    "cleanup", "cleanup_target", "cleanup_target_error",
  ];
  expect(cases.filter((c) => !used.includes(c.fn))).toEqual([]);
  for (const fn of used) expect(of(fn).length).toBeGreaterThan(0);
});
