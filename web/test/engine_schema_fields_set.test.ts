// SPDX-License-Identifier: AGPL-3.0-only
// Reference and comparison rules: tools/oracle/gen_engine_fields_set.py (Pydantic 2.14.4). Everything must be equal.
import { readFileSync } from "node:fs";
import { describe, expect, it, test } from "vitest";
import { ValueError } from "../src/engine/errors";
import * as t from "../src/engine/schema";

const Child = t.model("Child", { x: t.int().default(0), y: t.int().default(0) });

const Parent = t.model("Parent", {
  action: t.str(),
  label: t.str().nullable().default(null),
  count: t.int().default(3),
  tags: t.list(t.str()).default(() => []),
  child: Child.default(() => Child.create({})),
  children: t.list(Child).default(() => []),
}).after((value) => {
  switch (value.action) {
    case "assign":
      value.label = "changed";
      t.markFieldsSet(value, "label");
      break;
    case "assign_same":
      t.markFieldsSet(value, "count", "tags");
      break;
    case "assign_two":
      value.label = null;
      value.count = 9;
      t.markFieldsSet(value, "label", "count");
      break;
    case "append":
      value.tags.push("added");
      break;
    case "object": // object.__setattr__
      value.label = "hidden";
      break;
    case "object_and_assign":
      value.label = "hidden";
      value.count = 4;
      t.markFieldsSet(value, "count");
      break;
    case "assign_child_field":
      value.child.x = 5;
      t.markFieldsSet(value.child, "x");
      break;
    case "assign_list_child_field":
      for (const child of value.children) {
        child.y = 6;
        t.markFieldsSet(child, "y");
      }
      break;
    case "replace_child":
      value.child = Child.create({ y: 7 });
      t.markFieldsSet(value, "child");
      break;
    case "assign_then_fail":
      value.label = "lost";
      t.markFieldsSet(value, "label");
      throw new ValueError("failed after the assignment");
  }
  return value;
});

