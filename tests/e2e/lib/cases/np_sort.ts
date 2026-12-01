// SPDX-License-Identifier: AGPL-3.0-only
// The operations of web/test/lib/np_sort.test.ts (np_sort.ts and np_round.ts).
import * as round from "../../../../web/src/lib/np_round.ts";
import * as np from "../../../../web/src/lib/np_sort.ts";
import type { TypedArray } from "../../../../web/src/lib/types.ts";
import { attempt, caller } from "../attempt.ts";

interface Arguments {
  kth?: number;
  side?: "left" | "right";
  minlength?: number;
  decimals?: number;
  count?: number;
}

function take<T extends TypedArray>(a: T, order: Int32Array, cols = 1): T {
  const out = new (a.constructor as new (n: number) => T)(order.length * cols);
  for (let i = 0; i < order.length; i++) {
    for (let c = 0; c < cols; c++) out[i * cols + c] = a[order[i] * cols + c];
  }
  return out;
}

const finite = (a: TypedArray) => (a as Float64Array).filter((x) => Number.isFinite(x));

function operation(op: string, arrays: TypedArray[], [rows, cols]: number[], args: Arguments): object {
  const [a, b] = arrays;
  const all = { index: true, inverse: true, counts: true } as const;
  switch (op) {
    case "argsort": return { order: np.argsort(a) };
    case "argsortStable": return { order: np.argsortStable(a) };
    case "argsortNegative": {
      const values = np.negative(a);
      return { default: np.argsort(values), stable: np.argsortStable(values), values };
    }
    case "argpartition": return { order: np.argpartition(a, args.kth!) };
    case "argsortRows": return { order: np.argsortRows(a, rows, cols) };
    case "argpartitionRows": return { order: np.argpartitionRows(a, rows, cols, args.kth!) };
    case "sortRows": return { values: np.sortRows(a, rows, cols) };
    case "sortColumns": return { values: np.sortColumns(a, rows, cols) };
    case "argsortRecords": {
      const order = np.argsortRecords(a, cols);
      return { order, positions: np.searchsortedRecords(take(a, order, cols), b, cols) };
    }
    case "lexsort": return { order: np.lexsort(arrays) };
    // The values must be the same without the other results.
    case "unique": return { ...np.unique(a, all), plain: np.unique(a).values };
    case "uniqueRows": return { ...np.uniqueRows(a, cols, all) };
    case "uniqueBytes": {
      const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      return { inverse: np.uniqueRows(bytes, cols * a.BYTES_PER_ELEMENT, { inverse: true }).inverse };
    }
    case "searchsorted": return { positions: np.searchsorted(take(a, np.argsortStable(a)), a, args.side) };
    case "searchsortedKeys": return { positions: np.searchsorted(a, b, args.side) };
    case "union1d": return { values: np.union1d(a, b) };
    case "intersect1dUnique": return { values: np.intersect1dUnique(np.unique(a).values, np.unique(b).values) };
    case "isin": return { mask: np.isin(a, b) };
    case "bincount": return { counts: np.bincount(a, args.minlength) };
    case "rint": return { values: (a as Float64Array).map(round.rint), same: round.roundDecimals(a as Float64Array, 0) };
    case "round": return { values: round.roundDecimals(a as Float64Array, args.decimals!) };
    case "rintToUint8": return { values: round.rintToUint8(finite(a)) };
    case "truncToUint8": return { values: round.truncToUint8(finite(a)) };
    case "packbits": return { bits: round.packbits(a as Uint8Array) };
    case "unpackbits": return { bits: round.unpackbits(a as Uint8Array, args.count) };
    default: throw new Error("unknown operation " + op);
  }
}

export const operations = (op: string, items: [arrays: TypedArray[], shape: number[], args: Arguments][]) =>
  items.map(([arrays, shape, args]) => attempt(() => operation(op, arrays, shape, args)));

export const calls = caller({ isin: np.isin });

/** As in web/test/lib/np_isin.test.ts: 2**24 + 2 values, more than a Set can hold. */
export const isinLarge = () => {
  const n = 2 ** 24 + 2;
  const values = new Int32Array(n);
  for (let i = 0; i < n; i++) values[i] = i * 2;
  const last = (n - 1) * 2;
  return [attempt(() => np.isin(Int32Array.of(0, 1, last, last + 1, -2), values))];
};
