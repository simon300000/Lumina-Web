// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A small validator that follows Pydantic v2 (lax mode) for the rules used by upstream `api/schemas`.
 *
 *   const SessionRequest = t.model("SessionRequest", {
 *     session_id: t.str(),
 *     keep_file_ids: t.list(t.str()).default(() => []),
 *   });
 *   type SessionRequest = t.Infer<typeof SessionRequest>;
 *
 * - A field without `.default(…)` is required. `Optional[X] = None` is `X.nullable().default(null)`.
 * - `.before(fn)` / `.after(fn)` are `field_validator(mode="before" | "after")`. On a model, they are
 *   `model_validator`. Return the value to use; throw `ValueError` for a 422 error.
 */
import { ValueError, registerError } from "./errors";

export type Loc = (string | number)[];

export interface ValidationIssue {
  type: string;
  loc: Loc;
  msg: string;
}

/** Pydantic `ValidationError`. As in Python, it is a `ValueError`. */
export class ValidationError extends ValueError {
  readonly issues: ValidationIssue[];

  constructor(title: string, issues: ValidationIssue[]) {
    super(
      [
        `${issues.length} validation error${issues.length === 1 ? "" : "s"} for ${title}`,
        ...issues.map((issue) => `${issue.loc.join(".")}\n  ${issue.msg} [type=${issue.type}]`),
      ].join("\n"),
    );
    this.issues = issues;
  }
}
registerError("ValidationError", ValidationError);

interface Context {
  strict: boolean;
  stripStrings: boolean;
  allowNonFinite: boolean;
  issues: ValidationIssue[];
}

const INVALID = Symbol("invalid");
type Result<T> = T | typeof INVALID;

function fail(context: Context, loc: Loc, type: string, msg: string): typeof INVALID {
  context.issues.push({ type, loc: [...loc], msg });
  return INVALID;
}

