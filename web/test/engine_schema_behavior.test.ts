// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Models, validators, defaults, unions, route types and JSON text, compared with Pydantic 2.14.4
 * (tools/oracle/gen_engine_behavior.py defines the same schemas).
 *
 * Rules (from the generator; written after the Workshop failures were known, before schema.ts was changed): the
 * same inputs are accepted, values and `model_fields_set` are equal, validators and default factories are called
 * in the same order and as often, and other errors have the same Python class. Since the new priorities of the
 * project, error lists and `str(error)` are not compared.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  KeyError, PyTypeError, RuntimeError, UnicodeDecodeError, UnicodeEncodeError, ValueError,
} from "../src/engine/errors";
import * as t from "../src/engine/schema";
import { pyJsonLoads } from "../src/lib/python_json";
import { encode, expand, expected, loads, type Outcome, outcome, type Text } from "./schema_reference";

type Result = Record<string, unknown> & { calls?: [string, unknown][] };
type Case = { in: Text; python?: Result; attributes?: Result; json?: Result; model?: string; schema?: string };

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/schema_behavior.json", import.meta.url), "utf8"),
) as Record<string, Case[]> & { pydantic: string; instances: Record<string, Result> };

let calls: [string, unknown][] = [];
const log = (name: string) => (value: unknown) => {
  calls.push([name, encode(value)]);
  return value;
};

// Models ---------------------------------------------------------------------------------------------------------

const Ignore = t.model("Ignore", { a: t.int().default(0), b: t.str().default("b") }, { extra: "ignore" });
const Allow = t.model("Allow", { a: t.int().default(0), b: t.str().default("b") }, { extra: "allow" });
const Forbid = t.model("Forbid", { a: t.int().default(0), b: t.str().default("b") }, { extra: "forbid" });
const Required = t.model("Required", {
  z: t.int(),
  inner: Forbid,
  a: t.str().maxLength(2),
  items: t.list(Forbid).default(() => []),
}, { extra: "forbid" });
const Strip = t.model("Strip", {
  text: t.str().default(""),
  short: t.str().minLength(1).maxLength(2).default("x"),
  matched: t.str().pattern(/^[a-z]+$/).default("ab"),
  names: t.list(t.str()).default(() => []),
  table: t.dict(t.str()).default(() => ({})),
  choice: t.literal("a", " b").default("a"),
  inner: Ignore.nullable().default(null),
}, { extra: "forbid", stripStrings: true });
const Finite = t.model("Finite", {
  value: t.float().default(0),
  items: t.list(t.float()).default(() => []),
  table: t.dict(t.float()).default(() => ({})),
  mixed: t.union<[number, number]>(t.int(), t.float()).default(0),
}, { allowNonFinite: false });
const NotFinite = t.model("NotFinite", { inner: Finite, value: t.float().default(0) });

function act(name: string, value: unknown): unknown {
  calls.push([name, encode(value)]);
  const [target, action] = typeof value === "string" && value.includes(":")
    ? [value.slice(0, value.indexOf(":")), value.slice(value.indexOf(":") + 1)] : [value, ""];
  if (target !== name) return value;
  switch (action) {
    case "value": throw new ValueError("not allowed");
    case "empty": throw new ValueError("");
    case "noargs": throw new ValueError();
    case "lines": throw new ValueError("first\nsecond [type=x] é\x00");
    case "type": throw new PyTypeError("wrong type");
    case "key": throw new KeyError("missing key");
    case "runtime": throw new RuntimeError("failed");
    case "unicode": throw new UnicodeEncodeError("utf-8", "a\ud800", 1, 2, "surrogates not allowed");
    case "decode": throw new UnicodeDecodeError("utf-8", new Uint8Array([0xff]), 0, 1, "invalid start byte");
    case "json": return pyJsonLoads("{");
    case "nested": return Required.parse({ z: "x", inner: { c: 1 }, a: "abc" });
    case "change": return 5;
    case "text": return "changed";
    case "none": return null;
  }
  return value;
}

