// SPDX-License-Identifier: AGPL-3.0-only
// More references for isin() in np_sort.ts. Everything is level E: masks must be identical to
// NumPy 2.5.5 on macOS arm64. NaN is never found, -0 equals 0, and integers above 2**53 are exact.
// There is no numeric tolerance. The number of values to look for must not be limited by the
// size of a JavaScript Set (2**24 in V8).
//
// These cases and limits were NOT written before the implementation. The change from a Set to a
// binary search was already written, and had passed the older isin cases in np_sort.test.ts and the
// last test below, before this file and its references existed.
//
// Reference data: tools/oracle/gen_numerics_sort.py --isin. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { isin } from "../../src/lib/np_sort.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Case = ["isin", [string, string], object, { mask: number[] | { len: number; sha256: string } }];

const inputs = fixtureNpz("sort_isin/inputs.npz");
const { cases } = fixtureJson("sort_isin/cases.json") as { cases: Case[] };

test.each(cases.map(([, names, , result]) => [...names, result.mask] as const))("isin(%s, %s)", (a, b, wanted) => {
  const mask = isin(inputs[a].data, inputs[b].data);
  if (Array.isArray(wanted)) {
    expect(Array.from(mask)).toEqual(wanted);
  } else {
    const data = new Uint8Array(BigInt64Array.from(mask, (x) => BigInt(x)).buffer);
    expect({ len: mask.length, sha256: createHash("sha256").update(data).digest("hex") }).toEqual(wanted);
  }
});

test("every case is covered", () => {
  expect(cases.length).toBe(25);
});

// 2**24 + 2 values. The expected mask follows from how the values are made.
test("isin accepts more values than a V8 Set can hold", () => {
  const n = 2 ** 24 + 2;
  const values = new Int32Array(n);
  for (let i = 0; i < n; i++) values[i] = i * 2;
  const last = (n - 1) * 2;
  expect([...isin(Int32Array.of(0, 1, last, last + 1, -2), values)]).toEqual([1, 0, 1, 0, 0]);
});
