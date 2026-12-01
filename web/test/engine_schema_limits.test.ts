// SPDX-License-Identifier: AGPL-3.0-only
// Reference and comparison rules: tools/oracle/gen_engine_limits.py (Pydantic 2.14.4). Everything must be equal.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { ValueError } from "../src/engine/errors";
import * as t from "../src/engine/schema";

const channel = () => t.int().ge(0).le(255);
const ints = () => t.list(t.int());
const float3 = () => t.tuple<[number, number, number]>(t.float(), t.float(), t.float());
const pair = () => t.tuple<[number, number]>(t.int(), t.int());
const triple = () => t.tuple<[number, number, number]>(t.int(), t.int(), t.int());
const union = (...choices: t.Schema<unknown>[]): t.Schema<unknown> => t.union<unknown[]>(...choices);

const SCHEMAS: Record<string, t.Schema<unknown>> = {
  // Upstream models
  hit_triangle: t.model("ModelSurfaceHitTriangle", {
    face_index: t.int().nullable().default(null),
    candidate_id: t.str().nullable().default(null),
    point: float3().nullable().default(null),
    normal: float3().nullable().default(null),
    vertices: t.tuple<[number[], number[], number[]]>(float3(), float3(), float3()).nullable().default(null),
  }),
  manual_fix: t.model("ExtractorManualFixRequest", {
    lut_path: t.str().default(""),
    session_id: t.str().default(""),
    cell_coord: pair().nullable().default(null),
    row_index: t.int().ge(0).nullable().default(null),
    override_color: t.str(),
  }).after((value) => {
    if (value.row_index === null && value.cell_coord === null) {
      throw new ValueError("row_index or cell_coord is required");
    }
    return value;
  }),
  base_color: t.model("BaseColorEntry", { index: t.int(), rgb: triple(), name: t.str(), hex: t.str() }),

  // Tuples
  rgb: triple(),
  channels: t.tuple<[number, number, number]>(channel(), channel(), channel()),
  optional_pair: t.tuple<[number, number]>(t.float(), t.float()).nullable(),
  pairs: t.list(pair()),
  nested: t.tuple<[number[], number[]]>(pair(), pair()),
  single: t.tuple<[number]>(t.int()),
  pair_or_int: union(t.tuple<[string, number]>(t.str(), t.int()), t.int()),
  pair_or_triple: union(pair(), triple()),

  // Limited numbers
  int_ge: union(t.int().ge(1), ints()),
  int_gt: union(t.int().gt(1), ints()),
  int_le: union(t.int().le(1), ints()),
  int_lt: union(t.int().lt(1), ints()),
  int_both: union(channel(), t.str()),
  str_int: union(t.str(), channel()),
  float_ge: union(t.float().ge(1), ints()),
  float_range: union(t.float().gt(0).lt(1.5), ints()),
  float_finite: union(t.float().finite(), ints()),
  float_finite_range: union(t.float().ge(0).finite(), ints()),
  finite_model: t.model("FiniteModel", { value: union(t.float(), ints()) }, { allowNonFinite: false }),
  int_float: union(channel(), t.float().ge(1)),
  int_description: union(t.int(), t.list(t.str())),
  optional_int: channel().nullable(),
  optional_union: union(channel(), t.str()).nullable(),
  list_int: union(t.list(channel()), t.int()),
  dict_int: union(t.dict(channel()), t.int()),
  tuple_int: union(t.tuple<[number, string]>(channel(), t.str()), t.int()),
  names_int: union(t.tupleOf(channel()), t.int()),
  nested_union: union(t.list(union(channel(), ints())), t.int()),
  int_alone: channel(),
  list_alone: t.list(channel()),
};

interface Case {
  input: unknown;
  output?: unknown;
  errors?: t.ValidationIssue[];
}

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/schema_limits.json", import.meta.url), "utf8"),
) as { pydantic: string; schemas: Record<string, { group: string; cases: Case[] }> };

test("the reference covers every schema", () => {
  expect(reference.pydantic).toBe("2.14.4");
  expect(Object.keys(SCHEMAS)).toEqual(Object.keys(reference.schemas));
});

test.each(Object.entries(reference.schemas))("%s matches Pydantic", (name, { cases }) => {
  expect(cases.length).toBeGreaterThan(0);
  const actual = cases.map(({ input }) => {
    const result = SCHEMAS[name].safeParse(input);
    return result.issues === null ? { input, output: result.value }
      : { input, errors: result.issues.map(({ loc, msg, type }) => ({ loc, msg, type })) };
  });
  expect(actual).toEqual(cases);
});
