// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Small pieces of Python built-in behavior that ported code depends on:
 * `str.strip`, `str.casefold`, `repr`/`str`, `int()`, `float()`, `bool()`,
 * `format(x, ".Nf")` and `Decimal` text normalization.
 * Values follow the convention of `python_json.ts` (integral number = int,
 * {@link PyFloat} = integral float).
 *
 * `test/lib/py_builtins.test.ts` compares the white space, case, decimal digit, `formatGeneral`, `pyRound`
 * and `isClose` functions with CPython 3.12.16. The others were only compared for the inputs of tests that use
 * them. `pyRound` was not compared for negative digits.
 */

import { AttributeError, InvalidOperation, KeyError, OverflowError, PyTypeError, ValueError } from "../engine/errors.ts";
import { PyFloat, checkIntegerDigits, floatRepr, isPyNumber } from "./python_json.ts";
import unicode from "./unicode15.json" with { type: "json" };

// Characters for which Python's str.isspace() is true.
const PY_SPACE = "\t\n\u000b\u000c\r\u001c\u001d\u001e\u001f \u0085                 　";

// int() and float() keep the separators U+001C to U+001F, so they are errors there.
const NUMBER_SPACE = PY_SPACE.replace(/[\u001c-\u001f]/g, "");

export function isPySpace(char: string): boolean {
  return char.length === 1 && PY_SPACE.includes(char);
}

/** `str.strip()` with no argument, or with a character set. */
export function pyStrip(value: string, chars?: string): string {
  const stripped = chars === undefined ? PY_SPACE : chars;
  const set = new Set(Array.from(stripped));
  const points = Array.from(value);
  let start = 0;
  let end = points.length;
  while (start < end && set.has(points[start]!)) start += 1;
  while (end > start && set.has(points[end - 1]!)) end -= 1;
  return points.slice(start, end).join("");
}

/** `str.split()` without arguments: the parts between runs of white space, never empty. */
export function pySplit(value: string): string[] {
  const parts: string[] = [];
  let start = -1;
  for (let index = 0; index < value.length; index += 1) {
    if (!PY_SPACE.includes(value[index]!)) {
      if (start < 0) start = index;
    } else if (start >= 0) {
      parts.push(value.slice(start, index));
      start = -1;
    }
  }
  if (start >= 0) parts.push(value.slice(start));
  return parts;
}

// The case tables and digits of Unicode 15.0, which Python 3.12 uses, written by tools/oracle/gen_lib_text.py.
// Browsers have other Unicode versions. Comparisons such as file names must not depend on them.
const CASEFOLD = new Map(Object.entries(unicode.casefold));
const LOWER = new Map(Object.entries(unicode.lower));

/** Whether a capital sigma is at the end of a word. Only these classes depend on the JavaScript engine. */
function isFinalSigma(points: string[], index: number): boolean {
  const isCasedNext = (step: 1 | -1) => {
    let next = index + step;
    while (next >= 0 && next < points.length && /^\p{Case_Ignorable}$/u.test(points[next]!)) next += step;
    return next >= 0 && next < points.length && /^\p{Cased}$/u.test(points[next]!);
  };
  return isCasedNext(-1) && !isCasedNext(1);
}

/** `str.lower()`. */
export function pyLower(value: string): string {
  const points = Array.from(value);
  return points.map((char, index) =>
    char === "Σ" ? (isFinalSigma(points, index) ? "ς" : "σ") : (LOWER.get(char) ?? char)).join("");
}

/** `str.casefold()`: full case folding without normalization. The same for every browser. */
export function pyCasefold(value: string): string {
  return Array.from(value, (char) => CASEFOLD.get(char) ?? char).join("");
}

/** Python truthiness. */
export function pyBool(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  switch (typeof value) {
    case "boolean":
      return value;
    case "number":
      return value !== 0;
    case "bigint":
      return value !== 0n;
    case "string":
      return value.length > 0;
    default:
      break;
  }
  if (value instanceof PyFloat) return value.value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return true;
}

const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function reprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let result = quote;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === quote || char === "\\") result += `\\${char}`;
    else if (char === "\n") result += "\\n";
    else if (char === "\r") result += "\\r";
    else if (char === "\t") result += "\\t";
    else if (code < 0x20 || code === 0x7f) result += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code < 0x7f) result += char;
    else if (NON_PRINTABLE.test(char)) {
      if (code < 0x100) result += `\\x${code.toString(16).padStart(2, "0")}`;
      else if (code < 0x10000) result += `\\u${code.toString(16).padStart(4, "0")}`;
      else result += `\\U${code.toString(16).padStart(8, "0")}`;
    } else result += char;
  }
  return result + quote;
}

