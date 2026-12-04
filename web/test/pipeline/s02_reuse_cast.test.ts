// SPDX-License-Identifier: AGPL-3.0-only
// S02 reusing preview arrays whose matched_rgb is not uint8 (core/pipeline/s02_image_processing.py,
// _load_reused_preview_analysis: matched_rgb.astype(np.uint8) when reuse is not required). The expected bytes are
// NumPy's casts as checked in casts.test.ts (integers keep their low 8 bits; floats are truncated to int32, then
// keep their low 8 bits). Expectations from reading upstream, no oracle run.
import { expect, test } from "vitest";
import { run as runS02 } from "../../src/core/pipeline/s02_image_processing.ts";
import { writeFile } from "../../src/engine/storage.ts";
import { saveNpy } from "../../src/lib/npy.ts";

async function reuse(matched: any) {
  const ctx: Record<string, any> = {
    material_source: "material_archive", reuse_preview_analysis: true, target_width_mm: 10, modeling_mode: "high-fidelity",
    matched_rgb_path: await writeFile(saveNpy(matched), ".npy"),
    mask_solid_path: await writeFile(saveNpy({ dtype: "bool", shape: [1, 1], data: Uint8Array.of(1) }), ".npy"),
    material_matrix_path: await writeFile(saveNpy({ dtype: "int32", shape: [1, 1, 2], data: Int32Array.of(0, 1) }), ".npy"),
  };
  await runS02(ctx);
  return ctx.matched_rgb;
}

test("an int16 matched_rgb keeps its low 8 bits", async () => {
  const image = await reuse({ dtype: "int16", shape: [1, 1, 3], data: Int16Array.of(-1, 300, 5) });
  expect([image.height, image.width, image.channels, [...image.data]]).toEqual([1, 1, 3, [255, 44, 5]]);
});

test("a float32 matched_rgb is truncated, then keeps its low 8 bits", async () => {
  const image = await reuse({ dtype: "float32", shape: [1, 1, 3], data: Float32Array.of(1.9, -1.5, 256.7) });
  expect([...image.data]).toEqual([1, 255, 0]);
});
