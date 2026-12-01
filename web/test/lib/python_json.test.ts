// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares `pyJsonLoads` with `json.loads` from CPython 3.12.16 (`tools/oracle/gen_lib.py`).
 *
 * Rules, written before `objectPairsHook` existed (level E, no tolerance):
 * - Without the hook: the same values, key order and number types, and the same errors. A `JSONDecodeError`
 *   has the same text, `pos`, `lineno` and `colno`. Floats have the same 64 bits. All NaN values are equal.
 *   Objects keep JavaScript's order for keys that look like integers; no case uses such keys.
 * - With a hook that rejects duplicate keys: the same calls in the same order with the same pairs, the same
 *   first error, and the hook's own error object is thrown unchanged.
 * Python's limits for nesting (9,997 levels) and integers (4,300 digits) are not part of `pyJsonLoads`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JSONDecodeError } from "../../src/engine/errors";
import { type JsonValue, PyFloat, pyJsonLoads } from "../../src/lib/python_json";

type Text = string | { utf16: number[] };
type Typed =
  | null | boolean | Text
  | { int: string } | { float: string } | { array: Typed[] } | { object: [Text, Typed][] };
type Result =
  | { value: Typed }
  | { error: "JSONDecodeError"; message: string; pos: number; lineno: number; colno: number }
  | { error: "DuplicateKey"; key: Text };

interface Case {
  text: string;
  plain: Result;
  reject: Result;
  calls: [Text, Typed][][];
}

const cases = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/python_json.json", import.meta.url), "utf8"),
) as Case[];

const decodeText = (text: Text) => (typeof text === "string" ? text : String.fromCharCode(...text.utf16));

function floatBits(value: number): string {
  return Number.isNaN(value) ? "nan" : new BigUint64Array(Float64Array.of(value).buffer)[0].toString(16);
}

/** Parse Python's `float.hex()`. */
function parseFloatHex(text: string): number {
  if (text === "nan") return NaN;
  if (text === "inf") return Infinity;
  if (text === "-inf") return -Infinity;
  const match = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  const exponent = Number(match[4]) - match[3].length * 4;
  const half = Math.trunc(exponent / 2);
  const value = Number(BigInt(`0x${match[2]}${match[3]}`)) * 2 ** half * 2 ** (exponent - half);
  return match[1] ? -value : value;
}

function expected(value: Typed): unknown {
  if (value === null || typeof value !== "object") return value;
  if ("utf16" in value) return decodeText(value);
  if ("int" in value) return { int: BigInt(value.int) };
  if ("float" in value) return { float: floatBits(parseFloatHex(value.float)) };
  if ("array" in value) return { array: value.array.map(expected) };
  return { object: value.object.map(([key, item]) => [decodeText(key), expected(item)]) };
}

function actual(value: JsonValue): unknown {
  if (value instanceof PyFloat) return { float: floatBits(value.value) };
  if (typeof value === "bigint") return { int: value };
  if (typeof value === "number") return Number.isInteger(value) ? { int: BigInt(value) } : { float: floatBits(value) };
  if (Array.isArray(value)) return { array: value.map(actual) };
  if (value !== null && typeof value === "object") {
    return { object: Object.entries(value).map(([key, item]) => [key, actual(item)]) };
  }
  return value;
}

function expectedResult(result: Result): unknown {
  if ("value" in result) return { value: expected(result.value) };
  return "key" in result ? { ...result, key: decodeText(result.key) } : result;
}

class DuplicateKey extends Error {
  constructor(readonly key: string) {
    super("duplicate");
  }
}

function run(load: () => JsonValue): unknown {
  try {
    return { value: actual(load()) };
  } catch (error) {
    if (error instanceof DuplicateKey) return { error: "DuplicateKey", key: error.key };
    if (!(error instanceof JSONDecodeError)) throw error;
    const { message, pos, lineno, colno } = error;
    return { error: "JSONDecodeError", message, pos, lineno, colno };
  }
}

const named = cases.map((item, index) => [index, JSON.stringify(item.text).slice(0, 80), item] as const);

it("has the expected reference cases", () => {
  expect(cases).toHaveLength(118);
  expect(cases.filter((item) => "error" in item.plain)).toHaveLength(62);
  expect(cases.filter((item) => "key" in item.reject)).toHaveLength(20);
});

describe("without a hook", () => {
  it.each(named)("case %i: %s", (_index, _label, item) => {
    expect(run(() => pyJsonLoads(item.text))).toEqual(expectedResult(item.plain));
  });
});

describe("with a hook that rejects duplicate keys", () => {
  it.each(named)("case %i: %s", (_index, _label, item) => {
    const calls: unknown[] = [];
    const result = run(() => pyJsonLoads(item.text, {
      objectPairsHook: (pairs) => {
        calls.push(pairs.map(([key, value]) => [key, actual(value)]));
        const seen = new Set<string>();
        for (const [key] of pairs) {
          if (seen.has(key)) throw new DuplicateKey(key);
          seen.add(key);
        }
        return Object.fromEntries(pairs);
      },
    }));
    expect(calls).toEqual(
      item.calls.map((pairs) => pairs.map(([key, value]) => [decodeText(key), expected(value)])),
    );
    expect(result).toEqual(expectedResult(item.reject));
  });

  it("throws the hook's own error and uses its result", () => {
    const error = new DuplicateKey("x");
    let caught: unknown;
    try {
      pyJsonLoads('{"a":{}}', { objectPairsHook: () => { throw error; } });
    } catch (value) {
      caught = value;
    }
    expect(caught).toBe(error);
    expect(pyJsonLoads('[{"a":{}}]', { objectPairsHook: (pairs) => pairs.length })).toEqual([1]);
  });
});
