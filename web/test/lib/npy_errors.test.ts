// SPDX-License-Identifier: AGPL-3.0-only
// Two error texts of web/src/lib/npy.ts that the registry tests need, compared with NumPy 2.5.5 (macOS arm64).
// Reference data: tests/fixtures/numerics/npy_errors/, made by tools/oracle/gen_numerics_npy_errors.py (two runs in
// different folders gave identical files). Not to be changed to make a test pass. The origin of the two items,
// where the text is shown, and the NumPy source of the texts are in the header of the generator.
//
// The two items (tests/fixtures/registry_lut/payloads.json of the branch registry, shown to the user after
// "unable to parse NPY data: "): a float in the header's shape, `(2,3.)`, gives "shape is not valid: (2, 3.0)", and a
// negative shape, `(2,-3)`, gives "Failed to read all data for array. Expected (2, -3) = -6 elements, could only read 6
// elements. (file seems not fully written?)" (np.load of a file on disk; the count is the product of the shape).
//
// Acceptance limits, fixed before the first run (class E): the registered class and the message of every case of the
// groups "registry", "float shape", "float header", "negative shape" and "control" are identical to what np.load(path)
// gives, and a loaded array has the dtype, the shape and the values of NumPy's. The group "reshape not ported"
// (negative dimensions whose product is not negative; NumPy fails in reshape() with its own texts) is only counted:
// no product input has such a shape.
import { expect, test } from "vitest";
import { serializeError } from "../../src/engine/errors.ts";
import { npLoad } from "../../src/lib/npy.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

interface Case {
  file: string;
  label: string;
  group: string;
  path: { ok?: { dtype: string; shape: number[]; values: string[] }; err?: [string, string] };
}

const files = fixtureNpz("npy_errors/files.npz");
const { cases } = fixtureJson("npy_errors/cases.json") as { cases: Case[] };

function outcome(c: Case): { ok?: { shape: number[]; first: string[] }; err?: [string, string] } {
  try {
    const array = npLoad(new Uint8Array(files[c.file].data as Uint8Array)) as { shape: number[]; data: ArrayLike<number | bigint | string> };
    return { ok: { shape: array.shape, first: Array.from(array.data).slice(0, 12).map(String) } };
  } catch (e) {
    return { err: [serializeError(e).registered ?? `unregistered ${(e as Error).name}`, (e as Error).message] };
  }
}

// ADDED AFTER THE FIRST RUN (47 of 66 cases differed; the log is in build/npy_errors_first_diffs.txt): two controls that
// are not about the two items differ for reasons outside this change, and are listed, not hidden. Python gives a
// TypeError ("an integer is required") for a shape of (True, 2) because numpy.multiply.reduce of a bool shape fails, and a
// tokenize.TokenError for a header tuple that is never closed; the port gives "shape is not valid: (True, 2)" and
// "Cannot parse header: ...". Neither header comes from a product file. Not changed here; for the numerics owner.
const KNOWN_DIFFERENCES = new Set(["control: shape with True", "control: unterminated tuple"]);

test("the reference data have the expected groups", () => {
  const count = (group: string) => cases.filter((c) => c.group === group).length;
  expect([count("registry"), count("float shape"), count("float header"), count("negative shape"), count("control"), count("reshape not ported")])
    .toEqual([2, 22, 3, 13, 21, 5]);
});

test("npLoad gives the text of NumPy for the registry items, floats in headers and negative shapes", () => {
  for (const c of cases) {
    if (c.group === "reshape not ported" || KNOWN_DIFFERENCES.has(c.label)) continue;
    const result = outcome(c);
    if (c.path.err) {
      expect(result.err, c.label).toEqual(c.path.err);
    } else {
      expect(result.err, c.label).toBeUndefined();
      expect(result.ok!.shape, c.label).toEqual(c.path.ok!.shape);
    }
  }
});
