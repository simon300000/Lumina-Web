// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Parsed LUT files (JSON or msgpack) as Python sees them.
 *
 * A dict is always a `Map`. A JavaScript object would move integer-like keys such as "2" and "1" into number
 * order. The order of a palette sets the channel numbers of recipes, so that would change recipes.
 * Numbers follow `lib/python_json.ts`: an integral number or bigint is an int, `PyFloat` is an integral float.
 */
import { AttributeError, OverflowError, PyTypeError } from "../engine/errors";
import { pyFloatValue, pyInt, pyTypeName } from "../lib/py_builtins";
import { packb, unpackb } from "../lib/msgpack";
import { type JsonValue, PyFloat, pyFloat, pyJsonLoads } from "../lib/python_json";

export type LutDict = Map<string, unknown>;

/** `json.loads(text)`, with every object as a `Map`. Duplicate keys keep the first place and the last value. */
export function lutJsonLoads(text: string): unknown {
  return pyJsonLoads(text, { objectPairsHook: (pairs) => new Map(pairs) as unknown as JsonValue });
}

const FLOATS = {
  wrap: (value: number) => pyFloat(value),
  unwrap: (value: unknown) => (value instanceof PyFloat ? value.value : undefined),
};

/** `msgpack.unpackb(data, raw=False)`. Dicts are Maps, bin values are Uint8Array, and a float 1.0 stays a float. */
export function lutMsgpackLoads(data: Uint8Array): unknown {
  return unpackb(data, { floats: FLOATS });
}

/** `msgpack.packb(value, use_bin_type=True)` of a value from `lutMsgpackLoads`: floats are written as float64. */
export function lutMsgpackDumps(value: unknown): Uint8Array<ArrayBuffer> {
  return packb(value, { floats: FLOATS }) as Uint8Array<ArrayBuffer>;
}

/** `isinstance(value, dict)`. */
export function isDict(value: unknown): value is LutDict {
  return value instanceof Map;
}

/** `value.get(key, fallback)`. */
export function dictGet(value: unknown, key: string, fallback: unknown = null): unknown {
  if (!isDict(value)) throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'get'`);
  return value.has(key) ? value.get(key) : fallback;
}

/** `text in container`. */
export function pyContains(container: unknown, text: string): boolean {
  if (typeof container === "string" || Array.isArray(container)) return container.includes(text);
  if (isDict(container)) return container.has(text);
  throw new PyTypeError(`argument of type '${pyTypeName(container)}' is not iterable`);
}

/** `int(value)`. A bigint only when the value is not a safe integer. */
export function toPyInt(value: unknown): number | bigint {
  const result = pyInt(value);
  const number = Number(result);
  return Number.isSafeInteger(number) ? number : result;
}

/** `float(value)`, with the OverflowError for integers that are too large. */
export function toPyFloat(value: unknown): number {
  const result = pyFloatValue(value);
  if (typeof value === "bigint" && !Number.isFinite(result)) {
    throw new OverflowError("int too large to convert to float");
  }
  return result;
}
