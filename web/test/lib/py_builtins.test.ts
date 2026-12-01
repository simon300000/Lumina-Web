// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Compares functions of `py_builtins.ts` with CPython 3.12.16 (`tools/oracle/gen_lib_text.py`).
 *
 * Rules, written before `py_builtins.ts` was added to this branch (level E, no tolerance):
 * - `pyCasefold` and `pyLower` give the same text for every one of the 1,114,112 code points, including those
 *   that must not change, and for the reference texts. This does not depend on the Unicode version of the
 *   JavaScript engine. For `pyLower`, this includes a capital sigma at the end of a word. Its rule uses the
 *   character classes of the engine; the reference texts are the only check of that part.
 * - Lone surrogates never change, and nothing is normalized: the comparison of two texts after `pyCasefold` gives
 *   the same result as in Python, also for canonically equivalent texts.
 * - `pyInt` accepts exactly the decimal digits of Unicode 15.0, with the same values.
 * - `pyInt(text, base)` gives the same integer, or an error of the same class with the same text, for every case
 *   in `python_int_limit.json`. These are long texts around the limit of 4,300 digits. This rule was added after
 *   the others, before `pyInt` had a limit.
 * - `pySplit` (`str.split()` without arguments), `pyStrip` and `isPySpace` use exactly the characters of
 *   `str.isspace()`. `pySplit` gives the same parts for the reference texts.
 * - `formatGeneral` gives the same text, also without a precision (6). `pyRound` gives the same 64 bits. All NaN
 *   values are equal. `isClose` gives the same result.
 *
 * Not compared here: the other functions. They are only used by tests of the code that calls them, as reported
 * by the threemf branch for 6bc888af. `pyRound` is not compared for negative digits, which upstream does not use
 * with it here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ValueError } from "../../src/engine/errors";
import {
  formatGeneral, isClose, isPySpace, pyCasefold, pyInt, pyLower, pyRound, pySplit, pyStrip,
} from "../../src/lib/py_builtins";

const fixture = (name: string) => JSON.parse(
  readFileSync(new URL(`../../../tests/fixtures/lib/${name}.json`, import.meta.url), "utf8"),
) as unknown;

interface Text {
  text: string;
  value: string;
}

const text = fixture("python_text") as {
  unicode: string;
  digits: [number, number][];
  lower: [number, number[]][];
  lower_texts: Text[];
  spaces: number[];
  split: { text: string; value: string[] }[];
  casefold: [number, number[]][];
  casefold_texts: Text[];
  casefold_units: { units: number[]; value: number[]; lower: number[] }[];
  casefold_pairs: { left: string; right: string; equal: boolean }[];
};
const numbers = fixture("python_numbers") as {
  format_general: [string, number, string][];
  format_general_default: [string, string][];
  round: [string, number, string][];
  isclose: [string, string, string, boolean][];
};

/** Every code point, except surrogates, which JavaScript would join to pairs. */
function* codePoints(): Generator<number> {
  for (let code = 0; code <= 0x10ffff; code++) if (code < 0xd800 || code > 0xdfff) yield code;
}

/** Parse Python's `float.hex()`. */
function fromHex(value: string): number {
  if (value === "nan") return NaN;
  if (value === "inf") return Infinity;
  if (value === "-inf") return -Infinity;
  const match = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(value)!;
  const exponent = Number(match[4]) - match[3].length * 4;
  const half = Math.trunc(exponent / 2);
  const result = Number(BigInt(`0x${match[2]}${match[3]}`)) * 2 ** half * 2 ** (exponent - half);
  return match[1] ? -result : result;
}

const bits = (value: number) =>
  Number.isNaN(value) ? "nan" : new BigUint64Array(Float64Array.of(value).buffer)[0].toString(16);

it("has the expected reference data", () => {
  expect(text.unicode).toBe("15.0.0");
  expect([text.digits, text.lower, text.spaces, text.split, text.casefold].map((item) => item.length))
    .toEqual([680, 1433, 29, 31, 1530]);
  expect([text.lower_texts.length, text.casefold_texts.length]).toEqual([38, 34]);
  expect([text.casefold_units.length, text.casefold_pairs.length]).toEqual([14, 43]);
  // Some pairs are equal and some, such as canonically equivalent ones, are not.
  expect(new Set(text.casefold_pairs.map((pair) => pair.equal))).toEqual(new Set([true, false]));
  expect(Object.values(numbers).map((item) => item.length)).toEqual([4564, 652, 3912, 110]);
  // The parser of the reference values must be exact.
  for (const value of [0, -0, 1, -2.5, 5e-324, 2.2250738585072014e-308, Number.MAX_VALUE]) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    const raw = view.getBigUint64(0);
    const exponent = Number((raw >> 52n) & 0x7ffn);
    const fraction = (raw & 0xfffffffffffffn).toString(16).padStart(13, "0");
    const power = value === 0 ? 0 : (exponent || 1) - 1023;
    const hex = `${raw >> 63n ? "-" : ""}0x${exponent ? 1 : 0}.${value === 0 ? "0" : fraction}p${power < 0 ? "" : "+"}${power}`;
    expect(bits(fromHex(hex))).toBe(bits(value));
  }
});

