// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_converter_schemas.py, Pydantic 2.14.4 on Lumina-Layers ec3df716, results in
// tests/fixtures/converter-schemas/cases.json (run `tools/oracle/run.sh python tools/oracle/gen_converter_schemas.py`).
//
// STANDARD (level E), written before any implementation exists. There is no tolerance. A reference case passes only
// if the Web result equals the original in all of the following:
//   1. Accepted or rejected.
//   2. Accepted: every field of the validated object, with the defaults, the key order, the nested models (with
//      their own model_fields_set) and the value types. Numbers must be identical (Object.is), also after the
//      validators that change them (svg_pixels_per_mm, spacer_thick, the dynamic material settings).
//      `model_fields_set` of every model must be identical, including fields a validator assigned with
//      setattr (`spacer_thick`, and later `lut_name`/`lut_names`) and NOT those set with object.__setattr__.
//   3. Rejected: the list of errors `type`, `loc` and `msg`, in the original order and with the original length.
//      `input`, `ctx` and `url` are not compared: the 422 body of web/src/api/app.ts only has type, loc and msg.
//   4. A function (normalize_*, dynamic_material_result_from_cache): the returned value or, when the original
//      raises, the class name and the message of the exception. A ValidationError compares like 3.
//   5. A default object (list, dict, set, nested model) is new for every validation.
// A failing case is a failure of the implementation. The reference data, this standard and the cases are never
// changed to make a test pass, cases are not skipped and `it.fails` is not used.
//
// How the reference is made (and so what it says):
//   * Requests are validated like FastAPI does: `Model.model_validate(value, from_attributes=True)`. This is why a value
//     that is not an object gives `model_attributes_type` (the engine does the same, see engine_schema.test.ts)
//     and not `model_type`, which only a direct `model_validate` without from_attributes would return.
//   * Each model has a minimal valid input. Every field is probed on its own: missing (when required), null, a wrong
//     type, a string, the limits (below, on and above), NaN, Infinity, too short/too long, every enum value.
//     Fields of an equal type are probed completely only once, the others with their own limits.
//     Cases also cover each custom validator in every branch, several errors at once (their order), the validators
//     that must not run after a field error, and the validators of parent classes in subclasses.
//   * Encodings in the JSON files: {"$float": "nan"|"inf"|"-inf"}, {"$set": [...]}, {"$repeat": [item, count]} for a
//     list of one repeated item (input only), {"$model": name, "fields_set": [...], "fields": {...}} for a model.
//     A case of an accepted model has `changed`: the fields that differ from `defaults[model]`, the output of the
//     minimal input.
//   * JavaScript cannot tell 1 from 1.0, so (a) inputs never contain an integral float (the generator asserts it)
//     and (b) whether an integral number of the output is an int or a float is NOT checked. Negative zero and
//     integers beyond 2**53 are not used.
//
// What is compared now and what waits:
//   * Everything in `cases` except the classes that inherit LutSourceSelection (api/schemas/lut.py, ported by
//     lutcore, not in main yet): ConvertPreviewRequest, ConvertGenerateRequest, LargeFormatConvertGenerateRequest and
//     the ones that contain them: LargeFormatGenerateRequest, PuzzleGenerateRequest, ConvertBatchRequest.
//   * Those six are NOT passing and are reported as todo. Their own fields and validators are compared by a test-only
//     model made from the converter's own parts without the LUT fields: the expected values drop the six LUT fields
//     (source_kind, lut_name, lut_names, material_type, vendor, db_names) from the output and from fields_set. This only
//     shows that the own parts are right. `pending_lut_cases` (the LUT validator, its order against the others)
//     cannot be compared before LutSourceSelection exists.

import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dynamicMaterialResultFromCache } from "../src/api/dynamic_material_response";
import { normalizeDynamicMaterialSettings } from "../src/api/dynamic_material_settings";
import * as converter from "../src/api/schemas/converter";
import * as dynamicMaterial from "../src/api/schemas/dynamic_material";
import * as responses from "../src/api/schemas/responses";
import * as t from "../src/engine/schema";

type Json = unknown;
type Node = Record<string, Json>;

interface Case {
  model: string;
  input: Json;
  fields_set?: string[];
  changed?: Node;
  errors?: { type: string; loc: (string | number)[]; msg: string }[];
}
interface FunctionCase {
  input?: Json;
  arguments?: Json;
  cache?: Json;
  value?: Json;
  errors?: Case["errors"];
  raises?: { type: string; message: string };
}

const fixture = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/converter-schemas/cases.json", import.meta.url), "utf8"),
) as {
  models: string[];
  lut_classes: string[];
  lut_fields: string[];
  defaults: Record<string, Node>;
  cases: Case[];
  pending_lut_cases: Case[];
  functions: Record<string, FunctionCase[]>;
};

const isNode = (value: unknown): value is Node =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Set);

// ---- decoding of the files

const NON_FINITE: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity };

