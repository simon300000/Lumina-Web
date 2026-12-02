// SPDX-License-Identifier: AGPL-3.0-only
// Tests of extractLutAvailableColors and getLutColorChoices (core/pipeline/pipeline_utils.ts) against
// tests/fixtures/rasterpipe/lut_colors (tools/oracle/gen_rasterpipe_lut_colors.py, upstream ec3df716).
//
// Level E, with no tolerance: the colours and hex strings in order, and the choices, for every LUT in
// tests/fixtures/common/luts (all formats, and broken files), synthetic .npy files (duplicates, a grid,
// int64, float64, values above 255, negative values, NaN, equal sums) and an empty or missing path.
// The files are stored as luts/<name>; the paths of the reference do not appear in the results.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { extractLutAvailableColors, getLutColorChoices } from "../../src/core/pipeline/pipeline_utils.ts";
import { openFileWriter } from "../../src/engine/storage.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const { cases } = JSON.parse(readFileSync(new URL("rasterpipe/lut_colors/cases.json", fixtures), "utf8"));
const stored = (name: string) => (name === "" ? "" : `luts/${name.split("/").pop()}`);

beforeAll(async () => {
  for (const { name } of cases) {
    if (name === "" || name === "missing.npy") continue;
    const writer = await openFileWriter(stored(name));
    writer.write(new Uint8Array(readFileSync(new URL(name, fixtures))));
    await writer.close();
  }
});

for (const c of cases as any[]) {
  test(c.name || "(empty path)", async () => {
    const colors = await extractLutAvailableColors(stored(c.name));
    expect(colors.map(({ color, hex }) => [color, hex])).toEqual(c.colors);
    expect(await getLutColorChoices(stored(c.name))).toEqual(c.choices);
  });
}
