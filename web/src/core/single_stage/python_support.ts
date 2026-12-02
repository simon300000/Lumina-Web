// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Python behaviour used by the material library. This is the only file of the material library that
 * imports the shared JSON and built-in helpers.
 */
import { AttributeError, UnicodeDecodeError } from "../../engine/errors";
import { deepcopyJson, pyBool, pyCasefold, pyInt, pyStr, pyStrip, pyTypeName } from "../../lib/py_builtins";
import { PyFloat, compareCodePoints, pyJsonDumps, pyJsonLoads } from "../../lib/python_json";

export { compareCodePoints, deepcopyJson, pyBool, pyCasefold, pyInt, pyJsonDumps, pyJsonLoads, pyStr, pyStrip };

/** A JSON object whose numbers follow `lib/python_json.ts`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Dict = Record<string, any>;

/** `isinstance(value, dict)`. */
export function isDict(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);
}

/** Reject a value that has no `get` method, like `value.get(…)`. */
export function requireDict(value: unknown): Dict {
  if (!isDict(value)) throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'get'`);
  return value;
}

/** `key in value`. */
export function hasKey(value: Dict, key: string): boolean {
  return Object.hasOwn(value, key);
}

/** `value.get(key)`. Inherited JavaScript properties are never returned. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function get(value: Dict, key: string): any {
  return hasKey(value, key) ? value[key] : null;
}

/** `value[key] = item`, also for `__proto__`. */
export function setKey(value: Dict, key: string, item: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(value, key, { value: item, writable: true, enumerable: true, configurable: true });
  } else {
    value[key] = item;
  }
}

/** `value.setdefault(key, item)`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function setDefault(value: Dict, key: string, item: unknown): any {
  if (!hasKey(value, key)) setKey(value, key, item);
  return value[key];
}

/** `str(value or fallback)`. */
export function strOr(value: unknown, fallback = ""): string {
  return pyStr(pyBool(value) ? value : fallback);
}

/** `value.split()` */
export function pySplit(value: string): string[] {
  return value.split(/[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter(Boolean);
}

/** Python integers: a number when it is exact, otherwise a bigint. */
export function toInt(value: bigint): number | bigint {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

/** `isinstance(value, int) and not isinstance(value, bool)`. */
export function isPyInt(value: unknown): value is number | bigint {
  return typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));
}

/** Convert parsed JSON to plain values for an API response. */
export function toPlainJson<T>(value: T): T {
  if (value instanceof PyFloat) return value.value as T;
  if (typeof value === "bigint") return Number(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => toPlainJson(item)) as T;
  if (value === null || typeof value !== "object") return value;
  const result: Dict = {};
  for (const [key, item] of Object.entries(value)) setKey(result, key, toPlainJson(item as unknown));
  return result as T;
}

/** `json.dumps(value, ensure_ascii=False, indent=2)`. */
export function dumpJson(value: unknown, indent = "\n"): string {
  const inner = `${indent}  `;
  if (Array.isArray(value) && value.length > 0) {
    return `[${value.map((item) => inner + dumpJson(item, inner)).join(",")}${indent}]`;
  }
  if (isDict(value) && Object.keys(value).length > 0) {
    const items = Object.entries(value).map(([key, item]) =>
      `${inner}${pyJsonDumps(key, { ensureAscii: false })}: ${dumpJson(item, inner)}`);
    return `{${items.join(",")}${indent}}`;
  }
  return pyJsonDumps(value, { ensureAscii: false });
}

/** `bytes.decode("utf-8")`. Callers only use the error type, so the position of the bad byte is not found. */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new UnicodeDecodeError("utf-8", bytes, 0, bytes.length, "invalid data");
  }
}

/** `datetime.now(timezone.utc).isoformat()`. As in Python, zero microseconds are not written. */
export function isoformatUtc(milliseconds = Date.now()): string {
  const [seconds, fraction] = new Date(milliseconds).toISOString().slice(0, -1).split(".");
  return `${seconds}${fraction === "000" ? "" : `.${fraction}000`}+00:00`;
}

/** `strftime("%Y%m%d_%H%M%S")`. */
export function timestamp(date: Date, utc: boolean): string {
  const local = utc ? date : new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
}