const Fields = t.model("Fields", {
  x: t.str().maxLength(14)
    .before((value) => act("before1", value)).before((value) => act("before2", value))
    .after((value) => act("after1", value) as string).after((value) => act("after2", value) as string)
    .default("d"),
  y: t.int().nullable()
    .before((value) => act("y_before", value)).after((value) => act("y_after", value) as number)
    .default(null),
  other: t.int().ge(0).default(0),
});

const Whole = t.model("Whole", { x: t.str().default("d"), n: t.int().default(0) }, { extra: "forbid" })
  .before((value) => {
    const isDict = value !== null && typeof value === "object" && !Array.isArray(value);
    act("before1", isDict ? (value as Record<string, unknown>).x ?? null : value);
    const isReplace = isDict && Object.keys(value).length === 1 && (value as Record<string, unknown>).x === "replace";
    return isReplace ? { x: "replaced", n: "7" } : value;
  })
  .after((value) => {
    act("after1", value.x);
    return value;
  })
  .after((value) => {
    act("after2", value.x);
    return value;
  });

const Holder = t.model("Holder", { whole: Whole, items: t.list(Whole).default(() => []) });

const AnnotatedOrder = t.model("AnnotatedOrder", {
  x: t.int().before(log("b1")).after(log("a1") as (v: number) => number).before(log("b2"))
    .after(log("a2") as (v: number) => number).default(0),
  items: t.list(t.int().after(log("item") as (v: number) => number)).after(log("list") as (v: number[]) => number[])
    .default(() => []),
  optional: t.int().after(log("inner") as (v: number) => number).nullable().default(null),
});

const factory = <T>(name: string, make: () => T) => () => {
  calls.push([name, null]);
  return make();
};

const Defaults = t.model("Defaults", {
  a: t.int().default(factory("a", () => "not an integer" as unknown as number)),
  b: t.list(t.int()).maxLength(0).default(factory("b", () => [])),
  required: t.int(),
  c: Forbid.default(factory("c", () => Forbid.create({}))),
  d: t.int().ge(5).default("text" as unknown as number),
  e: t.int().after(log("e") as (v: number) => number).default(1),
});

const Alias = t.model("Alias", {
  shortName: t.int().ge(1),
  "zh-CN": t.str().nullable().default(null),
}, { extra: "forbid" });
const AliasIgnore = t.model("AliasIgnore", { shortName: t.int().default(5) });
/** Python names of the aliases. The Web objects use the JSON names. */
const PYTHON_NAMES: Record<string, string> = { short_name: "shortName", optional: "zh-CN" };

const MODELS: Record<string, t.Schema<unknown>> = {
  Ignore, Allow, Forbid, Required, Strip, Finite, NotFinite, Fields, Whole, Holder, AnnotatedOrder, Defaults, Alias,
  AliasIgnore,
};

// Unions -----------------------------------------------------------------------------------------------------------

const Small = t.model("Small", { a: t.int().default(0) });
const Large = t.model("Large", {
  a: t.int().default(0), b: t.int().default(0), c: t.str().after(log("c") as (v: string) => string).default("x"),
});
const Image = t.model("Image", {
  data_url: t.str().minLength(1),
  role: t.literal("white_card", "finished_print").default("white_card"),
}, { extra: "forbid", stripStrings: true });

const logged = <T>(schema: t.Schema<T>, name: string) =>
  schema.before(log(`${name} before`)).after(log(`${name} after`) as (v: T) => T);
const u = (...choices: t.Schema<unknown>[]) => t.union<unknown[]>(...choices);

