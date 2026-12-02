// SPDX-License-Identifier: AGPL-3.0-only
// Reads tests/fixtures/rasterpipe/utils/cases.json (tools/oracle/gen_rasterpipe_utils.py) for
// pipeline_utils.test.ts and p04_p05.test.ts. It must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import * as errors from "../../src/engine/errors.ts";
import { PyFloat, pyJsonLoads } from "../../src/lib/python_json.ts";

export interface Case {
  fn: string;
  name: string;
  args: unknown[];
  result?: unknown;
  error?: { type: string; message: string };
  returns_arg0?: boolean;
  is_argument?: boolean;
  alias?: string[][];
  identity?: string[][];
  args_after?: unknown;
  warnings?: string[];
}

function load(file: string): { seconds: string; cases: Case[] } {
  const url = new URL(`../../../tests/fixtures/rasterpipe/utils/${file}`, import.meta.url);
  return pyJsonLoads(readFileSync(url, "utf8")) as unknown as { seconds: string; cases: Case[] };
}
const reference = load("cases.json");
export const SECONDS = reference.seconds;
export const cases = reference.cases;
/**
 * Cases that cannot be compared since floats are plain numbers: the input is the float 3.0 and Python raises
 * TypeError only because it is a float (a slice end, an array size). A plain number 3 is an int, as far as
 * TypeScript can see. A float that is not integral still raises, and those cases are compared. This is a
 * consequence of the approved rule change, listed here and in the report, not a way to make a test pass.
 */
export const FLOAT_ONLY = new Set(["cube top float", "target height is a float"]);

/** Added later: images that are not uint8. cases.json was not changed. */
export const castCases = load("casts.json").cases;

/** A NumPy array in the reference: the dtype is kept, because TypeScript images cannot say "bool". */
export class Nd {
  constructor(
    readonly dtype: string,
    readonly shape: number[],
    readonly data: ArrayLike<number | bigint>,
  ) {}
}

const TYPES: Record<string, any> = {
  bool: Uint8Array, uint8: Uint8Array, int8: Int8Array, uint16: Uint16Array, int16: Int16Array,
  uint32: Uint32Array, int32: Int32Array, uint64: BigUint64Array, int64: BigInt64Array,
  float32: Float32Array, float64: Float64Array,
};
const SPECIAL: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity };
const MATERIAL_KEYS = new Set(["material_matrix", "original_material_matrix"]);

const isTagged = (value: any, tag: string): boolean =>
  value !== null && typeof value === "object" && !(value instanceof PyFloat) && !Array.isArray(value) &&
  Object.keys(value).length === 1 && tag in value;

/** The reference as upstream saw it: dicts are Maps (in order) and arrays are Nd. */
export function expected(value: any): any {
  // Floats are plain numbers (rule changed after review, approved by main): see the header of the tests.
  if (value instanceof PyFloat) return value.value;
  if (isTagged(value, "$float")) return SPECIAL[value.$float];
  if (isTagged(value, "$array")) {
    const { dtype, shape, data } = value.$array;
    // Float arrays in casts.json can hold NaN and infinities as {"$float"}.
    const one = (x: any) => (isTagged(x, "$float") ? SPECIAL[x.$float] : x);
    const items = dtype === "int64" || dtype === "uint64" ? data.map((x: any) => BigInt(x)) : data.map((x: any) => Number(one(x)));
    return new Nd(dtype, shape, TYPES[dtype].from(items));
  }
  if (isTagged(value, "$dict")) return new Map(value.$dict.map(([k, v]: [string, any]) => [k, expected(v)]));
  if (Array.isArray(value)) return value.map(expected);
  return value;
}

/** The same value as an argument: dicts are plain objects and arrays are what the module takes. */
export function input(value: any, key = ""): any {
  if (value instanceof PyFloat) return value.value;
  if (isTagged(value, "$float")) return SPECIAL[value.$float];
  if (isTagged(value, "$array")) {
    const nd = expected(value) as Nd;
    if (nd.shape.length === 1) return nd.data;
    // Material matrices, and images that are not uint8, are { dtype, shape, data }: the dtype is the field.
    if (MATERIAL_KEYS.has(key) || (nd.dtype !== "uint8" && nd.dtype !== "bool")) {
      return { dtype: nd.dtype, shape: [...nd.shape], data: nd.data };
    }
    const [height, width, channels = 1] = nd.shape;
    return { data: nd.data, height, width, channels };
  }
  if (isTagged(value, "$dict")) {
    const out: Record<string, any> = {};
    for (const [k, v] of value.$dict) Object.defineProperty(out, k, { value: input(v, k), enumerable: true, writable: true, configurable: true });
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => input(v, key));
  return value;
}

const isArrayLike = (v: any): boolean =>
  ArrayBuffer.isView(v) || (v !== null && typeof v === "object" && ArrayBuffer.isView(v.data));
const isPlainObject = (v: any): boolean =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof PyFloat) && !(v instanceof Map) &&
  !isArrayLike(v);

