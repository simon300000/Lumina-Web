// SPDX-License-Identifier: AGPL-3.0-only
// Tests of run() in core/pipeline/s03_color_replacement.ts (and of the replay of replacement_regions in P03).
//
// Level E, with no tolerance: values, shape and dtype of matched_rgb, material_matrix and height_identity_rgb,
// whether material_matrix is the array that was given and what that array holds afterwards (upstream writes
// recipes into it), and the error class and text.
// - The raster cases (tests/fixtures/raster, generate steps): S03 without edits, after the saved S02.
// - Edits (tests/fixtures/rasterpipe/s03, tools/oracle/gen_rasterpipe_s03.py): global and region
//   replacements, the three path overrides and an authoritative material matrix. The processor is
//   LuminaImageProcessor.create with common/luts/rybw4.npy, stored as luts/rybw4.npy. The .npy files of the
//   paths are written to storage; "missing" is a path that does not exist.
// Not covered (NotPortedError): edit_projection, a material archive with dynamic layers, and
// replacement records with a source_scope. Material-archive replacements are in archive_branch.test.ts.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { LuminaImageProcessor } from "../../src/core/image_processing.ts";
import { NotPortedError } from "../../src/core/pipeline/not_ported.ts";
import { run as runS03, resolveReplayedColorReplacementJobs } from "../../src/core/pipeline/s03_color_replacement.ts";
import { openFileWriter, writeFile } from "../../src/engine/storage.ts";
import { loadNpz, saveNpy } from "../../src/lib/npy.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const cv = await loadOpenCV();

const image = ({ data, shape }: { data: any; shape: number[] }) =>
  ({ data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 });

describe("S03 without edits, after the saved S02 of the raster cases", () => {
  const CASES = [
    "hifi_bw_outline_loop", "hifi_cmyw4_alpha_single", "hifi_cmyw6_photo", "hifi_ext5_alpha",
    "hifi_fully_transparent", "hifi_keyed_no_cleanup", "hifi_max8_hue", "hifi_merged_constrained",
    "hifi_model_package", "hifi_rybw4_photo", "hifi_rybw6_dynamic_range", "hifi_svg_shapes",
    "pixel_bw_single", "pixel_cmyw4_remap", "pixel_ext5_one_pixel", "pixel_max8_coating", "pixel_rybw4",
    "pixel_rybw6_photo",
  ];
  test.each(CASES)("%s", async (name) => {
    const { steps } = json(`raster/${name}.json`).generate;
    const npz = loadNpz(new Uint8Array(readFileSync(new URL(`raster/${name}.npz`, fixtures))));
    const changed = (step: string) => steps.find((s: any) => s.step === step).changed;
    const array = (ref: { array: string }) => npz.get(ref.array) as any;
    const s02 = changed("S02");
    const ctx: Record<string, any> = {
      ...changed("input"), ...changed("S01"), ...s02,
      matched_rgb: image(array(s02.matched_rgb)),
      material_matrix: array(s02.material_matrix),
      mask_solid: array(s02.mask_solid),
      processor: null,
    };
    const { matched_rgb: matched, material_matrix: material } = ctx;
    const before = Object.keys(ctx);
    const result = await runS03(ctx);
    expect(result).toBe(ctx);
    expect(ctx.matched_rgb).toBe(matched);
    expect(ctx.material_matrix).toBe(material);
    const expected = changed("S03");
    expect(Object.keys(ctx).filter((k) => !before.includes(k))).toEqual([...Object.keys(expected), "_hifi_timings"]);
    expect(ctx.height_identity_rgb).toEqual(image(array(expected.height_identity_rgb)));
    expect(ctx.height_identity_rgb.data).not.toBe(matched.data);
    expect(typeof ctx._hifi_timings.color_replace_s).toBe("number");
  });
});

