// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for core/pipeline/p04_cache_building.ts and p05_palette_extraction.ts, written and
// committed before they existed.
//
// Everything is level E: the same keys, key order, values, types, error classes and error text as upstream
// ec3df716. There is no tolerance. The ctx and the cache are plain objects with upstream's key names.
// - run(ctx) fills the ctx it is given and returns it. After an error the ctx has whatever upstream had
//   already stored in it ("args_after"), for example preview_rgba and cache when the timings fail.
// - Keys that upstream only adds in some cases (pixel_scale, glb_max_meshes, original_quantized_image and the
//   four solver keys) are in the cache in exactly those cases, at the same place. The key order of the ctx
//   and of the cache is compared: all their keys are fixed names, so a JavaScript object keeps their order.
// - RULE CHANGED after the first version (review, approved by main): floats are plain numbers, never PyFloat
//   (see pipeline_utils.test.ts). hue_weight and chroma_gate default to 0 and 15 as numbers. The value of a
//   timing is not compared; it must be a non-negative number. A new test sends the cache and the palette
//   through structuredClone: the values, types and comparisons must not change.
// - "identity" says which arrays, dicts and lists are the same object in upstream, before and after the call.
//   The data array of an image is its identity. preview_rgba in the cache is a copy; matched_rgb,
//   mask_solid, material_matrix and the original_* arrays that are not given are the input arrays.
// - Material matrices are { dtype, shape, data } and keep their dtype. Masks are uint8 arrays of 0 and 1.
// Not covered: matched images with 1 channel (they would be broadcast), a material matrix of None
// (upstream makes an object array), masks and images with other numbers of dimensions, and log texts.
// Reference data: tools/oracle/gen_rasterpipe_utils.py. It must not be changed to make a test pass.
import { describe, expect, test } from "vitest";
import { run as runP04 } from "../../src/core/pipeline/p04_cache_building.ts";
import { run as runP05 } from "../../src/core/pipeline/p05_palette_extraction.ts";
import {
  FLOAT_ONLY, SECONDS, type Case, applyAlias, cases, expectError, expectSame, expected, groups, input, pool,
} from "./utils_reference.ts";

const RUN: Record<string, (ctx: any) => any> = { "p04.run": runP04, "p05.run": runP05 };
const TIMING: Record<string, string> = { "p04.run": "p04_s", "p05.run": "p05_s" };

/** The ctx with the timing that this step wrote replaced by the text that the reference has. */
function withoutTime(fn: string, ctx: any): any {
  const timings = ctx._preview_timings;
  const value = timings?.[TIMING[fn]];
  expect(typeof value, "the timing is a plain number").toBe("number");
  expect(Number(value)).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(Number(value))).toBe(true);
  return { ...ctx, _preview_timings: { ...timings, [TIMING[fn]]: SECONDS } };
}

function check(c: Case): void {
  const ctx = input(c.args[0]);
  applyAlias(ctx, c.alias);
  const before = pool("in", ctx);
  let result: any;
  let thrown: any;
  try {
    result = RUN[c.fn](ctx);
  } catch (error) {
    thrown = error;
  }
  if (c.error) {
    expectError(thrown, c.error);
    expectSame(ctx, expected(c.args_after), "ctx after the error");
    return;
  }
  if (thrown) throw thrown;
  expect(result === ctx).toBe(c.returns_arg0);
  expectSame(withoutTime(c.fn, result), expected(c.result));

  const after = pool("out", { preview_rgba: result.preview_rgba });
  if (result.cache !== null && typeof result.cache === "object" && !Array.isArray(result.cache)) {
    after.set("out.cache", result.cache);
    for (const [name, object] of pool("cache", result.cache)) after.set(name, object);
  }
  expect(groups(new Map([...before, ...after]))).toEqual(c.identity);
}

for (const fn of Object.keys(RUN)) {
  describe(fn, () => {
    const all = cases.filter((c) => c.fn === fn);
    const mine = all.filter((c) => !FLOAT_ONLY.has(c.name));
    test("has cases", () => expect(mine.length).toBeGreaterThan(0));
    test.each(mine.map((c, i) => [`${i} ${c.name}`, c] as const))("%s", (_, c) => check(c));
    // Known differences (see the handoff): skipped, so they do not count as passed.
    const known = all.filter((c) => FLOAT_ONLY.has(c.name));
    if (known.length) test.skip.each(known.map((c) => [c.name, c] as const))("known differences: %s", (_, c) => check(c));
    test("only the known cases differ", () => {
      const differing = all.filter((c) => { try { check(c); return false; } catch { return true; } }).map((c) => c.name);
      expect(differing).toEqual(known.map((c) => c.name));
    });
  });
}

describe("structuredClone", () => {
  const named: [string, string][] = [
    ["p04.run", "defaults are floats"],
    ["p04.run", "everything given"],
    ["p05.run", "after p04"],
    ["p05.run", "after p04 with timings"],
  ];
  test.each(named)("%s: %s", (fn, name) => {
    const c = cases.find((x) => x.fn === fn && x.name === name)!;
    const ctx = input(c.args[0]);
    applyAlias(ctx, c.alias);
    const out = fn === "p04.run" ? runP05(RUN[fn](ctx)) : RUN[fn](ctx);
    const copy = structuredClone(out);
    // Same values and the same types (a class instance would be a plain object after the copy).
    expect(copy).toStrictEqual(out);
    const numbers = [out.cache.hue_weight, out.cache.chroma_gate, ...Object.values<number>(out._preview_timings)];
    for (const entry of out.cache.color_palette) numbers.push(entry.percentage);
    for (const value of numbers) {
      expect(typeof value).toBe("number");
      expect(copy.cache.hue_weight > -1).toBe(true);
    }
    expect(copy.cache.color_palette.every((e: any) => e.percentage > -1 && e.percentage <= 100)).toBe(true);
  });
});
