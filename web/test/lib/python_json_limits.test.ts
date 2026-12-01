// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares the limits of `pyJsonLoads` with `json.loads` (`tools/oracle/gen_lib.py`).
 *
 * The nesting limit is not a fixed rule of Python. 9,997 levels were measured with CPython 3.12.16 on macOS
 * arm64, when no other C function is between the Python code and `json.loads`. Every C call around it lowers
 * the limit; Python frames, threads and stack sizes do not (`tools/oracle/probe_json_depth.py`, with its
 * results in `python_json_depth.json`). Other platforms and builds can have other limits.
 *
 * Rules, written before the limits were added to the TypeScript code:
 * - Level E: the same documents are accepted, with the same depth and innermost value. The same errors have
 *   the same class and text. This includes both sides of the limits for arrays, objects and mixed levels, the
 *   limit of 4,300 digits for integers only, and which of several errors comes first.
 * - Level E: with a hook, an object that ends at level 9,996 or deeper is a RecursionError. This is Python's
 *   limit for hooks written in Python, like all of upstream's.
 * - Rejected only: near the limit, Python can run out of stack while it creates a syntax, integer or hook
 *   error, and raises a RecursionError instead. `isInternal` finds these cases in the reference. The
 *   TypeScript code must also reject these documents, but may report the original error.
 * - JavaScript errors, such as a stack overflow (RangeError), are never accepted.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { serializeError } from "../../src/engine/errors";
import { type JsonValue, PyFloat, pyJsonLoads } from "../../src/lib/python_json";

type Summary = { depth: number } & (
  | { int_hex: string } | { text_length: number } | { type: "list" | "dict"; length: number } | { value: unknown });
type Result = { error: string; message: string } | Summary;

interface Case {
  name: string;
  parts: [string, number][];
  plain: Result;
  reject: Result;
}

const { environment, cases } = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/python_json_limits.json", import.meta.url), "utf8"),
) as { environment: string; cases: Case[] };

const isDecodingLimit = (result: Result) => "error" in result && result.message.includes("while decoding a JSON");

/** Python ran out of stack for something other than the nesting itself. */
function isInternal(item: Case, key: "plain" | "reject"): boolean {
  const result = item[key];
  if (!("error" in result) || result.error !== "RecursionError" || isDecodingLimit(result)) return false;
  const isHookLimit = key === "reject" && !("error" in item.plain) && !item.name.startsWith("duplicate keys")
    && result.message === "maximum recursion depth exceeded";
  return !isHookLimit;
}

class DuplicateKey extends Error {}

function typed(value: JsonValue): unknown {
  if (value instanceof PyFloat) return { float: value.value };
  if (typeof value === "number") return Number.isInteger(value) ? { int: String(value) } : { float: value };
  return value;
}

/** Python's `float.hex()` for the numbers in these cases. */
function parseFloatHex(text: string): number {
  if (text === "inf") return Infinity;
  const match = /^0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  return Number(BigInt(`0x${match[1]}${match[2]}`)) * 2 ** (Number(match[3]) - match[2].length * 4);
}

function summarize(value: JsonValue): Record<string, unknown> {
  let depth = 0;
  let current = value;
  for (;;) {
    if (Array.isArray(current) && current.length === 1) current = current[0];
    else if (current !== null && typeof current === "object" && !Array.isArray(current) && !(current instanceof PyFloat)
      && Object.keys(current).length === 1) current = Object.values(current)[0];
    else break;
    depth += 1;
  }
  if (typeof current === "bigint") return { depth, int: current };
  if (typeof current === "string" && current.length > 100) return { depth, text_length: current.length };
  if (Array.isArray(current)) return { depth, type: "list", length: current.length };
  if (current !== null && typeof current === "object" && !(current instanceof PyFloat)) {
    return { depth, type: "dict", length: Object.keys(current).length };
  }
  return { depth, value: typed(current) };
}

function expected(result: Result): unknown {
  if ("error" in result) return result;
  if ("int_hex" in result) {
    const negative = result.int_hex.startsWith("-");
    const value = BigInt(negative ? result.int_hex.slice(1) : result.int_hex);
    return { depth: result.depth, int: negative ? -value : value };
  }
  if ("value" in result) {
    const value = result.value as { float?: string } | null;
    if (value !== null && typeof value === "object" && value.float !== undefined) {
      return { depth: result.depth, value: { float: parseFloatHex(value.float) } };
    }
  }
  return result;
}

const rejectDuplicates = (pairs: [string, JsonValue][]) => {
  const result = Object.fromEntries(pairs) as Record<string, JsonValue>;
  if (Object.keys(result).length !== pairs.length) throw new DuplicateKey("a");
  return result;
};

it("has the expected reference cases", () => {
  expect(environment).toBe("CPython 3.12.16 Darwin arm64");
  expect(cases).toHaveLength(131);
  expect(new Set(cases.map((item) => item.name)).size).toBe(131);
  // Valid documents on both sides of the limit are always compared exactly.
  for (const name of ["9997 arrays", "9998 arrays", "9997 objects", "9998 objects",
    "9997 mixed levels, array first", "9998 mixed levels, object first"]) {
    const item = cases.find((candidate) => candidate.name === name)!;
    expect([isInternal(item, "plain"), isInternal(item, "reject")]).toEqual([false, false]);
  }
  // Only errors that Python could not create, always next to the limit.
  for (const item of cases) {
    if (isInternal(item, "plain") || isInternal(item, "reject")) {
      expect(item.name).toMatch(/(inside|at level) 999[4-7]|^9997 (arrays|objects) with/);
    }
  }
});

describe.each(["plain", "reject"] as const)("%s", (key) => {
  it.each(cases.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    const text = item.parts.map(([part, count]) => part.repeat(count)).join("");
    let actual: unknown;
    try {
      actual = summarize(pyJsonLoads(text, key === "plain" ? {} : { objectPairsHook: rejectDuplicates }));
    } catch (error) {
      const name = error instanceof DuplicateKey ? "DuplicateKey" : serializeError(error).registered;
      if (name === null) throw error;
      actual = { error: name, message: (error as Error).message };
    }
    if (isInternal(item, key)) expect(actual).toHaveProperty("error");
    else expect(actual).toEqual(expected(item[key]));
  });
});
