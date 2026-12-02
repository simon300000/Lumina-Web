// SPDX-License-Identifier: AGPL-3.0-only
// Smoke test of the analytic Vector preview GLB in the compute task (async_glb.py:_build_preview_glb): an SVG preview
// with worker_generate_preview, then the preview GLB task. With the session owning the parse/clip cache file the GLB
// comes from core/pipeline/vector_glb_preview.ts; without it the segmented renderer is used with the reason
// "source_unavailable". The GLB itself is compared in test/core/vector_glb_preview.test.ts.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { type PreviewWorkerParams, workerBuildPreviewGlb, workerGeneratePreview } from "../src/api/workers/converter_workers";
import { openFileWriter, readFileBytes } from "../src/engine/storage";
import { initImageCodec } from "../src/wasm/imagecodec";
import { installMachineRegistry } from "./support/threemf_package";

const fixtures = new URL("../../tests/fixtures/", import.meta.url);

beforeAll(async () => {
  await initImageCodec();
  installMachineRegistry();
  for (const [from, to] of [["common/luts/", "luts"], ["common/svg/", "svg"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

const PREVIEW: PreviewWorkerParams = {
  image_path: "svg/basic_shapes.svg", lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)",
  modeling_mode: "vector", color_layers: null, layer_height_mm: null, quantize_colors: 48,
  enable_cleanup: true, enable_outline: false, outline_width: 2, is_dark: true, model_enable: false,
  model_only: false, model_threshold: null, model_margin: null, hue_weight: 0, chroma_gate: 15,
  use_lut_constrained: false, material_source: "lut", selected_materials: null, material_layer_count: null,
  material_layer_height_mm: null, material_grid_resolution: null, auto_dynamic_range: false,
  high_precision_3d_preview: false, svg_pixels_per_mm: 10, replacement_regions: null,
  material_backing_material_index: null, material_dynamic_layer_count_enabled: false, material_min_layer_count: 5,
  material_max_layer_count: 10, material_delta_e00_tolerance: 0.5, svg_hole_compensation_enabled: false,
  svg_hole_max_area_mm2: 0.5, svg_hole_max_width_mm: 0.1, materials_dir: null,
};

const glbJson = async (path: string) => {
  const bytes = await readFileBytes(path);
  expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("glTF");
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)));
};

test("the preview GLB of an SVG is analytic when the session owns its source", async () => {
  const preview = await workerGeneratePreview(PREVIEW);
  expect(preview.status_msg).not.toMatch(/^\[P\d\d\]|ERROR/);
  expect(preview.vector_parse_clip_cache_path).toEqual(expect.any(String));
  // The preview route records the file in the cache metadata (preview.ts) before it schedules the GLB.
  const ref = preview.cache_artifact_ref as unknown as { metadata: Record<string, unknown> };
  const cache = { ...ref, metadata: { ...ref.metadata, vector_parse_clip_cache_path: preview.vector_parse_clip_cache_path } } as never;

  const analytic = await workerBuildPreviewGlb({
    sessionId: "s", cache, outputPath: "out/analytic.glb", ownsVectorSource: true, recent: null,
  });
  expect([analytic.renderer, analytic.fallback_reason, analytic.path]).toEqual(["vector_analytic", null, "out/analytic.glb"]);
  expect(analytic.has_color_contours).toBe(true);
  const tree = await glbJson(analytic.path!);
  expect(tree.extensionsUsed).toEqual(["KHR_mesh_quantization"]);
  expect(tree.meshes.map((mesh: { name: string }) => mesh.name)).toEqual([
    "color_e02e40", "color_4b54bd", "color_fcdd3c", "color_91a175", "color_794397", "backing_plate", "preview_canvas_bounds",
  ]);

  const again = await workerBuildPreviewGlb({
    sessionId: "s", cache, outputPath: "out/again.glb", ownsVectorSource: true,
    recent: { key: analytic.key!, path: analytic.path!, colorContours: analytic.color_contours },
  });
  expect([again.renderer, again.reused]).toEqual(["vector_analytic", true]);

  const segmented = await workerBuildPreviewGlb({
    sessionId: "s", cache, outputPath: "out/segmented.glb", ownsVectorSource: false, recent: null,
  });
  expect([segmented.renderer, segmented.fallback_reason]).toEqual(["segmented", "source_unavailable"]);
}, 300_000);
