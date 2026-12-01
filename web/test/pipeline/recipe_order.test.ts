// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for core/recipe_order.ts, written and committed before it existed. They were written
// while it was being decided which module ports this file, and before anyone had seen a TypeScript result.
// Not covered, so not supported by these tests: a base channel that does not fit the dtype of the matrix,
// and material numbers above 2^53 - 1 in recipes. This file does not sort, remove duplicates or break ties.
//
// Everything is level E: the same values, order, shape, dtype, error class and error text as upstream
// ec3df716. There is no numeric tolerance. Recipes are plain number arrays or rows of an int32 array,
// as in predictive_lut.py; the results are always plain arrays. Material matrices are
// { dtype, shape, data }, and the dtype never depends on the JavaScript array type; their
// int64 and uint64 values are compared as BigInt. Values above 2^53 - 1 are not in the reference data
// for recipes, because recipes hold small material numbers; matrices do not have that limit.
// If a matrix already has enough layers, the same object must be returned ("same"), also for unsigned
// types. The input must not change.
// Reference data: tools/oracle/gen_rasterpipe_recipe_order.py. It must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import * as recipeOrder from "../../src/core/recipe_order.ts";
import * as errors from "../../src/engine/errors.ts";

const url = new URL("../../../tests/fixtures/rasterpipe/recipe_order/cases.json", import.meta.url);
const { cases } = JSON.parse(readFileSync(url, "utf8"), (key, value, context?: { source?: string }) =>
  // 2^64 - 1 in a uint64 matrix must stay exact.
  typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "")
    ? BigInt(context!.source!)
    : value,
) as { cases: any[] };

const TYPES: Record<string, any> = {
  bool: Uint8Array, uint8: Uint8Array, int8: Int8Array, uint16: Uint16Array, int16: Int16Array,
  uint32: Uint32Array, int32: Int32Array, uint64: BigUint64Array, int64: BigInt64Array,
};
const SPECIAL: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity };

function decode(value: any): any {
  if (typeof value === "string" && value in SPECIAL) return SPECIAL[value];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const { dtype, shape, data } = value;
  const items = dtype.endsWith("64") ? data.map(BigInt) : data.map(Number);
  return { dtype, shape, data: TYPES[dtype].from(items) };
}

const camelCase = (name: string) => name.replace(/_(.)/g, (_, letter) => letter.toUpperCase());

test.each(cases.map((c, i) => [`${i} ${c.fn}`, c]))("%s", (_, { fn, args, result, error, same }) => {
  // A row of an int32 array is a plain Int32Array; only material matrices are { dtype, shape, data }.
  const decodeArg = (arg: any) => {
    const value = decode(arg);
    return fn === "pad_material_matrix_layers" ? value : (value?.data ?? value);
  };
  const input = args.map(decodeArg);
  const call = () => (recipeOrder as any)[camelCase(fn)](...input);
  if (error) {
    // Python's built-in errors have the same name in errors.ts, except TypeError.
    const type = (errors as any)[error.type === "TypeError" ? "PyTypeError" : error.type];
    let thrown: any;
    try {
      call();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(type);
    expect(thrown.constructor).toBe(type);
    expect(thrown.message).toBe(error.message);
  } else {
    const actual = call();
    expect(actual).toEqual(decode(result));
    if (same !== undefined) expect(actual === input[0]).toBe(same);
  }
  expect(input).toEqual(args.map(decodeArg));
});

test("all functions are covered", () => {
  const exported = Object.entries(recipeOrder).filter(([, value]) => typeof value === "function");
  expect(new Set(exported.map(([name]) => name))).toEqual(new Set(cases.map((c) => camelCase(c.fn))));
});
