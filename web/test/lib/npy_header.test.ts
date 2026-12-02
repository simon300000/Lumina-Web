// SPDX-License-Identifier: AGPL-3.0-only
// The header-only reader of web/src/lib/npy.ts (readNpyMagic and readNpyArrayHeader), compared with NumPy 2.5.5
// (macOS arm64): np.lib.format.read_magic and read_array_header_1_0 / _2_0. Reference data:
// tests/fixtures/numerics/npy_header/, made once by tools/oracle/gen_numerics_npy_header.py. Not to be changed to make a
// test pass. Product use: core/projects/dependencies.py _validate_npy_header (project import), which needs the version,
// the shape, the dtype (itemsize, hasobject) and the offset of the data (source.tell()), and never reads data or pickles.
//
// Acceptance limits, fixed before the reader existed: the version, shape, fortran_order, itemsize, hasobject and the
// offset of the data are identical to NumPy (class E); for a dtype of a simple kind the descr is NumPy's dtype.str; the
// registered class and the message of every error are identical (E, texts that the product can show). Structured
// dtypes are only checked for hasobject and itemsize (descr is null).
import { expect, test } from "vitest";
import { serializeError } from "../../src/engine/errors.ts";
import { readNpyArrayHeader, readNpyMagic } from "../../src/lib/npy.ts";
import { fixtureJson, fixtureNpz } from "./fixtures.ts";

interface Case {
  file: string;
  label: string;
  magic: [number, number] | { err: [string, string] };
  header: null | { err: [string, string] } | { shape: number[]; fortran: boolean; descr: string; itemsize: number; hasobject: boolean; tell: number };
}

const files = fixtureNpz("npy_header/files.npz");
const { cases } = fixtureJson("npy_header/cases.json") as { cases: Case[] };

const failure = (run: () => unknown): [string, string] | null => {
  try {
    run();
    return null;
  } catch (e) {
    return [serializeError(e).registered ?? `unregistered ${(e as Error).name}`, (e as Error).message];
  }
};

test("the reference data are there", () => {
  expect(cases.length).toBe(41);
});

test("readNpyMagic and readNpyArrayHeader match NumPy", () => {
  for (const c of cases) {
    const bytes = new Uint8Array(files[c.file].data as Uint8Array);
    if ("err" in c.magic) {
      expect(failure(() => readNpyMagic(bytes)), c.label).toEqual(c.magic.err);
      continue;
    }
    expect(readNpyMagic(bytes), c.label).toEqual(c.magic);
    if (c.header === null) continue; // the product reads headers of versions 1.0 and 2.0 only
    const version = c.magic[0] as 1 | 2;
    if ("err" in c.header) {
      expect(failure(() => readNpyArrayHeader(bytes, version)), c.label).toEqual(c.header.err);
      continue;
    }
    const header = readNpyArrayHeader(bytes, version);
    expect(header.shape, c.label).toEqual(c.header.shape);
    expect(header.fortranOrder, c.label).toBe(c.header.fortran);
    expect(header.dtype.itemsize, c.label).toBe(c.header.itemsize);
    expect(header.dtype.hasObject, c.label).toBe(c.header.hasobject);
    expect(header.dataOffset, c.label).toBe(c.header.tell);
    if (!c.header.descr.startsWith("[")) expect(header.dtype.descr, c.label).toBe(c.header.descr);
    else expect(header.dtype.descr, c.label).toBeNull();
  }
});
