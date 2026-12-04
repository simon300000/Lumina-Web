// SPDX-License-Identifier: AGPL-3.0-only
// Tests of S03's edit projection (ctx.edit_projection, modes "delta" and "recipe_masks", also projected recipe
// override masks) and of replacement records with a source_scope (resolveReplayedColorReplacementJobs) against
// tests/fixtures/rasterpipe/s03_projection (tools/oracle/gen_rasterpipe_s03_projection.py, upstream ec3df716).
// Rules (level E, no tolerance), fixed before the Web results were seen:
// - run: matched_rgb, material_matrix and height_identity_rgb afterwards with shape, dtype and every element; or
//   the error class and message.
// - resolveReplayedColorReplacementJobs: the number of jobs, each target hex, and each mask (shape and every
//   element); or the error class and message.
// - Paths: "missing" is a path that does not exist in storage, "garbage" a file that is not an npy. Recipe override
//   masks, a pickle upstream, are written with converterapi's saveRecipeOverrideMasks (.npz); bool arrays keep
//   their dtype, others (a uint8 mask) theirs. The LUT metadata comes from LUTManager.loadLutWithMetadata.
// - A tuple source_shape upstream is a list in cases.json (both are accepted upstream).
// No known differences. Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { resolveReplayedColorReplacementJobs, run as runS03 } from "../../src/core/pipeline/s03_color_replacement.ts";
import { saveRecipeOverrideMasks } from "../../src/core/recipe_override_masks.ts";
import { openFileWriter, writeFile } from "../../src/engine/storage.ts";
import { loadNpz, saveNpy } from "../../src/lib/npy.ts";
import { LUTManager } from "../../src/utils/lut_manager.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("rasterpipe/s03_projection/cases.json", fixtures), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/s03_projection/arrays.npz", fixtures))));

type Ref = { array: string; dtype: string; shape: number[] };
/** A copy of a saved array with its dtype; bool arrays are stored as 0 and 1. */
const array = (ref: Ref) => {
  const { shape, data } = npz.get(ref.array) as any;
  expect(shape).toEqual(ref.shape);
  return { dtype: ref.dtype, shape: [...shape], data: data.slice() } as any;
};
const image = ({ data, shape }: { data: any; shape: number[] }) =>
  ({ data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 });

/** [dtype, shape, elements] of a Web array: ImageArrays are uint8, NdArrays carry their dtype. */
function described(value: any): [string, number[], number[]] {
  if (typeof value?.dtype === "string") return [value.dtype, value.shape, Array.from(value.data, Number)];
  return ["uint8", [value.height, value.width, value.channels], Array.from(value.data as Uint8Array)];
}
function expectArray(web: any, ref: Ref, label: string): void {
  const want = array(ref);
  const [dtype, shape, data] = described(web);
  expect([dtype, shape], label).toEqual([ref.dtype, ref.shape]);
  const expected = Array.from(want.data, Number);
  const first = data.findIndex((v, i) => v !== expected[i]);
  expect(first, `${label}: first differing element`).toBe(-1);
}

let metadata: unknown;
beforeAll(async () => {
  const writer = await openFileWriter("luts/rybw4.npy");
  writer.write(new Uint8Array(readFileSync(new URL("common/luts/rybw4.npy", fixtures))));
  await writer.close();
  metadata = (await LUTManager.loadLutWithMetadata("luts/rybw4.npy")).metadata;
});

describe("S03 run with edit_projection", () => {
  test.each(reference.runs.map((c: any) => [c.name, c]) as [string, any][])("%s", async (_name, c: any) => {
    const ctx: Record<string, any> = {
      ...structuredClone(c.inputs),
      matched_rgb: image(array(c.arrays.matched_rgb)),
      material_matrix: array(c.arrays.material_matrix),
      mask_solid: array(c.arrays.mask_solid),
      processor: null,
      lut_metadata: c.lut ? metadata : null,
    };
    for (const [key, value] of Object.entries(c.paths) as [string, any][]) {
      if (value === "missing") ctx[`${key}_path`] = `tmp/missing_${key}.npy`;
      else if (value === "garbage") ctx[`${key}_path`] = await writeFile(new TextEncoder().encode("not an npy file"), ".npy");
      else ctx[`${key}_path`] = await writeFile(saveNpy(array(value)), ".npy");
    }
    if (c.masks !== null) {
      const masks = new Map(c.masks.map(([id, ref]: [string, Ref]) => [id, array(ref)]));
      ctx.recipe_override_masks_path = await writeFile(saveRecipeOverrideMasks(masks as any), ".npz");
    }
    const thrown = await runS03(ctx).then(() => null, (error: Error) => error);
    if (c.error) {
      expect([thrown?.name, thrown?.message]).toEqual([c.error.type, c.error.message]);
      return;
    }
    if (thrown) throw thrown;
    for (const key of ["matched_rgb", "material_matrix", "height_identity_rgb"]) {
      expectArray(ctx[key], c.result[key], key);
    }
  });
});

describe("resolveReplayedColorReplacementJobs with source_scope", () => {
  test.each(reference.scopes.map((c: any) => [c.name, c]) as [string, any][])("%s", (_name, c: any) => {
    const call = () => resolveReplayedColorReplacementJobs(
      structuredClone(c.records), image(array(c.matched)), c.quantized === null ? null : image(array(c.quantized)),
      c.solid === null ? null : array(c.solid),
    );
    if (c.error) {
      let thrown: any = null;
      try {
        call();
      } catch (error) {
        thrown = error;
      }
      expect([thrown?.name, thrown?.message]).toEqual([c.error.type, c.error.message]);
      return;
    }
    const jobs = call();
    expect(jobs.length).toBe(c.result.length);
    c.result.forEach(([hex, ref]: [string, Ref], i: number) => {
      expect(jobs[i]![0]).toBe(hex);
      const mask = jobs[i]![1];
      expect(mask.length, `job ${i} mask size`).toBe(ref.shape[0]! * ref.shape[1]!);
      expectArray({ dtype: "bool", shape: ref.shape, data: mask }, ref, `job ${i} mask`);
    });
  });
});
