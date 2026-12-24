// SPDX-License-Identifier: AGPL-3.0-only
// Tests of s12_result_assembly.ts. The expected values come from reading core/pipeline/s12_result_assembly.py
// of upstream ec3df716 (no reference run): the message, the result tuple, the label of the loop, and one count
// of "conversions" per call. Floats use Python's ":.1f", which rounds the exact binary value half to even.
import { beforeEach, expect, test } from "vitest";
import { run } from "../../src/core/pipeline/s12_result_assembly.ts";
import { KeyError } from "../../src/engine/errors.ts";
import { Stats } from "../../src/utils/stats.ts";

const base = () => ({
  out_path: "model.3mf", mode_info: { mode: "high-fidelity" }, target_w: 120, target_h: 90,
  slot_names: ["White", "Red", "Yellow"],
});

beforeEach(async () => {
  await Stats.resetAll();
});

test("the message and result", async () => {
  const ctx = await run({ ...base(), glb_path: "preview.glb", preview_img: "image", color_recipe_path: "recipe.txt" });
  expect(ctx.result_tuple).toEqual([
    "model.3mf", "preview.glb", "image", "Conversion complete (High-Fidelity)! Resolution: 120x90px", "recipe.txt",
  ]);
  expect((await Stats.getAll()).conversions).toBe(1);
  await run({ ...base(), mode_info: { mode: "pixel" } });
  expect((await Stats.getAll()).conversions).toBe(2);
});

test("heightmap, loop and a simplified preview", async () => {
  const ctx = await run({
    ...base(), target_w: 1000, target_h: 600, glb_path: "p.glb",
    heightmap_stats: { min_mm: 0.25, max_mm: 2.35, avg_mm: 1.05 },
    loop_added: true, loop_info: { color_id: 2 },
  });
  // 0.25 -> 0.2 (half to even), 2.35 -> 2.4 and 1.05 -> 1.1 (their binary values are slightly above)
  expect(ctx.result_tuple[3]).toBe(
    "Conversion complete (High-Fidelity)! Resolution: 1000x600px | Heightmap: 0.2mm ~ 2.4mm (avg 1.1mm)" +
      " | Loop: Yellow | 3D preview simplified",
  );
});

test("a cloisonné preview is not simplified", async () => {
  const ctx = await run({ ...base(), target_w: 1000, target_h: 600, glb_path: "p.glb", cloisonne_parts_built: true });
  expect(ctx.result_tuple[3]).toBe("Conversion complete (High-Fidelity)! Resolution: 1000x600px");
});

test.each([
  [{ material_name: "  Gold  ", color_id: 1 }, "Gold"],
  [{ color_id: 7 }, "Material 7"],
  [{ color_id: -1 }, "Material -1"],
  [{ color_id: "x" }, "Material x"],
  [{}, "Material unknown"],
  [{ color_id: null }, "Material None"],
])("loop label %j", async (loopInfo, label) => {
  const ctx = await run({ ...base(), loop_added: true, loop_info: loopInfo });
  expect(ctx.result_tuple[3]).toMatch(new RegExp(` \\| Loop: ${label}$`));
});

test("a missing required key", async () => {
  const { out_path: _, ...ctx } = base();
  await expect(run(ctx)).rejects.toThrow(KeyError);
});
