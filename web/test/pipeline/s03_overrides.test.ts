// SPDX-License-Identifier: AGPL-3.0-only
// Tests of the recipe overrides of run() in core/pipeline/s03_color_replacement.ts against
// tests/fixtures/rasterpipe/s03_overrides (tools/oracle/gen_rasterpipe_s03_overrides.py, upstream e31d78c8).
//
// Level E, with no tolerance: matched_rgb, material_matrix (values, shape and dtype), slot_names,
// preview_colors, color_conf (keys and order) and cloisonne_recipe_mask, or the error class and message.
// Upstream reads the masks from a pickle; here the same masks are written with converterapi's
// saveRecipeOverrideMasks (.npz). "missing" is a path that does not exist and "corrupt" a file that is not an
// npz; both give no masks. The LUT metadata comes from LUTManager.loadLutWithMetadata of the fixture LUT.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { run as runS03 } from "../../src/core/pipeline/s03_color_replacement.ts";
import { saveRecipeOverrideMasks } from "../../src/core/recipe_override_masks.ts";
import { openFileWriter, writeFile } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { LUTManager } from "../../src/utils/lut_manager.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const { cases } = JSON.parse(readFileSync(new URL("rasterpipe/s03_overrides/cases.json", fixtures), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/s03_overrides/arrays.npz", fixtures))));

/** A copy of a saved array with its dtype; bool arrays are stored as 0 and 1. */
const array = (ref: { array: string; dtype: string }) => {
  const { shape, data } = npz.get(ref.array) as any;
  return { dtype: ref.dtype, shape: [...shape], data: data.slice() } as any;
};
const image = ({ data, shape }: { data: any; shape: number[] }) =>
  ({ data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 });
/** Saved dicts with int keys are lists of [key, value] pairs. */
const dict = (pairs: [unknown, unknown][]) => Object.fromEntries(pairs);
const pairs = (value: any): any =>
  value instanceof Map ? [...value].map(([k, v]) => [k, pairs(v)])
    : Array.isArray(value) ? value.map(pairs)
    : value !== null && typeof value === "object" ? Object.entries(value).map(([k, v]) => [/^\d+$/.test(k) ? Number(k) : k, pairs(v)])
    : value;

const metadata = new Map<string, unknown>();
beforeAll(async () => {
  for (const name of new Set<string>(cases.map((c: any) => c.lut).filter(Boolean))) {
    const writer = await openFileWriter(`luts/${name}`);
    writer.write(new Uint8Array(readFileSync(new URL(`common/luts/${name}`, fixtures))));
    await writer.close();
    metadata.set(name, (await LUTManager.loadLutWithMetadata(`luts/${name}`)).metadata);
  }
});

for (const c of cases as any[]) {
  test(c.name, async () => {
    const inputs = c.inputs;
    const ctx: Record<string, any> = {
      ...inputs,
      preview_colors: dict(inputs.preview_colors),
      color_conf: { ...inputs.color_conf, preview: dict(inputs.color_conf.preview) },
      matched_rgb: image(array(c.matched)), material_matrix: array(c.material), mask_solid: array(c.solid),
      processor: null,
      lut_metadata: c.lut ? metadata.get(c.lut) : null,
    };
    let masksPath: string;
    if (c.masks_file === "pickle") {
      masksPath = await writeFile(saveRecipeOverrideMasks(new Map(c.masks.map(([id, ref]: [string, any]) => [id, array(ref)]))), ".npz");
    } else if (c.masks_file === "corrupt") {
      masksPath = await writeFile(new TextEncoder().encode("not a pickle"), ".npz");
    } else {
      masksPath = "tmp/missing_masks.npz";
    }
    ctx.recipe_override_masks_path = masksPath;
    let thrown: any;
    try {
      await runS03(ctx);
    } catch (error) {
      thrown = error;
    }
    if (c.error) {
      expect([thrown?.name, thrown?.message]).toEqual([c.error.type, c.error.message]);
      return;
    }
    if (thrown) throw thrown;
    const r = c.result;
    expect(ctx.matched_rgb).toEqual(image(array(r.matched_rgb)));
    expect(ctx.material_matrix).toEqual(array(r.material_matrix));
    expect(ctx.slot_names).toEqual(r.slot_names);
    expect(pairs(ctx.preview_colors)).toEqual(r.preview_colors);
    expect({ ...ctx.color_conf, preview: pairs(ctx.color_conf.preview) }).toEqual(r.color_conf);
    expect(ctx.cloisonne_recipe_mask).toEqual(r.cloisonne_recipe_mask && image(array(r.cloisonne_recipe_mask)));
  });
}
