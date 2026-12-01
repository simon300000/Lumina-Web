// SPDX-License-Identifier: AGPL-3.0-only

/** Python rules that the ported feedback modules depend on: `str()`, truthiness, `dict.get` and `pathlib` names. */
import { AttributeError, OSError, ValueError, reprString } from "../engine/errors";
import { PyFloat, compareCodePoints, floatRepr, pyJsonDumps } from "../lib/python_json";

export type PyDict = Record<string, unknown>;

export function isDict(value: unknown): value is PyDict {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Plain copy without undefined members, like `copy.deepcopy` for JSON data. Keeps Python floats. */
export function copyJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyJson) as T;
  if (!isDict(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyJson(item)])) as T;
}

/** `bool(value)` for JSON data. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof PyFloat) return value.value !== 0;
  if (Number.isNaN(value)) return true;
  if (isDict(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

function typeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (value instanceof PyFloat) return "float";
  if (typeof value === "bigint") return "int";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (Array.isArray(value)) return "list";
  return value instanceof Object ? value.constructor.name : typeof value;
}

/** `value.get(key)`, which raises AttributeError if the value is not a dict. Missing keys are undefined. */
export function dictGet(value: unknown, key: string): unknown {
  if (!isDict(value)) throw new AttributeError(`'${typeName(value)}' object has no attribute 'get'`);
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** `repr(value)` for JSON data. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") return reprString(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value).toString() : floatRepr(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof PyFloat) return floatRepr(value.value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  return `{${Object.entries(value).map(([key, item]) => `${reprString(key)}: ${pyRepr(item)}`).join(", ")}}`;
}

/** `str(value)` for JSON data. */
export function pyStr(value: unknown): string {
  return typeof value === "string" ? value : pyRepr(value);
}

/** Characters matched by `str.isspace()`, `str.strip()` and `\s` in Python. JavaScript's `\s` differs slightly. */
export const PY_SPACE = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");
const SPACES = new RegExp(`[${PY_SPACE}]`, "g");

export function strip(value: string): string {
  return value.replace(STRIP, "");
}

export function removeSpaces(value: string): string {
  return value.replace(SPACES, "");
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && strip(value) !== "";
}

/** `int(text)`. */
export function parseInteger(text: string): number {
  const stripped = strip(text);
  if (!/^[+-]?[0-9]+(_[0-9]+)*$/.test(stripped)) {
    throw new ValueError(`invalid literal for int() with base 10: ${reprString(text)}`);
  }
  return Number(stripped.replaceAll("_", "")) + 0;
}

/** Parts of a POSIX path as in `PurePosixPath.parts`, without the root. */
export function pathParts(path: string): string[] {
  return path.split("/").filter((part) => part !== "" && part !== ".");
}

/** `Path(path).name`. */
export function pathName(path: string): string {
  return pathParts(path).at(-1) ?? "";
}

/** `Path(path).suffix` (Python 3.12). */
export function pathSuffix(path: string): string {
  const name = pathName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

/** `Path(path).stem` (Python 3.12). */
export function pathStem(path: string): string {
  const name = pathName(path);
  const suffix = pathSuffix(path);
  return suffix === "" ? name : name.slice(0, -suffix.length);
}

/** The order of `sorted(paths)` for `Path` objects, which compares part by part. */
export function comparePaths(left: string, right: string): number {
  const a = pathParts(left);
  const b = pathParts(right);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compareCodePoints(a[index], b[index]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** `json.dumps(value, ensure_ascii=False, indent=2)`. */
export function dumpIndented(value: unknown, indent = ""): string {
  const inner = `${indent}  `;
  if (Array.isArray(value) && value.length > 0) {
    return `[\n${value.map((item) => inner + dumpIndented(item, inner)).join(",\n")}\n${indent}]`;
  }
  if (isDict(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length > 0) {
      const lines = entries.map(([key, item]) =>
        `${inner}${pyJsonDumps(key, { ensureAscii: false })}: ${dumpIndented(item, inner)}`);
      return `{\n${lines.join(",\n")}\n${indent}}`;
    }
  }
  return pyJsonDumps(value, { ensureAscii: false });
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Browser storage reports I/O failures as DOMException, where Python raises OSError. */
export function asOSError(error: unknown): unknown {
  return error instanceof DOMException ? new OSError(`${error.name}: ${error.message}`, { cause: error }) : error;
}
