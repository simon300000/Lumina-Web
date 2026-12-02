// SPDX-License-Identifier: AGPL-3.0-only
// S04 (debug preview). Nothing reads the debug PNG, upstream or here, so there is no oracle reference for
// it: these tests check the rules of s04_debug_preview.py on a small synthetic case. The outline is one
// pixel wide, in black, on the border of each material region (cv2.drawContours with thickness 1), and the
// rest of the quantized image does not change.
import { describe, expect, test } from "vitest";
import { run, saveDebugPreview } from "../../src/core/pipeline/s04_debug_preview.ts";
import { readFileBytes } from "../../src/engine/storage.ts";
import { initImageCodec, openImageAsync } from "../../src/lib/pillow_open.ts";

await initImageCodec();

const [H, W] = [6, 8];
/** Material 0 on the left half, material 1 on the right half; one layer. Every pixel is solid. */
function inputs() {
  const quantized = { data: new Uint8Array(H * W * 3).fill(200), height: H, width: W, channels: 3 };
  const material = { dtype: "int32", shape: [H, W, 1], data: Int32Array.from({ length: H * W }, (_, i) => (i % W < 4 ? 0 : 1)) };
  const solid = { dtype: "bool", shape: [H, W], data: new Uint8Array(H * W).fill(1) };
  return { quantized, material, solid };
}

describe("S04", () => {
  test("the PNG is the quantized image with the outline of each material in black", async () => {
    const { quantized, material, solid } = inputs();
    const before = quantized.data.slice();
    const path = await saveDebugPreview({ quantized_image: quantized, num_colors: 1 }, material, solid,
      "dir/photo.v2.png", "High-Fidelity", 2);
    expect(quantized.data).toEqual(before);
    const image = (await openImageAsync(await readFileBytes(path))).toUint8Array();
    expect([image.height, image.width, image.channels]).toEqual([H, W, 3]);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const border = y === 0 || y === H - 1 || x === 0 || x === 3 || x === 4 || x === W - 1;
        const pixel = Array.from(image.data.subarray((y * W + x) * 3, (y * W + x) * 3 + 3));
        expect(pixel, `${y},${x}`).toEqual(border ? [0, 0, 0] : [200, 200, 200]);
      }
    }
  });

  test("only the high-fidelity mode with debug data saves a preview; the timing is always set", async () => {
    const { quantized, material, solid } = inputs();
    const base = { material_matrix: material, mask_solid: solid, image_path: "a.png", slot_names: ["A", "B"] };
    for (const ctx of [
      { ...base, debug_data: null, mode_info: { mode: "high-fidelity" } },
      { ...base, debug_data: { quantized_image: quantized, num_colors: 1 }, mode_info: { mode: "pixel" } },
      { ...base, debug_data: { quantized_image: quantized, num_colors: 1 }, mode_info: { mode: "high-fidelity" } },
    ]) {
      const result = await run({ ...ctx, _hifi_timings: { other: 1 } });
      expect(result._hifi_timings.other).toBe(1);
      expect(typeof result._hifi_timings.debug_preview_s).toBe("number");
    }
  });

  test("errors: a missing key is raised (the coordinator logs it), len(None) is only logged", async () => {
    const { quantized, material, solid } = inputs();
    const ctx = { debug_data: { quantized_image: quantized, num_colors: 1 }, mode_info: { mode: "high-fidelity" },
      material_matrix: material, mask_solid: solid, image_path: "a.png" };
    await expect(run({ ...ctx })).rejects.toThrow("slot_names");
    await expect(run({ ...ctx, slot_names: null })).resolves.toHaveProperty("_hifi_timings");
    await expect(run({ debug_data: null })).rejects.toThrow("mode_info");
  });
});
