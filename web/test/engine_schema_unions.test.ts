// SPDX-License-Identifier: AGPL-3.0-only
// Reference and comparison rules: tools/oracle/gen_engine_unions.py (Pydantic 2.14.4). Everything must be equal.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import * as t from "../src/engine/schema";

const short = () => t.str().minLength(2).maxLength(4);
const pattern = () => t.str().pattern(/^[ab]+$/);
const positive = () => t.int().ge(1);
const ratio = () => t.float().gt(0).lt(1.5);
const union = (...choices: t.Schema<never>[]) => t.union<unknown[]>(...choices as t.Schema<unknown>[]) as t.Schema<never>;
const s = (schema: t.Schema<never> | t.Schema<unknown>) => schema as t.Schema<never>;

const Point = t.model("Point", { x: t.int(), y: t.int().default(0) });
const Photo = t.model("Photo", { role: t.str().minLength(1).maxLength(4), data: t.str() }, { extra: "forbid" });
const Nested = t.model("Nested", {
  value: t.union<[string, number]>(short(), t.int()),
  items: t.list(union(s(pattern()), s(Point))).maxLength(2).default(() => []),
});

const SCHEMAS: Record<string, t.Schema<never> | t.Schema<unknown>> = {
  int_str: union(s(t.int()), s(t.str())),
  str_int: union(s(t.str()), s(t.int())),
  str_bool: union(s(t.str()), s(t.bool())),
  float_list: union(s(t.float()), s(t.list(t.int()))),
  int_bool_list: union(s(t.int()), s(t.bool()), s(t.list(t.str()))),
  list_str: union(s(t.list(t.str())), s(t.str())),
  str_point: union(s(t.str()), s(Point)),
  point_photo: union(s(Point), s(Photo)),
  described_int: union(s(t.str()), s(t.int())),
  dict_list: union(s(t.dict(t.int())), s(t.list(t.int()))),
  tuple_int: union(s(t.tuple<[string, number]>(t.str(), t.int())), s(t.int())),
  names_int: union(s(t.tupleOf(t.str())), s(t.int())),
  literal_int: union(s(t.literal("a", "b")), s(t.int())),
  list_of_union: t.list(union(s(t.str()), s(t.int()))),
  optional_union: union(s(t.str()), s(t.int())).nullable(),
  nested_photo: union(s(Photo), s(t.int())),
  short_int: union(s(short()), s(t.int())),
  int_short: union(s(t.int()), s(short())),
  min_int: union(s(t.str().minLength(2)), s(t.int())),
  min_zero_int: union(s(t.str().minLength(0)), s(t.int())),
  max_point: union(s(t.str().maxLength(3)), s(Point)),
  pattern_list: union(s(pattern()), s(t.list(t.int()))),
  pattern_max: union(s(pattern()), s(t.str().maxLength(3))),
  str_short: union(s(t.str()), s(short())),
  short_photo: union(s(short()), s(Photo)),
  short_positive: union(s(short()), s(positive())),
  list_short_int: union(s(t.list(short())), s(t.int())),
  dict_short_int: union(s(t.dict(short())), s(t.int())),
  tuple_short_int: union(s(t.tuple<[string, number]>(short(), t.int())), s(t.int())),
  names_short_int: union(s(t.tupleOf(short())), s(t.int())),
  short_list_short: union(s(short()), s(t.list(short()))),
  inner_union: union(s(t.list(union(s(short()), s(t.int())))), s(t.int())),
  list_of_short_photo: t.list(union(s(short()), s(Photo))).maxLength(2),
  dict_of_short_int: t.dict(union(s(short()), s(t.int()))),
  optional_short_int: union(s(short()), s(t.int())).nullable(),
  nested: Nested,
  short_alone: short(),
  list_of_short: t.list(short()),
  positive_str: union(s(positive()), s(t.str())),
  str_positive: union(s(t.str()), s(positive())),
  ratio_list: union(s(ratio()), s(t.list(t.int()))),
  positive_ratio: union(s(positive()), s(ratio())),
  list_positive_int: union(s(t.list(positive())), s(t.int())),
  positive_alone: positive(),
};

interface Case {
  input: unknown;
  output?: unknown;
  errors?: t.ValidationIssue[];
}

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/schema_unions.json", import.meta.url), "utf8"),
) as { pydantic: string; schemas: Record<string, { group: "plain" | "string" | "number"; cases: Case[] }> };

/** The results that differ from Pydantic, after `change` was applied to the reference. */
function differences(name: string, change = (text: string) => text): string[] {
  return reference.schemas[name]!.cases.flatMap(({ input, output, errors }) => {
    const result = SCHEMAS[name]!.safeParse(input);
    const actual = result.issues === null ? { output: result.value as unknown }
      : { errors: result.issues.map(({ loc, msg, type }) => ({ loc, msg, type })) };
    const expected = errors ? { errors } : { output };
    return JSON.stringify(actual) === change(JSON.stringify(expected)) ? []
      : [JSON.stringify({ input, expected, actual })];
  });
}

test("the reference covers every schema", () => {
  expect(reference.pydantic).toBe("2.14.4");
  expect(Object.keys(SCHEMAS)).toEqual(Object.keys(reference.schemas));
});

/**
 * Differences that were there before union members were named `constrained-str`. Upstream has no union with
 * number limits, so the names of those members are not implemented. Pydantic also stops at a tuple that is
 * too long and does not check its items.
 */
const NUMBER_NAMES = ["short_positive", "positive_str", "str_positive", "ratio_list", "positive_ratio", "list_positive_int"];
const LONG_TUPLES = ["tuple_int", "tuple_short_int"];
const KNOWN = [...NUMBER_NAMES, ...LONG_TUPLES];

test.each(Object.keys(SCHEMAS).filter((name) => !KNOWN.includes(name)))("%s matches Pydantic", (name) => {
  expect(differences(name)).toEqual([]);
});

// These start to fail when the differences are fixed. Then remove the names above.
test.fails.each(KNOWN)("%s does not match Pydantic yet", (name) => {
  expect(differences(name)).toEqual([]);
});

test.each(NUMBER_NAMES)("%s only differs in the names of numbers", (name) => {
  expect(differences(name, (text) => text.replaceAll("constrained-int", "int").replaceAll("constrained-float", "float")))
    .toEqual([]);
});

test.each(LONG_TUPLES)("%s only differs for a long tuple with a wrong item", (name) => {
  expect(differences(name).map((text) => (JSON.parse(text) as Case).input)).toEqual([["ab", "ab", "ab"]]);
});

test("only unions with a limited string use the name constrained-str", () => {
  for (const [name, { group, cases }] of Object.entries(reference.schemas)) {
    const locations = cases.flatMap(({ input }) => SCHEMAS[name]!.safeParse(input).issues ?? []).flatMap(({ loc }) => loc);
    const found = locations.some((part) => String(part).includes("constrained-str"));
    // Without a union, the name is not part of the location.
    expect(found, name).toBe(group === "string" && !["short_alone", "list_of_short"].includes(name));
  }
});