describe.each([
  ["pyCasefold", pyCasefold, text.casefold, text.casefold_texts],
  ["pyLower", pyLower, text.lower, text.lower_texts],
] as const)("%s", (_name, convert, changed, texts) => {
  it("matches Python for every code point", () => {
    const expected = new Map(changed.map(([code, units]) => [code, String.fromCharCode(...units)]));
    const different: unknown[] = [];
    for (const code of codePoints()) {
      const char = String.fromCodePoint(code);
      const actual = convert(char);
      const wanted = expected.get(code) ?? char;
      if (actual !== wanted) different.push([code.toString(16), actual, wanted]);
    }
    expect(different).toEqual([]);
  });

  it.each(texts.map((item) => [JSON.stringify(item.text), item] as const))("matches Python for %s", (_label, item) => {
    expect(convert(item.text)).toBe(item.value);
  });
});

describe("surrogates and normalization", () => {
  const toText = (units: number[]) => String.fromCharCode(...units);

  it("keeps every lone surrogate", () => {
    for (let code = 0xd800; code <= 0xdfff; code++) {
      const char = String.fromCharCode(code);
      expect([pyCasefold(char), pyLower(char)]).toEqual([char, char]);
    }
  });

  it.each(text.casefold_units.map((item) => [item.units.map((unit) => unit.toString(16)).join(" "), item] as const))(
    "matches Python for the UTF-16 units %s", (_label, { units, value, lower }) => {
      expect(pyCasefold(toText(units))).toBe(toText(value));
      expect(pyLower(toText(units))).toBe(toText(lower));
    },
  );

  it.each(text.casefold_pairs.map((item) => [JSON.stringify([item.left, item.right]), item] as const))(
    "gives the same comparison for %s", (_label, { left, right, equal }) => {
      expect(pyCasefold(left) === pyCasefold(right)).toBe(equal);
    },
  );
});

it("pyInt accepts exactly Python's decimal digits", () => {
  const expected = new Map(text.digits);
  const different: unknown[] = [];
  for (const code of codePoints()) {
    const char = String.fromCodePoint(code);
    let actual: number | undefined;
    try {
      actual = Number(pyInt(char));
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
    }
    if (actual !== expected.get(code)) different.push([code.toString(16), actual, expected.get(code)]);
  }
  expect(different).toEqual([]);
}, 60_000);

describe("pyInt with long texts", () => {
  const cases = fixture("python_int_limit") as {
    parts: [string, number][]; base: number; value?: string; error?: string; message?: string;
  }[];

  it("has the expected cases", () => {
    expect(new Set(cases.map((item) => item.error))).toEqual(new Set([undefined, "ValueError"]));
  });

  it.each(cases.map((item) => [JSON.stringify(item.parts), item.base, item] as const))("%s, base %i", (_label, base, item) => {
    const long = item.parts.map(([part, count]) => part.repeat(count)).join("");
    const run = () => {
      const value = pyInt(long, base);
      return value < 0n ? `-0x${(-value).toString(16)}` : `0x${value.toString(16)}`;
    };
    if (item.error === undefined) {
      expect(run()).toBe(item.value);
      return;
    }
    let error: unknown;
    try {
      run();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ValueError);
    expect((error as ValueError).constructor).toBe(ValueError);
    expect((error as ValueError).message).toBe(item.message);
  });
});

describe("spaces", () => {
  it("are the same for every code point", () => {
    const expected = new Set(text.spaces);
    const different: unknown[] = [];
    for (const code of codePoints()) {
      const char = String.fromCodePoint(code);
      const actual = [isPySpace(char), pyStrip(`${char}a${char}`) === "a", pySplit(`a${char}b`).length === 2];
      if (actual.some((value) => value !== expected.has(code))) different.push([code.toString(16), actual]);
    }
    expect(different).toEqual([]);
  }, 60_000);

  it.each(text.split.map((item) => [JSON.stringify(item.text), item] as const))("pySplit(%s)", (_label, item) => {
    expect(pySplit(item.text)).toEqual(item.value);
  });
});

describe("numbers", () => {
  it("formatGeneral", () => {
    const different = numbers.format_general.filter(([value, precision, result]) =>
      formatGeneral(fromHex(value), precision) !== result);
    expect(different.map(([value, precision, result]) =>
      [value, precision, result, formatGeneral(fromHex(value), precision)])).toEqual([]);
    expect(numbers.format_general_default.filter(([value, result]) => formatGeneral(fromHex(value)) !== result)).toEqual([]);
  });

  it("pyRound", () => {
    const different = numbers.round.filter(([value, digits, result]) =>
      bits(pyRound(fromHex(value), digits)) !== bits(fromHex(result)));
    expect(different.map(([value, digits, result]) =>
      [value, digits, fromHex(result), pyRound(fromHex(value), digits)])).toEqual([]);
  });

  it("isClose", () => {
    expect(numbers.isclose.filter(([a, b, tolerance, result]) =>
      isClose(fromHex(a), fromHex(b), fromHex(tolerance)) !== result)).toEqual([]);
  });
});
