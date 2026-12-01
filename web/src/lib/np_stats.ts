// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// numpy.median and numpy.percentile (method "linear", one q). Results match NumPy 2.5.5.
// If a value is NaN, so is the result. Flat arrays are in C order.
//
// Ported from NumPy 2.5.5 (https://github.com/numpy/numpy), numpy/lib/_function_base_impl.py:
// Copyright (c) 2005-2025, NumPy Developers. BSD-3-Clause, see THIRD_PARTY_NOTICES.md.

import { IndexError } from "../engine/errors.ts";

type MedianInput = Uint8Array | Float32Array | Float64Array;

/** Median of an array that is already sorted, with NaN last. `single` is for float32 arithmetic. */
function sortedMedian(sorted: MedianInput, single: boolean): number {
  const n = sorted.length;
  // numpy.mean() of nothing is NaN.
  if (n === 0 || Number.isNaN(sorted[n - 1])) return NaN;
  const middle = n >> 1;
  if (n % 2 === 1) return sorted[middle];
  const sum = sorted[middle - 1] + sorted[middle];
  return single ? Math.fround(Math.fround(sum) / 2) : sum / 2;
}

/** numpy.median(a), flattened. Float32 input gives a float32 value. */
export function median(a: MedianInput): number {
  return sortedMedian(a.slice().sort(), a instanceof Float32Array);
}

/** The results have the type NumPy gives them: float32 for float32, otherwise float64. */
function medians(
  a: MedianInput, count: number, length: number, start: number, stride: number,
): Float32Array | Float64Array {
  const single = a instanceof Float32Array;
  const out = single ? new Float32Array(count) : new Float64Array(count);
  const values = a.slice(0, length);
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < length; j++) values[j] = a[i * start + j * stride];
    values.sort();
    out[i] = sortedMedian(values, single);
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

function sortedPercentile(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  if (Number.isNaN(sorted[n - 1])) return NaN;
  const index = (n - 1) * (q / 100);
  let previous = Math.floor(index);
  let next = previous + 1;
  let weight = index - previous;
  if (index >= n - 1) {
    // NumPy uses position -1 and computes the weight from it. Both values are the maximum.
    previous = next = n - 1;
    weight = index + 1;
  }
  const low = sorted[previous];
  const high = sorted[next];
  const span = high - low;
  return weight >= 0.5 ? high - span * (1 - weight) : low + span * weight;
}

function checkNotEmpty(n: number): void {
  if (n === 0) throw new IndexError("index -1 is out of bounds for axis 0 with size 0");
}

/** numpy.percentile(a, q), flattened, for 0 <= q <= 100. */
export function percentile(a: Float64Array, q: number): number {
  checkNotEmpty(a.length);
  return sortedPercentile(a.slice().sort(), q);
}

/** numpy.percentile(a, q, axis=0) of a (rows, cols) array, for 0 <= q <= 100. */
export function percentileColumns(a: Float64Array, rows: number, cols: number, q: number): Float64Array {
  checkNotEmpty(rows);
  const out = new Float64Array(cols);
  const column = new Float64Array(rows);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) column[r] = a[r * cols + c];
    column.sort();
    out[c] = sortedPercentile(column, q);
  }
  return out;
}