/** Like a Python f-string for the number types used in constraints. */
function plural(count: number): string {
  return count === 1 ? "" : "s";
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

type Validator = { mode: "before" | "after"; fn: (value: never) => unknown };

export abstract class Schema<T> {
  declare readonly _type: T;
  /** Name in union error locations. */
  abstract readonly tag: string;
  /** Form and query parameters with this schema collect every value with the same name. */
  isSequence = false;
  private getDefault: (() => unknown) | null = null;
  private validators: Validator[] = [];

  protected abstract check(value: unknown, loc: Loc, context: Context): Result<T>;

  protected clone(): this {
    const copy = Object.create(Object.getPrototypeOf(this) as object) as this;
    Object.assign(copy, this);
    copy.validators = [...this.validators];
    return copy;
  }

  /** Use this value when the field is missing. Use a function to create a new array or object each time. */
  default(value: T | (() => T)): DefaultSchema<T> {
    const copy = this.clone();
    copy.getDefault = typeof value === "function" ? (value as () => T) : () => value;
    return copy as unknown as DefaultSchema<T>;
  }

  nullable(): Schema<T | null> {
    return new NullableSchema(this);
  }

  before(fn: (value: unknown) => unknown): this {
    const copy = this.clone();
    // Pydantic runs the last "before" validator first.
    copy.validators.unshift({ mode: "before", fn });
    return copy;
  }

  after(fn: (value: T) => T): this {
    const copy = this.clone();
    copy.validators.push({ mode: "after", fn });
    return copy;
  }

  get hasDefault(): boolean {
    return this.getDefault !== null;
  }

  /** Value for a missing field. Like Pydantic, defaults are not validated. */
  defaultValue(): T {
    return this.getDefault!() as T;
  }

  /** @internal */
  run(value: unknown, loc: Loc, context: Context): Result<T> {
    let current: unknown = value;
    try {
      for (const validator of this.validators) {
        if (validator.mode === "before") current = validator.fn(current as never);
      }
      const checked = this.check(current, loc, context);
      if (checked === INVALID) return INVALID;
      current = checked;
      for (const validator of this.validators) {
        if (validator.mode === "after") current = validator.fn(current as never);
      }
      return current as T;
    } catch (error) {
      if (error instanceof ValidationError) {
        for (const issue of error.issues) context.issues.push({ ...issue, loc: [...loc, ...issue.loc] });
        return INVALID;
      }
      if (error instanceof ValueError) return fail(context, loc, "value_error", `Value error, ${error.message}`);
      throw error;
    }
  }

  /** Validate one value and return errors instead of throwing. */
  safeParse(value: unknown, loc: Loc = []): { value: T; issues: null } | { value: null; issues: ValidationIssue[] } {
    const context: Context = { strict: false, stripStrings: false, allowNonFinite: true, issues: [] };
    const result = this.run(value, loc, context);
    return result === INVALID ? { value: null, issues: context.issues } : { value: result, issues: null };
  }

  /** `Model.model_validate(value)`. */
  parse(value: unknown): T {
    const result = this.safeParse(value);
    if (result.issues !== null) throw new ValidationError(this.tag, result.issues);
    return result.value;
  }
}

/** Marks fields that may be omitted when creating a model. */
export type DefaultSchema<T> = Schema<T> & { readonly _hasDefault: true };

class NullableSchema<T> extends Schema<T | null> {
  readonly tag: string;

  constructor(private readonly inner: Schema<T>) {
    super();
    this.tag = inner.tag;
    this.isSequence = inner.isSequence;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T | null> {
    return value === null ? null : this.inner.run(value, loc, context);
  }
}

class AnySchema extends Schema<unknown> {
  readonly tag = "any";

  protected check(value: unknown): unknown {
    return value;
  }
}

class StringSchema extends Schema<string> {
  get tag(): string {
    return this.min === null && this.max === null && this.regex === null ? "str" : "constrained-str";
  }

  private min: number | null = null;
  private max: number | null = null;
  private regex: RegExp | null = null;

  minLength(value: number): this {
    const copy = this.clone();
    copy.min = value;
    return copy;
  }

  maxLength(value: number): this {
    const copy = this.clone();
    copy.max = value;
    return copy;
  }

  /** The expression must behave the same in Rust regex syntax. `$` only matches the end of the text. */
  pattern(value: RegExp): this {
    const copy = this.clone();
    copy.regex = value;
    return copy;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<string> {
    if (typeof value !== "string") return fail(context, loc, "string_type", "Input should be a valid string");
    const text = context.stripStrings ? value.trim() : value;
    if (this.min !== null || this.max !== null) {
      const length = [...text].length;
      if (this.min !== null && length < this.min) {
        return fail(context, loc, "string_too_short",
          `String should have at least ${this.min} character${plural(this.min)}`);
      }
      if (this.max !== null && length > this.max) {
        return fail(context, loc, "string_too_long",
          `String should have at most ${this.max} character${plural(this.max)}`);
      }
    }
    if (this.regex !== null && !this.regex.test(text)) {
      return fail(context, loc, "string_pattern_mismatch", `String should match pattern '${this.regex.source}'`);
    }
    return text;
  }
}

abstract class NumberSchema extends Schema<number> {
  protected abstract readonly typeName: string;
  private bounds: { type: string; text: string; limit: number; invalid: (value: number) => boolean }[] = [];

  /** Only limits change Pydantic's name. `finite()` does not. */
  get tag(): string {
    return this.bounds.length > 0 ? `constrained-${this.typeName}` : this.typeName;
  }

  private bound(type: string, text: string, limit: number, invalid: (value: number) => boolean): this {
    const copy = this.clone();
    copy.bounds = [...this.bounds, { type, text, limit, invalid }];
    return copy;
  }

  ge(limit: number): this {
    return this.bound("greater_than_equal", "greater than or equal to", limit, (value) => !(value >= limit));
  }

  gt(limit: number): this {
    return this.bound("greater_than", "greater than", limit, (value) => !(value > limit));
  }

  le(limit: number): this {
    return this.bound("less_than_equal", "less than or equal to", limit, (value) => !(value <= limit));
  }

  lt(limit: number): this {
    return this.bound("less_than", "less than", limit, (value) => !(value < limit));
  }

  /** Pydantic checks le, lt, ge, gt in this order and reports only the first failure. */
  protected checkBounds(value: number, loc: Loc, context: Context): Result<number> {
    for (const type of ["less_than_equal", "less_than", "greater_than_equal", "greater_than"]) {
      for (const bound of this.bounds) {
        if (bound.type === type && bound.invalid(value)) {
          return fail(context, loc, type, `Input should be ${bound.text} ${bound.limit}`);
        }
      }
    }
    return value;
  }
}

class IntSchema extends NumberSchema {
  protected readonly typeName = "int";

  protected check(value: unknown, loc: Loc, context: Context): Result<number> {
    let result: number;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return fail(context, loc, "finite_number", "Input should be a finite number");
      if (!Number.isInteger(value)) {
        return fail(context, loc, "int_from_float",
          "Input should be a valid integer, got a number with a fractional part");
      }
      // Pydantic converts floats through a 64-bit integer. Very large numbers can only come from a float here.
      if (Math.abs(value) >= 2 ** 63) {
        return fail(context, loc, "int_parsing_size",
          "Unable to parse input string as an integer, exceeded maximum size");
      }
      result = value === 0 ? 0 : value;
    } else if (!context.strict && typeof value === "boolean") {
      result = Number(value);
    } else if (!context.strict && typeof value === "string") {
      if (!/^[+-]?\d+(_\d+)*(\.0+)?$/.test(value.trim())) {
        return fail(context, loc, "int_parsing",
          "Input should be a valid integer, unable to parse string as an integer");
      }
      result = Number(value.trim().replaceAll("_", "")) + 0;
    } else {
      return fail(context, loc, "int_type", "Input should be a valid integer");
    }
    return this.checkBounds(result, loc, context);
  }
}

class FloatSchema extends NumberSchema {
  protected readonly typeName = "float";
  private onlyFinite = false;

  /** `allow_inf_nan=False`. */
  finite(): this {
    const copy = this.clone();
    copy.onlyFinite = true;
    return copy;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<number> {
    let result: number;
    if (typeof value === "number") {
      result = value;
    } else if (!context.strict && typeof value === "boolean") {
      result = Number(value);
    } else if (!context.strict && typeof value === "string") {
      const parsed = parseFloatString(value);
      if (parsed === null) {
        return fail(context, loc, "float_parsing",
          "Input should be a valid number, unable to parse string as a number");
      }
      result = parsed;
    } else {
      return fail(context, loc, "float_type", "Input should be a valid number");
    }
    if ((this.onlyFinite || !context.allowNonFinite) && !Number.isFinite(result)) {
      return fail(context, loc, "finite_number", "Input should be a finite number");
    }
    return this.checkBounds(result, loc, context);
  }
}

function parseFloatString(value: string): number | null {
  const text = value.trim();
  if (/^[+-]?(\d+(_\d+)*\.?(\d+(_\d+)*)?|\.\d+(_\d+)*)(e[+-]?\d+(_\d+)*)?$/i.test(text)) {
    return Number(text.replaceAll("_", ""));
  }
  const special = /^([+-]?)(inf|infinity|nan)$/i.exec(text);
  if (special === null) return null;
  if (special[2].toLowerCase() === "nan") return NaN;
  return special[1] === "-" ? -Infinity : Infinity;
}

const TRUE_STRINGS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_STRINGS = new Set(["0", "off", "f", "false", "n", "no"]);

class BoolSchema extends Schema<boolean> {
  readonly tag = "bool";
  private onlyBoolean = false;

  /** `StrictBool`. */
  strict(): this {
    const copy = this.clone();
    copy.onlyBoolean = true;
    return copy;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<boolean> {
    if (typeof value === "boolean") return value;
    if (!this.onlyBoolean && !context.strict) {
      if (value === 0 || value === 1) return value === 1;
      if (typeof value === "string") {
        const text = value.toLowerCase();
        if (TRUE_STRINGS.has(text)) return true;
        if (FALSE_STRINGS.has(text)) return false;
      }
      if (typeof value === "string" || (Number.isInteger(value) && Math.abs(value as number) < 2 ** 63)) {
        return fail(context, loc, "bool_parsing", "Input should be a valid boolean, unable to interpret input");
      }
    }
    return fail(context, loc, "bool_type", "Input should be a valid boolean");
  }
}

type LiteralValue = string | number | boolean;

function literalRepr(value: LiteralValue): string {
  if (typeof value === "boolean") return value ? "True" : "False";
  return typeof value === "string" ? `'${value}'` : String(value);
}

class LiteralSchema<T extends LiteralValue> extends Schema<T> {
  readonly tag: string;

  constructor(private readonly values: readonly T[], private readonly errorType: "literal_error" | "enum") {
    super();
    this.tag = `literal[${values.map(literalRepr).join(",")}]`;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T> {
    if (this.values.includes(value as T)) return value as T;
    const names = this.values.map(literalRepr);
    const expected = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0];
    return fail(context, loc, this.errorType, `Input should be ${expected}`);
  }
}

class ListSchema<T> extends Schema<T[]> {
  readonly tag: string;
  private min: number | null = null;
  private max: number | null = null;

  constructor(private readonly item: Schema<T>, private readonly kind: "list" | "tuple") {
    super();
    this.tag = `${kind}[${item.tag}${kind === "tuple" ? ", ..." : ""}]`;
    this.isSequence = true;
  }

  minLength(value: number): this {
    const copy = this.clone();
    copy.min = value;
    return copy;
  }

  maxLength(value: number): this {
    const copy = this.clone();
    copy.max = value;
    return copy;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T[]> {
    if (!Array.isArray(value)) {
      return fail(context, loc, `${this.kind}_type`, `Input should be a valid ${this.kind}`);
    }
    const label = this.kind === "list" ? "List" : "Tuple";
    if (this.max !== null && value.length > this.max) {
      return fail(context, loc, "too_long",
        `${label} should have at most ${this.max} item${plural(this.max)} after validation, not ${value.length}`);
    }
    const result: T[] = [];
    let valid = true;
    for (let index = 0; index < value.length; index++) {
      const item = this.item.run(value[index], [...loc, index], context);
      if (item === INVALID) valid = false;
      else result.push(item);
    }
    if (!valid) return INVALID;
    if (this.min !== null && value.length < this.min) {
      return fail(context, loc, "too_short",
        `${label} should have at least ${this.min} item${plural(this.min)} after validation, not ${value.length}`);
    }
    return result;
  }
}

class TupleSchema<T extends unknown[]> extends Schema<T> {
  readonly tag: string;

  constructor(private readonly items: { [K in keyof T]: Schema<T[K]> }) {
    super();
    this.tag = `tuple[${items.map((item) => item.tag).join(", ")}]`;
    this.isSequence = true;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T> {
    if (!Array.isArray(value)) return fail(context, loc, "tuple_type", "Input should be a valid tuple");
    // For a tuple that is too long, Pydantic does not report errors in its items.
    if (value.length > this.items.length) {
      return fail(context, loc, "too_long",
        `Tuple should have at most ${this.items.length} item${plural(this.items.length)} ` +
          `after validation, not ${value.length}`);
    }
    const result: unknown[] = [];
    let valid = true;
    this.items.forEach((schema, index) => {
      const item = index < value.length
        ? schema.run(value[index], [...loc, index], context)
        : fail(context, [...loc, index], "missing", "Field required");
      if (item === INVALID) valid = false;
      else result.push(item);
    });
    return valid ? (result as T) : INVALID;
  }
}

class DictSchema<T> extends Schema<Record<string, T>> {
  readonly tag: string;

  constructor(private readonly item: Schema<T>, private readonly key: Schema<string>) {
    super();
    this.tag = `dict[str,${item.tag}]`;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<Record<string, T>> {
    if (!isObject(value)) return fail(context, loc, "dict_type", "Input should be a valid dictionary");
    const entries: [string, T][] = [];
    let valid = true;
    for (const [name, raw] of Object.entries(value)) {
      const key = this.key.run(name, [...loc, name, "[key]"], context);
      const item = this.item.run(raw, [...loc, name], context);
      if (key === INVALID || item === INVALID) valid = false;
      else entries.push([key, item]);
    }
    return valid ? Object.fromEntries(entries) : INVALID;
  }
}

/** Smart union: the first strict match, then the first lax match. */
class UnionSchema<T> extends Schema<T> {
  readonly tag: string;

  constructor(private readonly choices: readonly Schema<T>[]) {
    super();
    this.tag = `union[${choices.map((choice) => choice.tag).join(",")}]`;
    this.isSequence = choices.some((choice) => choice.isSequence);
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T> {
    for (const strict of context.strict ? [true] : [true, false]) {
      const issues: ValidationIssue[] = [];
      for (const choice of this.choices) {
        const result = choice.run(value, [...loc, choice.tag], { ...context, strict, issues });
        if (result !== INVALID) return result;
      }
      if (strict === context.strict) context.issues.push(...issues);
    }
    return INVALID;
  }
}

type Fields = Record<string, Schema<unknown>>;
type ModelValue<F extends Fields> = { [K in keyof F]: F[K] extends Schema<infer T> ? T : never };
type DefaultKeys<F extends Fields> = { [K in keyof F]: F[K] extends { _hasDefault: true } ? K : never }[keyof F];
/** Values accepted by `Model.create`: fields with a default are optional. */
export type ModelInput<F extends Fields> =
  Omit<ModelValue<F>, DefaultKeys<F>> & Partial<Pick<ModelValue<F>, DefaultKeys<F>>>;

export interface ModelOptions {
  /** `ConfigDict(extra=…)`. Default: `ignore`. */
  extra?: "ignore" | "allow" | "forbid";
  /** `ConfigDict(str_strip_whitespace=True)`. */
  stripStrings?: boolean;
  /** `ConfigDict(allow_inf_nan=False)`. */
  allowNonFinite?: boolean;
}

const fieldsSet = new WeakMap<object, Set<string>>();
/** Object created by a model → the model's fields. */
const modelFields = new WeakMap<object, Fields>();

/**
 * Pydantic `model_fields_set`: the fields given in the input or added by `markFieldsSet`. Empty for objects
 * not created by a model, including copies such as `{ ...value }`.
 */
export function modelFieldsSet(value: object): ReadonlySet<string> {
  return fieldsSet.get(value) ?? new Set();
}

/**
 * Add fields to `model_fields_set`. Call it after assigning a field where upstream uses `self.field = value`
 * in an "after" validator. Do not call it for `object.__setattr__` or for changes inside a list or object.
 */
export function markFieldsSet<T extends object>(value: T, ...names: (keyof T & string)[]): void {
  const included = fieldsSet.get(value);
  const fields = modelFields.get(value);
  // These are bugs in our code, so they must not become a validation error.
  if (!included || !fields) throw new Error("markFieldsSet: the object was not created by a model");
  const unknown = names.find((name) => !Object.hasOwn(fields, name));
  if (unknown !== undefined) throw new Error(`markFieldsSet: the model has no field "${unknown}"`);
  for (const name of names) included.add(name);
}

/** `model_dump(exclude_unset=True)`. */
export function excludeUnset<T>(value: T): Partial<T> {
  if (Array.isArray(value)) return value.map((item: unknown) => excludeUnset(item)) as unknown as Partial<T>;
  if (!isObject(value)) return value;
  const included = fieldsSet.get(value);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => included === undefined || included.has(name))
      .map(([name, item]) => [name, excludeUnset(item)]),
  ) as Partial<T>;
}

/** `model_dump(exclude_none=True)`. */
export function excludeNone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item: unknown) => excludeNone(item)) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== null).map(([name, item]) => [name, excludeNone(item)]),
  ) as T;
}

export class ModelSchema<F extends Fields> extends Schema<ModelValue<F>> {
  constructor(readonly tag: string, readonly fields: F, readonly options: ModelOptions = {}) {
    super();
  }

  /** `class Child(Parent)`: validators are not copied, so add them again. Inherited options can be changed. */
  extend<G extends Fields>(name: string, fields: G, options: ModelOptions = {}): ModelSchema<Omit<F, keyof G> & G> {
    return new ModelSchema(name, { ...this.fields, ...fields }, { ...this.options, ...options }) as never;
  }

  /** `Model(**values)`: validate typed values and add defaults. */
  create(values: ModelInput<F>): ModelValue<F> {
    return this.parse(values);
  }

  protected check(value: unknown, loc: Loc, parent: Context): Result<ModelValue<F>> {
    if (!isObject(value)) {
      return fail(parent, loc, "model_attributes_type",
        "Input should be a valid dictionary or object to extract fields from");
    }
    const context: Context = {
      strict: parent.strict,
      stripStrings: this.options.stripStrings ?? false,
      allowNonFinite: this.options.allowNonFinite ?? true,
      issues: parent.issues,
    };
    const result: Record<string, unknown> = {};
    const included = new Set<string>();
    let valid = true;
    for (const [name, schema] of Object.entries(this.fields)) {
      if (Object.hasOwn(value, name) && value[name] !== undefined) {
        const item = schema.run(value[name], [...loc, name], context);
        if (item === INVALID) valid = false;
        else result[name] = item;
        included.add(name);
      } else if (schema.hasDefault) {
        result[name] = schema.defaultValue();
      } else {
        fail(context, [...loc, name], "missing", "Field required");
        valid = false;
      }
    }
    if (this.options.extra === "allow" || this.options.extra === "forbid") {
      for (const [name, item] of Object.entries(value)) {
        if (name in this.fields) continue;
        if (this.options.extra === "forbid") {
          fail(context, [...loc, name], "extra_forbidden", "Extra inputs are not permitted");
          valid = false;
        } else {
          result[name] = item;
          included.add(name);
        }
      }
    }
    if (!valid) return INVALID;
    fieldsSet.set(result, included);
    modelFields.set(result, this.fields);
    return result as ModelValue<F>;
  }
}

class FileSchema extends Schema<File> {
  readonly tag = "UploadFile";

  protected check(value: unknown, loc: Loc, context: Context): Result<File> {
    if (value instanceof File) return value;
    return fail(context, loc, "value_error",
      `Value error, Expected UploadFile, received: <class '${typeof value === "string" ? "str" : typeof value}'>`);
  }
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export const any = (): Schema<unknown> => new AnySchema();
export const str = (): StringSchema => new StringSchema();
export const int = (): IntSchema => new IntSchema();
export const float = (): FloatSchema => new FloatSchema();
export const bool = (): BoolSchema => new BoolSchema();
/** `UploadFile` form field. */
export const file = (): Schema<File> => new FileSchema();
/** `Literal["a", "b"]`. */
export const literal = <const T extends LiteralValue>(...values: T[]): Schema<T> =>
  new LiteralSchema(values, "literal_error");
/** A Python `Enum`, given by its values in order. */
export const enumOf = <const T extends string>(...values: T[]): Schema<T> => new LiteralSchema(values, "enum");
export const list = <T>(item: Schema<T>): ListSchema<T> => new ListSchema(item, "list");
/** `tuple[X, ...]`. */
export const tupleOf = <T>(item: Schema<T>): ListSchema<T> => new ListSchema(item, "tuple");
/** `tuple[X, Y, Z]`. */
export const tuple = <T extends unknown[]>(...items: { [K in keyof T]: Schema<T[K]> }): Schema<T> =>
  new TupleSchema<T>(items);
/** `dict[str, X]`. A plain `dict` is `dict(any())`. */
export const dict = <T>(item: Schema<T>, key: Schema<string> = str()): Schema<Record<string, T>> =>
  new DictSchema(item, key);
export const union = <T extends unknown[]>(...choices: { [K in keyof T]: Schema<T[K]> }): Schema<T[number]> =>
  new UnionSchema(choices as unknown as Schema<T[number]>[]);
export const model = <F extends Fields>(name: string, fields: F, options?: ModelOptions): ModelSchema<F> =>
  new ModelSchema(name, fields, options);