describe("S03 with edits", async () => {
  const reference = json("rasterpipe/s03/cases.json");
  const npz = loadNpz(new Uint8Array(readFileSync(new URL("rasterpipe/s03/arrays.npz", fixtures))));
  /** A copy of a saved array with its dtype: bool arrays are stored as 0 and 1. */
  const array = (ref: { array: string; dtype: string }) => {
    const { shape, data } = npz.get(ref.array) as any;
    return { dtype: ref.dtype, shape: [...shape], data: data.slice() } as any;
  };
  const isRef = (v: any) => v !== null && typeof v === "object" && typeof v.array === "string" && typeof v.dtype === "string";
  /** Saved edits: arrays (masks) become ImageArrays. */
  const edits = (value: any): any => {
    if (isRef(value)) return image(array(value));
    if (Array.isArray(value)) return value.map(edits);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, edits(v)]));
    return value;
  };

  const writer = await openFileWriter(`luts/rybw4.npy`);
  writer.write(new Uint8Array(readFileSync(new URL(reference.lut, fixtures))));
  await writer.close();
  const processor = await LuminaImageProcessor.create(cv, { lut_path: "luts/rybw4.npy", color_mode: reference.color_mode });

  for (const c of reference.cases as any[]) test(c.name, async () => {
    const materialIn = array(c.material);
    const ctx: Record<string, any> = {
      matched_rgb: image(array(reference.matched)), material_matrix: materialIn, mask_solid: array(reference.solid),
      quantized_image: image(array(reference.quantized)), processor: c.with_processor ? processor : null,
      lut_metadata: null, color_layers: 5, layer_height_mm: 0.08,
    };
    for (const [key, file] of Object.entries<any>(c.files)) {
      ctx[key] = file === "missing" ? `luts/missing_${key}.npy` : await writeFile(saveNpy(array(file)), ".npy");
    }
    Object.assign(ctx, edits(c.edits));
    let thrown: any;
    try {
      await runS03(ctx);
    } catch (error) {
      thrown = error;
    }
    if (c.error) {
      expect(thrown?.name).toBe(c.error.type);
      expect(thrown.message).toBe(c.error.message);
      return;
    }
    if (thrown) throw thrown;
    const { result } = c;
    expect(ctx.matched_rgb).toEqual(image(array(result.matched_rgb)));
    expect(ctx.height_identity_rgb).toEqual(image(array(result.height_identity_rgb)));
    expect(ctx.material_matrix).toEqual(array(result.material_matrix));
    expect(ctx.material_matrix === materialIn).toBe(result.material_is_input);
    expect(materialIn).toEqual(array(result.input_material_after));
  });

  const first = image(array(reference.matched)).data;
  const hex = "#" + Array.from(first.subarray(0, 3), (v: number) => v.toString(16).padStart(2, "0")).join("");

  test("the mask items of replacement_regions are not replayed as colours", () => {
    const records = edits(reference.cases.find((c: any) => c.name === "replacement_regions").edits.replacement_regions);
    const jobs = resolveReplayedColorReplacementJobs(
      records, image(array(reference.matched)), image(array(reference.quantized)), array(reference.solid),
    );
    expect(jobs.map(([target]) => target)).toEqual(["#ff00ff", "#00ffff"]);
  });

  test.each([
    ["edit_projection", { edit_projection: { mode: "delta", source_shape: [12, 16] } }],
    ["a material archive with dynamic layers", {
      material_source: "material_archive", _material_params: [{}], material_dynamic_layer_count_enabled: true,
      color_replacements: { [hex]: "#ffffff" },
    }],
    ["a source_scope", { replacement_regions: [{ matched: hex, replacement: "#ffffff", source_scope: {} }] }],
  ])("%s is not ported", async (_, extra) => {
    const ctx = {
      matched_rgb: image(array(reference.matched)), material_matrix: array(reference.cases[0].material),
      mask_solid: array(reference.solid), processor, ...extra,
    };
    await expect(runS03(ctx)).rejects.toThrow(NotPortedError);
  });
});
