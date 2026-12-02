// SPDX-License-Identifier: AGPL-3.0-only
//
// The SVG 3MF of the vector branch with a material archive (fixed layer count): one structured replacement record,
// and one region edit of the preview cache replayed with reuse_preview_analysis="required", through generateFinalModel
// (web/src/core/converter.ts) against generate_final_model of core/converter.py (block E). Rules fixed on 2026-12-02,
// before the reference was generated and before any Web result. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_material_3mf/{cases.json,arrays.npz} (tools/oracle/gen_vector_material_3mf.py).
// The Web writes the archives of tests/fixtures/material_solver/materials to the user's library as "materials/"
// (as material_archive_validation.test.ts does) and publishes the solver cache of tests/fixtures/vector_matchers (as
// vector_matchers.test.ts does), writes the region case's arrays as .npy files, and runs generateFinalModel with the
// same parameters.
//
// Each case: the error type and message when the original raised; otherwise the status and the 3MF rules of
// vector_branch.test.ts, unchanged.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFinalModel } from "../../src/core/converter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { publishLargeFile } from "../../src/engine/large_files.ts";
import { openFileWriter, readFileBytes, writeFile } from "../../src/engine/storage.ts";
import { changeUserFiles } from "../../src/engine/user_files.ts";
import { type NpyArray, loadNpz, saveNpy } from "../../src/lib/npy.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";
import { summarise3mf, threemfDifferences } from "./vector_3mf_summary.ts";

const fixtures = fileURLToPath(new URL("../../../tests/fixtures/", import.meta.url));
const reference = JSON.parse(readFileSync(join(fixtures, "vector_material_3mf/cases.json"), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(join(fixtures, "vector_material_3mf/arrays.npz"))));
const inputs = reference.inputs;

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  installMachineRegistry();
  const root = join(fixtures, "material_solver/materials");
  await changeUserFiles(async (changes) => {
    for (const file of files(root)) {
      await changes.write(`materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
    }
  });
  const cache = join(fixtures, "vector_matchers/cache_root/_solver_cache");
  for (const name of readdirSync(cache)) {
    await publishLargeFile(`solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(join(cache, name)))));
  }
  const writer = await openFileWriter("svg/basic_shapes.svg");
  writer.write(new Uint8Array(readFileSync(join(fixtures, "common/svg/basic_shapes.svg"))));
  await writer.close();
});
afterAll(() => disposeSvgCore());

describe("vector material 3MF", () => {
  it("has the expected references", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual(["3mf_material_replacement", "3mf_material_region_recolor"]);
  });

  for (const wanted of reference.cases) {
    it(wanted.name, async () => {
      const extra: Record<string, unknown> = {};
      if (wanted.replacement_regions) extra.replacement_regions = wanted.replacement_regions;
      if (wanted.inputs) {
        for (const [key, ref] of Object.entries(wanted.inputs as Record<string, string>)) {
          const path = `cache/material_${key}.npy`;
          const writer = await openFileWriter(path);
          writer.write(saveNpy(arrays.get(ref) as NpyArray));
          await writer.close();
          extra[`${key}_path`] = path;
        }
        extra.reuse_preview_analysis = "required";
      }
      let result: unknown[] | null = null;
      let error: unknown = null;
      try {
        result = await generateFinalModel({
          lut_path: "", target_width_mm: inputs.target_width_mm, color_mode: "4-Color (RYBW)", modeling_mode: "vector",
          quantize_colors: inputs.quantize_colors, image_path: "svg/basic_shapes.svg", spacer_thick: inputs.spacer_thick,
          structure_mode: inputs.structure_mode, add_loop: false, loop_width: 4.0, loop_length: 8.0, loop_hole: 2.5,
          loop_pos: null, material_source: inputs.material_source, selected_materials: inputs.selected_materials,
          material_layer_count: inputs.material_layer_count, material_layer_height_mm: inputs.material_layer_height_mm,
          material_grid_resolution: inputs.material_grid_resolution, ...extra,
        });
      } catch (caught) {
        error = caught;
      }
      if (wanted.error) {
        expect([(error as Error)?.name, (error as Error)?.message]).toEqual(wanted.error);
        return;
      }
      if (error) throw error;
      expect(result![3]).toBe(wanted.status);
      const summary = summarise3mf(await readFileBytes(result![0] as string));
      expect(threemfDifferences(summary, wanted.threemf, false)).toEqual([]);
    }, 300_000);
  }
});
