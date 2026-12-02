// SPDX-License-Identifier: AGPL-3.0-only
// `_dump_bug_report_request` and the fields that `BugReportRequest._resolve_reply_contact` sets, with the product
// model and function. References: `tests/fixtures/services/feedback/dump.json` (tools/oracle/gen_services_feedback.py,
// `gen_dump`) and the `bug_report` cases of `tests/fixtures/engine/schema_fields_set.json`
// (tools/oracle/gen_engine_fields_set.py). Comparison rules, fixed before any web result: everything must be equal —
// the JSON texts of both dumps, the sorted `model_fields_set`, and the `loc`, `msg` and `type` of every error.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { BugReportRequest, dumpBugReportRequest } from "../src/api/routers/feedback";
import * as t from "../src/engine/schema";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";

interface DumpCase {
  name: string;
  input: string;
  errors?: t.ValidationIssue[];
  fields_set?: string[];
  exclude_unset?: string;
  existing_defaults?: string;
}

const read = <T>(path: string): T =>
  JSON.parse(readFileSync(new URL(`../../tests/fixtures/${path}`, import.meta.url), "utf8")) as T;

const dumps = read<DumpCase[]>("services/feedback/dump.json");

function issues(result: { issues: t.ValidationIssue[] }): t.ValidationIssue[] {
  return result.issues.map(({ loc, msg, type }) => ({ loc, msg, type }));
}

test("the reference has old and new clients", () => {
  expect(dumps.length).toBe(30);
  expect(dumps.filter((item) => item.errors).length).toBe(4);
});

test.each(dumps)("$name", (item) => {
  const result = BugReportRequest.safeParse(pyJsonLoads(item.input));
  if (result.issues !== null) {
    expect({ errors: issues(result) }).toEqual({ errors: item.errors });
    return;
  }
  expect(item.errors).toBeUndefined();
  expect({
    fields_set: [...t.modelFieldsSet(result.value)].sort(),
    exclude_unset: pyJsonDumps(dumpBugReportRequest(result.value, { includeExistingDefaults: false })),
    existing_defaults: pyJsonDumps(dumpBugReportRequest(result.value)),
  }).toEqual({
    fields_set: item.fields_set,
    exclude_unset: item.exclude_unset,
    existing_defaults: item.existing_defaults,
  });
});

interface FieldsSetCase {
  input: unknown;
  output?: Record<string, unknown>;
  fields_set?: { fields: string[]; nested: Record<string, unknown> };
  exclude_unset?: Record<string, unknown>;
  errors?: t.ValidationIssue[];
}

const fieldsSetCases = read<{ schemas: { bug_report: FieldsSetCase[] } }>("engine/schema_fields_set.json")
  .schemas.bug_report;

test("the engine reference has 10 bug reports", () => {
  expect(fieldsSetCases.length).toBe(10);
});

/** The engine reference leaves out the context. */
function withoutContext(value: object): Record<string, unknown> {
  const { context: _context, ...rest } = value as Record<string, unknown>;
  return rest;
}

test.each(fieldsSetCases.map((item, index) => [index, item] as const))("engine bug report case %i", (_index, item) => {
  const result = BugReportRequest.safeParse(item.input);
  if (result.issues !== null) {
    expect({ errors: issues(result) }).toEqual({ errors: item.errors });
    return;
  }
  expect({
    output: withoutContext(result.value),
    fields: [...t.modelFieldsSet(result.value)].sort(),
    exclude_unset: withoutContext(dumpBugReportRequest(result.value, { includeExistingDefaults: false })),
  }).toEqual({ output: item.output, fields: item.fields_set!.fields, exclude_unset: item.exclude_unset });
});
