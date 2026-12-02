// SPDX-License-Identifier: AGPL-3.0-only

/** Python rules that the ported feedback modules depend on and `lib/py_builtins.ts` does not have. */
import { OSError } from "../engine/errors";
import { pyStrip } from "../lib/py_builtins";
import { compareCodePoints, pyJsonDumps } from "../lib/python_json";

export type PyDict = Record<string, unknown>;

export function isDict(value: unknown): value is PyDict {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Characters matched by `str.isspace()`, `str.strip()` and `\s` in Python. JavaScript's `\s` differs slightly. */
export const PY_SPACE = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const SPACES = new RegExp(`[${PY_SPACE}]`, "g");

export function removeSpaces(value: string): string {
  return value.replace(SPACES, "");
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && pyStrip(value) !== "";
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
