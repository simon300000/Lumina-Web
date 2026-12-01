// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_engine.py (Pydantic). Level E: values, error types, locations and messages must match.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ValueError } from "../src/engine/errors";
import * as t from "../src/engine/schema";

const Point = t.model("Point", { x: t.int(), y: t.int().default(0) });

const Inner = t.model("Inner", {
  name: t.str().minLength(1).maxLength(4),
  tags: t.list(t.str()).maxLength(2).default(() => []),
  point: Point.nullable().default(null),
}, { extra: "forbid", stripStrings: true });

const Finite = t.model("Finite", { value: t.float() }, { allowNonFinite: false });

const Outer = t.model("Outer", {
  count: t.int().ge(1).le(10).default(5),
  ratio: t.float().gt(0).lt(1.5).default(0.5),
  enabled: t.bool().default(false),
  strict: t.bool().strict().default(false),
  color: t.str().pattern(/^#[0-9A-Fa-f]{6}$/).nullable().default(null),
  mode: t.literal("a", "b", "c").default("a"),
  single: t.literal("only").default("only"),
  size: t.literal(64, 128).default(64),
  shape: t.enumOf("circle", "square").default("circle"),
  numbers: t.list(t.int()).minLength(1).default(() => []),
  rgb: t.tuple<[number, number, number]>(t.int(), t.int(), t.int()).nullable().default(null),
  names: t.tupleOf(t.str()).default(() => []),
  weights: t.dict(t.float()).default(() => ({})),
  layers: t.list(t.int().ge(0)).nullable().default(null),
  text_or_list: t.union<[string[], string]>(t.list(t.str()), t.str()).nullable().default(null),
  number_or_text: t.union<[number, string]>(t.int(), t.str()).default(0),
  anything: t.any().default(null),
  inner: Inner.nullable().default(null),
  items: t.list(Point).default(() => []),
  minimum: t.int().default(0),
  maximum: t.int().default(100),
  alias: t.str()
    .before((value) => (value === "old" ? "normal" : value))
    .after((value) => {
      if (value === "bad") throw new ValueError("alias is not allowed");
      return `${value}!`;
    })
    .default("x"),
}, { extra: "allow" }).after((value) => {
  if (value.minimum > value.maximum) throw new ValueError("minimum must not exceed maximum");
  return value;
});

const MODELS: Record<string, t.Schema<unknown>> = { Point, Inner, Finite, Outer };

interface Case {
  model: string;
  input: unknown;
  output?: unknown;
  fields_set?: string[];
  errors?: t.ValidationIssue[];
}

const { cases } = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/schema.json", import.meta.url), "utf8"),
) as { cases: Case[] };

function encode(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { $float: Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf" };
  }
  if (Array.isArray(value)) return value.map(encode);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  }
  return value;
}

describe("schema", () => {
  it("matches Pydantic for every reference case", () => {
    const failures: unknown[] = [];
    for (const item of cases) {
      const result = MODELS[item.model].safeParse(item.input);
      const actual = result.issues !== null
        ? { errors: result.issues.map(({ loc, msg, type }) => ({ loc, msg, type })) }
        : { output: encode(result.value), fields_set: [...t.modelFieldsSet(result.value as object)].sort() };
      const expected = item.errors ? { errors: item.errors } : { output: item.output, fields_set: item.fields_set };
      try {
        expect(actual).toEqual(expected);
      } catch {
        failures.push(JSON.stringify({ input: item.input, expected, actual }));
      }
    }
    expect(cases.length).toBeGreaterThan(1000);
    expect(failures).toEqual([]);
  });

  it("creates new default values and supports model_dump options", () => {
    const first = Inner.create({ name: "a" });
    first.tags.push("changed");
    const second = Inner.create({ name: "b", tags: ["x"], point: { x: 1, y: 2 } });
    expect(Inner.create({ name: "c" }).tags).toEqual([]);
    expect(t.excludeUnset(second)).toEqual({ name: "b", tags: ["x"], point: { x: 1, y: 2 } });
    expect(t.excludeUnset(Outer.parse({ inner: { name: "a" } }))).toEqual({ inner: { name: "a" } });
    expect(t.excludeNone(Inner.create({ name: "a" }))).toEqual({ name: "a", tags: [] });
  });

  it("extends models and reports a Pydantic-style error", () => {
    const Child = Inner.extend("Child", { name: t.int(), added: t.bool() });
    expect(Child.parse({ name: "3", added: "yes" })).toEqual({ name: 3, tags: [], point: null, added: true });
    expect(() => Child.parse({ name: 1, added: true, other: 1 })).toThrow(/1 validation error for Child\nother/);
  });
});
