// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// numpy.median and numpy.percentile (method "linear", one q). Results match NumPy 2.5.5.
// If a value is NaN, so is the result. Flat arrays are in C order.
//
// Ported from NumPy 2.5.5 (https://github.com/numpy/numpy), numpy/lib/_function_base_impl.py:
// Copyright (c) 2005-2025, NumPy Developers. BSD-3-Clause, see THIRD_PARTY_NOTICES.md.

import { IndexError } from "../engine/errors.ts";

type MedianInput = Uint8Array | Float32Array | Float64Array;

function hasNaN(a: Float64Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== a[i]) return true;
  return false;
}

/**
 * Reorders `a`, which must not contain NaN, so that a[k] is the value that sorting would put there,
 * with nothing larger before it and nothing smaller after it. Much faster than sorting a whole image.
 */
function select(a: Float64Array, k: number): void {
  let low = 0;
  let high = a.length - 1;
  let depth = 2 * (32 - Math.clz32(a.length));
  while (high - low > 16) {
    // Avoids quadratic time when the pivots are bad.
    if (depth-- === 0) break;
    const x = a[low];
    const y = a[(low + high) >>> 1];
    const z = a[high];
    const pivot = Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
    let i = low;
    let j = high;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (pivot < a[j]) j--;
      if (i <= j) {
        const value = a[i];
        a[i++] = a[j];
        a[j--] = value;
      }
    }
    if (k <= j) high = j;
    else if (k >= i) low = i;
    else return;
  }
  a.subarray(low, high + 1).sort();
}

/** The smallest value from position `start` on. */
function minFrom(a: Float64Array, start: number): number {
  let min = a[start];
  for (let i = start + 1; i < a.length; i++) if (a[i] < min) min = a[i];
  return min;
}

/** Reorders `a`. `single` is for float32 arithmetic. */
function medianOf(a: Float64Array, single: boolean): number {
  const n = a.length;
  // numpy.mean() of nothing is NaN.
  if (n === 0 || hasNaN(a)) return NaN;
  const lower = (n - 1) >> 1;
  select(a, lower);
  if (n % 2 === 1) return a[lower];
  const sum = a[lower] + minFrom(a, lower + 1);
  return single ? Math.fround(Math.fround(sum) / 2) : sum / 2;
}

/** numpy.median(a), flattened. Float32 input gives a float32 value. */
export function median(a: MedianInput): number {
  return medianOf(new Float64Array(a), a instanceof Float32Array);
}

/** The results have the type NumPy gives them: float32 for float32, otherwise float64. */
function medians(
  a: MedianInput, count: number, length: number, start: number, stride: number,
): Float32Array | Float64Array {
  const single = a instanceof Float32Array;
  const out = single ? new Float32Array(count) : new Float64Array(count);
  const values = new Float64Array(length);
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < length; j++) values[j] = a[i * start + j * stride];
    out[i] = medianOf(values, single);
  }
  return out;
}

/** numpy.median(a, axis=0) of a (rows, cols) array. */
export function medianColumns(a: MedianInput, rows: number, cols: number): Float32Array | Float64Array {
  return medians(a, cols, rows, 1, cols);
}

/** numpy.median(a, axis=-1) of a (rows, cols) array. */
export function medianRows(a: MedianInput, rows: number, cols: number): Float32Array | Float64Array {
  return medians(a, rows, cols, cols, 1);
}

/** Reorders `a`, which must not be empty. */
function percentileOf(a: Float64Array, q: number): number {
  if (hasNaN(a)) return NaN;
  const n = a.length;
  const index = (n - 1) * (q / 100);
  const last = index >= n - 1;
  const previous = last ? n - 1 : Math.floor(index);
  // At the end, NumPy uses position -1 and computes the weight from it. Both values are the maximum.
  const weight = last ? index + 1 : index - previous;
  select(a, previous);
  const low = a[previous];
  const high = last ? low : minFrom(a, previous + 1);
  const span = high - low;
  return weight >= 0.5 ? high - span * (1 - weight) : low + span * weight;
}

function checkNotEmpty(n: number): void {
  if (n === 0) throw new IndexError("index -1 is out of bounds for axis 0 with size 0");
}

/** numpy.percentile(a, q), flattened, for 0 <= q <= 100. */
export function percentile(a: Float64Array, q: number): number {
  checkNotEmpty(a.length);
  return percentileOf(a.slice(), q);
}

/** numpy.percentile(a, q, axis=0) of a (rows, cols) array, for 0 <= q <= 100. */
export function percentileColumns(a: Float64Array, rows: number, cols: number, q: number): Float64Array {
  checkNotEmpty(rows);
  const out = new Float64Array(cols);
  const column = new Float64Array(rows);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) column[r] = a[r * cols + c];
    out[c] = percentileOf(column, q);
  }
  return out;
}
