// SPDX-License-Identifier: AGPL-3.0-only
//
// The keychain loop and the outline of the vector branch (web/src/core/pipeline/vector_branch.ts:
// _inject_vector_keychain_loop, _resolve_vector_outline_base_aux_style, _generate_vector_outline_mesh and
// validate_keychain_export) through generateFinalModel, against core/pipeline/vector_branch.py. Rules fixed on
// 2026-12-02, before the reference was generated and before the implementation. Do not loosen them to make a test
// pass.
//
// Reference: tests/fixtures/vector_branch_loop_outline/cases.json (tools/oracle/gen_vector_branch_loop_outline.py):
// generate_final_model in vector mode (60 mm, "4-Color (RYBW)", quantize_colors 48, spacer 1.2, LUT rybw4.npy)
// with a loop (preset, angle, offsets or an explicit position), an outline (1 or 2 mm), or both, in single- and
// double-sided mode. The Web runs generateFinalModel of web/src/core/converter.ts with the same parameters.
//
// The 3MF rules of vector_branch.test.ts apply unchanged to every case:
//   E: the status or the error; the zip entries; the objects of every .model part in order, with id, type, name and
//      components; the build items; Metadata/model_settings.config (objects, parts and every metadata value); the
//      selected values of Metadata/project_settings.config. For documents that svg-core draws, also the number of
//      vertices and triangles of every mesh and the number of painted triangles.
//   N: the bounding box of every mesh within 1e-4 mm, and its volume within 1e-6 relative or 1e-6 mm³. For
//      documents that the legacy parser draws (legacy_shapes), the number of vertices and triangles is not compared,
//      the volume is within 1e-4 relative and the bounding box within 1e-3 mm.
//   Not compared: thumbnails, the GLB, times (`_YYYYMMDD_HHMMSS` in file names becomes `_<timestamp>` on both
//   sides), and the random `UUID` attributes of build items and components.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel } from "../../src/core/converter.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_branch_loop_outline/cases.json", fixtures), "utf8"));
const LEGACY = new Set(["legacy_shapes"]);
const BASE = { lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector", quantize_colors: 48 };
const LOOP_DEFAULT = { loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5, loop_pos: null };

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

describe("vector keychain loop and outline", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual([
      "loop_top_center", "loop_left_rotated_single", "loop_explicit_pos", "outline_double", "outline_single",
      "loop_and_outline_single", "legacy_loop_and_outline",
    ]);
    expect(reference.inputs).toEqual({ lut: "tests/fixtures/common/luts/rybw4.npy", color_mode: "4-Color (RYBW)",
      target_width_mm: 60, quantize_colors: 48, spacer_thick: 1.2 });
  });

  for (const wanted of reference.cases) {
    const legacy = LEGACY.has(wanted.svg);
    it(`${legacy ? "legacy parser: " : ""}${wanted.name}`, async () => {
      const run = generateFinalModel({
        ...BASE, image_path: `svg/${wanted.svg}.svg`, spacer_thick: 1.2, structure_mode: wanted.structure_mode,
        ...LOOP_DEFAULT, ...(wanted.loop ?? {}), add_loop: wanted.loop !== null,
        enable_outline: wanted.outline_width !== null, outline_width: wanted.outline_width ?? 2.0,
      });
      if (wanted.error) {
        const error = await run.then(() => null, (caught: Error) => caught);
        expect([error?.name, error?.message]).toEqual(wanted.error);
        return;
      }
      const result = await run;
      expect(result[3]).toBe(wanted.status);
      expect(typeof result[0]).toBe("string");
      const summary = summarise3mf(await readFileBytes(result[0] as string));
      expect(threemfDifferences(summary, wanted.threemf, legacy)).toEqual([]);
    }, 300_000);
  }
});
