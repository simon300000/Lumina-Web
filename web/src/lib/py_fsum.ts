// SPDX-License-Identifier: AGPL-3.0-only AND PSF-2.0
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// math.fsum, as in CPython 3.12.16. Python's sum() and numpy.sum() give other results.
//
// The algorithm is that of math_fsum in CPython's Modules/mathmodule.c (https://github.com/python/cpython),
// Copyright (c) 2001 Python Software Foundation. PSF-2.0, see THIRD_PARTY_NOTICES.md.

import { OverflowError, ValueError } from "../engine/errors.ts";

/** The exact sum of the values, rounded once (half to even). */
export function fsum(values: Iterable<number>): number {
  // Their exact sum is the sum so far. They do not overlap, and the largest is last.
  const partials: number[] = [];
  let specialSum = 0;
  let infinitySum = 0;
  for (const value of values) {
    let x = value;
    let count = 0;
    for (let y of partials) {
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const high = x + y;
      const low = y - (high - x);
      if (low !== 0) partials[count++] = low;
      x = high;
    }
    partials.length = count;
    if (Number.isFinite(x)) {
      if (x !== 0) partials.push(x);
      continue;
    }
    if (Number.isFinite(value)) throw new OverflowError("intermediate overflow in fsum");
    if (!Number.isNaN(value)) infinitySum += value;
    specialSum += value;
    partials.length = 0;
  }
  if (specialSum !== 0) {
    if (Number.isNaN(infinitySum)) throw new ValueError("-inf + inf in fsum");
    return specialSum;
  }

  let n = partials.length;
  if (n === 0) return 0;
  let high = partials[--n];
  let low = 0;
  while (n > 0 && low === 0) {
    const x = high;
    const y = partials[--n];
    high = x + y;
    low = y - (high - x);
  }
  // `high` may be a tie that was rounded to even. If the rest has the same sign as `low`, it was not
  // a tie and must be rounded away from `high`.
  if (n > 0 && ((low < 0 && partials[n - 1] < 0) || (low > 0 && partials[n - 1] > 0))) {
    const y = low * 2;
    const x = high + y;
    if (y === x - high) high = x;
  }
  return high;
}