/** Python `repr()` for JSON-like values. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  switch (typeof value) {
    case "boolean":
      return value ? "True" : "False";
    case "number":
      return Number.isInteger(value) ? BigInt(value).toString() : floatRepr(value);
    case "bigint":
      return value.toString();
    case "string":
      return reprString(value);
    default:
      break;
  }
  if (value instanceof PyFloat) return floatRepr(value.value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (value instanceof Map) {
    return `{${[...value.entries()].map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(", ")}}`;
  }
  if (typeof value === "object") {
    return `{${Object.entries(value as object).map(([key, item]) => `${reprString(key)}: ${pyRepr(item)}`).join(", ")}}`;
  }
  return String(value);
}

/** Python `str()` for JSON-like values. */
export function pyStr(value: unknown): string {
  return typeof value === "string" ? value : pyRepr(value);
}

export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "str";
  if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value))) return "int";
  if (typeof value === "number" || value instanceof PyFloat) return "float";
  if (Array.isArray(value)) return "list";
  return "dict";
}

let decimalDigitValues: Map<number, number> | null = null;

/**
 * Python converts Unicode decimal digits (category Nd in Unicode 15.0) to ASCII before parsing numbers.
 * They are in blocks of ten consecutive code points. The table has the zero of each block.
 */
function asciiDigits(text: string): string {
  if (!/[^\u0000-\u007f]/.test(text)) return text;
  if (decimalDigitValues === null) {
    decimalDigitValues = new Map();
    for (const zero of unicode.digitZeros) {
      for (let digit = 0; digit < 10; digit += 1) decimalDigitValues.set(zero + digit, digit);
    }
  }
  const values = decimalDigitValues;
  return Array.from(text, (char) => {
    const value = values.get(char.codePointAt(0)!);
    return value === undefined ? char : String(value);
  }).join("");
}

const DIGITS = "0-9";
const INT_BODY = new RegExp(`^[${DIGITS}](?:_?[${DIGITS}])*$`);

function pyIntFromString(text: string, base: number, original: string): bigint {
  let body = asciiDigits(pyStrip(text, NUMBER_SPACE));
  let negative = false;
  if (body.startsWith("+") || body.startsWith("-")) {
    negative = body[0] === "-";
    body = body.slice(1);
  }
  const prefix = body.slice(0, 2).toLowerCase();
  if ((base === 16 && prefix === "0x") || (base === 8 && prefix === "0o") || (base === 2 && prefix === "0b")) {
    body = body.slice(2);
    if (body.startsWith("_")) body = body.slice(1);
  }
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz".slice(0, base);
  const valid = body.length > 0 && !body.startsWith("_") && !body.endsWith("_") && !body.includes("__") &&
    Array.from(body.replace(/_/g, "").toLowerCase()).every((char) => alphabet.includes(char));
  if (!valid) throw new ValueError(`invalid literal for int() with base ${base}: ${[...reprString(original)].slice(0, 200).join("")}`);
  const digits = body.replace(/_/g, "").toLowerCase();
  // The limit does not apply to powers of two.
  if ((base & (base - 1)) !== 0) checkIntegerDigits(digits.length);
  let result = 0n;
  for (const char of digits) result = result * BigInt(base) + BigInt(alphabet.indexOf(char));
  return negative ? -result : result;
}

/** Python `int(value)` / `int(string, base)`; returns a bigint. */
export function pyInt(value: unknown, base?: number): bigint {
  if (base !== undefined) {
    if (typeof value !== "string") throw new PyTypeError("int() can't convert non-string with explicit base");
    return pyIntFromString(value, base, value);
  }
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "string") return pyIntFromString(value, 10, value);
  if (typeof value === "number" || value instanceof PyFloat) {
    const number = value instanceof PyFloat ? value.value : value;
    if (Number.isNaN(number)) throw new ValueError("cannot convert float NaN to integer");
    if (!Number.isFinite(number)) throw new OverflowError("cannot convert float infinity to integer");
    return BigInt(Math.trunc(number));
  }
  throw new PyTypeError(
    `int() argument must be a string, a bytes-like object or a real number, not '${pyTypeName(value)}'`,
  );
}

/** `int(value)` as a JS number (the caller guarantees the value is a safe integer). */
export function pyIntNumber(value: unknown): number {
  return Number(pyInt(value));
}