const UNIONS: Record<string, t.Schema<unknown>> = {
  code: u(t.literal("plate-overflow"), t.str()),
  image: u(t.str().minLength(1).maxLength(5), Image),
  names: u(t.list(t.str()), t.str()).nullable(),
  int_float: u(t.int(), t.float()),
  float_int: u(t.float(), t.int()),
  int_str: u(logged(t.int(), "int"), logged(t.str(), "str")),
  str_int: u(logged(t.str(), "str"), logged(t.int(), "int")),
  bool_int: u(t.bool(), t.int()),
  int_bool: u(t.int(), t.bool()),
  float_bool_str: u(t.float(), t.bool(), t.str()),
  literal_int: u(t.literal(1, 2), t.int()),
  strict_bool_int: u(t.bool().strict(), t.int()),
  lists: u(t.list(t.int()), t.list(t.str())),
  lists_float: u(t.list(t.float()), t.list(t.int())),
  tuples: u(t.tuple(t.int(), t.int()), t.tuple(t.str(), t.str())),
  dicts: u(t.dict(t.int()), t.dict(t.float())),
  models: u(Small, Large),
  models_reversed: u(Large, Small),
  models_lists: u(t.list(Small), t.list(Large)),
  forbid_allow: u(Forbid, Allow),
  nested: u(Small, t.dict(t.any())),
  nullable_choice: u(t.int(), t.list(t.int())).nullable(),
  pattern: u(t.str().pattern(/^a\/b$/), t.list(t.str())),
  any: u(t.int(), t.any()),
};

const ROUTES: Record<string, t.Schema<unknown>> = {
  uuid: t.uuid(),
  uuid_optional: t.uuid().nullable(),
  dict_any: t.dict(t.any()),
  dict_str: t.dict(t.str()),
  dict_int: t.dict(t.int()),
  names: t.list(t.str()).minLength(1).maxLength(3),
  int_range: t.int().ge(0).le(2147483647),
  float_range: t.float().ge(0.5).le(10).finite(),
  text: t.str().maxLength(3).nullable(),
  kind: t.literal("materials", "luts"),
  model: Forbid,
  model_optional: Forbid.nullable(),
};

// Comparison -------------------------------------------------------------------------------------------------------

type Actual = Outcome & { calls?: [string, unknown][] };

function rename(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rename);
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if ("$dict" in object) {
    return { $dict: (object.$dict as [string, unknown][]).map(([key, item]) => [PYTHON_NAMES[key] ?? key, rename(item)]) };
  }
  if ("$model" in object) {
    return { $model: rename(object.$model), set: (object.set as string[]).map((key) => PYTHON_NAMES[key] ?? key).sort() };
  }
  return value;
}

function want(result: Result, renamed = false, exact = false): Actual {
  const base: Actual = expected(result, exact);
  if (base.value !== undefined && renamed) base.value = rename(base.value);
  return result.calls ? { ...base, calls: result.calls } : base;
}

function run(call: () => unknown): Actual {
  calls = [];
  const result: Actual = outcome(call, false);
  return calls.length > 0 ? { ...result, calls } : result;
}

/** FastAPI validation of a body or parameter (`from_attributes=True`). */
function attributes(schema: t.Schema<unknown>, value: unknown): unknown {
  const result = schema.safeParse(value);
  if (result.issues !== null) throw new t.ValidationError("x", result.issues);
  return result.value;
}

function compare(
  cases: Case[], mode: "python" | "attributes" | "json", schemaOf: (item: Case) => t.Schema<unknown>, exact = false,
) {
  const failures: unknown[] = [];
  for (const item of cases) {
    const schema = schemaOf(item);
    const text = expand(item.in);
    const actual = run(() => mode === "json" ? schema.parseJson(text)
      : mode === "python" ? schema.parse(loads(text)) : attributes(schema, loads(text)));
    const target = want(item[mode]!, item.model === "Alias" || item.model === "AliasIgnore", exact);
    if (JSON.stringify(actual) !== JSON.stringify(target)) {
      failures.push({ name: item.model ?? item.schema, in: item.in, mode, expected: target, actual });
    }
  }
  return failures.map((item) => JSON.stringify(item));
}

function expectNone(lines: string[]): void {
  expect(lines, lines.join("\n")).toEqual([]);
}

