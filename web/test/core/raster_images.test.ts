// SPDX-License-Identifier: AGPL-3.0-only
// The wire mask and height maps against upstream. The rules are in rastermesh.test.ts.
// These tests need build/wasm/opencv, build/wasm/geos and build/wasm/imagecodec.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkAspectRatio, loadAndProcess, loadAndValidate } from "../../src/core/heightmap_loader.ts";
import { extractWireframeMask } from "../../src/core/pipeline/processing_ops/wireframe_extractor.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { Cv2Error, loadOpenCV } from "../../src/wasm/opencv.ts";
import { Fixture, type Json } from "./rastermesh_support.ts";

const images = new Fixture("images");
const formats = new Fixture("formats");
const cv = await loadOpenCV();

/** Copy a file of the fixtures to the storage of the engine, unless it does not exist. */
async function store(folder: string, file: string): Promise<string> {
  const path = `${folder}/${file}`;
  if (file === "absent.png") return path;
  const writer = await openFileWriter(path);
  writer.write(new Uint8Array(readFileSync(new URL(`../../../tests/fixtures/rastermesh/${path}`, import.meta.url))));
  await writer.close();
  return path;
}

/** Only the path of the OpenCV build may differ. */
const withoutBuildPath = (text: string | null): string | null =>
  text && text.replace(/(OpenCV\(5\.1\.0\) )\S*(?=modules\/)/, "$1");

function expectSameText(actual: Json, expected: Json, folder: string): void {
  expect([actual.success, actual.warnings]).toEqual([expected.success, expected.warnings]);
  expect(withoutBuildPath(actual.error)).toBe(withoutBuildPath(expected.error?.replaceAll("<heightmaps>", folder) ?? null));
}

async function expectValidation(path: string, entry: Json, fixture: Fixture): Promise<void> {
  const expected = entry.result;
  const actual = await loadAndValidate(path, cv);
  expectSameText(actual, expected, path.split("/")[0]);
  expect(actual.original_size).toEqual(expected.original_size);
  for (const key of ["grayscale", "thumbnail"] as const) {
    const image = actual[key];
    if (expected[key] === null) expect(image).toBeNull();
    else fixture.expectArray(image!.data, [image!.height, image!.width], expected[key]);
  }
}

async function expectHeights(
  path: string, [targetW, targetH]: number[], maxReliefHeight: number, baseThickness: number, entry: Json,
  fixture: Fixture,
): Promise<void> {
  const expected = entry.result;
  const actual = await loadAndProcess({ heightmapPath: path, targetW, targetH, maxReliefHeight, baseThickness }, cv);
  expectSameText(actual, expected, path.split("/")[0]);
  expect(actual.stats).toEqual(expected.stats);
  if (expected.height_matrix === null) expect(actual.height_matrix).toBeNull();
  else fixture.expectArray(actual.height_matrix!, [targetH, targetW], expected.height_matrix, "float32");
}

describe("images", () => {
  // Each mask is a whole cloisonné design; number 9 takes upstream 12 s, too.
  it.each((images.index.wireframe as Json[]).map((entry, index) => [index, entry] as const))(
    "extracts wire mask %i", { timeout: 180_000 }, async (_index, entry) => {
      const { data, shape: [height, width, channels] } = images.array(entry.rgb);
      const rgb = { data: data as Uint8Array, height, width, channels };
      const mask = await extractWireframeMask(rgb, entry.pixel_scale, entry.wire_width_mm, cv);
      images.expectArray(mask, [height, width], entry.result, "bool");
    },
  );

  it.each(images.index.heightmaps as Json[])("loads the height map $file", async (entry) => {
    const path = await store("heightmaps", entry.file);
    await expectValidation(path, entry.validate, images);
    for (const item of entry.process) await expectHeights(path, item.target, item.max, item.base, item, images);
  });

  it.each(formats.index.files as Json[])("loads the format of $file", async (entry) => {
    const path = await store("heightmap_formats", entry.file);
    await expectValidation(path, entry.validate, formats);
    await expectHeights(path, [24, 20], 5, 1.2, entry.process, formats);
  });

  it("covers files that only Pillow can read", () => {
    const files = formats.index.files.filter((entry: Json) => entry.opencv === null && entry.validate.result.success);
    expect(files.map((entry: Json) => entry.file)).toEqual(["no_end.gif", "no_end.png"]);
  });

  it("fails for empty targets", async () => {
    const path = await store("heightmap_formats", "palette.png");
    for (const { target: [targetW, targetH], error, message } of formats.index.zero_target) {
      const caught: Json = await loadAndProcess(
        { heightmapPath: path, targetW, targetH, maxReliefHeight: 5, baseThickness: 1.2 }, cv,
      ).then(() => null, (reason: unknown) => reason);
      if (error === "error") expect(caught).toBeInstanceOf(Cv2Error);
      else expect(caught.name).toBe(error);
      expect(withoutBuildPath(caught.message)).toBe(withoutBuildPath(message));
    }
  });

  it("checks aspect ratios", () => {
    for (const { args, result, error, message } of images.index.aspect) {
      const [a, b, c, d] = args;
      if (error) expect(() => checkAspectRatio(a, b, c, d)).toThrow(expect.objectContaining({ name: error, message }));
      else expect(checkAspectRatio(a, b, c, d)).toBe(result);
    }
  });

  it("checks aspect ratios against a given limit", () => {
    // Upstream uses 5% for an uploaded wire map. Exactly 5% gives no warning.
    expect(checkAspectRatio(105, 100, 100, 100, { maxDeviation: 0.05 })).toBeNull();
    expect(checkAspectRatio(95, 100, 100, 100, { maxDeviation: 0.05 })).toBeNull();
    expect(checkAspectRatio(106, 100, 100, 100, { maxDeviation: 0.05 })).toContain("deviation is 6%");
    expect(checkAspectRatio(106, 100, 100, 100)).toBeNull();
    expect(checkAspectRatio(1, 0, 1, 1, { maxDeviation: 0.05 })).toContain("height cannot be zero");
  });
});
