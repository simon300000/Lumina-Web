// SPDX-License-Identifier: AGPL-3.0-only
// Compares the puzzle assembler with upstream Python
// (tests/fixtures/merged_threemf/cases.json.gz from tools/oracle/gen_merged_threemf.py).
//
// Rules, committed before the first run of the Web code: 3MF files, warnings, UUID counts and errors as in
// merged_bambu_3mf_writer.test.ts. Selected palette slots and their errors are exact.
import { beforeAll, describe, expect, it } from "vitest";
import { assemblePuzzle3mf, selectPuzzlePaletteSlots } from "../src/core/puzzle_3mf.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import {
  compareCases, describeError, makeTarget, reference, runCase, sourcePath, toOptions, toSlot,
} from "./support/merged_threemf.ts";
import { METADATA_DATE, installMachineRegistry } from "./support/threemf_package.ts";

const toMap = (value: any): Map<any, any> | null =>
  (value === null || value === undefined ? null : new Map(Array.isArray(value) ? value : Object.entries(value)));

describe("puzzle 3MF", () => {
  beforeAll(async () => {
    installMachineRegistry();
    await loadFatcat();
  });

  const groups = new Map<string, any[]>();
  for (const item of reference.cases) {
    if (item.kind !== "assemble") continue;
    const group = item.name.split(/[ -]/)[0];
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  for (const [group, items] of groups) {
    it(`${group} (${items.length})`, () => compareCases(items, (item) => runCase(item, async (uuid4) => {
      const { material_types, native_filament_profiles, slot_index_by_name, ...options } = item.options;
      return assemblePuzzle3mf({
        pieceSources: await Promise.all(item.pieces.map(async ([label, source, x, y]: [string, string, number, number]) => ({
          label, threemfPath: await sourcePath(source), offsetXMm: x, offsetYMm: y,
        }))),
        pieceSlots: item.piece_slots.map((slots: any[]) => slots.map(toSlot)),
        outputPath: item.output,
        previewColors: toMap(item.colors),
        overviewPngBytes: item.overview === null ? null : new Uint8Array(Buffer.from(item.overview, "base64")),
        metadataTarget: makeTarget(item.target)!,
        slotIndexByName: toMap(slot_index_by_name),
        materialTypes: toMap(material_types),
        nativeFilamentProfiles: toMap(native_filament_profiles),
        uuid4,
        metadataDate: METADATA_DATE,
        ...toOptions(options),
      });
    })), 600_000);
  }

  it(`selects palette slots (${reference.palettes.length})`, () => {
    const different: unknown[] = [];
    for (const item of reference.palettes) {
      let actual: unknown;
      try {
        actual = selectPuzzlePaletteSlots({
          pieceSlots: item.piece_slots.map((slots: any[]) => slots.map(toSlot)), slotNames: item.slot_names,
          previewColors: toMap(item.colors), slotIndexByName: toMap(item.indexes),
          ...(item.auxiliary === undefined ? {} : { auxiliaryNames: item.auxiliary }),
        });
      } catch (error) {
        actual = describeError(error);
      }
      const expected = item.error ?? item.result.map((slots: any[]) => slots.map(toSlot));
      try {
        expect(actual).toEqual(expected);
      } catch {
        different.push({ item, actual });
      }
    }
    expect(different).toEqual([]);
  });
});
