// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Python arithmetic on the untyped values of a kit manifest (SingleStageSpec). int and float follow
// Python: int op int is int (true division gives float), anything with a float is float, bool is int.
// Other types (str, None, list, dict) throw TypeError when they are used in arithmetic. Upstream can get
// further with a str in a few places (str * int repeats the text) before it fails; such manifests fail
// here at the first operation. Ints are JS numbers, so ints beyond 2**53 lose precision.
import { OverflowError, PyTypeError, ValueError, ZeroDivisionError } from "../../engine/errors";
import { pyTypeName } from "../../lib/py_builtins";
import { PyFloat } from "../../lib/python_json";

export interface PyNumber {
  value: number;
  float: boolean;
}

/** A manifest value as a Python number, or TypeError. */
export function pyNumber(value: unknown): PyNumber {
  if (typeof value === "boolean") return { value: value ? 1 : 0, float: false };
  if (typeof value === "bigint") return { value: Number(value), float: false };
  if (value instanceof PyFloat) return { value: value.value, float: true };
  if (typeof value === "number") return { value, float: !Number.isInteger(value) };
  throw new PyTypeError(`unsupported operand type(s) for arithmetic: '${pyTypeName(value)}'`);
}

export const pyAdd = (a: PyNumber, b: PyNumber): PyNumber => ({ value: a.value + b.value, float: a.float || b.float });
export const pySub = (a: PyNumber, b: PyNumber): PyNumber => ({ value: a.value - b.value, float: a.float || b.float });
export const pyMul = (a: PyNumber, b: PyNumber): PyNumber => ({ value: a.value * b.value, float: a.float || b.float });

/** `a / b` */
export function pyDiv(a: PyNumber, b: PyNumber): PyNumber {
  if (b.value === 0) throw new ZeroDivisionError(a.float || b.float ? "float division by zero" : "division by zero");
  return { value: a.value / b.value, float: true };
}

/** `int(round(x))` */
export function pyRoundToInt(x: PyNumber): number {
  if (!x.float) return x.value;
  if (Number.isNaN(x.value)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(x.value)) throw new OverflowError("cannot convert float infinity to integer");
  const floor = Math.floor(x.value);
  const diff = x.value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** An argument of `range()` or a shape: an int (bool counts), otherwise TypeError. */
export function pyIndex(value: unknown): number {
  const n = pyNumber(value);
  if (n.float) throw new PyTypeError(`'float' object cannot be interpreted as an integer`);
  return n.value;
}
