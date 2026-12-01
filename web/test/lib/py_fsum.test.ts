// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits, written before py_fsum.ts existed. Everything is level E:
// - Results must be bit-identical to math.fsum in CPython 3.12.16. -0 equals 0, and any NaN equals
//   any other (tests/fixtures/tolerances.json). There is no numeric tolerance.
// - Error types and messages must be identical.
// The generator also checks every finite result against the exact sum rounded once, half to even.
// Input is always numbers: the five uses in upstream pass Python floats or NumPy float64 values.
// So the TypeError for other values, and converting large integers, are not needed. The caller
// converts int64 values as float() does. Only macOS arm64 was used for the reference data.
// Reference data: tools/oracle/gen_py_fsum.py. It must not be changed to make a test pass.
import { expect, test } from "vitest";
import { OverflowError, ValueError } from "../../src/engine/errors.ts";
import { fsum } from "../../src/lib/py_fsum.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

type Case = [group: string, start: number, length: number, error?: string, message?: string];

const { inputs, results } = fixtureNpz("fsum/values.npz");
const { cases } = fixtureJson("fsum/cases.json") as { cases: Case[] };
const errors = { OverflowError, ValueError };

/** Describes the difference, or returns undefined. */
function difference([group, start, length, error, message]: Case, index: number): string | undefined {
  const label = `${group} ${index}`;
  const values = inputs.data.slice(start, start + length) as Float64Array;
  let result: number;
  try {
    result = fsum(values);
  } catch (e) {
    const matches = error !== undefined && e instanceof errors[error as keyof typeof errors]
      && (e as Error).name === error && (e as Error).message === message;
    return matches ? undefined : `${label}: ${e} instead of ${error ?? results.data[index]}`;
  }
  if (error !== undefined) return `${label}: ${result} instead of ${error}`;
  // toBe() and Object.is() would see -0 and 0 as different.
  const wanted = results.data[index] as number;
  return result === wanted || (result !== result && wanted !== wanted) ? undefined : `${label}: ${result} instead of ${wanted}`;
}

test.each([...new Set(cases.map(([group]) => group))])("%s", (group) => {
  const failures = cases.flatMap((item, i) => (item[0] === group ? [difference(item, i)] : [])).filter((text) => text);
  expect({ failed: failures.length, first: failures.slice(0, 5) }).toEqual({ failed: 0, first: [] });
});

test("any iterable, which is read once", () => {
  let reads = 0;
  function* values() {
    for (const x of [1e16, 1, -1e16]) {
      reads++;
      yield x;
    }
  }
  expect(fsum(values())).toBe(1);
  expect(reads).toBe(3);
  expect(fsum([0.1, 0.2, 0.3])).toBe(0.6);
});

test("every case is covered", () => {
  expect(cases.length).toBe(931);
  expect(cases.filter((item) => item.length > 3).length).toBe(16);
});