const LutSourceSelection = t.model("LutSourceSelection", {
  source_kind: t.literal("legacy_single", "legacy_multi", "native_bundle").default("legacy_single"),
  lut_name: t.str().nullable().default(null),
  // The inputs only use null and lists.
  lut_names: t.list(t.str()).before((value) =>
    ((value ?? []) as string[]).map((name) => name.trim()).filter(Boolean)).default(() => []),
  material_type: t.str().nullable().default(null),
  vendor: t.str().nullable().default(null),
  db_names: t.list(t.str()).default(() => []),
}).after((value) => {
  if (value.source_kind === "legacy_multi") {
    const names = [...(value.lut_name ? [value.lut_name] : []), ...value.lut_names]
      .map((name) => name.trim()).filter(Boolean);
    if (names.length === 0) throw new ValueError("legacy_multi requires lut_names or lut_name");
    value.lut_names = [...new Set(names)];
    value.lut_name = value.lut_names[0];
    t.markFieldsSet(value, "lut_names", "lut_name");
  }
  return value;
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // enough for the inputs

const BugReportRequest = t.model("BugReportRequest", {
  description: t.str().minLength(1),
  user_email: t.str().nullable().after((value) => value || null).default(null),
  user_contact: t.str().nullable().after((value) => value?.trim() || null).default(null),
  needs_reply: t.bool().default(true),
  context: t.model("BugReportContext", {}, { extra: "allow" }),
  screenshot_data_url: t.str().nullable().default(null),
}).after((value) => {
  const fields = t.modelFieldsSet(value);
  if (!fields.has("needs_reply") && !fields.has("user_contact")) {
    value.needs_reply = value.user_email !== null;
    t.markFieldsSet(value, "needs_reply");
  }
  if (!value.needs_reply) {
    value.user_contact = null;
    value.user_email = null;
    t.markFieldsSet(value, "user_contact", "user_email");
    return value;
  }
  const contact = value.user_contact || value.user_email;
  if (contact === null) {
    throw new ValueError(
      "Enter an email address, QQ number, or WeChat ID to request a reply. " +
        "/ 需要回复时，请填写邮箱、QQ 号或微信号。",
    );
  }
  value.user_contact = contact;
  t.markFieldsSet(value, "user_contact");
  if (EMAIL.test(contact)) {
    value.user_email = contact;
    t.markFieldsSet(value, "user_email");
  }
  return value;
});

const SCHEMAS: Record<string, t.Schema<object>> = {
  parent: Parent, lut_source: LutSourceSelection, bug_report: BugReportRequest,
};

interface Case {
  input: unknown;
  output?: object;
  fields_set?: unknown;
  exclude_unset?: object;
  errors?: t.ValidationIssue[];
}

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/schema_fields_set.json", import.meta.url), "utf8"),
) as { pydantic: string; schemas: Record<string, Case[]>; copies: Record<string, { fields: string[] }> };

function isModel(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Like `fields_set` in the generator. In these schemas, every plain object is a model. */
function fieldsSetOf(value: unknown): unknown {
  if (isModel(value)) {
    const nested = Object.entries(value).map(([name, item]) => [name, fieldsSetOf(item)] as const);
    return {
      fields: [...t.modelFieldsSet(value)].sort(),
      nested: Object.fromEntries(nested.filter(([, item]) => item !== null)),
    };
  }
  return Array.isArray(value) && value.some(isModel) ? value.map(fieldsSetOf) : null;
}

function run(name: string, input: unknown): Case {
  const result = SCHEMAS[name].safeParse(input);
  if (result.issues !== null) {
    return { input, errors: result.issues.map(({ loc, msg, type }) => ({ loc, msg, type })) };
  }
  const without = (value: object): object => {
    if (name !== "bug_report") return value;
    const { context: _context, ...rest } = value as Record<string, unknown>;
    return rest;
  };
  const sets = fieldsSetOf(result.value) as { fields: string[]; nested: Record<string, unknown> };
  return {
    input,
    output: without(result.value),
    fields_set: { fields: sets.fields, nested: without(sets.nested) },
    exclude_unset: without(t.excludeUnset(result.value)),
  };
}

test("the reference covers every schema", () => {
  expect(reference.pydantic).toBe("2.14.4");
  expect(Object.keys(reference.schemas)).toEqual(Object.keys(SCHEMAS));
});

test.each(Object.entries(reference.schemas).flatMap(([name, cases]) =>
  cases.map((item, index) => [name, index, item] as const)))("%s case %i matches Pydantic", (name, _index, item) => {
  expect(run(name, item.input)).toEqual(item);
});

describe("markFieldsSet", () => {
  const Model = t.model("Model", { a: t.int().default(1), b: t.str() }, { extra: "allow" });

  it("only changes the record of this object, not its values or other objects", () => {
    const value = Model.parse({ b: "x" });
    const other = Model.parse({ b: "x" });
    t.markFieldsSet(value, "a", "a", "b");
    t.markFieldsSet(value);
    expect(value).toEqual({ a: 1, b: "x" });
    expect([...t.modelFieldsSet(value)].sort()).toEqual(["a", "b"]);
    expect([...t.modelFieldsSet(other)]).toEqual(["b"]);
  });

  it("accepts inherited fields", () => {
    const value = Model.extend("Extended", { c: t.int().default(2) }).parse({ b: "x" });
    t.markFieldsSet(value, "a", "c");
    expect([...t.modelFieldsSet(value)].sort()).toEqual(["a", "b", "c"]);
  });

  it("rejects unknown fields and other objects, and then marks nothing", () => {
    const value = Model.parse({ b: "x", extra: 1 });
    for (const name of ["missing", "extra", "toString"]) {
      expect(() => t.markFieldsSet(value, "a", name as "a")).toThrow(`the model has no field "${name}"`);
    }
    expect([...t.modelFieldsSet(value)].sort()).toEqual(["b", "extra"]);
    for (const other of [{ a: 1 }, { ...value }]) {
      expect(() => t.markFieldsSet(other, "a")).toThrow("not created by a model");
    }
  });

  it("reports a wrong use inside a validator as an internal error, not as a validation error", () => {
    const Wrong = Model.after((value) => {
      t.markFieldsSet(value, "missing" as "a");
      return value;
    });
    let error: unknown;
    try {
      Wrong.safeParse({ b: "x" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof ValueError).toBe(false);
  });
});

// Upstream reads the fields set before `model_copy(update=…)`, so nothing needs the record of a copy.
test("a copied object has no record, unlike model_copy", () => {
  const value = Parent.parse({ action: "none", label: "given", child: { x: 1 } });
  expect([...t.modelFieldsSet(value)].sort()).toEqual(reference.copies.source.fields);
  expect(reference.copies.update.fields).toEqual(["action", "child", "count", "label"]);
  expect([...t.modelFieldsSet({ ...value, count: 5 })]).toEqual([]);
});
