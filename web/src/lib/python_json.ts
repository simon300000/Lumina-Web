// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

import { JSONDecodeError, PyTypeError, RecursionError, ValueError } from "../engine/errors.ts";

/**
 * Python-compatible `json.loads` / `json.dumps`.
 *
 * JavaScript has no int/float distinction, so a JSON round trip would turn `1.0`
 * into `1`. Values follow this convention:
 * - an integral JS number (or bigint) is a Python int;
 * - a non-integral number (including NaN and infinities) is a Python float;
 * - {@link PyFloat} is a Python float whose value is integral (`1.0`, `-0.0`, `1e20`).
 * Use {@link pyFloat} to build a float and {@link toNumber} to read any number.
 */
export class PyFloat {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }

  valueOf(): number {
    return this.value;
  }

  toString(): string {
    return floatRepr(this.value);
  }
}

export type JsonValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | PyFloat
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Python `float(value)` in the representation described above. */
export function pyFloat(value: number): number | PyFloat {
  return Number.isInteger(value) ? new PyFloat(value) : value;
}

export function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  throw new TypeError(`expected a number, got ${typeof value}`);
}

export function isPyNumber(value: unknown): value is number | bigint | PyFloat {
  return typeof value === "number" || typeof value === "bigint" || value instanceof PyFloat;
}

