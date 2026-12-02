// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_calibration.py (the colour selections of the original core/calibration.py).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions): the same stacks in the
// same order, for get_top_1296_colors(), get_top_1296_colors_rybw() and select_extended_1444_colors() with the
// base stacks of lut_manager, a reordered base and a short base.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { getTop1296Colors, getTop1296ColorsRybw, selectExtended1444Colors } from "../src/core/calibration";
import { loadNpz } from "../src/lib/npy";

const npz = loadNpz(new Uint8Array(readFileSync(new URL("../../tests/fixtures/lut/calibration.npz", import.meta.url))));

function rows(name: string): number[][] {
  const { data, shape } = npz.get(name);
  const values = Array.from(data as BigInt64Array, Number);
  return Array.from({ length: shape[0]! }, (_, row) => values.slice(row * shape[1]!, (row + 1) * shape[1]!));
}

it("reads the selected 1296 stacks", async () => {
  expect(await getTop1296Colors()).toEqual(rows("top1296"));
  expect(await getTop1296ColorsRybw()).toEqual(rows("top1296_rybw"));
});

it.each(["extended", "extended_shuffled", "extended_short"])("selects the extended stacks (%s)", (name) => {
  expect(selectExtended1444Colors(rows(`${name}_base`))).toEqual(rows(name));
});
