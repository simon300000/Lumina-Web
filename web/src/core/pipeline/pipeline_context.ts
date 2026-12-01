// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Small pieces of Python that the ctx and cache code of the pipeline steps need: a ctx or a cache is a dict.
// (lib/py_builtins.ts has pyGet, pyGetItem and pyIterate, but no item assignment, no setdefault and no
// iteration over NumPy arrays.)

import { AttributeError, IndexError, PyTypeError } from "../../engine/errors";
import { pyIterate, pyTypeName } from "../../lib/py_builtins";
import { PyFloat } from "../../lib/python_json";

/** A dict: a plain object. Arrays, floats and images are not. */
export function isDict(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof PyFloat) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** `for item in value`; the elements of a typed array, like those of a NumPy array. */
export function iterate(value: any): any[] {
  return ArrayBuffer.isView(value) && !(value instanceof DataView) ? Array.from(value as unknown as ArrayLike<unknown>) : pyIterate(value);
}

/** `container[key] = value`. Python's error text for other containers. */
export function setItem(container: any, key: string, value: unknown): void {
  if (isDict(container)) {
    container[key] = value;
    return;
  }
  if (Array.isArray(container)) throw new PyTypeError("list indices must be integers or slices, not str");
  throw new PyTypeError(`'${pyTypeName(container)}' object does not support item assignment`);
}

/** `container.setdefault(key, fallback)`. */
export function setDefault(container: any, key: string, fallback: unknown): any {
  if (!isDict(container)) {
    throw new AttributeError(`'${pyTypeName(container)}' object has no attribute 'setdefault'`);
  }
  if (!Object.prototype.hasOwnProperty.call(container, key)) container[key] = fallback;
  return container[key];
}

/** `value.copy()` for an image, a material matrix, a list or a dict. */
export function copyValue(value: any): any {
  if (value === null || value === undefined || typeof value !== "object" || value instanceof PyFloat) {
    throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'copy'`);
  }
  if (Array.isArray(value)) return value.slice();
  if (ArrayBuffer.isView(value)) return (value as any).slice();
  if (ArrayBuffer.isView(value.data)) {
    const copy = { ...value, data: value.data.slice() };
    if (Array.isArray(value.shape)) copy.shape = [...value.shape];
    return copy;
  }
  return { ...value };
}

/** NumPy's error for a boolean index whose size differs from the array's along one axis. */
export function indexMismatch(axis: number, size: number, maskSize: number): IndexError {
  return new IndexError(
    `boolean index did not match indexed array along axis ${axis}; size of axis is ${size} ` +
      `but size of corresponding boolean axis is ${maskSize}`,
  );
}
