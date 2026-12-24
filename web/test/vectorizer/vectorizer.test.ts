// SPDX-License-Identifier: AGPL-3.0-only
// The vectorizer WebAssembly module (neroued_vectorizer 0.3.0) compared with the macOS arm64 wheel. The wheel fuses
// multiply-adds and WebAssembly cannot, so coordinates may differ slightly and single small shapes can differ. The
// images must look the same (metrics.ts). VECTORIZER_REPORT=<file> records every difference.

import { appendFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import {
  DEFAULT_VECTORIZER_CONFIG, type VectorizerConfig, type VectorizerImage, vectorizeFile, vectorizePixels,
} from "../../src/wasm/vectorizer";
import { APP_CONFIG, type Expected, fixture, loadImages, loadReferences } from "./helpers";
import { LIMITS, compare, initRenderer } from "./metrics";

const TIMEOUT = 300_000;
const THREADS = 2;
const references = loadReferences();
const images = loadImages();
const config = (params: Partial<VectorizerConfig>) => ({ ...DEFAULT_VECTORIZER_CONFIG, ...params });

beforeAll(initRenderer);

async function check(name: string, expected: Expected, run: () => Promise<object & { svg: string; elapsed_ms: number }>) {
  if ("error" in expected) {
    await expect(run()).rejects.toMatchObject({ name: expected.error, message: expected.message });
    return;
  }
  const { elapsed_ms: elapsed, svg, ...stats } = await run();
  const { svg: expectedSvg, ...expectedStats } = expected;
  const same = svg === expectedSvg;
  const difference = same ? null : compare(expectedSvg, svg, expected.width, expected.height);
  if (process.env.VECTORIZER_REPORT) {
    appendFileSync(process.env.VECTORIZER_REPORT, JSON.stringify({ name, same, elapsed, difference, stats, expectedStats }) + "\n");
  }
  const { width, height, resolved_mode, resolved_method, uses_alpha_mask } = expected;
  expect(stats).toMatchObject({ width, height, resolved_mode, resolved_method, uses_alpha_mask });
  if (!difference) return;
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) expect(difference[key], key).toBeLessThanOrEqual(LIMITS[key]);
}

describe("arrays", () => {
  test.each(references.cases)("$name", ({ name, image, params, expected }) =>
    check(name, expected, () => vectorizePixels(images[image], config(params), THREADS)), TIMEOUT);
});

describe("files, with color profiles and orientation", () => {
  test.each(references.files)("$file", ({ file, expected }) =>
    check(file, expected, () => vectorizeFile(fixture(`vectorizer-files/files/${file}`), config(APP_CONFIG), THREADS)), TIMEOUT);
});

test("the number of threads does not change the result", async () => {
  for (const image of [images.logo, images.gradient]) {
    const results = [];
    for (const threads of [1, 4]) {
      const { elapsed_ms: _, ...result } = await vectorizePixels(image, config(APP_CONFIG), threads);
      results.push(result);
    }
    expect(results[1]).toEqual(results[0]);
  }
}, TIMEOUT);

test("invalid input is a ValueError", async () => {
  const image = (value: object) => value as VectorizerImage;
  await expect(vectorizePixels(image({ width: 2, height: 2, channels: 3, data: new Uint8Array(3) }), config({}), 1))
    .rejects.toMatchObject({ name: "ValueError", message: "Image data does not match its size" });
  await expect(vectorizePixels(image({ width: 2, height: 2, channels: 3, data: new Float32Array(12) }), config({}), 1))
    .rejects.toMatchObject({ name: "ValueError", message: "image samples must be uint8 or uint16" });
  await expect(vectorizePixels(images.logo, config({ compute_quality: true }), 1))
    .rejects.toMatchObject({ name: "ValueError", message: expect.stringContaining("disabled at build time") });
});
