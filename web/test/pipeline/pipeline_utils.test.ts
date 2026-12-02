// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for core/pipeline/pipeline_utils.ts, written and committed before it existed.
//
// Everything is level E: the same values, order, keys, types, error classes and error text as upstream
// ec3df716, and the same objects where upstream returns or shares an object. There is no tolerance.
// - RULE CHANGED after the first version, found by review and approved by main: floats in results are plain
//   numbers, never PyFloat (a PyFloat becomes { value } in structuredClone, so it cannot go to a Worker or
//   IndexedDB). The reference data was not changed: its floats are read as numbers, so 1 and 1.0 are no longer
//   told apart. All other rules stay at level E. Tuples and lists are both arrays here.
// - Dicts are compared in their order: a JavaScript object would move keys like "123456" to the front, so
//   the reference stores pairs, and generate_auto_height_map returns a Map. Key order of results with fixed
//   names (palette entries, selection meta) is also compared.
// - Images are ImageArray (a bool mask is a uint8 array of 0 and 1: bool and uint8 are both Uint8Array).
// - "returns_arg0", "is_argument", "alias" and "identity" in the reference say which values are the same
//   object. The rule for arrays is that the data array is the same. The input must not change, except in
//   _ensure_quantized_image_in_cache, which fills the cache that it is given.
// - Ties are included: more than 16 colours that have the same distance, which NumPy's argsort (not stable)
//   puts in an order that depends on its algorithm, and equal counts in the palette (stable).
// - Rounding to two digits and one digit is compared at exact ties (3.125, 0.25, ...).
// Two reference cases are not compared (FLOAT_ONLY in utils_reference.ts): the input is the float 3.0 and
// Python fails only because it is a float, which a plain number cannot say. See the comment there.
// Not ported, so not tested: extract_lut_available_colors, get_lut_color_choices, detect_lut_color_mode and
// _resolve_color_mode_from_size (they need the LUT loader and ColorMode, which are not ready), and
// detect_image_type (it needs config.ModelingMode and has no product caller: only a re-export in
// core/converter.py and tests).
// Not covered: images with less than 3 channels, colours (or a base colour) with elements that are not
// numbers or numeric text, a NumPy array of another type than the reference has, error texts of Python
// operators for other types than the reference has, and log texts.
// Reference data: tools/oracle/gen_rasterpipe_utils.py. It must not be changed to make a test pass.
import { describe, expect, test } from "vitest";
import * as utils from "../../src/core/pipeline/pipeline_utils.ts";
import {
  FLOAT_ONLY, type Case, applyAlias, cases, expectError, expectSame, expected, groups, input, pool,
} from "./utils_reference.ts";

const FUNCTIONS: Record<string, (...args: any[]) => any> = {
  _rgb_to_hex: utils.rgbToHex,
  _hex_to_rgb_tuple: utils.hexToRgbTuple,
  calculate_luminance: utils.calculateLuminance,
  extract_color_palette: utils.extractColorPalette,
  generate_auto_height_map: utils.generateAutoHeightMap,
  _ensure_quantized_image_in_cache: utils.ensureQuantizedImageInCache,
  _recommend_lut_colors_by_rgb: utils.recommendLutColorsByRgb,
  _build_selection_meta: utils.buildSelectionMeta,
  _resolve_highlight_mask: utils.resolveHighlightMask,
  _build_dual_recommendations: utils.buildDualRecommendations,
  _resolve_click_selection_hexes: utils.resolveClickSelectionHexes,
};

function check(c: Case): void {
  const args = c.args.map((a) => input(a));
  applyAlias(args[0], c.alias);
  const pristine = c.args.map((a) => input(a));
  const before = pool("in", args[0]);
  let result: any;
  let thrown: any;
  try {
    result = FUNCTIONS[c.fn](...args);
  } catch (error) {
    thrown = error;
  }
  const fills = c.fn === "_ensure_quantized_image_in_cache";
  if (c.error) {
    expectError(thrown, c.error);
    // Upstream fails before it changes the cache.
    expect(args).toEqual(pristine);
    return;
  }
  if (thrown) throw thrown;
  expectSame(result, expected(c.result));
  if (!fills) expect(args).toEqual(pristine);
  if (c.returns_arg0 !== undefined) expect(result === args[0]).toBe(c.returns_arg0);
  if (c.is_argument !== undefined) {
    expect(args.some((a) => a !== null && typeof a === "object" && a.data === result.data)).toBe(c.is_argument);
  }
  if (c.identity) {
    const named = new Map([...before, ...pool("out", result)]);
    expect(groups(named)).toEqual(c.identity);
  }
}

for (const fn of Object.keys(FUNCTIONS)) {
  describe(fn, () => {
    const all = cases.filter((c) => c.fn === fn);
    const mine = all.filter((c) => !FLOAT_ONLY.has(c.name));
    // Known differences (see the handoff): skipped, so they do not count as passed.
    const known = all.filter((c) => FLOAT_ONLY.has(c.name));
    if (known.length) test.skip.each(known.map((c) => [c.name, c] as const))("known differences: %s", (_, c) => check(c));
    test("only the known cases differ", () => {
      const differing = all.filter((c) => { try { check(c); return false; } catch { return true; } }).map((c) => c.name);
      expect(differing).toEqual(known.map((c) => c.name));
    });
    test("has cases", () => expect(mine.length).toBeGreaterThan(0));
    test.each(mine.map((c, i) => [`${i} ${c.name}`, c] as const))("%s", (_, c) => check(c));
  });
}

test("the reference has no case for a function that is not tested", () => {
  const known = new Set([...Object.keys(FUNCTIONS), "p04.run", "p05.run"]);
  expect(cases.filter((c) => !known.has(c.fn)).map((c) => c.fn)).toEqual([]);
});