const FLOAT_TEXT = /^[+-]?(?:(?:[0-9](?:_?[0-9])*)(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/;
const FLOAT_SPECIAL = /^([+-]?)(inf|infinity|nan)$/i;

/** Python `float(string)`. */
export function pyFloatFromString(text: string): number {
  const body = asciiDigits(pyStrip(text, NUMBER_SPACE));
  const special = FLOAT_SPECIAL.exec(body);
  if (special) {
    if (special[2]!.toLowerCase() === "nan") return NaN;
    return special[1] === "-" ? -Infinity : Infinity;
  }
  if (!FLOAT_TEXT.test(body)) throw new ValueError(`could not convert string to float: ${reprString(text)}`);
  return Number(body.replace(/_/g, ""));
}

/** Python `float(value)` as a JS number. */
export function pyFloatValue(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "string") return pyFloatFromString(value);
  throw new PyTypeError(`float() argument must be a string or a real number, not '${pyTypeName(value)}'`);
}

/** `format(x, f".{digits}f")` for a float, rounding half to even on the exact binary value. */
export function formatFixed(value: number, digits: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value < 0 ? "-inf" : "inf";
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = (bits >> 63n) === 1n;
  const exponentBits = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  const mantissa = exponentBits === 0 ? fraction : fraction | (1n << 52n);
  const exponent = (exponentBits === 0 ? 1 : exponentBits) - 1075;
  const scaled = mantissa * 10n ** BigInt(digits);
  let quotient: bigint;
  if (exponent >= 0) quotient = scaled << BigInt(exponent);
  else {
    const denominator = 1n << BigInt(-exponent);
    quotient = scaled / denominator;
    const remainder = scaled % denominator;
    const twice = remainder * 2n;
    if (twice > denominator || (twice === denominator && (quotient & 1n) === 1n)) quotient += 1n;
  }
  let text = quotient.toString().padStart(digits + 1, "0");
  if (digits > 0) text = `${text.slice(0, text.length - digits)}.${text.slice(text.length - digits)}`;
  return negative ? `-${text}` : text;
}

const DECIMAL_FINITE = /^([+-]?)(?:([0-9]+)(?:\.([0-9]*))?|\.([0-9]+))(?:[eE]([+-]?[0-9]+))?$/;
const DECIMAL_SPECIAL = /^([+-]?)(inf|infinity|nan|snan)([0-9]*)$/i;

/**
 * `format(Decimal(text).normalize(), "f")` with the default decimal context
 * (28 digits, round half even). Returns null when `Decimal(text)` raises.
 */
export function decimalNormalizedFixed(text: string): string | null {
  // mpdecimal removes underscores anywhere in the text.
  const body = asciiDigits(pyStrip(text)).replaceAll("_", "");
  const special = DECIMAL_SPECIAL.exec(body);
  if (special) {
    const kind = special[2]!.toLowerCase();
    const sign = special[1] === "-" ? "-" : "";
    if (kind === "snan") throw new InvalidOperation("[<class 'decimal.InvalidOperation'>]");
    if (kind === "nan") return `${sign}NaN`;
    if (special[3] !== "") return null;
    return `${sign}Infinity`;
  }
  const match = DECIMAL_FINITE.exec(body);
  if (!match) return null;
  const sign = match[1] === "-" ? "-" : "";
  const integer = (match[2] ?? "").replace(/_/g, "");
  const fractionPart = (match[3] ?? match[4] ?? "").replace(/_/g, "");
  let digits = (integer + fractionPart).replace(/^0+/, "");
  let exponent = Number((match[5] ?? "0").replace(/_/g, "")) - fractionPart.length;
  if (digits === "") return `${sign}0`;
  if (digits.length > 28) {
    const cut = digits.length - 28;
    const kept = BigInt(digits.slice(0, 28));
    const rest = digits.slice(28);
    const half = `5${"0".repeat(rest.length - 1)}`;
    let rounded = kept;
    if (rest > half || (rest === half && (kept & 1n) === 1n)) rounded += 1n;
    digits = rounded.toString();
    exponent += cut;
  }
  const trimmed = digits.replace(/0+$/, "");
  exponent += digits.length - trimmed.length;
  digits = trimmed;
  if (exponent >= 0) return `${sign}${digits}${"0".repeat(exponent)}`;
  const fractionLength = -exponent;
  if (digits.length > fractionLength) {
    return `${sign}${digits.slice(0, digits.length - fractionLength)}.${digits.slice(digits.length - fractionLength)}`;
  }
  return `${sign}0.${"0".repeat(fractionLength - digits.length)}${digits}`;
}

export { isPyNumber };

/** `copy.deepcopy` for JSON-like values (PyFloat is immutable and shared). */
export function deepcopyJson<T>(value: T): T {
  if (value === null || typeof value !== "object" || value instanceof PyFloat) return value;
  if (Array.isArray(value)) return value.map((item) => deepcopyJson(item)) as unknown as T;
  if (value instanceof Map) {
    return new Map([...value.entries()].map(([key, item]) => [key, deepcopyJson(item)])) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as object)) {
    Object.defineProperty(copy, key, { value: deepcopyJson(item), writable: true, enumerable: true, configurable: true });
  }
  return copy as T;
}

