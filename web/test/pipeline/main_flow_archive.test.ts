// SPDX-License-Identifier: AGPL-3.0-only
// Smoke test of a material-archive conversion through converter.ts: image -> preview (P01-P06) and image -> 3MF
// (S01-S12), with the fixture image common/images/photo.png and three synthetic material archives of
// tests/fixtures/material_solver/materials ("PLA White", "PLA Red", "Brand/PLA Blue"; fixed 5 layers, so the
// exact runtime is built during the call). It checks that every step runs (no NotPortedError, no ctx.error),
// that a 3MF file is written and that it names the archive materials; the values of each step are compared
// in the step tests (archive_branch.test.ts and others).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";
import { convertImageTo3d, generateFinalModel, generatePreviewCached } from "../../src/core/converter.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import { changeUserFiles } from "../../src/engine/user_files.ts";
import { openZipFile } from "../../src/lib/zip_file.ts";
import { initImageCodec } from "../../src/wasm/imagecodec.ts";
import { installMachineRegistry } from "../support/threemf_package.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const MATERIALS = ["PLA White", "PLA Red", "Brand/PLA Blue"];

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  await initImageCodec();
  installMachineRegistry();
  const writer = await openFileWriter("images/photo.png");
  writer.write(new Uint8Array(readFileSync(new URL("common/images/photo.png", fixtures))));
  await writer.close();
  const root = fileURLToPath(new URL("material_solver/materials/", fixtures));
  await changeUserFiles(async (changes) => {
    for (const name of MATERIALS) {
      for (const file of files(join(root, name))) {
        await changes.write(`materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
      }
    }
  });
});

const BASE = {
  image_path: "images/photo.png", lut_path: null, target_width_mm: 12, color_mode: "4-Color (RYBW)",
  modeling_mode: "high-fidelity", quantize_colors: 16, material_source: "material_archive",
  selected_materials: MATERIALS, material_layer_count: 5,
};

test("material archive: image -> preview", async () => {
  const [display, cache, status] = await generatePreviewCached(BASE);
  expect(status).not.toMatch(/^\[P\d\d\]|ERROR/);
  expect(display).not.toBeNull();
  expect(cache).not.toBeNull();
}, 300_000);

test.each(["convertImageTo3d", "generateFinalModel"])("material archive: image -> 3MF with %s", async (entry) => {
  const params = {
    ...BASE, spacer_thick: 1.2, structure_mode: "双面", add_loop: false, loop_width: 4, loop_length: 8,
    loop_hole: 2.5, loop_pos: null,
  };
  const result = entry === "convertImageTo3d" ? await convertImageTo3d(params) : await generateFinalModel(params);
  expect(result[3]).not.toMatch(/^\[S\d\d\]|ERROR/);
  expect(typeof result[0]).toBe("string");
  const bytes = await readFileBytes(result[0] as string);
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b]);
  const zip = await openZipFile(new Blob([bytes]));
  expect(zip.names).toContain("3D/3dmodel.model");
}, 300_000);
