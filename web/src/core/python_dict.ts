// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Access to JSON data that may have the wrong type, with the same errors as Python. JavaScript's own
 * `TypeError` must not be used for this, because it would also hide mistakes in our code.
 */
import { PyTypeError } from "../engine/errors";
import { pyStrip, pyTypeName } from "../lib/py_builtins";
import { PyFloat } from "../lib/python_json";

export type Dict = Record<string, unknown>;

export function isDict(value: unknown): value is Dict {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** `{**value}` */
export function unpack(value: unknown): Dict {
  if (!isDict(value)) throw new PyTypeError(`'${pyTypeName(value)}' object is not a mapping`);
  return value;
}

export function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && pyStrip(value) !== "";
}

/** Convert parsed Python JSON to plain values for a response or a comparison. `1.0` becomes `1`. */
export function toPlain(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(toPlain);
  if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toPlain(item)]));
  return value;
}