/** Python `repr(float)`. */
export function floatRepr(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (value === Infinity) return "inf";
  if (value === -Infinity) return "-inf";
  if (Object.is(value, -0)) return "-0.0";
  if (value === 0) return "0.0";
  // toExponential() without digits gives the shortest round-trip digits.
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(value.toExponential())!;
  const sign = match[1]!;
  const digits = match[2]! + (match[3] ?? "");
  const exponent = Number(match[4]);
  if (exponent < -4 || exponent >= 16) {
    const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const magnitude = String(Math.abs(exponent)).padStart(2, "0");
    return `${sign}${mantissa}e${exponent < 0 ? "-" : "+"}${magnitude}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  if (digits.length <= exponent + 1) return `${sign}${digits}${"0".repeat(exponent + 1 - digits.length)}.0`;
  return `${sign}${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
}

const WHITESPACE = /[ \t\n\r]*/y;
const NUMBER = /(-?(?:0|[1-9][0-9]*))(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;

function setOwn(target: Record<string, JsonValue>, key: string, value: JsonValue): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

export interface LoadsOptions {
  /**
   * Python `object_pairs_hook`. It is called when an object ends, so inner objects come first. The pairs keep
   * their order and include duplicate keys. Its errors are not changed.
   */
  objectPairsHook?: (pairs: [string, JsonValue][]) => JsonValue;
}

/**
 * Measured with CPython 3.12.16 on macOS arm64. This is not a fixed rule: it depends on the platform and build,
 * and on the C functions that call `json.loads`. See `tools/oracle/probe_json_depth.py`.
 */
const MAX_DEPTH = 9997;
/** A hook written in Python needs a little more of the same stack. */
const MAX_HOOK_DEPTH = 9995;
/** `sys.int_info.default_max_str_digits`. It only applies to integers. */
const MAX_INTEGER_DIGITS = 4300;

/** The error of Python for an integer in a text with too many digits. */
export function checkIntegerDigits(digits: number): void {
  if (digits > MAX_INTEGER_DIGITS) {
    throw new ValueError(
      `Exceeds the limit (${MAX_INTEGER_DIGITS} digits) for integer string conversion: value has ${digits} ` +
        "digits; use sys.set_int_max_str_digits() to increase the limit",
    );
  }
}

/** An array or object that has not ended yet. */
type Container =
  | { kind: "array"; items: JsonValue[] }
  | { kind: "object"; key: string; result: Record<string, JsonValue>; pairs: [string, JsonValue][] | null };

class Parser {
  private position = 0;
  private readonly text: string;
  private readonly hook: LoadsOptions["objectPairsHook"];

  constructor(text: string, options: LoadsOptions) {
    this.text = text;
    this.hook = options.objectPairsHook;
  }

  parseDocument(): JsonValue {
    if (this.text.charCodeAt(0) === 0xfeff) {
      throw this.error("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0);
    }
    this.skipWhitespace();
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.position !== this.text.length) throw this.error("Extra data", this.position);
    return value;
  }

  private error(message: string, position: number): JSONDecodeError {
    return new JSONDecodeError(message, this.text, [...this.text.slice(0, position)].length);
  }

  private skipWhitespace(): void {
    WHITESPACE.lastIndex = this.position;
    WHITESPACE.exec(this.text);
    this.position = WHITESPACE.lastIndex;
  }

  /** Not recursive, so that deep input cannot overflow the JavaScript stack. */
  private parseValue(): JsonValue {
    const open: Container[] = [];
    for (;;) {
      let value: JsonValue;
      const char = this.text[this.position];
      if (char === "[" || char === "{") {
        const container = this.open(char, open.length);
        if (!this.take(char === "[" ? "]" : "}")) {
          if (container.kind === "object") this.readKey(container);
          open.push(container);
          continue;
        }
        value = this.finish(container, open.length + 1);
      } else {
        value = this.parseScalar();
      }

      // Add the value, and end every container that ends here.
      for (;;) {
        const container = open.at(-1);
        if (container === undefined) return value;
        if (container.kind === "array") container.items.push(value);
        else if (container.pairs !== null) container.pairs.push([container.key, value]);
        else setOwn(container.result, container.key, value);
        this.skipWhitespace();
        if (!this.take(container.kind === "array" ? "]" : "}")) {
          if (!this.take(",")) throw this.error("Expecting ',' delimiter", this.position);
          this.skipWhitespace();
          if (container.kind === "object") this.readKey(container);
          break;
        }
        value = this.finish(container, open.length);
        open.pop();
      }
    }
  }

  private take(char: string): boolean {
    if (this.text[this.position] !== char) return false;
    this.position += 1;
    return true;
  }

  private open(char: "[" | "{", depth: number): Container {
    if (depth >= MAX_DEPTH) {
      throw new RecursionError(
        `maximum recursion depth exceeded while decoding a JSON ${char === "[" ? "array" : "object"} ` +
          "from a unicode string",
      );
    }
    this.position += 1;
    this.skipWhitespace();
    return char === "["
      ? { kind: "array", items: [] }
      : { kind: "object", key: "", result: {}, pairs: this.hook ? [] : null };
  }

  /** Read the name and the colon before an object's next value. */
  private readKey(container: Extract<Container, { kind: "object" }>): void {
    if (this.text[this.position] !== '"') {
      throw this.error("Expecting property name enclosed in double quotes", this.position);
    }
    container.key = this.parseString();
    this.skipWhitespace();
    if (!this.take(":")) throw this.error("Expecting ':' delimiter", this.position);
    this.skipWhitespace();
  }

  private finish(container: Container, depth: number): JsonValue {
    if (container.kind === "array") return container.items;
    if (container.pairs === null) return container.result;
    if (depth > MAX_HOOK_DEPTH) throw new RecursionError("maximum recursion depth exceeded");
    return this.hook!(container.pairs);
  }

  private parseScalar(): JsonValue {
    const start = this.position;
    const text = this.text;
    if (text[start] === '"') return this.parseString();
    if (text[start] === undefined) throw this.error("Expecting value", start);
    for (const [word, value] of [
      ["null", null], ["true", true], ["false", false],
      ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity],
    ] as const) {
      if (text.startsWith(word, start)) {
        this.position += word.length;
        return value;
      }
    }
    NUMBER.lastIndex = start;
    const match = NUMBER.exec(text);
    if (!match) throw this.error("Expecting value", start);
    this.position = NUMBER.lastIndex;
    if (match[2] !== undefined || match[3] !== undefined) return pyFloat(Number(match[0]));
    checkIntegerDigits(match[1]!.length - (match[1]!.startsWith("-") ? 1 : 0));
    const integer = Number(match[1]);
    if (!Number.isSafeInteger(integer)) return BigInt(match[1]!);
    return integer === 0 ? 0 : integer;
  }

  private parseString(): string {
    const text = this.text;
    const start = this.position;
    let index = start + 1;
    for (;;) {
      const code = text.charCodeAt(index);
      if (Number.isNaN(code)) throw this.error("Unterminated string starting at", start);
      if (code === 0x22) break;
      if (code < 0x20) throw this.error("Invalid control character at", index);
      if (code !== 0x5c) {
        index += 1;
        continue;
      }
      const escape = text[index + 1];
      if (escape === undefined) throw this.error("Unterminated string starting at", start);
      if (escape === "u") {
        if (!/^[0-9a-fA-F]{4}$/.test(text.slice(index + 2, index + 6))) {
          throw this.error("Invalid \\uXXXX escape", index + 1);
        }
        index += 6;
      } else {
        if (!'"\\/bfnrt'.includes(escape)) throw this.error("Invalid \\escape", index);
        index += 2;
      }
    }
    this.position = index + 1;
    return JSON.parse(text.slice(start, index + 1)) as string;
  }
}

export function pyJsonLoads(text: string, options: LoadsOptions = {}): JsonValue {
  return new Parser(text, options).parseDocument();
}

export interface DumpsOptions {
  /** Python `ensure_ascii`; defaults to true like Python. */
  ensureAscii?: boolean;
  /** Python `indent`, only as a number or null (the default). Numbers below 1 only add line breaks. */
  indent?: number | null;
  /** Python `separators`; defaults to `(", ", ": ")`, or `(",", ": ")` with an indent. */
  separators?: readonly [item: string, key: string];
  /** Python `sort_keys` (code-point order). */
  sortKeys?: boolean;
  /** Python `allow_nan`; defaults to true. */
  allowNan?: boolean;
}

function dumpString(value: string, ensureAscii: boolean): string {
  // JSON.stringify also escapes lone surrogates, which matches ensure_ascii=True only.
  let result = '"';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22) result += '\\"';
    else if (code === 0x5c) result += "\\\\";
    else if (code === 0x0a) result += "\\n";
    else if (code === 0x0d) result += "\\r";
    else if (code === 0x09) result += "\\t";
    else if (code === 0x0c) result += "\\f";
    else if (code === 0x08) result += "\\b";
    else if (code < 0x20 || (ensureAscii && code > 0x7e)) {
      result += `\\u${code.toString(16).padStart(4, "0")}`;
    } else result += value[index];
  }
  return `${result}"`;
}

