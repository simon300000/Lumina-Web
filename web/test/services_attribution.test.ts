// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares core/resource_attribution.ts and core/python_dict.ts with the original. The reference data and the
 * comparison rules are in `tools/oracle/gen_resource_attribution.py`: everything must be equal.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { isDict, isNonBlankString, toPlain, unpack } from "../src/core/python_dict";
import { normalizeAttribution } from "../src/core/resource_attribution";
import { PyTypeError, ValueError } from "../src/engine/errors";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";

interface Outcome {
  value?: unknown;
  error?: string;
  message?: string;
}

const load = <T>(name: string) => JSON.parse(readFileSync(
  new URL(`../../tests/fixtures/services/attribution/${name}.json`, import.meta.url), "utf8")) as T;

function outcome(run: () => unknown, errorClass: new (...args: never[]) => Error): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    if (!(error instanceof errorClass)) throw error;
    return { error: error.name, message: error.message };
  }
}

const expected = ({ value, error, message }: Outcome): Outcome => error === undefined ? { value } : { error, message };

describe("normalize_attribution", () => {
  const data = load<{
    cases: (Outcome & { input: unknown })[];
    more: (Outcome & { input: string })[];
    characters: Record<"rejected" | "stripped" | "first" | "second", Record<string, number[]>>;
  }>("attribution");
  const source = {
    kind: "luts", resource_id: "lut_a", revision_id: "rev_1", content_hash: `sha256:${"a".repeat(64)}`,
  };
  const good = {
    relationship: "adapted", original_author: " Maker ", rights_basis: "CC\r\n\tBY", source_url: "https://example.test/x",
  };
  const points = Array.from({ length: 0x10000 }, (_, point) => point);

  test("the cases of the community code", () => {
    expect(data.cases).toHaveLength(50);
    for (const item of data.cases) {
      const before = JSON.stringify(item.input);
      const actual = outcome(() => normalizeAttribution(item.input), ValueError);
      // This also compares the order of the keys.
      expect(JSON.stringify(actual), before).toBe(JSON.stringify(expected(item)));
      expect(JSON.stringify(item.input)).toBe(before);
    }
  });

  test.each([["JSON.parse", JSON.parse], ["pyJsonLoads", pyJsonLoads]] as [string, (text: string) => unknown][])(
    "more cases, from %s", (_name, parse) => {
      expect(data.more).toHaveLength(234);
      for (const item of data.more) {
        const input = parse(item.input);
        const before = pyJsonDumps(input);
        expect(outcome(() => pyJsonDumps(normalizeAttribution(input)), ValueError), item.input).toEqual(expected(item));
        expect(pyJsonDumps(input)).toBe(before);
      }
    });

  test("rejected characters", () => {
    for (const [field, rejected] of Object.entries(data.characters.rejected)) {
      const before = field === "source_url" ? "https://a/" : "a";
      const text = (point: number) => `${before}${String.fromCharCode(point)}b`;
      expect(points.filter((point) => {
        const actual = outcome(() => normalizeAttribution({ ...good, [field]: text(point) })[field], ValueError);
        if (actual.error === undefined) expect(actual.value).toBe(text(point));
        else expect(actual).toEqual({ error: "ValueError", message: `Invalid attribution field: ${field}.` });
        return actual.error !== undefined;
      }), field).toEqual(rejected);
    }
  }, 60_000); // It checks every character from U+0000 to U+FFFF, which is slow when the machine is busy.

  test("stripped characters", () => {
    for (const [field, stripped] of Object.entries(data.characters.stripped)) {
      expect(points.filter((point) => {
        const text = `${String.fromCharCode(point)}a${String.fromCharCode(point)}`;
        const { value, error } = outcome(() => normalizeAttribution({ ...good, [field]: text })[field], ValueError);
        if (error !== undefined || value === text) return false;
        expect(value).toBe("a");
        return true;
      }), field).toEqual(stripped);
    }
  });

  test.each([["first", ""], ["second", "a"]] as const)("%s character of an ID", (name, before) => {
    for (const [field, accepted] of Object.entries(data.characters[name])) {
      expect(points.filter((point) => outcome(() => normalizeAttribution(
        { ...good, source: { ...source, [field]: before + String.fromCharCode(point) } }), ValueError).error === undefined),
      field).toEqual(accepted);
    }
  }, 60_000); // Every character from U+0000 to U+FFFF is checked, which is slow when the machine is busy.
});

describe("python_dict", () => {
  const data = load<{
    values: { text: string; is_dict: boolean; not_blank: boolean; unpack: Outcome; plain: string }[];
    blank: number[];
  }>("python_dict");

  /** Like floats() in the generator. All numbers must be normal numbers. */
  function floats(value: unknown): unknown {
    if (typeof value === "number") {
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, value);
      return { float64: view.getBigUint64(0).toString(16).padStart(16, "0") };
    }
    if (Array.isArray(value)) return value.map(floats);
    if (value === null || typeof value !== "object") return value;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    return { items: Object.entries(value).map(([key, item]) => [key, floats(item)]) };
  }

  test.each(data.values)("$text", (item) => {
    const value = pyJsonLoads(item.text);
    const before = pyJsonDumps(value);
    expect(isDict(value)).toBe(item.is_dict);
    expect(isNonBlankString(value)).toBe(item.not_blank);
    expect(outcome(() => pyJsonDumps(unpack(value)), PyTypeError)).toEqual(expected(item.unpack));
    expect(pyJsonDumps(floats(toPlain(value)))).toBe(item.plain);
    expect(pyJsonDumps(value)).toBe(before);
  });

  test("blank characters", () => {
    expect(Array.from({ length: 0x10000 }, (_, point) => point)
      .filter((point) => !isNonBlankString(String.fromCharCode(point)))).toEqual(data.blank);
  });

  test("other objects are not dictionaries", () => {
    for (const value of [undefined, new Map(), new Date(0), new Uint8Array(1), new ValueError("x"), () => ({})]) {
      expect(isDict(value)).toBe(false);
    }
    expect(isDict(Object.create(null))).toBe(true);
  });
});
