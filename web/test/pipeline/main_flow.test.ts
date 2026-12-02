// SPDX-License-Identifier: AGPL-3.0-only
// Smoke test of the raster main flow through converter.ts: image -> preview (P01-P06) and image -> 3MF
// (S01-S12), with the fixture image common/images/photo.png and LUT common/luts/rybw4.npy. It checks that every step runs (no NotPortedError, no
// ctx.error) and that a 3MF file is written; the values of each step are compared in the step tests.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { convertImageTo3d, generateFinalModel, generatePreviewCached } from "../../src/core/converter.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { initImageCodec } from "../../src/wasm/imagecodec.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);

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

const BASE = {
  image_path: "images/photo.png", lut_path: "luts/rybw4.npy", target_width_mm: 12, color_mode: "4-Color (RYBW)",
  modeling_mode: "high-fidelity", quantize_colors: 48,
};

test("image -> preview", async () => {
  const [display, cache, status] = await generatePreviewCached(BASE);
  expect(status).not.toMatch(/^\[P\d\d\]/);
  expect(display).not.toBeNull();
  expect(cache).not.toBeNull();
}, 120_000);

test.each(["convertImageTo3d", "generateFinalModel"])("image -> 3MF with %s", async (entry) => {
  const params = {
    ...BASE, spacer_thick: 1.2, structure_mode: "双面", add_loop: false, loop_width: 4, loop_length: 8,
    loop_hole: 2.5, loop_pos: null,
  };
  const result = entry === "convertImageTo3d" ? await convertImageTo3d(params) : await generateFinalModel(params);
  expect(result[3]).not.toMatch(/^\[S\d\d\]|ERROR/);
  expect(typeof result[0]).toBe("string");
  const bytes = await readFileBytes(result[0] as string);
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b]);
}, 300_000);
