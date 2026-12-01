// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for core/naming.ts and core/preview_sizing.ts, written and committed before they existed.
//
// Everything is level E: exactly the same names and sizes as upstream ec3df716. The local time and the
// UUID are fixed. A lone surrogate, which Python cannot encode as UTF-8, is not covered.
// parse_filename and generate_batch_filename are not ported. On 2026-12-02, a search of all files in
// upstream/ (including scripts, the files in its root and dynamic access to core.naming) only found them
// in tests. This is a search result, not proof that they are never used. The note was extended after the
// first run; the rules have not changed.
// Reference data: tools/oracle/gen_rasterpipe_names.py. It must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as naming from "../../src/core/naming.ts";
import { previewDimensions } from "../../src/core/preview_sizing.ts";

const url = new URL("../../../tests/fixtures/rasterpipe/names/cases.json", import.meta.url);
const reference = JSON.parse(readFileSync(url, "utf8")) as { time: number[]; uuid: any; cases: any[] };
const functions: Record<string, any> = { ...naming, previewDimensions };
const camelCase = (name: string) => name.replace(/_(.)/g, (_, letter) => letter.toUpperCase());

beforeEach(() => {
  const [year, month, day, hour, minute, second] = reference.time;
  vi.useFakeTimers({ now: new Date(year, month - 1, day, hour, minute, second), toFake: ["Date"] });
  vi.spyOn(crypto, "randomUUID").mockReturnValue(reference.uuid);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each(reference.cases.map((c, i) => [`${i} ${c.fn}`, c]))("%s", (_, { fn, args, result }) => {
  expect(functions[camelCase(fn)](...args)).toEqual(result);
});
