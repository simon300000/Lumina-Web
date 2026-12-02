// SPDX-License-Identifier: AGPL-3.0-only
// Rules, written before core/image_preprocessor.ts was run against the reference (level E, no tolerance):
// - get_image_dimensions: the same (width, height), or the same error class and text;
// - crop_image: the cropped file is a PNG with the same mode, size and pixels (SHA-256 of the pixel bytes as
//   np.asarray returns them), and get_image_dimensions of it is the same; or the same error class and text;
// - analyze_recommended_colors: the same four numbers.
// The reference (tests/fixtures/image_preprocessor, tools/oracle/gen_image_preprocessor.py) writes its temporary
// folder as "<dir>"; here the inputs are files of the engine's storage, whose folder is written the same way.
// The PNG bytes themselves are not compared: the API only serves the file, and its pixels are what users see.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { ImagePreprocessor } from "../src/core/image_preprocessor";
import { getEngineId, openFileWriter, readFileBytes } from "../src/engine/storage";
import { initImageCodec, openImageAsync } from "../src/lib/pillow_open";

interface Outcome { result?: unknown; error?: { type: string; message: string } }
const reference = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/image_preprocessor/cases.json", import.meta.url), "utf8",
)) as {
  inputs: Record<string, { suffix: string; data: string }>;
  crop: (Outcome & { input: string; region: number[]; dimensions: Outcome; cropped?: Record<string, unknown>;
    cropped_dimensions?: number[] })[];
  colors: (Outcome & { input: string; target_width_mm: number })[];
  missing: Outcome;
};

const paths = new Map<string, string>();

beforeAll(async () => {
  await initImageCodec();
  for (const [name, { suffix, data }] of Object.entries(reference.inputs)) {
    const path = `${getEngineId()}/${name}${suffix}`;
    const writer = await openFileWriter(path);
    writer.write(Buffer.from(data, "base64"));
    await writer.close();
    paths.set(name, path);
  }
});

const errorOf = (error: unknown) => ({
  type: (error as Error).name,
  message: (error as Error).message.replaceAll(getEngineId(), "<dir>"),
});

async function outcome(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { result: await run() };
  } catch (error) {
    return { error: errorOf(error) };
  }
}

async function describePng(path: string) {
  const image = await openImageAsync(await readFileBytes(path), { filename: path });
  const pixels = image.load().data as Uint8Array;
  return {
    format: image.format, mode: image.mode, size: [...image.size],
    pixels_sha256: createHash("sha256").update(pixels).digest("hex"),
  };
}

test("get_image_dimensions and crop_image", async () => {
  const differences: string[] = [];
  for (const item of reference.crop) {
    const path = paths.get(item.input)!;
    const dims = await outcome(() => ImagePreprocessor.getImageDimensions(path));
    const actual: Record<string, unknown> = { input: item.input, region: item.region, dimensions: dims };
    const cropped = await outcome(() => ImagePreprocessor.cropImage(path, ...(item.region as [number, number, number, number])));
    if (cropped.error) actual.error = cropped.error;
    else {
      actual.cropped = await describePng(cropped.result as string);
      actual.cropped_dimensions = await ImagePreprocessor.getImageDimensions(cropped.result as string);
    }
    try {
      expect(actual).toEqual(item);
    } catch {
      differences.push(JSON.stringify({ expected: item, actual }));
    }
  }
  expect(differences).toEqual([]);
});

test("a missing file", async () => {
  expect(await outcome(() => ImagePreprocessor.getImageDimensions(`${getEngineId()}/missing.png`))).toEqual(
    reference.missing);
});

test("analyze_recommended_colors", async () => {
  for (const item of reference.colors) {
    const actual = await outcome(() =>
      ImagePreprocessor.analyzeRecommendedColors(paths.get(item.input)!, item.target_width_mm));
    expect({ ...item, ...actual }, `${item.input} ${item.target_width_mm}`).toEqual(item);
  }
});
