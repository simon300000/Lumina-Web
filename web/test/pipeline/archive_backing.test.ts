// SPDX-License-Identifier: AGPL-3.0-only
// Tests of the material-archive backing slots in core/converter.ts (resolveMaterialArchiveBackingColorId,
// resolveConverterBackingColorIds) against tests/fixtures/rasterpipe/archive_backing
// (tools/oracle/gen_rasterpipe_archive_backing.py, upstream ec3df716).
// Level E: every result, or the error class and message. Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { resolveConverterBackingColorIds, resolveMaterialArchiveBackingColorId } from "../../src/core/converter.ts";

const reference = JSON.parse(readFileSync(new URL("../../../tests/fixtures/rasterpipe/archive_backing/cases.json", import.meta.url), "utf8"));

const outcome = (call: () => unknown) => {
  try {
    return { result: call() };
  } catch (error: any) {
    return { error: { type: error.name, message: error.message } };
  }
};

test("resolveMaterialArchiveBackingColorId", () => {
  for (const { args, ...expected } of reference.single) {
    expect([args, outcome(() => resolveMaterialArchiveBackingColorId(args[0], args[1]))]).toEqual([args, expected]);
  }
});

test("resolveConverterBackingColorIds", () => {
  for (const { args, ...expected } of reference.pairs) {
    const [source, selected, index, backing, separate] = args;
    expect([args, outcome(() => resolveConverterBackingColorIds(source, selected, index, backing, separate))])
      .toEqual([args, expected]);
  }
});
