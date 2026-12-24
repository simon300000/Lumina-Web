// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_recipe_swatch.py (the original core/material_recipe_swatch.py),
// tests/fixtures/material_recipe_swatch/expected.json.gz.
//
// Pass criteria, fixed before the implementation was written (all level E, exact):
// - Result: storage path present or null (compared as `<models>/` + the download file name, timestamp masked),
//   status message (timestamp masked); the legend image mode, size and SHA-256 of the raw pixels (every pixel
//   equal).
// - Raised errors: same Python type name and message.
// - Each call of export_scene_with_bambu_metadata: the arguments without the scene (output_path with the timestamp
//   masked), the scene (geometry names and order, float64 vertex bytes, int32 faces, distinct face colours,
//   string/number metadata) and the 3MF package as described by threemf_common.describe (entries, methods, times,
//   sizes and SHA-256, decoded PNG pixels) with the fixed UUIDs.
// - The legend uses ImageFont.load_default() on both sides (the reference replaced truetype("arial.ttf") by an
//   OSError; see the generator). Known difference, not tested: with Arial installed the original legend font
//   differs; this only changes the legend PNG.
import { beforeAll, expect, it, vi } from "vitest";
import { generateMaterialRecipeSwatch } from "../src/core/material_recipe_swatch.ts";
import { readFileBytes } from "../src/engine/storage.ts";
import { maskTimestamp, sha256 } from "./support/five_color.ts";
import { errorTypeOf } from "./support/threemf.ts";
import { installMachineRegistry } from "./support/threemf_package.ts";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const exports = vi.hoisted(() => ({ records: [] as any[] }));

vi.mock("../src/utils/bambu_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/bambu_3mf_writer.ts")>();
  const { describeScene, exporterKwargs } = await import("./support/five_color.ts");
  const { METADATA_DATE, describePackage, fixedUuids } = await import("./support/threemf_package.ts");
  const { readFileBytes: read } = await import("../src/engine/storage.ts");
  return {
    ...original,
    exportSceneWithBambuMetadata: async (options: any) => {
      const record: any = { scene: describeScene(options.scene), kwargs: exporterKwargs(options) };
      exports.records.push(record);
      const path = await original.exportSceneWithBambuMetadata({ ...options, uuid4: fixedUuids().next, metadataDate: METADATA_DATE });
      record.package = await describePackage(await read(path));
      return path;
    },
  };
});

const expected = JSON.parse(gunzipSync(readFileSync(
  new URL("../../tests/fixtures/material_recipe_swatch/expected.json.gz", import.meta.url),
)).toString("utf8")) as any;

beforeAll(() => {
  installMachineRegistry();
});

it.each((expected.swatch as any[]).map((c): [string, any] => [c.id, c]))("material recipe swatch %s", async (_id, c) => {
  exports.records.length = 0;
  const options: Record<string, unknown> = {
    blockSizeMm: c.kwargs.block_size_mm, gapMm: c.kwargs.gap_mm, cols: c.kwargs.cols,
    structureMode: c.kwargs.structure_mode, printerId: c.kwargs.printer_id, slicer: c.kwargs.slicer,
    nozzleSize: c.kwargs.nozzle_size, faceOrientation: c.kwargs.face_orientation,
  };
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
  // The reference fixes the file name time (it is written into the package).
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 0, 2, 3, 4, 5) });
  let outcome: any;
  try {
    const [path, legend, message, filename] = await generateMaterialRecipeSwatch(c.recipes, options);
    outcome = {
      result: {
        path: path === null ? null : `<models>/${maskTimestamp(filename!)}`,
        legend: legend === null ? null
          : [legend.mode, legend.width, legend.height, sha256(legend.load().data as Uint8Array)],
        message: maskTimestamp(message),
      },
    };
    if (path !== null) expect((await readFileBytes(path)).length).toBeGreaterThan(0);
  } catch (error) {
    outcome = { error: [errorTypeOf(error), (error as Error).message] };
  } finally {
    vi.useRealTimers();
  }
  expect(outcome).toEqual(c.error ? { error: c.error } : { result: c.result });
  expect(exports.records.length).toBe(c.exports.length);
  c.exports.forEach((reference: any, index: number) => {
    const record = exports.records[index];
    expect(record.kwargs, "exporter arguments").toEqual(reference.kwargs);
    expect(record.scene, "scene").toEqual(reference.scene);
    expect(record.package, "3MF package").toEqual(reference.package);
  });
});
