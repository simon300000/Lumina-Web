// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

export type TypedArray =
  | Uint8Array
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | BigInt64Array
  | BigUint64Array
  | Float32Array
  | Float64Array;

export type NumberArray = Exclude<TypedArray, BigInt64Array | BigUint64Array>;

/** A C-contiguous (height, width, channels) array; channels is 1 for a 2-D array. */
export interface ImageArray<T extends NumberArray = Uint8Array> {
  data: T;
  height: number;
  width: number;
  channels: number;
}

/** Mirrors a Python exception whose type and message are part of the behavior. */
export class PyError extends Error {
  constructor(
    readonly pyType: string,
    message: string,
  ) {
    super(message);
    this.name = pyType;
  }
}
