// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Access to JSON data that may have the wrong type, with the same errors as Python. JavaScript's own
 * `TypeError` must not be used for this, because it would also hide mistakes in our code.
 */
import { AttributeError, KeyError, PyTypeError } from "../engine/errors";
import { strip } from "../api/feedback_python";
import { PyFloat, pyJsonDumps } from "../lib/python_json";

export { strip };

export type Dict = Record<string, unknown>;

export function isDict(value: unknown): value is Dict {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function typeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (value instanceof PyFloat) return "float";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  return typeof value === "bigint" ? "int" : "dict";
}

/** `value[key]` */
export function getItem(value: unknown, key: string): unknown {
  if (isDict(value)) {
    if (Object.hasOwn(value, key)) return value[key];
    throw new KeyError(key);
  }
  if (Array.isArray(value)) throw new PyTypeError("list indices must be integers or slices, not str");
  if (typeof value === "string") throw new PyTypeError("string indices must be integers, not 'str'");
  throw new PyTypeError(`'${typeName(value)}' object is not subscriptable`);
}

/** `value.get(key, fallback)` */
export function dictGet(value: unknown, key: string, fallback: unknown = null): unknown {
  if (!isDict(value)) throw new AttributeError(`'${typeName(value)}' object has no attribute 'get'`);
  return Object.hasOwn(value, key) ? value[key] : fallback;
}

/** `{**value}` */
export function unpack(value: unknown): Dict {
  if (!isDict(value)) throw new PyTypeError(`'${typeName(value)}' object is not a mapping`);
  return value;
}

/** `for item in value` */
export function iterate(value: unknown): unknown[] {
  if (Array.isArray(value)) return value as unknown[];
  if (typeof value === "string") return [...value];
  if (isDict(value)) return Object.keys(value);
  throw new PyTypeError(`'${typeName(value)}' object is not iterable`);
}

/** Python truth value of JSON data. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof PyFloat) return value.value !== 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return Number.isNaN(value) || Boolean(value);
}

export function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && strip(value) !== "";
}

/** `str(value)` for strings, numbers, booleans and None. */
export function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return pyJsonDumps(value, { ensureAscii: false });
}

/** Convert parsed Python JSON to plain values for a response or a comparison. `1.0` becomes `1`. */
export function toPlain(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(toPlain);
  if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toPlain(item)]));
  return value;
}
