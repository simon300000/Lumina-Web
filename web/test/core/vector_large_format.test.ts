// SPDX-License-Identifier: AGPL-3.0-only
//
// inspectSvgLargeFormatSupport (web/src/core/vector_large_format.ts) against inspect_svg_large_format_support of
// core/vector_large_format.py. Rules fixed on 2026-12-02, before the reference was generated. Do not loosen them to
// make a test pass.
//
// Reference: tests/fixtures/vector_large_format/cases.json (tools/oracle/gen_vector_large_format.py), every SVG of
// tests/fixtures/common/svg.
// E (exact): the whole result (native_tiling_supported, warnings, unsupported_features and their order), or the
// error type and message. Nothing is compared with a tolerance.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { inspectSvgLargeFormatSupport } from "../../src/core/vector_large_format.ts";
import { initElementTree } from "../../src/lib/element_tree.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_large_format/cases.json", fixtures), "utf8"));

beforeAll(async () => {
  await initElementTree();
});

describe("SVG large-format inspection", () => {
  it("has a reference for every common SVG", () => {
    expect(reference.cases.length).toBeGreaterThanOrEqual(18);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, () => {
      const bytes = new Uint8Array(readFileSync(new URL(`common/svg/${wanted.name}`, fixtures)));
      let got: unknown;
      try {
        got = { result: inspectSvgLargeFormatSupport(bytes) };
      } catch (error) {
        got = { error: [(error as Error).name, (error as Error).message] };
      }
      expect(got).toEqual(wanted.error ? { error: wanted.error } : { result: wanted.result });
    });
  }
});