function decode(value: Json): Json {
  if (Array.isArray(value)) return value.map(decode);
  if (!isNode(value)) return value;
  if ("$float" in value) return NON_FINITE[value.$float as string];
  if ("$repeat" in value) {
    const [item, count] = value.$repeat as [Json, number];
    return Array.from({ length: count }, () => decode(item));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
}

// ---- comparison

function compare(expected: Json, actual: Json, path: string, found: string[]): void {
  const fail = (what: string): void => {
    found.push(`${path || "(root)"}: ${what}`);
  };
  if (isNode(expected) && "$float" in expected) {
    if (!Object.is(actual, NON_FINITE[expected.$float as string])) fail(`expected ${expected.$float}, got ${String(actual)}`);
  } else if (isNode(expected) && "$set" in expected) {
    const want = expected.$set as string[];
    if (!(actual instanceof Set)) return fail(`expected a Set, got ${JSON.stringify(actual)}`);
    if (JSON.stringify([...actual].sort()) !== JSON.stringify([...want].sort())) {
      fail(`expected set ${JSON.stringify(want)}, got ${JSON.stringify([...actual])}`);
    }
  } else if (isNode(expected) && "$model" in expected) {
    if (!isNode(actual)) return fail(`expected model ${expected.$model as string}, got ${JSON.stringify(actual)}`);
    const wantFields = expected.fields as Node;
    compareObject(wantFields, actual, path, found);
    const got = [...t.modelFieldsSet(actual)].sort();
    if (JSON.stringify(got) !== JSON.stringify(expected.fields_set)) {
      fail(`fields_set expected ${JSON.stringify(expected.fields_set)}, got ${JSON.stringify(got)}`);
    }
  } else if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return fail(`expected an array, got ${JSON.stringify(actual)}`);
    if (actual.length !== expected.length) fail(`expected length ${expected.length}, got ${actual.length}`);
    for (let index = 0; index < Math.min(expected.length, actual.length); index++) {
      compare(expected[index], actual[index], `${path}[${index}]`, found);
    }
  } else if (isNode(expected)) {
    if (!isNode(actual)) return fail(`expected an object, got ${JSON.stringify(actual)}`);
    compareObject(expected, actual, path, found);
  } else if (!Object.is(actual, expected)) {
    fail(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function compareObject(expected: Node, actual: Node, path: string, found: string[]): void {
  const want = Object.keys(expected);
  const got = Object.keys(actual);
  if (JSON.stringify(want) !== JSON.stringify(got)) {
    found.push(`${path || "(root)"}: keys expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
  for (const key of want) if (key in actual) compare(expected[key], actual[key], `${path}.${key}`, found);
}

// ---- the models

const lutClasses = new Set(fixture.lut_classes);
const directLutClasses = new Set(["ConvertPreviewRequest", "ConvertGenerateRequest", "LargeFormatConvertGenerateRequest"]);
// A stand-in only for this test: it adds no field and no validation, so only the own parts are exercised.
const withoutLutFields = converter.createLutSourceRequests({ fields: {}, validate: (value: unknown) => value });

function findModel(name: string): t.Schema<unknown> {
  if (lutClasses.has(name)) return (withoutLutFields as unknown as Record<string, t.Schema<unknown>>)[name];
  for (const module of [converter, dynamicMaterial, responses]) {
    const found = (module as unknown as Record<string, unknown>)[name];
    if (found instanceof t.Schema) return found as t.Schema<unknown>;
  }
  throw new Error(`${name} is not exported by api/schemas`);
}

/** The exported class itself, including the fields and the validator of LutSourceSelection. */
function findFullModel(name: string): t.Schema<unknown> {
  const found = (converter as unknown as Record<string, unknown>)[name];
  if (found instanceof t.Schema) return found as t.Schema<unknown>;
  throw new Error(`${name} is not exported by api/schemas/converter`);
}

/** The expected tree of an accepted case: the defaults of the model with the changed fields. */
function expectedOutput(testCase: Case): Node {
  const defaults = fixture.defaults[testCase.model];
  const fields = defaults.fields as Node;
  const changed = testCase.changed ?? {};
  return {
    $model: testCase.model,
    fields_set: testCase.fields_set,
    fields: Object.fromEntries(Object.keys(fields).map((key) => [key, key in changed ? changed[key] : fields[key]])),
  };
}

/** Removes the fields of LutSourceSelection from the expected tree of the classes that inherit it. */
function withoutLut(node: Json): Json {
  if (Array.isArray(node)) return node.map(withoutLut);
  if (!isNode(node)) return node;
  if ("$model" in node) {
    const drop = directLutClasses.has(node.$model as string);
    const fields = Object.entries(node.fields as Node)
      .filter(([key]) => !(drop && fixture.lut_fields.includes(key)))
      .map(([key, item]) => [key, withoutLut(item)]);
    const fieldsSet = (node.fields_set as string[]).filter((key) => !(drop && fixture.lut_fields.includes(key)));
    return { $model: node.$model, fields_set: fieldsSet, fields: Object.fromEntries(fields) };
  }
  return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, withoutLut(item)]));
}

function runCase(testCase: Case, lutParts: boolean, full = false): string[] {
  const schema = full ? findFullModel(testCase.model) : findModel(testCase.model);
  const result = schema.safeParse(decode(testCase.input));
  const found: string[] = [];
  if (testCase.errors) {
    if (result.issues === null) return ["accepted, but the original rejects it"];
    const actual = result.issues.map(({ type, loc, msg }) => ({ type, loc, msg }));
    compare(testCase.errors, actual, "errors", found);
    return found;
  }
  if (result.issues !== null) {
    return [`rejected (${JSON.stringify(result.issues.map(({ type, loc, msg }) => ({ type, loc, msg })))})`];
  }
  const expected = expectedOutput(testCase);
  compare(lutParts ? withoutLut(expected) : expected, result.value, "", found);
  return found;
}

const report: Record<string, unknown> = {};

function checkCases(label: string, cases: Case[], lutParts: boolean, full = false): void {
  const byModel = new Map<string, Case[]>();
  for (const item of cases) byModel.set(item.model, [...(byModel.get(item.model) ?? []), item]);
  for (const [model, items] of byModel) {
    it(`${label}: ${model} (${items.length} cases)`, () => {
      const failures = items.flatMap((item) => {
        const found = runCase(item, lutParts, full);
        return found.length > 0 ? [{ input: JSON.stringify(item.input).slice(0, 400), found: found.slice(0, 3) }] : [];
      });
      report[model] = { cases: items.length, failed: failures.length, failures };
      expect(failures.slice(0, 5), `${failures.length} of ${items.length} cases differ`).toEqual([]);
    });
  }
}

describe("converter schemas against Pydantic", () => {
  it("has a model for every name of the reference", () => {
    for (const name of fixture.models) expect(findModel(name), name).toBeInstanceOf(t.Schema);
  });

  checkCases("model", fixture.cases.filter((item) => !lutClasses.has(item.model)), false);
  checkCases("own parts without LutSourceSelection (not the class)", fixture.cases.filter((item) => lutClasses.has(item.model)), true);

  // LutSourceSelection is in main now: the complete classes and the cases that needed it.
  checkCases("complete class", fixture.cases.filter((item) => lutClasses.has(item.model)), false, true);
  checkCases("pending LUT case", fixture.pending_lut_cases, false, true);

  it("creates new default objects for every validation", () => {
    const firstInput = new Map<string, Json>();
    for (const item of fixture.cases) if (!firstInput.has(item.model)) firstInput.set(item.model, item.input);
    const shared: string[] = [];
    function walk(a: Json, b: Json, path: string): void {
      if (a === null || typeof a !== "object") return;
      if (a === b) shared.push(path);
      if (a instanceof Set) return;
      for (const key of Object.keys(a)) walk((a as Node)[key], (b as Node)[key], `${path}.${key}`);
    }
    for (const [name, input] of firstInput) {
      const schema = findModel(name);
      const first = schema.parse(decode(input));
      const second = schema.parse(decode(input));
      walk(first, second, name);
      // Nothing of the first result leaks into the next one.
      if (isNode(first)) for (const value of Object.values(first)) if (Array.isArray(value)) value.push("changed");
      expect(JSON.stringify(schema.parse(decode(input)))).toBe(JSON.stringify(second));
    }
    expect(shared).toEqual([]);
  });
});

describe("functions against the original", () => {
  function outcome(run: () => unknown): FunctionCase {
    try {
      return { value: run() };
    } catch (error) {
      if (error instanceof t.ValidationError) {
        return { errors: error.issues.map(({ type, loc, msg }) => ({ type, loc, msg })) };
      }
      const failure = error as Error;
      return { raises: { type: failure.name, message: failure.message } };
    }
  }

  function checkFunction(name: string, call: (item: FunctionCase) => unknown): void {
    it(`${name} (${fixture.functions[name].length} cases)`, () => {
      const failures = fixture.functions[name].flatMap((item) => {
        const actual = outcome(() => call(item));
        const found: string[] = [];
        if (item.errors) compare(item.errors, actual.errors, "errors", found);
        else if (item.raises) compare(item.raises, actual.raises, "raises", found);
        else if (actual.value === undefined) found.push(`raised ${JSON.stringify(actual)}`);
        else compare(item.value, actual.value, "value", found);
        return found.length > 0 ? [{ item: JSON.stringify(item).slice(0, 500), found: found.slice(0, 3) }] : [];
      });
      report[name] = { cases: fixture.functions[name].length, failed: failures.length, failures };
      expect(failures.slice(0, 5), `${failures.length} of ${fixture.functions[name].length} cases differ`).toEqual([]);
    });
  }

  checkFunction("normalize_svg_pixels_per_mm", (item) =>
    converter.normalizeSvgPixelsPerMm(decode(item.input) as number | null));
  checkFunction("normalize_dynamic_material_settings", (item) =>
    normalizeDynamicMaterialSettings(decode(item.arguments) as never));
  checkFunction("dynamic_material_result_from_cache", (item) =>
    dynamicMaterialResultFromCache(decode(item.cache)));
});

it("writes the full result when asked", () => {
  const path = process.env.CONVERTER_SCHEMAS_REPORT;
  if (path) writeFileSync(path, JSON.stringify(report, null, 1));
});
