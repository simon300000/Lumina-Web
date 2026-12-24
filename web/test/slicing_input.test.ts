// SPDX-License-Identifier: AGPL-3.0-only
// The input of the Bambu Studio slicing test (tools/oracle/gen_slicing_input.py). The rules are those of
// bambu_3mf_writer.test.ts: identical content, except that PNG files are compared as pixels.
// With LUMINA_WRITE_SLICING_INPUT=1, this also writes build/bambu/input/web.3mf for tools/slicer/bambu.sh.
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readFileBytes } from "../src/engine/storage";
import { exportSceneWithSlicerMetadata } from "../src/utils/slicer_3mf_writer.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import { fixtureText } from "./support/threemf.ts";
import { METADATA_DATE, buildScene, describePackage, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

it("exports the same slicing input as the original", async () => {
  const item = JSON.parse(fixtureText("slicing/input.json"));
  const { options } = item;
  installMachineRegistry();
  await loadFatcat();
  const uuids = fixedUuids();
  const path = await exportSceneWithSlicerMetadata({
    scene: buildScene(item.scene),
    outputPath: item.file_name,
    slotNames: options.slot_names,
    previewColors: new Map(options.preview_colors),
    materialTypes: new Map(Object.entries<string>(options.material_types)),
    printerId: options.printer_id,
    slicer: options.slicer,
    nozzleSize: options.nozzle_size,
    deviceProfileId: options.device_profile_id,
    buildPlateId: options.build_plate_id,
    baseHeightMm: options.base_height_mm,
    colorHeightMm: options.color_height_mm,
    faceOrientation: options.face_orientation,
    settings: options.settings,
    uuid4: uuids.next, metadataDate: METADATA_DATE,
  });
  const payload = await readFileBytes(path);
  expect(await describePackage(payload)).toEqual(item.expected);
  expect(uuids.count()).toBe(item.uuid_count);
  if (process.env.LUMINA_WRITE_SLICING_INPUT === "1") {
    const folder = new URL("../../build/bambu/input/", import.meta.url);
    mkdirSync(folder, { recursive: true });
    // "wx" never replaces an existing file.
    writeFileSync(new URL("web.3mf", folder), payload, { flag: "wx" });
  }
});
