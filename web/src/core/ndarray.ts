// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

// NumPy arrays in sessions and preview caches. They are plain objects, so they can be sent to Workers.
// `dtype` is the NumPy dtype and can differ from what the JavaScript array type suggests (bool is Uint8Array).
// Session snapshots copy the outer object but not `data`: to test whether two arrays are the same (Python's
// `is`/`id()`), compare `data`.
import type { NpyArray, NpyDType, NpyDataTypes } from "../lib/npy";

export type NumericDType = Exclude<NpyDType, "float16" | "str" | "bytes">;
export type NdArray<K extends NumericDType = NumericDType> = {
  [D in K]: { dtype: D; shape: number[]; data: NpyDataTypes[D] };
}[K];

/** `isinstance(value, np.ndarray)` for the arrays described above. */
export function isNdArray(value: unknown): value is NdArray {
  if (value === null || typeof value !== "object") return false;
  const { dtype, shape, data } = value as Partial<NpyArray>;
  return typeof dtype === "string" && Array.isArray(shape) && ArrayBuffer.isView(data);
}

/** `array.copy()` for a C-contiguous array. */
export function copyArray<T extends NdArray>(array: T): T {
  return { ...array, shape: [...array.shape], data: array.data.slice() };
}