/** Compares one array with the reference: the shape, the type of the data and every value. */
function expectArray(actual: any, nd: Nd, path: string): void {
  const data = ArrayBuffer.isView(actual) ? actual : actual?.data;
  expect(ArrayBuffer.isView(data), `${path}: not an array`).toBe(true);
  const type = TYPES[nd.dtype];
  expect(data.constructor, `${path}: type of the data`).toBe(type);
  if (typeof actual?.dtype === "string") {
    expect(actual.dtype, `${path}: dtype`).toBe(nd.dtype);
    expect(actual.shape, `${path}: shape`).toEqual(nd.shape);
  } else if (!ArrayBuffer.isView(actual)) {
    const [height, width, channels = 1] = nd.shape;
    expect([actual.height, actual.width, actual.channels], `${path}: shape`).toEqual([height, width, channels]);
  } else {
    expect([(actual as any).length], `${path}: shape`).toEqual(nd.shape);
  }
  if (nd.dtype === "bool") expect(Array.from(data as ArrayLike<number>).every((x) => x === 0 || x === 1), path).toBe(true);
  expect(Array.from(data as ArrayLike<number>), `${path}: values`).toEqual(Array.from(nd.data as ArrayLike<number>));
}

/**
 * Whether `actual` is the reference. Floats of the reference are plain numbers (a PyFloat in a result would
 * not survive structuredClone), so 1 and 1.0 are not told apart; that is done by whoever writes JSON text.
 * Dicts are compared in order.
 */
export function expectSame(actual: any, wanted: any, path = "result"): void {
  if (wanted instanceof Nd) return expectArray(actual, wanted, path);
  if (wanted instanceof Map) {
    expect(actual instanceof Map || isPlainObject(actual), `${path}: not a dict`).toBe(true);
    const entries: [string, any][] = actual instanceof Map ? [...actual.entries()] : Object.entries(actual);
    expect(entries.map(([k]) => k), `${path}: keys`).toEqual([...wanted.keys()]);
    for (const [key, value] of entries) expectSame(value, wanted.get(key), `${path}.${key}`);
    return;
  }
  if (Array.isArray(wanted)) {
    expect(Array.isArray(actual), `${path}: not a list`).toBe(true);
    expect(actual.length, `${path}: length`).toBe(wanted.length);
    wanted.forEach((item, i) => expectSame(actual[i], item, `${path}[${i}]`));
    return;
  }
  expect(actual, path).toBe(wanted);
}

/** Python's error class names are the same in errors.ts, except TypeError. */
export function errorClass(type: string): any {
  return (errors as any)[type === "TypeError" ? "PyTypeError" : type];
}

export function expectError(thrown: any, error: { type: string; message: string }): void {
  const type = errorClass(error.type);
  expect(thrown, "an error is expected").toBeDefined();
  expect(thrown).toBeInstanceOf(type);
  expect(thrown.constructor).toBe(type);
  expect(thrown.message).toBe(error.message);
}

// ------------------------------------------------------------------------------------ identity

/** The object that Python would call the same: the array behind an image, a dict or a list. */
function token(value: any): object | undefined {
  if (ArrayBuffer.isView(value)) return value;
  if (value !== null && typeof value === "object" && ArrayBuffer.isView(value.data)) return value.data;
  if (Array.isArray(value) || isPlainObject(value)) return value;
  return undefined;
}

/** Names of the arrays, dicts and lists in a dict, and one level into the dicts. */
export function pool(prefix: string, values: any): Map<string, object> {
  const named = new Map<string, object>();
  if (!isPlainObject(values)) return named;
  for (const [key, value] of Object.entries<any>(values)) {
    const outer = token(value);
    if (outer) named.set(`${prefix}.${key}`, outer);
    if (isPlainObject(value)) {
      for (const [inner, item] of Object.entries<any>(value)) {
        const t = token(item);
        if (t) named.set(`${prefix}.${key}.${inner}`, t);
      }
    }
  }
  return named;
}

/** Groups of two or more names for one object, sorted like the reference. */
export function groups(named: Map<string, object>): string[][] {
  const byObject = new Map<object, string[]>();
  for (const [name, object] of named) byObject.set(object, [...(byObject.get(object) ?? []), name]);
  return [...byObject.values()].filter((names) => names.length > 1).map((names) => names.sort()).sort((a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length - b.length;
  });
}

/** Makes the values of an input the same objects where upstream's input was one object. */
export function applyAlias(arg: any, alias: string[][] | undefined): void {
  const at = (name: string): [any, string] => {
    const path = name.split(".").slice(1);
    let holder = arg;
    for (const part of path.slice(0, -1)) holder = holder[part];
    return [holder, path.at(-1)!];
  };
  for (const names of alias ?? []) {
    const [holder, key] = at(names[0]);
    for (const other of names.slice(1)) {
      const [target, targetKey] = at(other);
      target[targetKey] = holder[key];
    }
  }
}
