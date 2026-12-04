// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Small pieces of Python that the ctx and cache code of the pipeline steps need: a ctx or a cache is a dict.
// (lib/py_builtins.ts has pyGet, pyGetItem and pyIterate, but no item assignment, no setdefault and no
// iteration over NumPy arrays.)

import { AttributeError, IndexError, NotImplementedError, PyTypeError } from "../../engine/errors";
import type { ImageArray } from "../../lib/types";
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

/** An image that is not uint8 (or a uint8 one): a NumPy array as { dtype, shape, data }. */
export interface NpyImage {
  dtype: string;
  shape: number[];
  data: ArrayLike<number | bigint> & ArrayBufferView;
}

/**
 * A preview-colour dict ({slot index: RGBA}) as a Map with number keys, the form that S09 and the 3MF writer take
 * (Python dicts with int keys). A ColorSystem preview is a plain object; a Map is returned as it is.
 */
export function previewColorMap(value: unknown): unknown {
  if (value instanceof Map || !isDict(value)) return value;
  return new Map(Object.entries(value).map(([key, color]) => [/^-?\d+$/.test(key) ? Number(key) : key, color]));
}

const DTYPE_OF_DATA: Record<string, string> = {
  Uint8Array: "uint8", Uint8ClampedArray: "uint8", Int8Array: "int8", Uint16Array: "uint16", Int16Array: "int16",
  Uint32Array: "uint32", Int32Array: "int32", BigInt64Array: "int64", BigUint64Array: "uint64",
  Float32Array: "float32", Float64Array: "float64",
};

/**
 * Upstream has one numpy array where the Web has two forms: steps keep images and masks as ImageArrays (P03, S02's
 * matched_rgb) or as { dtype, shape, data } (S02's mask_solid and material_matrix). Readers take either form
 * through toImage (image-style code) or toShaped (shape-style code), without a copy.
 * toShaped: a { dtype, shape, data } as it is; an ImageArray with shape (H, W) for one channel, else (H, W, C),
 * and the dtype of its data ("bool" with `mask`).
 */
export function toShaped<T = NpyImage>(value: any, { mask = false }: { mask?: boolean } = {}): T {
  if (typeof value?.dtype === "string") return value as T;
  const { data, height, width, channels = 1 } = value as ImageArray<any>;
  return {
    dtype: mask ? "bool" : DTYPE_OF_DATA[data.constructor.name] ?? "uint8",
    shape: channels === 1 ? [height, width] : [height, width, channels],
    data,
  } as T;
}

/** The image of an ImageArray or of a { dtype, shape, data }, without a conversion. */
export function toImage(value: any): ImageArray<any> {
  if (typeof value?.dtype === "string") {
    const [height, width, channels = 1, ...rest] = value.shape as number[];
    if (rest.length > 0 || height === undefined || width === undefined) {
      throw new NotImplementedError("an image must have 2 or 3 dimensions");
    }
    return { data: value.data, height, width, channels };
  }
  return value;
}

/** NumPy's cast of one value to uint8 (C), as it is on macOS arm64: see casts.test.ts. */
function castFloat(x: number): number {
  if (x !== x) return 0;
  const t = Math.trunc(x);
  return (t > 2147483647 ? 2147483647 : t < -2147483648 ? -2147483648 : t) & 255;
}

/**
 * `np.asarray(x, dtype=np.uint8)`: a uint8 image is returned as it is (the same data); another type gives
 * a new array. Integers keep their low 8 bits. A float is truncated to an int32 (NaN is 0, a value out of
 * range is the nearest limit) and then keeps its low 8 bits. Only the reference on macOS arm64 says that
 * this is what NumPy does for NaN, infinity and values out of range.
 */
export function asUint8Image(value: unknown): ImageArray {
  if (value === null || value === undefined) {
    throw new PyTypeError("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
  }
  const image = toImage(value);
  const { data } = image;
  if (data instanceof Uint8Array) return image as ImageArray;
  let out: Uint8Array;
  if (data instanceof Float32Array || data instanceof Float64Array) {
    out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = castFloat(data[i]!);
  } else if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
    out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = Number(BigInt.asUintN(8, data[i]!));
  } else {
    out = Uint8Array.from(data as ArrayLike<number>);
  }
  return { data: out, height: image.height, width: image.width, channels: image.channels };
}
