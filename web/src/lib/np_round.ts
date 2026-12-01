// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// NumPy rounding, conversion to uint8, and bit packing. Results match NumPy 2.5.5.

type FloatArray = Float32Array | Float64Array;

const TWO_52 = 2 ** 52;

/** numpy.rint() of one value: half to even, and the sign of zero is kept. */
export function rint(x: number): number {
  if (x >= 0) return x < TWO_52 ? x + TWO_52 - TWO_52 : x;
  return x > -TWO_52 ? -(-x + TWO_52 - TWO_52) : x;
}

/** numpy.round(a, decimals) for decimals >= 0: multiply, rint, divide, each in the array's own precision. */
export function roundDecimals<T extends FloatArray>(a: T, decimals: number): T {
  const out = a.slice() as T;
  if (decimals === 0) {
    for (let i = 0; i < out.length; i++) out[i] = rint(out[i]);
  } else if (out instanceof Float32Array) {
    const f = Math.fround(Number("1e" + decimals));
    for (let i = 0; i < out.length; i++) out[i] = rint(Math.fround(out[i] * f)) / f;
  } else {
    const f = Number("1e" + decimals);
    for (let i = 0; i < out.length; i++) out[i] = rint(out[i] * f) / f;
  }
  return out;
}

/** numpy.clip(numpy.rint(a), 0, 255).astype(uint8). Values must not be NaN. */
export function rintToUint8(a: ArrayLike<number>): Uint8Array {
  // Uint8ClampedArray clips and rounds half to even.
  return new Uint8Array(new Uint8ClampedArray(a).buffer);
}

/** numpy.clip(a, 0, 255).astype(uint8): truncates. Values must not be NaN. */
export function truncToUint8(a: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < out.length; i++) {
    const x = a[i];
    out[i] = x > 255 ? 255 : x > 0 ? x : 0;
  }
  return out;
}

/** numpy.packbits() of a flat array: any non-zero value is 1, and the first value is the highest bit. */
export function packbits(a: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(Math.ceil(a.length / 8));
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== 0) out[i >> 3] |= 0x80 >> (i & 7);
  }
  return out;
}

/**
 * numpy.unpackbits() of a flat array. A larger count adds zeros at the end.
 * For an empty input with count > 0, NumPy returns uninitialized memory, so it has no defined
 * result to match; this function returns zeros.
 */
export function unpackbits(a: Uint8Array, count = a.length * 8): Uint8Array {
  const out = new Uint8Array(count);
  const n = Math.min(count, a.length * 8);
  for (let i = 0; i < n; i++) out[i] = (a[i >> 3] >> (7 - (i & 7))) & 1;
  return out;
}
