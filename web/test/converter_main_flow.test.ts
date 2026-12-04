// SPDX-License-Identifier: AGPL-3.0-only
// Smoke test of the converter compute tasks of the raster main flow: worker_generate_preview, the segmented
// preview GLB and worker_generate_model, with the fixture image common/images/photo.png and LUT
// common/luts/rybw4.npy. It checks that each task runs and writes its files; the values are compared in the
// step tests and the route tests.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import {
  type PreviewWorkerParams, workerBuildPreviewGlb, workerGenerateModel, workerGeneratePreview,
} from "../src/api/workers/converter_workers";
import { setLogSink } from "../src/api/structured_logging";
import { loadRecipeOverrideMasks, saveRecipeOverrideMasks } from "../src/core/recipe_override_masks";
import {
  ConverterSourceValidationError, SOURCE_SVG_INVALID_ERROR, validateConverterSource,
} from "../src/api/routers/converter/source_validation";
import { openFileWriter, readFileBytes, writeFile } from "../src/engine/storage";
import type { NpyArray } from "../src/lib/npy";
import { initImageCodec } from "../src/wasm/imagecodec";
import { installMachineRegistry } from "./support/threemf_package";

const fixtures = new URL("../../tests/fixtures/", import.meta.url);

beforeAll(async () => {
  await initImageCodec();
  installMachineRegistry();
  for (const [from, to] of [["common/luts/", "luts"], ["common/images/", "images"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

const PREVIEW: PreviewWorkerParams = {
  image_path: "images/photo.png", lut_path: "luts/rybw4.npy", target_width_mm: 12, color_mode: "4-Color (RYBW)",
  modeling_mode: "high-fidelity", color_layers: null, layer_height_mm: null, quantize_colors: 48,
  enable_cleanup: true, enable_outline: false, outline_width: 2, is_dark: true, model_enable: false,
  model_only: false, model_threshold: null, model_margin: null, hue_weight: 0, chroma_gate: 15,
  use_lut_constrained: false, material_source: "lut", selected_materials: null, material_layer_count: null,
  material_layer_height_mm: null, material_grid_resolution: null, auto_dynamic_range: false,
  high_precision_3d_preview: false, svg_pixels_per_mm: 10, replacement_regions: null,
  material_backing_material_index: null, material_dynamic_layer_count_enabled: false, material_min_layer_count: 5,
  material_max_layer_count: 10, material_delta_e00_tolerance: 0.5, svg_hole_compensation_enabled: false,
  svg_hole_max_area_mm2: 0.5, svg_hole_max_width_mm: 0.1, materials_dir: null,
};

const isZip = async (path: string | null) => {
  expect(typeof path).toBe("string");
  expect([...(await readFileBytes(path!)).subarray(0, 2)]).toEqual([0x50, 0x4b]);
};

test("preview, segmented GLB and 3MF tasks", async () => {
  const preview = await workerGeneratePreview(PREVIEW);
  expect(preview.status_msg).not.toMatch(/^\[P\d\d\]|ERROR/);
  expect(preview.cache_artifact_ref).not.toBeNull();

  const glb = await workerBuildPreviewGlb({
    sessionId: "s", cache: preview.cache_artifact_ref as never, outputPath: "out/preview.glb",
    ownsVectorSource: false, recent: null,
  });
  expect(glb.path).toBe("out/preview.glb");
  expect(new TextDecoder().decode((await readFileBytes(glb.path!)).subarray(0, 4))).toBe("glTF");
  expect(glb.has_color_contours).toBe(true);

  const events: string[] = [];
  setLogSink((text: string) => events.push(JSON.parse(text).event));
  let model;
  try {
    model = await workerGenerateModel({
      image_path: PREVIEW.image_path, lut_path: PREVIEW.lut_path,
      params: { target_width_mm: 12, color_mode: "4-Color (RYBW)", modeling_mode: "high-fidelity", spacer_thick: 1.2,
        structure_mode: "双面", add_loop: false, loop_width: 4, loop_length: 8, loop_hole: 2.5, loop_pos: null },
    });
  } finally {
    setLogSink(() => {});
  }
  expect(model.status_msg).not.toMatch(/^\[S\d\d\]|ERROR/);
  await isZip(model.threemf_path);
  // S10 writes its report (S02 hands matched_rgb on as an ImageArray), and the preview GLB of /generate (S11,
  // with S02's { dtype, shape, data } mask_solid) has upstream's backing plate, as the preview GLB does.
  expect(events).not.toContain("s10_color_recipe_report_failed");
  const glbJson = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(
    bytes.subarray(20, 20 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true)),
  ));
  const nodeNames = (bytes: Uint8Array) => glbJson(bytes).nodes.map((node: { name?: string }) => node.name);
  expect(nodeNames(await readFileBytes(glb.path!))).toContain("backing_plate");
  expect(nodeNames(await readFileBytes(model.glb_path!))).toContain("backing_plate");
}, 300_000);

test("recipe override mask files keep any region_id", () => {
  const ids = ["r1", "a/b", "..", "", "颜色", "\ud800x", "__proto__"];
  const mask = { dtype: "bool", shape: [1, 2], data: new Uint8Array([1, 0]) } as NpyArray;
  const back = loadRecipeOverrideMasks(saveRecipeOverrideMasks(new Map(ids.map((id) => [id, mask]))));
  expect([...back.keys()]).toEqual(ids);
  expect([...back.values()].every((value) => value.dtype === "bool" && [...value.data] + "" === "1,0")).toBe(true);
});

test("SVG uploads must parse and have an svg root (_validate_svg_document)", async () => {
  const check = async (text: string) => {
    const path = await writeFile(text, ".svg");
    try {
      await validateConverterSource(path);
      return "ok";
    } catch (error) {
      if (!(error instanceof ConverterSourceValidationError)) throw error;
      return error.error_code;
    }
  };
  expect(await check("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"2\" height=\"2\"/>")).toBe("ok");
  expect(await check("<?xml version=\"1.0\"?><svg><rect/></svg>")).toBe("ok");
  for (const bad of ["", "<svg>", "<html><svg/></html>", "<x:svg xmlns:x=\"urn:other\"/>", "not xml"]) {
    expect(await check(bad), bad).toBe(SOURCE_SVG_INVALID_ERROR);
  }
});
