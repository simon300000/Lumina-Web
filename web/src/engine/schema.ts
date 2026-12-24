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
 * - `.before(fn)` / `.after(fn)` are `field_validator(mode="before" | "after")` or `BeforeValidator`/`AfterValidator`,
 *   in the order of the Python source. On a model, they are `model_validator`. Return the value to use; throw
 *   `ValueError` for a 422 error.
 * - Inputs may be JSON values from `JSON.parse` or `pyJsonLoads` (with `PyFloat` and `bigint`), and a `Map` for a
 *   Python dict whose key order must be kept. `parseJson(text)` is `model_validate_json`.
 * - An `int` result is a JavaScript number, so integers above 2**53 are rounded. Limits are checked exactly.
 */
import { ValueError, UnicodeEncodeError, registerError } from "./errors";
import { PyFloat } from "../lib/python_json";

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

/** Exact, strict and lax matches, as in Pydantic's smart unions. */
const EXACT = 2;
const STRICT = 1;
const LAX = 0;

interface Context {
  strict: boolean;
  stripStrings: boolean;
  allowNonFinite: boolean;
  /** `model_validate_json`: objects are `JsonObject`s. */
  json: boolean;
  /** FastAPI validates bodies and parameters with `from_attributes=True`. */
  fromAttributes: boolean;
  issues: ValidationIssue[];
  /** The best match so far; validators lower it. */
  exactness: number;
  /** Fields set of the last model, for smart unions. */
  fieldsSetCount: number | null;
}

const INVALID = Symbol("invalid");
type Result<T> = T | typeof INVALID;

function fail(context: Context, loc: Loc, type: string, msg: string): typeof INVALID {
  context.issues.push({ type, loc: [...loc], msg });
  return INVALID;
}

function lower(context: Context, exactness: number): void {
  context.exactness = Math.min(context.exactness, exactness);
}

function plural(count: number): string {
  return count === 1 ? "" : "s";
}

