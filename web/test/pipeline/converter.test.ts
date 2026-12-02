// SPDX-License-Identifier: AGPL-3.0-only
// Tests of the entry points in converter.ts. The expectations come from reading core/converter.py of
// upstream ec3df716. The pipeline steps are tested in their own files.
import { expect, test } from "vitest";
import { convertImageTo3d, generatePreviewCached } from "../../src/core/converter.ts";

const REQUIRED = {
  image_path: "a.png", lut_path: "lut.npy", target_width_mm: 60, spacer_thick: 1.2, structure_mode: "双面",
  color_mode: "4-Color (RYBW)", add_loop: false, loop_width: 4, loop_length: 8, loop_hole: 2.5, loop_pos: null,
};

test("parameters are checked like a Python call", async () => {
  const { image_path: _, ...missing } = REQUIRED;
  await expect(convertImageTo3d(missing)).rejects.toThrow(TypeError);
  await expect(convertImageTo3d({ ...REQUIRED, unknown_option: 1 } as never)).rejects.toThrow(TypeError);
  await expect(generatePreviewCached({ lut_path: "x" })).rejects.toThrow(TypeError);
});

test("pipeline errors are status messages", async () => {
  // modeling_mode defaults to vector, which needs an SVG.
  expect((await convertImageTo3d(REQUIRED))[3]).toMatch(/^⚠️ Vector Native mode requires SVG files!/);
  const preview = await generatePreviewCached({ image_path: "a.png", lut_path: "x", target_width_mm: 60, color_mode: "BW" });
  expect(preview.slice(0, 2)).toEqual([null, null]);
  expect(preview[2]).toMatch(/^\[P03\] /);
  // A material archive resolves its backing slot, then fails in S01 like any non-SVG vector input.
  expect((await convertImageTo3d({ ...REQUIRED, material_source: "material_archive" }))[3])
    .toMatch(/^⚠️ Vector Native mode requires SVG files!/);
  await expect(convertImageTo3d({ ...REQUIRED, material_source: "material_archive", material_backing_material_index: 1 }))
    .rejects.toThrow("material_backing_material_index requires selected_materials");
});

test("a pipeline error is returned as the status message", async () => {
  const result = await convertImageTo3d({ ...REQUIRED, svg_hole_compensation_enabled: true });
  expect(result.slice(0, 3)).toEqual([null, null, null]);
  expect(result[3]).toMatch(/^\[S01\] SVG hole compensation requires an SVG in vector mode/);
  expect(result[4]).toBeNull();
});
