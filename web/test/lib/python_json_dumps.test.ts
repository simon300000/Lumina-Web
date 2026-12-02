// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares `pyJsonDumps` with `json.dumps` from CPython 3.12.16 (`tools/oracle/gen_lib_json_dumps.py`).
 *
 * Rules, written before `indent` existed (level E, no tolerance):
 * - Every case gives exactly the same text (compared as UTF-16 code units), or an error of the same class with
 *   the same text. This includes `indent` of 0 and below, separators that are also set, the order of keys that
 *   look like integers (in a `Map`), numbers, NaN and lone surrogates, which are never an error here.
 * - An object gives the same text as a `Map` if none of its keys looks like an integer or is `__proto__`.
 * - `indent: null` is the same as no indent.
 * Not part of `pyJsonDumps`: text as `indent`, keys that are not text, the points at which `json.dump` writes
 * parts of the text, and Python's limit for nesting, which depends on the calls around it.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ValueError } from "../../src/engine/errors";
import { type DumpsOptions, PyFloat, pyJsonDumps } from "../../src/lib/python_json";

type Text = string | { utf16: number[] };
type Typed =
  | null | boolean | Text
  | { int: string } | { float: string } | { array: Typed[] } | { object: [Text, Typed][] };
interface Options {
  indent?: number | null;
  ensure_ascii?: boolean;
  sort_keys?: boolean;
  allow_nan?: boolean;
  separators?: [string, string];
}
interface Case {
  name: string;
  options: Options;
  output?: Text;
  error?: string;
  message?: string;
}

const { python, values, cases } = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/lib/python_json_dumps.json", import.meta.url), "utf8"),
) as { python: string; values: Record<string, Typed>; cases: Case[] };

const decodeText = (text: Text) => (typeof text === "string" ? text : String.fromCharCode(...text.utf16));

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

function decode(value: Typed, object: (entries: [string, unknown][]) => unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if ("utf16" in value) return decodeText(value);
  if ("int" in value) {
    const integer = BigInt(value.int);
    return Number.isSafeInteger(Number(integer)) ? Number(integer) : integer;
  }
  if ("float" in value) {
    const number = parseFloatHex(value.float);
    return Number.isInteger(number) ? new PyFloat(number) : number;
  }
  if ("array" in value) return value.array.map((item) => decode(item, object));
  return object(value.object.map(([key, item]) => [decodeText(key), decode(item, object)]));
}

function hasSpecialKey(value: Typed): boolean {
  if (value === null || typeof value !== "object") return false;
  if ("array" in value) return value.array.some(hasSpecialKey);
  if (!("object" in value)) return false;
  return value.object.some(([key, item]) =>
    /^(?:0|[1-9][0-9]*|__proto__)$/.test(decodeText(key)) || hasSpecialKey(item));
}

const toOptions = (item: Options): DumpsOptions => ({
  ...("indent" in item && { indent: item.indent }),
  ...("ensure_ascii" in item && { ensureAscii: item.ensure_ascii }),
  ...("sort_keys" in item && { sortKeys: item.sort_keys }),
  ...("allow_nan" in item && { allowNan: item.allow_nan }),
  ...("separators" in item && { separators: item.separators }),
});

it("has the expected reference data", () => {
  expect(python).toBe("3.12.16");
  expect(cases).toHaveLength(Object.keys(values).length * 29);
  expect(new Set(cases.map((item) => item.error))).toEqual(new Set([undefined, "ValueError"]));
});

it.each(cases.map((item) => [item.name, JSON.stringify(item.options), item] as const))(
  "%s %s",
  (name, _label, item) => {
    const inputs = [decode(values[name], (entries) => new Map(entries))];
    if (!hasSpecialKey(values[name])) inputs.push(decode(values[name], (entries) => Object.fromEntries(entries)));
    for (const input of inputs) {
      let output: string | undefined;
      let error: unknown;
      try {
        output = pyJsonDumps(input, toOptions(item.options));
      } catch (caught) {
        error = caught;
      }
      if (item.error === undefined) {
        expect(error).toBeUndefined();
        expect(output === decodeText(item.output!) ? "same" : output).toBe("same");
      } else {
        expect((error as Error).constructor).toBe(ValueError);
        expect((error as Error).message).toBe(item.message);
      }
    }
  },
);
