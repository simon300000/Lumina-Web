// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits, written before np_sort.ts and np_round.ts existed. Everything is level E:
// - Indices, tie order (also of the default, unstable argsort and of argpartition), inverse
//   indices, counts, masks, bits and error messages must be identical to NumPy 2.5.5 on macOS arm64.
// - Integer and float values must be identical; -0 equals 0, and NaN only has to be in the same
//   position (tests/fixtures/tolerances.json). There is no numeric tolerance.
// Reference data: tools/oracle/gen_numerics_sort.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { ValueError } from "../../src/engine/errors.ts";
import * as round from "../../src/lib/np_round.ts";
import * as np from "../../src/lib/np_sort.ts";
import type { TypedArray } from "../../src/lib/types.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Expected = (number[] | { len: number; sha256: string }) & { length?: number };
type Case = [string, string[], { kth?: number; side?: "left" | "right"; minlength?: number; decimals?: number; count?: number },
  Record<string, Expected> & { error?: string }];

const inputs = fixtureNpz("sort/inputs.npz");
const { cases } = fixtureJson("sort/cases.json") as { cases: Case[] };

/** The same representation as expect() in gen_numerics_sort.py. */
function actual(a: TypedArray, wanted: Expected) {
  if (Array.isArray(wanted)) {
    return Array.from(a as Iterable<number | bigint>, (x) => Number(typeof x === "bigint" ? BigInt.asIntN(64, x) : x));
  }
  let bytes: Float64Array | BigInt64Array;
  if (a instanceof Float32Array || a instanceof Float64Array) {
    bytes = Float64Array.from(a, (x) => x + 0);
    const bits = new BigUint64Array(bytes.buffer);
    for (let i = 0; i < a.length; i++) if (a[i] !== a[i]) bits[i] = 0x7ff8000000000000n;
  } else {
    bytes = BigInt64Array.from(a as Iterable<number | bigint>, (x) => BigInt(x));
  }
  const data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { len: a.length, sha256: createHash("sha256").update(data).digest("hex") };
}

function take<T extends TypedArray>(a: T, order: Int32Array, cols = 1): T {
  const out = new (a.constructor as new (n: number) => T)(order.length * cols);
  for (let i = 0; i < order.length; i++) {
    for (let c = 0; c < cols; c++) out[i * cols + c] = a[order[i] * cols + c];
  }
  return out;
}

const finite = (a: TypedArray) => (a as Float64Array).filter((x) => Number.isFinite(x));

function run([op, names, args]: Case): Record<string, TypedArray> {
  const [a, b] = names.map((name) => inputs[name].data as TypedArray);
  const [rows, cols] = inputs[names[0]].shape;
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
    case "lexsort": return { order: np.lexsort(names.map((name) => inputs[name].data as TypedArray)) };
    case "unique": {
      expect(actual(np.unique(a).values, { len: 0, sha256: "" })).toEqual(
        actual(np.unique(a, all).values, { len: 0, sha256: "" }));
      return { ...np.unique(a, all) };
    }
    case "uniqueRows": return { ...np.uniqueRows(a, cols, all) };
    case "uniqueBytes": {
      const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      return { inverse: np.uniqueRows(bytes, cols * a.BYTES_PER_ELEMENT, { inverse: true }).inverse };
    }
    case "searchsorted":
      return { positions: np.searchsorted(take(a, np.argsortStable(a)), a, args.side) };
    case "searchsortedKeys": return { positions: np.searchsorted(a, b, args.side) };
    case "union1d": return { values: np.union1d(a, b) };
    case "intersect1dUnique":
      return { values: np.intersect1dUnique(np.unique(a).values, np.unique(b).values) };
    case "isin": return { mask: np.isin(a, b) };
    case "bincount": return { counts: np.bincount(a, args.minlength) };
    case "rint": {
      const values = (a as Float64Array).map(round.rint);
      return { values, same: round.roundDecimals(a as Float64Array, 0) };
    }
    case "round": return { values: round.roundDecimals(a as Float64Array, args.decimals!) };
    case "rintToUint8": return { values: round.rintToUint8(finite(a)) };
    case "truncToUint8": return { values: round.truncToUint8(finite(a)) };
    case "packbits": return { bits: round.packbits(a as Uint8Array) };
    case "unpackbits": return { bits: round.unpackbits(a as Uint8Array, args.count) };
    default: throw new Error("unknown operation " + op);
  }
}

// Excluded after the first run; the reference data is unchanged. The stored output is undefined:
// for an empty input and a positive count, NumPy never enters the loop that fills the new array
// (unpack_bits in compiled_base.c). The porting agent reported four sandbox calls that returned
// different bytes, but there is no traceable record of that output and it has not been re-checked.
// Product code cannot make this call: color_replay_scope.py:31-43 and selection_state.py:289-304
// both check that the sides are positive and that the byte count fits them.
const isUndefinedInNumPy = ([op, names, args]: Case) =>
  op === "unpackbits" && names[0] === "packed_0" && args.count === 20;

const operations = [...new Set(cases.map((c) => c[0]))];

test.each(operations)("%s", (op) => {
  for (const item of cases.filter((c) => c[0] === op && !isUndefinedInNumPy(c))) {
    const label = `${item[0]} ${item[1].join(",")} ${JSON.stringify(item[2])}`;
    const { error, ...wanted } = item[3];
    if (error !== undefined) {
      let thrown: unknown;
      try {
        run(item);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, label).toBeInstanceOf(ValueError);
      expect((thrown as Error).message, label).toBe(error);
      continue;
    }
    const got = run(item);
    for (const [key, value] of Object.entries(wanted)) {
      expect(actual(got[key], value), `${label} ${key}`).toEqual(value);
    }
  }
});

test("every case is covered", () => {
  expect(cases.filter(isUndefinedInNumPy).length).toBe(1);
  expect(cases.length).toBeGreaterThan(1800);
  expect([...new Set(cases.map((c) => c[0]))].length).toBe(25);
});