describe("schema behavior", () => {
  it("uses the Pydantic version of the rules", () => {
    expect(reference.pydantic).toBe("2.14.4");
  });

  it.each(Object.keys(MODELS))("model %s", (name) => {
    const cases = reference.models.filter((item) => item.model === name);
    expect(cases.length).toBeGreaterThan(0);
    expectNone([
      ...compare(cases, "python", () => MODELS[name]),
      ...compare(cases, "attributes", () => MODELS[name]),
    ]);
  });

  it.each(Object.keys(UNIONS))("union %s", (name) => {
    expectNone(compare(reference.unions.filter((item) => item.schema === name), "python", () => UNIONS[name]));
  });

  it.each(Object.keys(ROUTES))("route type %s", (name) => {
    expectNone(compare(reference.routes.filter((item) => item.schema === name), "attributes", () => ROUTES[name]));
  });

  it("reads JSON text like model_validate_json", () => {
    expectNone([
      ...compare(reference.jsonAny, "json", () => t.any(), true),
      ...compare(reference.jsonModels, "json", (item) => MODELS[item.model!]),
      ...compare(reference.jsonRoutes, "json", () => ROUTES.dict_str),
    ]);
  });

  it("accepts the same inputs in error texts and locations", () => {
    expectNone([
      ...compare(reference.repr, "python", () => t.bool().strict()),
      ...compare(reference.locations, "python", () => t.dict(t.int())),
    ]);
  });
});

// Models as inputs ---------------------------------------------------------------------------------------------------

describe("models as inputs", () => {
  const Child = Small.extend("Child", { extra: t.int().default(1) });
  const Parent = t.model("Parent", {
    child: Small, items: t.list(Small).default(() => []), optional: Small.nullable().default(null),
  });
  const ParentAfter = t.model("ParentAfter", { whole: Whole });
  const Strict = t.model("Strict", { flag: t.bool().strict(), child: Small.default(() => Small.create({})) });

  const programs: Record<string, () => unknown> = {
    same_object: () => {
      const child = Small.create({ a: 1 });
      const parent = Parent.create({ child, items: [child], optional: child });
      return [parent.child === child, parent.items[0] === child, parent.optional === child, parent];
    },
    unset_fields: () => {
      const parent = Parent.create({ child: Small.create({}), items: [Small.create({ a: 2 })] });
      return [t.excludeUnset(parent), parent];
    },
    changed_child: () => {
      const child = Small.create({ a: 1 });
      (child as Record<string, unknown>).a = "not checked";
      return Parent.create({ child });
    },
    subclass: () => {
      const child = Child.create({ a: 1 });
      const parent = Parent.create({ child });
      return [parent.child === child, Object.keys(parent.child).sort()];
    },
    parse_instance: () => {
      const child = Small.create({ a: 1 });
      return Small.parse(child) === child;
    },
    validators_again: () => {
      const whole = Whole.create({ x: "a", n: 1 });
      calls.push(["created", null]);
      ParentAfter.create({ whole });
      calls.push(["parent", null]);
      return Whole.parse(whole) === whole;
    },
    error_again: () => {
      const whole = Whole.create({ x: "a", n: 1 });
      whole.x = "after1:value";
      return ParentAfter.create({ whole });
    },
    wrong_class: () => Parent.create({ child: Forbid.create({ a: 1 }) }),
    wrong_classes: () => Parent.create({
      child: Child.create({ a: 1 }), items: [Forbid.create({ a: 1, b: "x" }), Small.create({ a: 3 })],
      optional: Large.create({}),
    }),
    repr_of_model: () => Strict.create({ flag: Forbid.create({ a: 1, b: "it's" }) as unknown as boolean }),
    repr_of_input: () => Strict.parse({ flag: { model: Small.create({ a: 2 }) }, child: [Small.create({})] }),
    union_instances: () => {
      const adapter = u(Small, Large);
      const large = Large.create({ a: 1 });
      const small = Small.create({});
      return [adapter.parse(large) === large, adapter.parse(small) === small];
    },
  };

  it.each(Object.keys(reference.instances))("%s", (name) => {
    const program = programs[name];
    expect(program).toBeDefined();
    const result = run(program);
    expect(JSON.stringify(result)).toBe(JSON.stringify(want(reference.instances[name])));
  });
});