/** A JSON object read by `parseJson`. It keeps every pair, also repeated names. */
class JsonObject {
  constructor(readonly pairs: [string, unknown][]) {}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A Python dict: a plain object, a `Map` with string keys, or a JSON object. */
function isDictLike(value: unknown): boolean {
  // A model object is not a dict, as in Python.
  if (isPlainObject(value)) return !isModel(value);
  return value instanceof Map || value instanceof JsonObject;
}

/** The pairs of a dict. JSON objects keep repeated names. */
function entriesOf(value: unknown): [string, unknown][] {
  if (value instanceof JsonObject) return value.pairs;
  if (value instanceof Map) return [...value.entries()] as [string, unknown][];
  return Object.entries(value as object);
}

/** A dict with Python's rule for repeated names: the first position and the last value. */
function lastValues(entries: [string, unknown][]): Map<string, unknown> {
  const result = new Map<string, unknown>();
  for (const [key, item] of entries) result.set(key, item);
  return result;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function plainObject(entries: Iterable<[string, unknown]>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of entries) setOwn(result, key, item);
  return result;
}

/** A value of `parseJson` as Python sees it, for validators and `Any`. */
function toPython(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toPython);
  if (value instanceof JsonObject) {
    return plainObject([...lastValues(value.pairs)].map(([key, item]) => [key, toPython(item)]));
  }
  return value;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function hasLoneSurrogate(text: string): boolean {
  return LONE_SURROGATE.test(text);
}

/** Pydantic converts text to UTF-8 to check limits, patterns or numbers; lone surrogates fail there. */
function unicodeError(context: Context, loc: Loc): typeof INVALID {
  return fail(context, loc, "string_unicode",
    "Input should be a valid string, unable to parse raw data as a unicode string");
}

/** Rust's `str::trim`: Unicode White_Space. */
function rustTrim(text: string): string {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

/** Error locations are UTF-8 text: a lone surrogate becomes three replacement characters. */
function locKey(key: string): string {
  return hasLoneSurrogate(key)
    ? key.replace(new RegExp(LONE_SURROGATE.source, "g"), "���") : key;
}

/** A Python number: an `int` (exact) or a `float`. */
type PyNumber = { int: bigint } | { float: number };

function pyNumber(value: unknown): PyNumber | null {
  if (typeof value === "bigint") return { int: value };
  if (value instanceof PyFloat) return { float: value.value };
  // `JSON.parse` cannot keep 1.0 apart from 1. An integral number of 2**63 or more can only be a float here.
  if (typeof value === "number") {
    return Number.isInteger(value) && Math.abs(value) < 2 ** 63 ? { int: BigInt(value) } : { float: value };
  }
  return null;
}

type Validator = { mode: "before" | "after"; fn: (value: never) => unknown };

/** The class of a model, kept by copies such as `.after()` and inherited by `extend()`. */
interface ModelClass {
  readonly name: string;
  readonly base: ModelClass | null;
}

export abstract class Schema<T> {
  declare readonly _type: T;
  /** Name in union error locations. */
  abstract readonly tag: string;
  /** Form and query parameters with this schema collect every value with the same name. */
  isSequence = false;
  private getDefault: (() => unknown) | null = null;
  /** Accepted input names, or null for the field's own name. */
  inputNames: readonly string[] | null = null;
  private dataValidator: ((value: never, data: Record<string, unknown>) => unknown) | null = null;
  /** In the order of the Python source. Later validators wrap earlier ones. */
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

  /**
   * `validation_alias=AliasChoices(...)`: the first name in the input gives the value, and errors use that name.
   * Call it last: `nullable()` and `default()` before it.
   */
  alias(...names: string[]): this {
    const copy = this.clone();
    copy.inputNames = names;
    return copy;
  }

  /**
   * `@field_validator` that reads `info.data` (the valid fields before this one), on a field with
   * `validate_default=True`. Only for a field of a model, one for each field, after its other validators.
   */
  afterFields(fn: (value: T, data: Record<string, unknown>) => T): this {
    const copy = this.clone();
    copy.dataValidator = fn;
    return copy;
  }

  /** @internal The schema with the `afterFields` validator bound to the fields so far, or null without one. */
  withFields(data: Record<string, unknown>): this | null {
    const fn = this.dataValidator;
    return fn === null ? null : this.after((value) => fn(value as never, data) as T);
  }

  nullable(): Schema<T | null> {
    return new NullableSchema(this);
  }

  before(fn: (value: unknown) => unknown): this {
    const copy = this.clone();
    copy.validators.push({ mode: "before", fn });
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

  /** A model object that is used again as it is. Only models have them. */
  protected reuses(_value: unknown): boolean {
    return false;
  }

  /** @internal */
  run(value: unknown, loc: Loc, context: Context): Result<T> {
    const reused = this.reuses(value);
    const step = (index: number, current: unknown): Result<unknown> => {
      if (index < 0) {
        if (reused) return current;
        return this.check(current, loc, context);
      }
      const validator = this.validators[index];
      if (validator.mode === "before") {
        // A model object skips the model's "before" validators, as in Pydantic.
        if (reused) return step(index - 1, current);
        const input = context.json ? toPython(current) : current;
        const next = this.call(validator, input, loc, context);
        return next === INVALID ? INVALID : step(index - 1, next);
      }
      const checked = step(index - 1, current);
      return checked === INVALID ? INVALID : this.call(validator, checked, loc, context);
    };
    return step(this.validators.length - 1, value) as Result<T>;
  }

  private call(validator: Validator, value: unknown, loc: Loc, context: Context): Result<unknown> {
    try {
      return validator.fn(value as never);
    } catch (error) {
      if (error instanceof ValidationError) {
        for (const issue of error.issues) context.issues.push({ ...issue, loc: [...loc, ...issue.loc] });
        return INVALID;
      }
      if (error instanceof ValueError) {
        const message = error.message;
        // Python cannot turn such a message into UTF-8, so its error is raised instead.
        const match = LONE_SURROGATE.exec(message);
        if (match !== null) {
          const position = [...message.slice(0, match.index)].length;
          throw new UnicodeEncodeError("utf-8", message, position, position + 1, "surrogates not allowed");
        }
        return fail(context, loc, "value_error", `Value error, ${message}`);
      }
      throw error;
    }
  }

  private validate(value: unknown, loc: Loc, json: boolean, fromAttributes: boolean) {
    const context: Context = {
      strict: false, stripStrings: false, allowNonFinite: true, json, fromAttributes, issues: [], exactness: EXACT,
      fieldsSetCount: null,
    };
    const result = this.run(value, loc, context);
    return result === INVALID
      ? { value: null, issues: context.issues } as const
      : { value: result, issues: null } as const;
  }

  /** Validate one value like FastAPI (`from_attributes=True`) and return errors instead of throwing. */
  safeParse(value: unknown, loc: Loc = []): { value: T; issues: null } | { value: null; issues: ValidationIssue[] } {
    return this.validate(value, loc, false, true);
  }

  /** `Model.model_validate(value)`. */
  parse(value: unknown): T {
    const result = this.validate(value, [], false, false);
    if (result.issues !== null) throw new ValidationError(this.tag, result.issues);
    return result.value;
  }

  /** `Model.model_validate_json(text)`. */
  parseJson(text: string): T {
    let value: unknown;
    try {
      value = parseJsonText(text);
    } catch (error) {
      if (!(error instanceof JsonError)) throw error;
      throw new ValidationError(this.tag, [{ type: "json_invalid", loc: [], msg: `Invalid JSON: ${error.message}` }]);
    }
    const result = this.validate(value, [], true, false);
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

  protected check(value: unknown, _loc: Loc, context: Context): unknown {
    // As in Pydantic, `Any` is never an exact match, so a union prefers another type.
    lower(context, STRICT);
    return context.json ? toPython(value) : value;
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

  /**
   * The expression must behave the same in Rust regex syntax: `$` only matches the end of the text, and `\d` is
   * every Unicode digit (write `\p{Nd}` with the `u` flag).
   */
  pattern(value: RegExp): this {
    const copy = this.clone();
    copy.regex = value;
    return copy;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<string> {
    if (typeof value !== "string") return fail(context, loc, "string_type", "Input should be a valid string");
    const limited = this.min !== null || this.max !== null || this.regex !== null || context.stripStrings;
    if (!limited) return value;
    if (hasLoneSurrogate(value)) return unicodeError(context, loc);
    const text = context.stripStrings ? rustTrim(value) : value;
    if (this.min !== null || this.max !== null) {
      // Code points: UTF-16 units minus the second unit of each pair.
      const length = text.length - (text.match(/[\ud800-\udbff][\udc00-\udfff]/g)?.length ?? 0);
      if (this.min !== null && length < this.min) {
        return fail(context, loc, "string_too_short",
          `String should have at least ${this.min} character${plural(this.min)}`);
      }
      if (this.max !== null && length > this.max) {
        return fail(context, loc, "string_too_long",
          `String should have at most ${this.max} character${plural(this.max)}`);
      }
    }
    if (this.regex !== null) {
      this.regex.lastIndex = 0;
      if (!this.regex.test(text)) {
        return fail(context, loc, "string_pattern_mismatch", `String should match pattern '${this.regex.source}'`);
      }
    }
    return text;
  }
}

/** Python's limit of digits for converting text to an integer. */
const MAX_INTEGER_DIGITS = 4300;

abstract class NumberSchema extends Schema<number> {
  protected abstract readonly typeName: string;
  private bounds: { type: string; text: string; limit: number; invalid: (value: PyNumber) => boolean }[] = [];

  /** Only limits change Pydantic's name. `finite()` does not. */
  get tag(): string {
    return this.bounds.length > 0 ? `constrained-${this.typeName}` : this.typeName;
  }

  private bound(type: string, text: string, limit: number, valid: (order: number) => boolean): this {
    const copy = this.clone();
    const invalid = (value: PyNumber) => {
      if ("float" in value) {
        if (Number.isNaN(value.float)) return true;
        return !valid(Math.sign(value.float - limit));
      }
      // Exact for large integers.
      const exact = Number.isInteger(limit) ? BigInt(limit) : null;
      if (exact !== null) return !valid(value.int > exact ? 1 : value.int < exact ? -1 : 0);
      return !valid(Math.sign(Number(value.int) - limit));
    };
    copy.bounds = [...this.bounds, { type, text, limit, invalid }];
    return copy;
  }

  ge(limit: number): this {
    return this.bound("greater_than_equal", "greater than or equal to", limit, (order) => order >= 0);
  }

  gt(limit: number): this {
    return this.bound("greater_than", "greater than", limit, (order) => order > 0);
  }

  le(limit: number): this {
    return this.bound("less_than_equal", "less than or equal to", limit, (order) => order <= 0);
  }

  lt(limit: number): this {
    return this.bound("less_than", "less than", limit, (order) => order < 0);
  }

  /** Pydantic checks le, lt, ge, gt in this order and reports only the first failure. */
  protected checkBounds(value: PyNumber, loc: Loc, context: Context): boolean {
    for (const type of ["less_than_equal", "less_than", "greater_than_equal", "greater_than"]) {
      for (const bound of this.bounds) {
        if (bound.type === type && bound.invalid(value)) {
          fail(context, loc, type, `Input should be ${bound.text} ${bound.limit}`);
          return false;
        }
      }
    }
    return true;
  }
}

const INT_TEXT = /^[+-]?([0-9]+(?:_[0-9]+)*)(?:\.0+)?$/;

class IntSchema extends NumberSchema {
  protected readonly typeName = "int";
  private onlyInteger = false;

  /** `StrictInt`. */
  strict(): this {
    const copy = this.clone();
    copy.onlyInteger = true;
    return copy;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<number> {
    let result: bigint;
    const isStrict = context.strict || this.onlyInteger;
    const number = pyNumber(value);
    if (number !== null && "int" in number) {
      result = number.int;
    } else if (number !== null) {
      const float = (number as { float: number }).float;
      if (!Number.isFinite(float)) return fail(context, loc, "finite_number", "Input should be a finite number");
      if (!Number.isInteger(float)) {
        return fail(context, loc, "int_from_float",
          "Input should be a valid integer, got a number with a fractional part");
      }
      // Pydantic converts floats through a 64-bit integer.
      if (Math.abs(float) >= 2 ** 63) {
        return fail(context, loc, "int_parsing_size",
          "Unable to parse input string as an integer, exceeded maximum size");
      }
      if (isStrict) return fail(context, loc, "int_type", "Input should be a valid integer");
      lower(context, LAX);
      result = BigInt(float);
    } else if (!isStrict && typeof value === "boolean") {
      lower(context, LAX);
      result = value ? 1n : 0n;
    } else if (!isStrict && typeof value === "string") {
      if (hasLoneSurrogate(value)) return unicodeError(context, loc);
      const text = rustTrim(value);
      const match = INT_TEXT.exec(text);
      if (match === null) {
        return fail(context, loc, "int_parsing",
          "Input should be a valid integer, unable to parse string as an integer");
      }
      const digits = match[1].replaceAll("_", "").replace(/^0+(?=.)/, "");
      if (digits.length > MAX_INTEGER_DIGITS) {
        return fail(context, loc, "int_parsing_size",
          "Unable to parse input string as an integer, exceeded maximum size");
      }
      lower(context, LAX);
      result = BigInt(digits) * (text.startsWith("-") ? -1n : 1n);
    } else {
      return fail(context, loc, "int_type", "Input should be a valid integer");
    }
    if (!this.checkBounds({ int: result }, loc, context)) return INVALID;
    return Number(result) + 0;
  }
}

const FLOAT_TEXT = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** Pydantic's float parsing: Rust's `f64` parsing after removing white space and valid underscores. */
function parseFloatString(value: string): number | null {
  let text = rustTrim(value);
  if (text.includes("_")) {
    if (text.startsWith("_") || text.endsWith("_") || text.includes("__")) return null;
    text = text.replaceAll("_", "");
  }
  if (FLOAT_TEXT.test(text)) return Number(text);
  const special = /^([+-]?)(inf|infinity|nan)$/i.exec(text);
  if (special === null) return null;
  if (special[2].toLowerCase() === "nan") return NaN;
  return special[1] === "-" ? -Infinity : Infinity;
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
    const number = pyNumber(value);
    if (number !== null && "float" in number) {
      result = number.float;
    } else if (number !== null) {
      result = Number(number.int);
      // A Python int that is too large for a float. JSON text gives infinity instead.
      if (!Number.isFinite(result) && !context.json) return fail(context, loc, "float_type", "Input should be a valid number");
      lower(context, STRICT);
    } else if (!context.strict && typeof value === "boolean") {
      lower(context, LAX);
      result = Number(value);
    } else if (!context.strict && typeof value === "string") {
      if (hasLoneSurrogate(value)) return unicodeError(context, loc);
      const parsed = parseFloatString(value);
      if (parsed === null) {
        return fail(context, loc, "float_parsing",
          "Input should be a valid number, unable to parse string as a number");
      }
      lower(context, LAX);
      result = parsed;
    } else {
      return fail(context, loc, "float_type", "Input should be a valid number");
    }
    if ((this.onlyFinite || !context.allowNonFinite) && !Number.isFinite(result)) {
      return fail(context, loc, "finite_number", "Input should be a finite number");
    }
    return this.checkBounds({ float: result }, loc, context) ? result : INVALID;
  }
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
      const number = pyNumber(value);
      if (number !== null) {
        const numeric = "int" in number ? number.int : number.float;
        if (numeric == 0 || numeric == 1) {
          lower(context, LAX);
          return numeric == 1;
        }
        const inRange = "int" in number
          ? BigInt.asIntN(64, number.int) === number.int
          : Number.isInteger(number.float) && Math.abs(number.float) < 2 ** 63;
        if (inRange) return fail(context, loc, "bool_parsing", "Input should be a valid boolean, unable to interpret input");
      }
      if (typeof value === "string") {
        if (hasLoneSurrogate(value)) return unicodeError(context, loc);
        const text = value.replace(/[A-Z]/g, (char) => char.toLowerCase());
        lower(context, LAX);
        if (TRUE_STRINGS.has(text)) return true;
        if (FALSE_STRINGS.has(text)) return false;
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

  /** Python's `==` for the literal values: `1 == 1.0 == True`. */
  private find(value: unknown, context: Context, loc: Loc): Result<T> | undefined {
    if (typeof value === "string" || value === null || typeof value === "object" && !(value instanceof PyFloat)) {
      return this.values.find((item) => item === value);
    }
    const hasNumbers = this.values.some((item) => typeof item === "number");
    const number = typeof value === "boolean" ? { int: value ? 1n : 0n } : pyNumber(value);
    if (number === null) return undefined;
    // Pydantic reads integers for numeric literals as 64-bit integers.
    if (hasNumbers && "int" in number && typeof value !== "boolean" && BigInt.asIntN(64, number.int) !== number.int) {
      return fail(context, loc, "int_parsing_size", "Unable to parse input string as an integer, exceeded maximum size");
    }
    const numeric = "int" in number ? Number(number.int) : number.float;
    for (const item of this.values) {
      if (typeof item === "string") continue;
      if (Number(item) === numeric) {
        if (typeof item !== typeof value || value instanceof PyFloat) lower(context, LAX);
        return item;
      }
    }
    return undefined;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T> {
    const found = this.find(value, context, loc);
    if (found !== undefined) return found;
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
    if (this.kind === "tuple" && !context.json) lower(context, LAX);
    const label = this.kind === "list" ? "List" : "Tuple";
    const tooLong = (length: number): typeof INVALID => fail(context, loc, "too_long",
      `${label} should have at most ${this.max} item${plural(this.max!)} after validation, not ${length}`);
    if (this.kind === "list" && this.max !== null && value.length > this.max) return tooLong(value.length);
    const result: T[] = [];
    let valid = true;
    for (let index = 0; index < value.length; index++) {
      const item = this.item.run(value[index], [...loc, index], context);
      if (item === INVALID) {
        valid = false;
        continue;
      }
      result.push(item);
      // A tuple stops when it has more valid items than allowed.
      if (this.max !== null && result.length > this.max) {
        context.issues.splice(0, context.issues.length, ...context.issues.filter((issue) =>
          !(issue.loc.length > loc.length && loc.every((part, i) => issue.loc[i] === part))));
        return tooLong(value.length);
      }
    }
    if (this.min !== null && result.length < this.min && (valid || this.kind === "tuple")) {
      fail(context, loc, "too_short",
        `${label} should have at least ${this.min} item${plural(this.min)} after validation, not ${result.length}`);
      return INVALID;
    }
    return valid ? result : INVALID;
  }
}

class SetSchema<T> extends Schema<Set<T>> {
  readonly tag: string;

  constructor(private readonly item: Schema<T>) {
    super();
    this.tag = `set[${item.tag}]`;
    this.isSequence = true;
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<Set<T>> {
    if (!Array.isArray(value) && !(value instanceof Set)) return fail(context, loc, "set_type", "Input should be a valid set");
    if (Array.isArray(value)) lower(context, context.json ? EXACT : LAX);
    const result = new Set<T>();
    let valid = true;
    [...value].forEach((raw, index) => {
      const item = this.item.run(raw, [...loc, index], context);
      if (item === INVALID) valid = false;
      else result.add(item);
    });
    return valid ? result : INVALID;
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
    if (!context.json) lower(context, LAX);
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
  private min: number | null = null;
  private max: number | null = null;

  constructor(private readonly item: Schema<T>, private readonly key: Schema<string>) {
    super();
    this.tag = `dict[str,${item.tag}]`;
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

  protected check(value: unknown, loc: Loc, context: Context): Result<Record<string, T>> {
    if (!isDictLike(value)) return fail(context, loc, "dict_type", "Input should be a valid dictionary");
    const entries = new Map<string, T>();
    let valid = true;
    for (const [name, raw] of entriesOf(value)) {
      const where = [...loc, locKey(name)];
      const key = this.key.run(name, [...where, "[key]"], context);
      const item = this.item.run(raw, where, context);
      if (key === INVALID || item === INVALID) valid = false;
      else entries.set(key, item);
    }
    if (!valid) return INVALID;
    if (this.min !== null && entries.size < this.min) {
      return fail(context, loc, "too_short",
        `Dictionary should have at least ${this.min} item${plural(this.min)} after validation, not ${entries.size}`);
    }
    if (this.max !== null && entries.size > this.max) {
      return fail(context, loc, "too_long",
        `Dictionary should have at most ${this.max} item${plural(this.max)} after validation, not ${entries.size}`);
    }
    return plainObject(entries) as Record<string, T>;
  }
}

/** `uuid.UUID` from text. The result is `str(uuid)`. */
class UuidSchema extends Schema<string> {
  readonly tag = "uuid";

  protected check(value: unknown, loc: Loc, context: Context): Result<string> {
    if (typeof value !== "string") return fail(context, loc, "uuid_type", "UUID input should be a string, bytes or UUID object");
    if (hasLoneSurrogate(value)) return unicodeError(context, loc);
    // The forms of the Rust uuid crate: simple, hyphenated, and hyphenated in braces or after "urn:uuid:".
    const match = /^(urn:uuid:|\{)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\})?$/i.exec(value);
    const valid = /^[0-9a-f]{32}$/i.test(value) ||
      (match !== null && (match[1] === "{") === (match[3] === "}") && match[1] !== "URN:UUID:" &&
        (match[1] === undefined || match[1] === "{" || match[1] === "urn:uuid:"));
    const text = match?.[2] ?? value;
    if (!valid) {
      return fail(context, loc, "uuid_parsing", "Input should be a valid UUID, unable to parse string as a UUID");
    }
    lower(context, LAX);
    const hex = text.replaceAll("-", "").toLowerCase();
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
}

/** Smart union: one pass; an exact match wins at once, otherwise the best match (models: most fields set). */
class UnionSchema<T> extends Schema<T> {
  readonly tag: string;

  constructor(private readonly choices: readonly Schema<T>[]) {
    super();
    this.tag = `union[${choices.map((choice) => choice.tag).join(",")}]`;
    this.isSequence = choices.some((choice) => choice.isSequence);
  }

  protected check(value: unknown, loc: Loc, context: Context): Result<T> {
    const issues: ValidationIssue[] = [];
    let best: { value: T; exactness: number; fieldsSet: number | null } | null = null;
    for (const choice of this.choices) {
      const state: Context = { ...context, issues: [], exactness: EXACT, fieldsSetCount: null };
      const result = choice.run(value, [...loc, choice.tag], state);
      if (result === INVALID) {
        if (best === null) issues.push(...state.issues);
        continue;
      }
      if (state.exactness === EXACT && state.fieldsSetCount === null) {
        lower(context, EXACT);
        return result;
      }
      const isBetter = best === null || (best.fieldsSet !== null && state.fieldsSetCount !== null &&
        best.fieldsSet !== state.fieldsSetCount
        ? state.fieldsSetCount > best.fieldsSet
        : state.exactness > best.exactness);
      if (isBetter) best = { value: result, exactness: state.exactness, fieldsSet: state.fieldsSetCount };
    }
    if (best !== null) {
      lower(context, best.exactness);
      context.fieldsSetCount = best.fieldsSet;
      return best.value;
    }
    context.issues.push(...issues);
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
/** Object created by a model → the model's fields and class. */
const modelInfo = new WeakMap<object, { fields: Map<string, Schema<unknown>>; modelClass: ModelClass }>();

/** Whether a model created this object (Python: an instance of `BaseModel`). */
export function isModel(value: unknown): boolean {
  return value !== null && typeof value === "object" && modelInfo.has(value);
}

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
  const info = modelInfo.get(value);
  // These are bugs in our code, so they must not become a validation error.
  if (!included || !info) throw new Error("markFieldsSet: the object was not created by a model");
  const unknown = names.find((name) => !info.fields.has(name));
  if (unknown !== undefined) throw new Error(`markFieldsSet: the model has no field "${unknown}"`);
  for (const name of names) included.add(name);
}

/** `model.model_copy(update=…)`: a shallow copy without validation. The updated fields count as set. */
export function modelCopy<T extends object>(value: T, update: Partial<T> = {}): T {
  const included = fieldsSet.get(value);
  const info = modelInfo.get(value);
  if (!included || !info) throw new Error("modelCopy: the object was not created by a model");
  const copy = { ...value, ...update };
  fieldsSet.set(copy, new Set([...included, ...Object.keys(update)]));
  modelInfo.set(copy, info);
  return copy;
}

/** `model_dump(exclude_unset=True)`. */
export function excludeUnset<T>(value: T): Partial<T> {
  if (Array.isArray(value)) return value.map((item: unknown) => excludeUnset(item)) as unknown as Partial<T>;
  if (!isPlainObject(value)) return value;
  const included = fieldsSet.get(value);
  return plainObject(
    Object.entries(value)
      .filter(([name]) => included === undefined || included.has(name))
      .map(([name, item]) => [name, excludeUnset(item)]),
  ) as Partial<T>;
}

/** `model_dump(exclude_none=True)`. */
export function excludeNone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item: unknown) => excludeNone(item)) as T;
  if (!isPlainObject(value)) return value;
  return plainObject(
    Object.entries(value).filter(([, item]) => item !== null).map(([name, item]) => [name, excludeNone(item)]),
  ) as T;
}

function isSubclass(modelClass: ModelClass, of: ModelClass): boolean {
  for (let current: ModelClass | null = modelClass; current !== null; current = current.base) {
    if (current === of) return true;
  }
  return false;
}

export class ModelSchema<F extends Fields> extends Schema<ModelValue<F>> {
  /** The fields without the prototype chain, so that names such as "constructor" are not fields. */
  private readonly fieldMap: Map<string, Schema<unknown>>;
  private readonly modelClass: ModelClass;

  constructor(readonly tag: string, readonly fields: F, readonly options: ModelOptions = {}, base: ModelClass | null = null) {
    super();
    this.fieldMap = new Map(Object.entries(fields));
    this.modelClass = { name: tag, base };
  }

  /** `class Child(Parent)`: validators are not copied, so add them again. Inherited options can be changed. */
  extend<G extends Fields>(name: string, fields: G, options: ModelOptions = {}): ModelSchema<Omit<F, keyof G> & G> {
    return new ModelSchema(name, { ...this.fields, ...fields }, { ...this.options, ...options }, this.modelClass) as never;
  }

  /** `Model(**values)`: validate typed values and add defaults. */
  create(values: ModelInput<F>): ModelValue<F> {
    return this.parse(values);
  }

  /** Pydantic uses an object of this model (or a subclass) as it is, without checking its fields again. */
  protected reuses(value: unknown): boolean {
    if (value === null || typeof value !== "object") return false;
    const info = modelInfo.get(value);
    return info !== undefined && isSubclass(info.modelClass, this.modelClass);
  }

  protected check(value: unknown, loc: Loc, parent: Context): Result<ModelValue<F>> {
    // With `from_attributes=True`, the fields of an object of another model are read like a dict.
    const attributes = parent.fromAttributes && isModel(value);
    if (!isDictLike(value) && !attributes) {
      if (parent.fromAttributes) {
        return fail(parent, loc, "model_attributes_type",
          "Input should be a valid dictionary or object to extract fields from");
      }
      return fail(parent, loc, "model_type", `Input should be a valid dictionary or instance of ${this.tag}`);
    }
    const context: Context = {
      ...parent,
      stripStrings: this.options.stripStrings ?? false,
      allowNonFinite: this.options.allowNonFinite ?? true,
      exactness: EXACT,
    };
    const input = value instanceof Map || value instanceof JsonObject ? lastValues(entriesOf(value)) : null;
    const has = (name: string) => input !== null
      ? input.has(name) && input.get(name) !== undefined
      : Object.hasOwn(value as object, name) && (value as Record<string, unknown>)[name] !== undefined;
    const get = (name: string) => input !== null ? input.get(name) : (value as Record<string, unknown>)[name];

    const extra = attributes ? "ignore" : this.options.extra ?? "ignore";
    const names = input !== null ? [...input.keys()] : Object.keys(value as object);
    // Pydantic must convert every name to UTF-8 to look up the fields.
    if (extra !== "ignore" && names.some(hasLoneSurrogate)) {
      fail(parent, loc, "string_unicode", "Input should be a valid string, unable to parse raw data as a unicode string");
      return INVALID;
    }
    const result: Record<string, unknown> = {};
    const included = new Set<string>();
    let valid = true;
    for (const [name, schema] of this.fieldMap) {
      const given = schema.inputNames === null ? name : schema.inputNames.find(has) ?? name;
      if (has(given)) {
        const item = (schema.withFields(result) ?? schema).run(get(given), [...loc, given], context);
        if (item === INVALID) valid = false;
        else setOwn(result, name, item);
        included.add(name);
      } else if (schema.hasDefault) {
        const checked = schema.withFields(result);
        const item = checked === null ? schema.defaultValue() : checked.run(schema.defaultValue(), [...loc, name], context);
        if (item === INVALID) valid = false;
        else setOwn(result, name, item);
      } else {
        fail(context, [...loc, name], "missing", "Field required");
        valid = false;
      }
    }
    if (extra !== "ignore") {
      for (const name of names) {
        if (this.fieldMap.has(name)) continue;
        if (extra === "forbid") {
          fail(context, [...loc, name], "extra_forbidden", "Extra inputs are not permitted");
          valid = false;
        } else {
          const item = get(name);
          setOwn(result, name, context.json ? toPython(item) : item);
          included.add(name);
        }
      }
    }
    if (!valid) return INVALID;
    lower(parent, context.exactness);
    parent.fieldsSetCount = included.size;
    fieldsSet.set(result, included);
    modelInfo.set(result, { fields: this.fieldMap, modelClass: this.modelClass });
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

// JSON text, like Pydantic's parser (jiter) ---------------------------------------------------------------------------

class JsonError extends Error {}

const PLAIN_RUN = /[^"\\\u0000-\u001f]+/y;

/** Deeper arrays and objects are a "recursion limit exceeded" error. */
const JSON_MAX_DEPTH = 201;

function parseJsonText(text: string): unknown {
  if (hasLoneSurrogate(text)) throw new JsonError("input is not valid UTF-8");
  let position = 0;
  const error = (message: string): never => {
    throw new JsonError(message);
  };
  const skip = () => {
    while (position < text.length && " \t\n\r".includes(text[position])) position++;
  };
  const word = (name: string, value: unknown) => {
    if (!text.startsWith(name, position)) error("expected ident");
    position += name.length;
    return value;
  };
  const number = (): unknown => {
    const match = /^-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(position));
    if (match === null || /^-?0[0-9]/.test(text.slice(position))) error("invalid number");
    position += match![0].length;
    if (match![1] === undefined && match![2] === undefined) {
      const digits = match![0].replace("-", "");
      if (digits.length > MAX_INTEGER_DIGITS) error("number out of range");
      const integer = BigInt(match![0]);
      return Number.isSafeInteger(Number(integer)) ? Number(integer) + 0 : integer;
    }
    const float = Number(match![0]);
    return Number.isInteger(float) ? new PyFloat(float) : float;
  };
  const string = (): string => {
    position++;
    let result = "";
    for (;;) {
      if (position >= text.length) error("EOF while parsing a string");
      const char = text[position];
      if (char === '"') {
        position++;
        return result;
      }
      if (char.charCodeAt(0) < 0x20) error("control character (\\u0000-\\u001F) found while parsing a string");
      if (char !== "\\") {
        // Copy the run of plain characters at once; long texts would be slow one by one.
        PLAIN_RUN.lastIndex = position;
        PLAIN_RUN.test(text);
        result += text.slice(position, PLAIN_RUN.lastIndex);
        position = PLAIN_RUN.lastIndex;
        continue;
      }
      const escape = text[position + 1];
      if (escape === undefined) error("EOF while parsing a string");
      if (escape === "u") {
        const hex = text.slice(position + 2, position + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) error(hex.length < 4 ? "EOF while parsing a string" : "invalid escape");
        let code = parseInt(hex, 16);
        position += 6;
        if (code >= 0xdc00 && code <= 0xdfff) error("lone leading surrogate in hex escape");
        if (code >= 0xd800 && code <= 0xdbff) {
          const low = /^\\u([0-9a-fA-F]{4})/.exec(text.slice(position));
          if (low === null) error("unexpected end of hex escape");
          const lowCode = parseInt(low![1], 16);
          if (lowCode < 0xdc00 || lowCode > 0xdfff) error("lone leading surrogate in hex escape");
          code = 0x10000 + ((code - 0xd800) << 10) + (lowCode - 0xdc00);
          position += 6;
        }
        result += String.fromCodePoint(code);
        continue;
      }
      const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
      if (!(escape in simple)) error("invalid escape");
      result += simple[escape];
      position += 2;
    }
  };
  const value = (depth: number): unknown => {
    skip();
    if (position >= text.length) error("EOF while parsing a value");
    const char = text[position];
    if (char === "[" || char === "{") {
      if (depth >= JSON_MAX_DEPTH) error("recursion limit exceeded");
      position++;
      const close = char === "[" ? "]" : "}";
      const items: unknown[] = [];
      const pairs: [string, unknown][] = [];
      skip();
      if (text[position] === close) {
        position++;
        return char === "[" ? items : new JsonObject(pairs);
      }
      for (;;) {
        if (char === "[") {
          items.push(value(depth + 1));
        } else {
          skip();
          if (position >= text.length) error("EOF while parsing an object");
          if (text[position] !== '"') error("key must be a string");
          const key = string();
          skip();
          if (position >= text.length) error("EOF while parsing an object");
          if (text[position] !== ":") error("expected `:`");
          position++;
          pairs.push([key, value(depth + 1)]);
        }
        skip();
        if (position >= text.length) error(char === "[" ? "EOF while parsing a list" : "EOF while parsing an object");
        if (text[position] === close) {
          position++;
          return char === "[" ? items : new JsonObject(pairs);
        }
        if (text[position] !== ",") error(`expected \`,\` or \`${close}\``);
        position++;
        skip();
        if (text[position] === close) error("trailing comma");
      }
    }
    if (char === '"') return string();
    if (char === "t") return word("true", true);
    if (char === "f") return word("false", false);
    if (char === "n") return word("null", null);
    if (char === "N") return word("NaN", NaN);
    if (char === "I") return word("Infinity", Infinity);
    if (char === "-" && text[position + 1] === "I") {
      position++;
      return word("Infinity", -Infinity);
    }
    if (char === "-" || (char >= "0" && char <= "9")) return number();
    return error("expected value");
  };
  const result = value(0);
  skip();
  if (position < text.length) error("trailing characters");
  return result;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export const any = (): Schema<unknown> => new AnySchema();
export const str = (): StringSchema => new StringSchema();
export const int = (): IntSchema => new IntSchema();
export const float = (): FloatSchema => new FloatSchema();
export const bool = (): BoolSchema => new BoolSchema();
/** `uuid.UUID` (path and query parameters). The value is the text of the UUID. */
export const uuid = (): Schema<string> => new UuidSchema();
/** `UploadFile` form field. */
export const file = (): Schema<File> => new FileSchema();
/** `Literal["a", "b"]`. */
export const literal = <const T extends LiteralValue>(...values: T[]): Schema<T> =>
  new LiteralSchema(values, "literal_error");
/** A Python `Enum`, given by its values in order. */
export const enumOf = <const T extends string>(...values: T[]): Schema<T> => new LiteralSchema(values, "enum");
export const list = <T>(item: Schema<T>): ListSchema<T> => new ListSchema(item, "list");
/** `set[X]`. */
export const set = <T>(item: Schema<T>): Schema<Set<T>> => new SetSchema(item);
/** `tuple[X, ...]`. */
export const tupleOf = <T>(item: Schema<T>): ListSchema<T> => new ListSchema(item, "tuple");
/** `tuple[X, Y, Z]`. */
export const tuple = <T extends unknown[]>(...items: { [K in keyof T]: Schema<T[K]> }): Schema<T> =>
  new TupleSchema<T>(items);
/** `dict[str, X]`. A plain `dict` is `dict(any())`. */
export const dict = <T>(item: Schema<T>, key: Schema<string> = str()): DictSchema<T> => new DictSchema(item, key);
export const union = <T extends unknown[]>(...choices: { [K in keyof T]: Schema<T[K]> }): Schema<T[number]> =>
  new UnionSchema(choices as unknown as Schema<T[number]>[]);
export const model = <F extends Fields>(name: string, fields: F, options?: ModelOptions): ModelSchema<F> =>
  new ModelSchema(name, fields, options);