/** Iterate like a Python `for` loop over a list, str or dict (keys); TypeError otherwise. */
export function pyIterate(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return Array.from(value);
  if (value instanceof PyFloat) throw new PyTypeError("'float' object is not iterable");
  if (value !== null && typeof value === "object") return value instanceof Map ? [...value.keys()] : Object.keys(value);
  throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** `value[key]` with a string key: KeyError when missing, Python's TypeError for non-mappings. */
export function pyGetItem(mapping: any, key: string): any {
  if (mapping !== null && typeof mapping === "object" && !Array.isArray(mapping) && !(mapping instanceof PyFloat)) {
    if (!Object.prototype.hasOwnProperty.call(mapping, key)) throw new KeyError(key);
    return mapping[key];
  }
  if (Array.isArray(mapping)) throw new PyTypeError("list indices must be integers or slices, not str");
  if (typeof mapping === "string") throw new PyTypeError("string indices must be integers, not 'str'");
  throw new PyTypeError(`'${pyTypeName(mapping)}' object is not subscriptable`);
}

/** `mapping.get(key, fallback)`; AttributeError for non-mappings. */
export function pyGet(mapping: any, key: string, fallback: any = null): any {
  if (mapping === null || typeof mapping !== "object" || Array.isArray(mapping) || mapping instanceof PyFloat) {
    throw new AttributeError(`'${pyTypeName(mapping)}' object has no attribute 'get'`);
  }
  return Object.prototype.hasOwnProperty.call(mapping, key) ? mapping[key] : fallback;
}

/** Python `round(x)` (half to even) for a float, as an integer-valued number. */
export function pyRoundInt(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Python `format(value, f".{precision}g")` for a finite number, rounding half to even. */
export function formatGeneral(value: number, precision = 6): string {
  if (!Number.isFinite(value)) return floatRepr(value);
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  const digits = Math.max(1, precision);
  const sign = value < 0 ? "-" : "";
  // toExponential rounds exact ties up; with all digits available, check for a tie.
  const exact = Math.abs(value).toExponential(digits - 1);
  let [mantissa, exponentText] = exact.split("e") as [string, string];
  const full = Math.abs(value).toExponential(Math.min(100, digits + 60)).split("e") as [string, string];
  const fullDigits = full[0].replace(".", "");
  if (/^50*$/.test(fullDigits.slice(digits)) && (fullDigits.charCodeAt(digits - 1) - 48) % 2 === 0) {
    const kept = fullDigits.slice(0, digits);
    mantissa = kept.length > 1 ? `${kept[0]}.${kept.slice(1)}` : kept;
    exponentText = full[1];
  }
  const exponent = Number(exponentText);
  const all = mantissa.replace(".", "");
  const trimmed = all.replace(/0+$/, "") || "0";
  if (exponent < -4 || exponent >= digits) {
    const body = trimmed.length > 1 ? `${trimmed[0]}.${trimmed.slice(1)}` : trimmed;
    return `${sign}${body}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${trimmed}`;
  const integer = all.slice(0, exponent + 1);
  const fraction = all.slice(exponent + 1).replace(/0+$/, "");
  return sign + integer + (fraction ? `.${fraction}` : "");
}

/** Python `round(value, digits)`, rounding half to even on the exact binary value. */
export function pyRound(value: number, digits: number): number {
  return Number.isFinite(value) ? Number(formatFixed(value, digits)) : value;
}

/** `math.isclose(a, b, abs_tol=...)` with the default relative tolerance of 1e-9. */
export function isClose(a: number, b: number, absoluteTolerance = 0): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const difference = Math.abs(b - a);
  return difference <= Math.abs(1e-9 * b) || difference <= Math.abs(1e-9 * a) || difference <= absoluteTolerance;
}
