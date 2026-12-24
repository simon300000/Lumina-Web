// SPDX-License-Identifier: AGPL-3.0-only
//
// The SVG 3MF of the vector branch through generateFinalModel. The rules ("3MF") are in the header of
// vector_branch.test.ts and were fixed before the reference and the implementation; the reference is
// tests/fixtures/vector_branch/cases.json ("generate").
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel } from "../../src/core/converter.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_branch/cases.json", fixtures), "utf8"));
const LEGACY = new Set(["legacy_shapes"]);
const BASE = { lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector", quantize_colors: 48 };

beforeAll(async () => {
  installMachineRegistry();
  for (const [from, to] of [["common/luts/", "luts"], ["common/svg/", "svg"], ["vector_extra_svg/", "svg"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

describe("vector 3MF", () => {
  it("has the expected references", () => {
    expect(reference.generate.map((c: { name: string; structure_mode: string }) => [c.name, c.structure_mode])).toEqual([
      ["basic_shapes", "Double-sided"], ["occlusion", "Double-sided"], ["holes", "Single-sided"], ["legacy_shapes", "Double-sided"],
    ]);
  });

  for (const wanted of reference.generate) {
    it(`${LEGACY.has(wanted.name) ? "legacy parser: " : ""}${wanted.name} (${wanted.structure_mode})`, async () => {
      const result = await generateFinalModel({
        ...BASE, image_path: `svg/${wanted.name}.svg`, spacer_thick: 1.2, structure_mode: wanted.structure_mode,
        add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5, loop_pos: null,
      });
      expect(result[3]).toBe(wanted.status);
      expect(typeof result[0]).toBe("string");
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, LEGACY.has(wanted.name))).toEqual([]);
    }, 300_000);
  }
});
