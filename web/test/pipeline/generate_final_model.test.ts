// SPDX-License-Identifier: AGPL-3.0-only
// generate_final_model (core/converter.py of upstream e31d78c8): what it passes to the pipeline. The
// expectations come from reading the upstream code; the pipeline itself is replaced here.
import { beforeEach, expect, test, vi } from "vitest";

const contexts = vi.hoisted(() => [] as Record<string, any>[]);
vi.mock("../../src/core/pipeline/coordinator.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/core/pipeline/coordinator.ts")>();
  return {
    ...original,
    runRasterPipeline: async (ctx: Record<string, any>) => {
      contexts.push(ctx);
      ctx.export_transform_metadata.x_mirrored = true;
      return { ...ctx, result_tuple: ["a.3mf", "a.glb", null, "[OK]", null] };
    },
  };
});
const { generateFinalModel } = await import("../../src/core/converter.ts");

const REQUIRED = {
  image_path: "a.png", lut_path: "lut.npy", target_width_mm: 60, spacer_thick: 1.2, structure_mode: "双面",
  color_mode: "4-Color (RYBW)", add_loop: false, loop_width: 4, loop_length: 8, loop_hole: 2.5, loop_pos: null,
};

beforeEach(() => { contexts.length = 0; });

test("defaults: blur 0, sigma 10, 64 colours, the backing colour from its name", async () => {
  const metadata: Record<string, unknown> = {};
  const result = await generateFinalModel({ ...REQUIRED, backing_color_name: "Blue", export_transform_metadata: metadata });
  expect(result).toEqual(["a.3mf", "a.glb", null, "[OK]", null]);
  const [ctx] = contexts;
  expect([ctx.blur_kernel, ctx.smooth_sigma, ctx.quantize_colors]).toEqual([0, 10, 64]);
  expect([ctx.backing_color_id, ctx.separate_backing_color_id, ctx.separate_backing]).toEqual([3, 3, false]);
  expect(ctx.color_height_map).toEqual({});
  expect(metadata).toEqual({ x_mirrored: true });
  expect("backing_color_name" in ctx).toBe(false);
});

test("a separate backing is -2; an unknown colour name is 0; an explicit separate id is kept", async () => {
  await generateFinalModel({ ...REQUIRED, separate_backing: true, backing_color_name: "Red", export_transform_metadata: {} });
  await generateFinalModel({ ...REQUIRED, backing_color_name: "Nope", separate_backing_color_id: 2, export_transform_metadata: {} });
  expect(contexts.map((ctx) => [ctx.backing_color_id, ctx.separate_backing_color_id, ctx.separate_backing]))
    .toEqual([[-2, 1, true], [0, 2, false]]);
});

test("parameters", async () => {
  await expect(generateFinalModel({ ...REQUIRED, blur_kernel: 3 } as never)).rejects.toThrow(TypeError);
  const { image_path: _, ...missing } = REQUIRED;
  await expect(generateFinalModel(missing)).rejects.toThrow(TypeError);
});

test("a material archive: the backing slot from its index or its white material", async () => {
  await generateFinalModel({
    ...REQUIRED, material_source: "material_archive", selected_materials: ["Black", "Jade White", "Red"],
    export_transform_metadata: {},
  });
  await generateFinalModel({
    ...REQUIRED, material_source: "material_archive", selected_materials: ["Black", "Jade White", "Red"],
    material_backing_material_index: 2, export_transform_metadata: {},
  });
  expect(contexts.map((ctx) => [ctx.backing_color_id, ctx.separate_backing_color_id])).toEqual([[1, 1], [2, 2]]);
  await expect(generateFinalModel({ ...REQUIRED, material_source: "material_archive", material_backing_material_index: 5 }))
    .rejects.toThrow("material_backing_material_index requires selected_materials");
});

test("an independent backing material gets the slot after the recipe materials", async () => {
  const archive = {
    ...REQUIRED, material_source: "material_archive", selected_materials: ["Black", "Red"],
    material_backing_material_index: 2, export_transform_metadata: {},
  };
  await generateFinalModel({ ...archive, material_backing_material_dir_name: "Jade White" });
  expect(contexts[0].backing_color_id).toBe(2);
  expect(contexts[0].selected_materials).toEqual(["Black", "Red"]);
  await expect(generateFinalModel({ ...archive, material_backing_material_dir_name: "Red" }))
    .rejects.toThrow("material_backing_material_index is outside selected_materials range");
});

test("the options of upstream e31d78c8 reach the pipeline, with its defaults", async () => {
  await generateFinalModel({ ...REQUIRED, export_transform_metadata: {} });
  expect(contexts[0]).toMatchObject({
    face_orientation: null, enable_inner_outline: null, inner_outline_width: 2, outline_through_backing: false,
    frame_crop: null, target_height_mm: null, cloisonne_fill_mode: "printed", cloisonne_wire_profile: "bevel",
    cloisonne_wire_source: "palette", cloisonne_wire_map_path: null, cloisonne_wire_map_box: null,
    cloisonne_tiled_export: false, cloisonne_wire_map_invert: false, cloisonne_enamel_mode: "auto",
    selected_material_revisions: null, embed_lumina_materials_metadata: true, material_backing_material_dir_name: null,
  });
  await generateFinalModel({ ...REQUIRED, face_orientation: "up", frame_crop: { a: 1 }, export_transform_metadata: {} });
  expect([contexts[1].face_orientation, contexts[1].frame_crop]).toEqual(["up", { a: 1 }]);
});