/** Compare strings by Unicode code point, like Python's `str` ordering. */
export function compareCodePoints(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a !== b) {
      const aSurrogate = a >= 0xd800 && a <= 0xdfff;
      const bSurrogate = b >= 0xd800 && b <= 0xdfff;
      if (aSurrogate !== bSurrogate) return aSurrogate ? 1 : -1;
      return a - b;
    }
  }
  return left.length - right.length;
}

/** `undefined` object members are skipped; everything else follows `json.dumps`. */
export function pyJsonDumps(value: unknown, options: DumpsOptions = {}): string {
  const ensureAscii = options.ensureAscii ?? true;
  const indent = options.indent ?? null;
  const [itemSeparator, keySeparator] = options.separators ?? [indent === null ? ", " : ",", ": "];
  const allowNan = options.allowNan ?? true;

  /** Put the items of an array or object between its brackets. `level` is that of the items. */
  const join = (open: string, items: string[], close: string, level: number): string => {
    if (indent === null || items.length === 0) return open + items.join(itemSeparator) + close;
    const line = (depth: number) => `\n${" ".repeat(Math.max(indent, 0) * depth)}`;
    return open + line(level) + items.join(itemSeparator + line(level)) + line(level - 1) + close;
  };

  const dumpFloat = (number: number): string => {
    if (Number.isFinite(number)) return floatRepr(number);
    if (!allowNan) {
      throw new ValueError(`Out of range float values are not JSON compliant: ${floatRepr(number)}`);
    }
    return Number.isNaN(number) ? "NaN" : number > 0 ? "Infinity" : "-Infinity";
  };

  const dump = (item: unknown, level: number): string => {
    if (item === null) return "null";
    switch (typeof item) {
      case "boolean":
        return item ? "true" : "false";
      case "string":
        return dumpString(item, ensureAscii);
      case "bigint":
        return item.toString();
      case "number":
        if (!Number.isInteger(item)) return dumpFloat(item);
        return BigInt(item).toString();
      case "object":
        break;
      default:
        throw new PyTypeError(`Object of type ${typeof item} is not JSON serializable`);
    }
    if (item instanceof PyFloat) return dumpFloat(item.value);
    if (Array.isArray(item)) return join("[", item.map((entry) => dump(entry, level + 1)), "]", level + 1);
    let entries: [string, unknown][];
    if (item instanceof Map) entries = [...item.entries()].map(([key, entry]) => [String(key), entry]);
    else {
      const prototype: unknown = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new PyTypeError(`Object of type ${item!.constructor.name} is not JSON serializable`);
      }
      entries = Object.entries(item as object);
    }
    entries = entries.filter(([, entry]) => entry !== undefined);
    if (options.sortKeys) entries.sort(([left], [right]) => compareCodePoints(left, right));
    const items = entries.map(([key, entry]) => dumpString(key, ensureAscii) + keySeparator + dump(entry, level + 1));
    return join("{", items, "}", level + 1);
  };
  return dump(value, 0);
}
