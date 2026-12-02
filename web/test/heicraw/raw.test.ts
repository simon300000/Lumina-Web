// SPDX-License-Identifier: AGPL-3.0-only
// RAW decoding against rawpy 0.28.0. The rules are in tests/fixtures/heicraw/rules.json (3034c8c4, before
// the first WASM build). Everything must be equal, except that the rules allow preview_bgr a difference of
// 1 in 0.5% of the channels. It is equal too, so this test is stricter and compares the hash.
// The camera files are not in Git: run `node tools/fetch-raw-samples.mjs` first.
import { beforeAll, describe, expect, test } from "vitest";
import { decodeStrictRaw, round8 } from "../../src/core/colorchecker/raw_strict";
import {
  ColorSpace, DemosaicAlgorithm, LibRawUnsufficientMemoryError, MAX_RAW_MEMORY, type LibRawModule,
  type PostprocessParams, estimateProcessMemory, estimateUnpackMemory, loadLibRaw, withRaw,
} from "../../src/wasm/libraw";
import { FIXTURES, LOCAL, attempt, describeArray, exists, readBytes, readJson } from "./helpers";

let module: LibRawModule;
beforeAll(async () => {
  module = await loadLibRaw();
});

const MODES = {
  preview: { useCameraWb: true, outputBps: 8 },
  colorchecker: {
    useCameraWb: true, noAutoBright: true, outputBps: 8, outputColor: ColorSpace.sRGB,
    demosaicAlgorithm: DemosaicAlgorithm.AHD,
  },
  strict_rgb16: {
    userWb: [1, 1, 1, 1], noAutoBright: true, gamma: [1, 1], outputBps: 16, outputColor: ColorSpace.raw,
    demosaicAlgorithm: DemosaicAlgorithm.AHD, noAutoScale: true,
  },
} as const;

function decode(bytes: Uint8Array) {
  const results: Record<string, unknown> = {};
  for (const [name, params] of Object.entries(MODES)) {
    results[name] = attempt(() => withRaw(module, bytes, (raw) => {
      const image = raw.postprocess(params as PostprocessParams & { outputBps: 8 });
      return describeArray(image.data, [image.height, image.width, image.channels]);
    }));
  }
  results.strict = attempt(() => {
    const { linear_rgb: linear, preview_bgr: preview, metadata } = decodeStrictRaw(module, bytes, "名字.dng");
    return {
      linear_rgb: describeArray(linear.data, [linear.height, linear.width, linear.channels]),
      preview_bgr: describeArray(preview.data, [preview.height, preview.width, preview.channels]),
      metadata,
    };
  });
  return results;
}

function expected({ preview, colorchecker, strict_rgb16, strict }: Record<string, unknown>) {
  return { preview, colorchecker, strict_rgb16, strict };
}

describe("generated DNG files", () => {
  const cases = readJson("raw.json").cases;
  test.each(Object.keys(cases))("%s", (name) => {
    expect(decode(readBytes(new URL(`raw/${name}`, FIXTURES)))).toEqual(expected(cases[name]));
  });
});

test.each(Object.entries(readJson("raw.json").repeated))("two results from one open file: %s", (name, results) => {
  withRaw(module, readBytes(new URL(`raw/${name}`, FIXTURES)), (raw) => {
    for (const result of results as unknown[]) {
      const image = raw.postprocess(MODES.preview);
      expect(describeArray(image.data, [image.height, image.width, image.channels])).toEqual(result);
    }
  });
});

describe("camera files", () => {
  const cases = readJson("raw_samples_expected.json");
  for (const name of Object.keys(cases)) {
    const file = new URL(`raw/${name}`, LOCAL);
    test.skipIf(!exists(file))(name, () => {
      const bytes = readBytes(file);
      expect(decode(bytes)).toEqual(expected(cases[name]));
      expect(decode(bytes.slice(0, Math.floor(bytes.length / 2)))).toEqual(expected(cases[name].truncated));
    }, 180_000);
  }
});

describe("memory", () => {
  const sizes = {
    rawWidth: 100, rawHeight: 92, width: 100, height: 92, topMargin: 0, leftMargin: 0, filters: 0x94949494,
    colors: 3, fujiWidth: 0, pixelAspect: 1,
  };

  test("estimates", () => {
    expect(estimateUnpackMemory(500, sizes)).toBe(500 + 100 * 100 * 2);
    expect(estimateUnpackMemory(0, { ...sizes, filters: 0 })).toBe(100 * 100 * 8);
    expect(estimateProcessMemory(sizes, 8)).toBe(20_000 + 9200 * 11);
    expect(estimateProcessMemory(sizes, 16)).toBe(20_000 + 9200 * 14);
    expect(estimateProcessMemory({ ...sizes, fujiWidth: 10 }, 16)).toBe(20_000 + 9200 * 16);
    expect(estimateProcessMemory({ ...sizes, width: 20_000, height: 20_000 }, 16)).toBeGreaterThan(MAX_RAW_MEMORY);
  });

  test("a failed allocation is LibRaw's memory error and the module stays usable", () => {
    const bytes = readBytes(new URL("raw/bayer_rggb.dng", FIXTURES));
    const failing = { ...module, _malloc: () => 0 } as LibRawModule;
    expect(() => withRaw(failing, bytes, () => 0)).toThrow(LibRawUnsufficientMemoryError);
    expect(withRaw(module, bytes, (raw) => raw.sizes.width)).toBe(94);
  });

  test("repeated decoding does not keep memory", () => {
    const bytes = readBytes(new URL("raw/bayer_gbrg_large.dng", FIXTURES));
    const run = () => withRaw(module, bytes, (raw) => raw.postprocess({ outputBps: 16 }));
    run();
    const before = module.HEAPU8.length;
    for (let i = 0; i < 20; i++) run();
    expect(module.HEAPU8.length).toBe(before);
  });
});

test("ratios round like Python's round(x, 8)", () => {
  // Python 3.12: [round(x, 8) for x in (1/512, 3/512, 5/512, 1/3, 1/1024, 0.0, 1.0)]
  expect([1 / 512, 3 / 512, 5 / 512, 1 / 3, 1 / 1024, 0, 1].map(round8)).toEqual(
    [0.00195312, 0.00585938, 0.00976562, 0.33333333, 0.00097656, 0, 1],
  );
});
