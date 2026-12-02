// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_schemas.py (the original api/schemas/lut.py with Pydantic).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - The same inputs are accepted and rejected.
// - Accepted inputs give the same fields, values and order of fields, and the same set of "set" fields.
// - Rejected inputs give the same error types, locations and messages, in the same order.
// - A model made with extend() passes its cases after it adds `validateSourceSelection` again.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { LutSourceSelection, validateSourceSelection } from "../src/api/schemas/lut";
import * as t from "../src/engine/schema";

const Child = LutSourceSelection.extend("Child", { extra_value: t.int().default(7) }).after(validateSourceSelection);

const MODELS: Record<string, t.Schema<unknown>> = { LutSourceSelection, Child };

interface Case {
  model: string;
  input: unknown;
  output?: Record<string, unknown>;
  fields_set?: string[];
  errors?: { type: string; loc: (string | number)[]; msg: string }[];
}

const { cases } = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/lut/source_selection.json", import.meta.url), "utf8"),
) as { cases: Case[] };

// Added before the implementation started to use markFieldsSet (main 434a3b27). The rules above are unchanged.
// - Accepted inputs also give the same model_dump(exclude_unset=True), with the same order of fields.
const { cases: unset } = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/lut/source_selection_unset.json", import.meta.url), "utf8"),
) as { cases: (Record<string, unknown> | null)[] };

it("has every reference case", () => {
  expect([cases.length, unset.length]).toEqual([103, 103]);
  expect(unset.map((item) => item === null)).toEqual(cases.map((item) => item.errors !== undefined));
});

it.each(cases.map((item, index) => [index, item] as const))("exclude_unset of case %i", (index, item) => {
  const result = MODELS[item.model]!.safeParse(item.input);
  expect(result.issues === null ? JSON.stringify(t.excludeUnset(result.value)) : "null").toBe(JSON.stringify(unset[index]));
});

it.each(cases.map((item, index) => [index, item] as const))("source selection case %i", (_index, item) => {
  const result = MODELS[item.model]!.safeParse(item.input);
  if (item.errors) {
    expect(result.issues?.map(({ type, loc, msg }) => ({ type, loc, msg }))).toEqual(item.errors);
    return;
  }
  expect(result.issues).toBeNull();
  expect(JSON.stringify(result.value)).toBe(JSON.stringify(item.output));
  expect([...t.modelFieldsSet(result.value as object)].sort()).toEqual(item.fields_set);
});
