// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every field type of upstream's 366 models, compared with Pydantic 2.14.4 (tools/oracle/gen_engine_product.py).
 *
 * Rules (from the generator; written after the Workshop failures were known, before schema.ts was changed): the
 * same inputs are accepted, the values are equal, and other errors have the same Python class. Since the new
 * priorities of the project (no exact error texts unless they change what is accepted), error lists and
 * `str(error)` are not compared here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as t from "../src/engine/schema";
import { expand, expected, loads, outcome, type Text } from "./schema_reference";

type Description = {
  t: string; ge?: number; gt?: number; le?: number; lt?: number; min?: number; max?: number; pattern?: string;
  strict?: boolean; finite?: boolean; values?: (string | number | boolean)[]; item?: Description; items?: Description[];
  key?: Description; choices?: Description[];
};
type Case = { in: Text; python: Record<string, unknown>; json?: Record<string, unknown> };
type Field = { used: string; type: Description; config: { strip?: boolean; finite?: boolean }; cases: Case[] };

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/schema_product.json", import.meta.url), "utf8"),
) as { pydantic: string; models: Record<string, number[]>; excluded: Record<string, string[]>; fields: Field[] };

const Nested = t.model("Nested", { a: t.int(), b: t.str().default("x") });

/** Python's pattern as a JavaScript expression with the same matches. In Rust, `\d` is every Unicode digit. */
function pattern(source: string): RegExp {
  return new RegExp(source.replaceAll("/", "\\/").replaceAll("\\d", "\\p{Nd}"), "u");
}

function build(type: Description): t.Schema<unknown> {
  const limit = <S extends { minLength(n: number): S; maxLength(n: number): S }>(schema: S): S => {
    let result = schema;
    if (type.min !== undefined) result = result.minLength(type.min);
    if (type.max !== undefined) result = result.maxLength(type.max);
    return result;
  };
  const numbers = <S extends { ge(n: number): S; gt(n: number): S; le(n: number): S; lt(n: number): S }>(schema: S) => {
    let result = schema;
    for (const name of ["ge", "gt", "le", "lt"] as const) {
      if (type[name] !== undefined) result = result[name](type[name]);
    }
    return result;
  };
  switch (type.t) {
    case "any":
      return t.any();
    case "int":
      return numbers(t.int());
    case "float": {
      const schema = numbers(t.float());
      return type.finite ? schema.finite() : schema;
    }
    case "bool":
      return type.strict ? t.bool().strict() : t.bool();
    case "str": {
      let schema = limit(t.str());
      if (type.pattern !== undefined) schema = schema.pattern(pattern(type.pattern));
      return schema;
    }
    case "literal":
      return t.literal(...(type.values as string[]));
    case "enum":
      return t.enumOf(...(type.values as string[]));
    case "model":
      return Nested;
    case "nullable":
      return build(type.item!).nullable();
    case "list":
      return limit(t.list(build(type.item!)));
    case "tupleOf":
      return limit(t.tupleOf(build(type.item!)));
    case "set":
      return t.set(build(type.item!));
    case "tuple":
      return t.tuple<unknown[]>(...type.items!.map(build));
    case "dict":
      return limit(t.dict(build(type.item!), build(type.key!) as t.Schema<string>));
    case "union":
      return t.union<unknown[]>(...type.choices!.map(build));
  }
  throw new Error(`unknown type ${type.t}`);
}

const hasAny = (type: Description): boolean =>
  type.t === "any" || [type.item, type.key, ...(type.items ?? []), ...(type.choices ?? [])].some((item) =>
    item !== undefined && hasAny(item));

describe("product field types", () => {
  it("covers every field of every model", () => {
    expect(reference.pydantic).toBe("2.14.4");
    expect(Object.keys(reference.models)).toHaveLength(366);
    const used = new Set(Object.values(reference.models).flat());
    expect(used.size).toBe(reference.fields.length);
    // Only Workshop uses these (it has its own port), or upstream code creates them.
    expect(Object.values(reference.excluded).flat()).toHaveLength(6);
  });

  it.each(reference.fields.map((field, index) => [index, field.used, field] as const))(
    "field type %i (%s) accepts the same inputs as Pydantic", (_index, _used, field) => {
      const M = t.model("M", { v: build(field.type) }, {
        stripStrings: field.config.strip ?? false, allowNonFinite: !field.config.finite,
      });
      const exact = hasAny(field.type);
      const failures: unknown[] = [];
      for (const item of field.cases) {
        const body = `{"v":${expand(item.in)}}`;
        const isLong = typeof item.in !== "string";
        const python = outcome(() => (M.parse(loads(body)) as { v: unknown }).v, isLong);
        const json = outcome(() => (M.parseJson(body) as { v: unknown }).v, isLong);
        const wantPython = expected(item.python, exact);
        const wantJson = expected(item.json ?? item.python, exact);
        if (JSON.stringify(python) !== JSON.stringify(wantPython)) {
          failures.push({ in: item.in, mode: "python", expected: wantPython, actual: python });
        }
        if (JSON.stringify(json) !== JSON.stringify(wantJson)) {
          failures.push({ in: item.in, mode: "json", expected: wantJson, actual: json });
        }
      }
      const lines = failures.map((item) => JSON.stringify(item));
      expect(lines, lines.join("\n")).toEqual([]);
    }, 60_000); // Some inputs have 1.5 million characters.
});
