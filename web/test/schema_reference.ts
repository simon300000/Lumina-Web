// SPDX-License-Identifier: AGPL-3.0-only
// Helpers for the schema reference tests (tools/oracle/gen_engine_product.py and gen_engine_behavior.py).
import { PyFloat, pyJsonLoads, type JsonValue } from "../src/lib/python_json";
import * as t from "../src/engine/schema";

export type Text = string | [string, string, number, string];

export function expand(text: Text): string {
  return typeof text === "string" ? text : text[0] + text[1].repeat(text[2]) + text[3];
}

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

/**
 * `json.loads`. JavaScript objects put names such as "1" first, so an object with such a name is read as a `Map`,
 * which keeps the order of Python.
 */
export function loads(text: string): JsonValue {
  return pyJsonLoads(text, {
    objectPairsHook: (pairs) => {
      if (pairs.some(([key]) => ARRAY_INDEX.test(key) && Number(key) < 2 ** 32 - 1)) {
        return new Map(pairs) as unknown as JsonValue;
      }
      const result: Record<string, JsonValue> = {};
      for (const [key, value] of pairs) {
        Object.defineProperty(result, key, { value, writable: true, enumerable: true, configurable: true });
      }
      return result;
    },
  });
}

/** The same encoding as `encode()` in the generators. */
export function encode(value: unknown): unknown {
  if (value instanceof PyFloat) return encode(value.value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $float: "nan" };
    if (!Number.isFinite(value)) return { $float: value > 0 ? "inf" : "-inf" };
    if (Object.is(value, -0)) return { $float: "-0.0" };
    return value;
  }
  if (typeof value === "bigint") {
    return value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)
      ? { $int: String(value) } : Number(value);
  }
  if (Array.isArray(value)) return value.map(encode);
  if (value instanceof Set) return { $set: [...value].sort() };
  if (value instanceof Map) return { $dict: [...value].map(([key, item]) => [key, encode(item)]) };
  if (value !== null && typeof value === "object") {
    const dict = { $dict: Object.entries(value).map(([key, item]) => [key, encode(item)]) };
    return t.isModel(value) ? { $model: dict, set: [...t.modelFieldsSet(value)].sort() } : dict;
  }
  return value;
}

/**
 * Expected values as the Web code returns them: an `int` result is a JavaScript number, and plain objects put names
 * such as "1" first. `exact` keeps large integers (for `Any`).
 */
export function normalize(value: unknown, exact: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, exact));
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if ("$int" in object && !exact) {
    const number = Number(object.$int as string);
    return Number.isFinite(number) ? number : { $float: number > 0 ? "inf" : "-inf" };
  }
  if ("$dict" in object) {
    const entries = (object.$dict as [string, unknown][]).map(([key, item]) => [key, normalize(item, exact)]);
    const ordered: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      Object.defineProperty(ordered, key as string, { value: item, enumerable: true, configurable: true });
    }
    return { $dict: Object.entries(ordered) };
  }
  if ("$model" in object) return { $model: normalize(object.$model, exact), set: object.set };
  return value;
}

export type Outcome = { value?: unknown; length?: number; rejected?: true; raises?: string };

/** What is compared: accepted or not, the value, and errors that are not validation errors. */
export function outcome(call: () => unknown, isLong: boolean): Outcome {
  let value: unknown;
  try {
    value = call();
  } catch (error) {
    if (error instanceof t.ValidationError) return { rejected: true };
    return { raises: (error as Error).name };
  }
  if (isLong && value !== null && typeof value === "object") {
    const size = value instanceof Set || value instanceof Map ? value.size : Object.keys(value).length;
    return { length: Array.isArray(value) ? value.length : size };
  }
  if (isLong && typeof value === "string") {
    return { length: value.length - (value.match(/[\ud800-\udbff][\udc00-\udfff]/g)?.length ?? 0) };
  }
  return { value: encode(value) };
}

export function expected(result: Record<string, unknown>, exact: boolean): Outcome {
  if ("errors" in result) return { rejected: true };
  if ("raises" in result) return { raises: result.raises as string };
  if ("length" in result) return { length: result.length as number };
  return { value: normalize(result.value, exact) };
}
