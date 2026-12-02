// SPDX-License-Identifier: AGPL-3.0-only
// The vectorizer WebAssembly module: comparison with the desktop wheel, repeatability and memory.
// The fixed limits and the rule "or the spread between desktop runs" are in metrics.ts, committed in
// cb4de66e, before the commits with the WebAssembly build and the reference data. The spread itself was
// measured later and is part of the reference data. Since the build uses the arm64 wheel's rounding, every
// case is identical to the wheel, and the tests require that. The limits show how large a new difference is.

import { appendFileSync } from "node:fs";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { MemoryError, RuntimeError, ValueError } from "../../src/engine/errors";
import {
  type VectorizerImage, type VectorizerModule, checkVectorizerMemory, estimateVectorizerMemory, workingSize,
} from "../../src/wasm/vectorizer";
import { DEFAULTS, loadCases, loadImages, loadUpstreamVectorizer, loadVectorizer, vectorize } from "./helpers";
import { type Difference, LIMITS, compare, initRenderer, pathStats } from "./metrics";

const TIMEOUT = 120_000;
/** VECTORIZER_REPORT=<file> records the measured differences and memory, one JSON object per line. */
const report = (value: object) => appendFileSync(process.env.VECTORIZER_REPORT!, JSON.stringify(value) + "\n");
const cases = loadCases();
const images = loadImages();
let module: VectorizerModule;

beforeAll(async () => {
  await initRenderer();
  module = await loadVectorizer();
});

describe("comparison with the 0.2.0 wheel", () => {
  test.each(cases)("$name", ({ image, params, expected, variants }) => {
    const actual = vectorize(module, images[image], params);
    expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
    expect([expected, ...variants].map((v) => v.num_colors)).toContain(actual.num_colors);

    const difference = compare(expected, actual);
    const desktop = variants.map((variant) => compare(expected, variant));
    const failures = (Object.keys(LIMITS) as (keyof Difference)[]).flatMap((key) => {
      const limit = Math.max(LIMITS[key](expected), ...desktop.map((d) => d[key]));
      return difference[key] <= limit ? [] : [`${key}: ${difference[key]} > ${limit}`];
    });
    if (process.env.VECTORIZER_REPORT) {
      report({ name: `${image} ${JSON.stringify(params)}`, same: expected.svg === actual.svg, difference, desktop });
    }
    expect(failures).toEqual([]);
    expect(actual.svg === expected.svg, "the SVG is identical to the wheel").toBe(true);
    expect({ ...actual, svg: "" }).toEqual({ ...expected, svg: "" });

    // All path points stay inside the image.
    const { box } = pathStats(actual.svg);
    if (box) {
      expect(Math.min(box[0], box[1])).toBeGreaterThanOrEqual(0);
      expect(box[2]).toBeLessThanOrEqual(actual.width);
      expect(box[3]).toBeLessThanOrEqual(actual.height);
    }
  }, TIMEOUT);
});

describe("repeatability", () => {
  test("20 runs with other images in between, and a new module, give the same bytes", async () => {
    const first = vectorize(module, images.gradient);
    for (let i = 0; i < 20; i++) {
      if (i % 4 === 0) vectorize(module, images.icon);
      if (i % 5 === 0) vectorize(module, images.speckles, { num_colors: 5 });
      expect(vectorize(module, images.gradient)).toEqual(first);
    }
    expect(vectorize(await loadVectorizer(), images.gradient)).toEqual(first);
  }, TIMEOUT);

  test("our source changes do not change the output of any case", async (context) => {
    const upstream = await loadUpstreamVectorizer();
    if (!upstream) return context.skip("run native/wasm/vectorizer/build.sh wasm-upstream first");
    for (const { name, image, params } of cases) {
      expect(vectorize(module, images[image], params), name).toEqual(vectorize(upstream, images[image], params));
    }
  }, 4 * TIMEOUT);
});

describe("pixel input", () => {
  test("16-bit samples are scaled by 1/256 and rounded to even, like EnsureBgr", () => {
    const { width, height, data } = images.alpha;
    const wide = Uint16Array.from(data, (v) => v * 256 + (v % 2 === 0 ? 128 : 127));
    const image: VectorizerImage = { width, height, channels: 4, data: wide };
    expect(vectorize(module, image).svg).toBe(vectorize(module, images.alpha).svg);
  });

  test("fully transparent pixels are excluded and other alpha values are ignored", () => {
    const { width, height, data } = images.alpha;
    const changed = data.slice();
    for (let i = 3; i < changed.length; i += 4) if (changed[i] !== 0) changed[i] = 1;
    expect(vectorize(module, { width, height, channels: 4, data: changed }).svg)
      .toBe(vectorize(module, images.alpha).svg);
  });

  test("wrong sizes are rejected", () => {
    expect(() => vectorize(module, { width: 2, height: 2, channels: 3, data: new Uint8Array(3) }))
      .toThrow("Image data does not match its size");
    expect(() => vectorize(module, { width: 0, height: 0, channels: 3, data: new Uint8Array(0) }))
      .toThrow("empty input");
  });
});

/** Smooth flat areas with few contours. */
function plainImage(width: number, height: number, channels: 1 | 3 | 4): VectorizerImage {
  const data = new Uint8Array(width * height * channels).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [u, v] = [x / width, y / height];
      const area = Math.trunc((Math.sin(u * 9) + Math.cos(v * 7) + Math.sin((u + v) * 5)) * 2 + 6);
      const i = (y * width + x) * channels;
      for (let c = 0; c < Math.min(3, channels); c++) data[i + c] = area * (37 + c * 29) + 20 * c;
      if (channels === 4) data[i + 3] = Math.hypot(u - 0.5, v - 0.5) < 0.49 ? 255 : 0;
    }
  }
  return { width, height, channels, data };
}

describe("memory", () => {
  // Estimates above the real peak reject images that would fit, so they have an upper limit too.
  test.each([
    { width: 2000, height: 1500, channels: 3, params: {} },
    { width: 2000, height: 1500, channels: 4, params: { num_colors: 256, smoothing_spatial: 0 } },
    { width: 2000, height: 1500, channels: 4, params: { num_colors: 8, slic_region_size: 5, smoothing_spatial: 0 } },
    { width: 2000, height: 1500, channels: 4, params: { num_colors: 2 } },
    { width: 2000, height: 1500, channels: 3, params: { num_colors: 12, enable_antialias_detect: true, smoothing_spatial: 5 } },
    { width: 4000, height: 3000, channels: 4, params: { smoothing_spatial: 5 } },
    { width: 4000, height: 3000, channels: 4, params: { max_working_pixels: 100000000, smoothing_spatial: 1, num_colors: 256 } },
    { width: 10000, height: 300, channels: 3, params: { num_colors: 0, max_working_pixels: 100000 } },
    { width: 800, height: 800, channels: 3, params: { num_colors: 70, slic_region_size: 100, smoothing_spatial: 0 } },
  ] as const)("the estimate covers the real peak: $width x $height x $channels $params", async ({ width, height, channels, params }) => {
    const fresh = await loadVectorizer();
    vectorize(fresh, plainImage(width, height, channels), params);
    const peak = fresh.HEAPU8.buffer.byteLength;
    const estimate = estimateVectorizerMemory({ width, height, channels }, { ...DEFAULTS, ...params });
    if (process.env.VECTORIZER_REPORT) report({ width, height, channels, params, peak, estimate });
    expect(estimate).toBeGreaterThanOrEqual(peak);
    expect(estimate).toBeLessThanOrEqual(peak * 1.25 + 2 ** 24);
    // 4000 x 3000 at full size with 256 colors took 98 s with a load average of 62, and longer on a busier computer.
  }, 4 * TIMEOUT);

  test("the largest settings fit in 4 GiB, and the number of colors does not matter", () => {
    const image = { width: 10000, height: 10000, channels: 4 };
    const config = { ...DEFAULTS, max_working_pixels: 100000000, num_colors: 256 };
    expect(estimateVectorizerMemory(image, config)).toBeLessThan(3.7e9);
    expect(estimateVectorizerMemory(image, { ...config, num_colors: 24 })).toBe(estimateVectorizerMemory(image, config));
    expect(checkVectorizerMemory(image, config)).toBe(estimateVectorizerMemory(image, config));
  });

  test("an image that does not fit is rejected before anything is allocated", () => {
    const image = { width: 40000, height: 30000, channels: 4 };
    expect(() => checkVectorizerMemory(image, DEFAULTS)).toThrow(
      expect.objectContaining({ name: "RuntimeError", message: expect.stringContaining("Failed to allocate") }));
    // A simulated limit
    const small = { width: 1000, height: 1000, channels: 3 };
    const bytes = estimateVectorizerMemory(small, DEFAULTS);
    expect(checkVectorizerMemory(small, DEFAULTS, bytes)).toBe(bytes);
    expect(() => checkVectorizerMemory(small, DEFAULTS, bytes - 1)).toThrow("Failed to allocate");
  });

  // Real failed allocations in C++, with a small limit instead of a full computer. cv::Mat reports them as
  // cv::Exception (RuntimeError), and other C++ code as std::bad_alloc (MemoryError), as in the desktop binding.
  test("running out of memory at different points gives the desktop's errors, and the module still works", async () => {
    const cases: [string, VectorizerImage, Record<string, number>][] = [
      // Small image, many contours: the arrays of contours need the most memory.
      ["contours", noiseImage(150), { num_colors: 6, smoothing_spatial: 0, min_region_area: 0, max_merge_color_dist: 0 }],
      // Large image, few contours: the images need the most memory.
      ["images", plainImage(900, 700, 4), { num_colors: 6, smoothing_spatial: 0 }],
    ];
    const errors: Record<string, Record<string, number>> = {};
    for (const [label, image, params] of cases) {
      const probe = await loadVectorizer();
      const initial = probe.HEAPU8.byteLength;
      const expected = vectorize(probe, image, params);
      const peak = probe.HEAPU8.byteLength;
      const expectedIcon = vectorize(probe, images.icon);
      expect(peak, label).toBeGreaterThan(initial + 2 ** 20);

      errors[label] = {};
      for (let limit = initial; limit < peak; limit += 512 * 1024) {
        const fresh = await loadVectorizer();
        const error = withMemoryLimit(limit, () => {
          try {
            vectorize(fresh, image, params);
            return null;
          } catch (caught) {
            return caught;
          }
        });
        if (error === null) break;
        // Anything else, such as WebAssembly.RuntimeError, would be a crash.
        expect(error instanceof RuntimeError || error instanceof MemoryError, String(error)).toBe(true);
        const { name, message } = error as Error;
        expect(message).toMatch(name === "MemoryError" ? /^std::bad_alloc$/ : /Failed to allocate|potrace/);
        errors[label][name] = (errors[label][name] ?? 0) + 1;
        // Without the limit, the same module works, and the failed job has not changed its results.
        expect(vectorize(fresh, images.icon)).toEqual(expectedIcon);
        expect(vectorize(fresh, image, params)).toEqual(expected);
      }
      if (process.env.VECTORIZER_REPORT) report({ memory_failures: errors[label], label, initial, peak });
    }
    expect(errors.contours.MemoryError).toBeGreaterThan(0);
    expect(errors.images.RuntimeError).toBeGreaterThan(0);
  }, TIMEOUT);

  test("a cv::Mat that cannot be allocated is a RuntimeError", async () => {
    const fresh = await loadVectorizer();
    const image: VectorizerImage = { width: 2000, height: 2000, channels: 3, data: new Uint8Array(12_000_000) };
    const error = withMemoryLimit(fresh.HEAPU8.byteLength, () => catchError(() => vectorize(fresh, image)));
    expect(error).toBeInstanceOf(RuntimeError);
    expect((error as Error).message).toContain("Insufficient memory) Failed to allocate 12000000 bytes");
  });
});

describe("other errors keep their type", () => {
  test("an unsupported channel count is a ValueError (InputError)", () => {
    const image = { width: 2, height: 2, channels: 2, data: new Uint8Array(8) } as unknown as VectorizerImage;
    const error = catchError(() => vectorize(module, image));
    expect(error).toBeInstanceOf(ValueError);
    expect((error as Error).message).toBe("Unsupported image channel count: 2");
  });

  test("a C++ runtime_error is a RuntimeError, not a MemoryError", () => {
    const error = catchError(() => vectorize(module, { width: 0, height: 1, channels: 3, data: new Uint8Array(0) }));
    expect(error).toBeInstanceOf(RuntimeError);
    expect((error as Error).message).toBe("Vectorize(mat): empty input");
  });

  test("a crash in WebAssembly is neither", async () => {
    const fresh = await loadVectorizer();
    // Beyond the memory of this module, and adding the offset of a field does not wrap around.
    const error = catchError(() => fresh._nv_run(0x70000000, 0));
    expect(error).toBeInstanceOf(WebAssembly.RuntimeError);
    expect(error instanceof RuntimeError || error instanceof MemoryError).toBe(false);
  });
});

function catchError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("no error");
}

/** Random pixels with a fixed seed, for many contours. */
function noiseImage(size: number): VectorizerImage {
  let state = 12345;
  const data = Uint8Array.from({ length: size * size * 3 }, () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state >>> 24;
  });
  return { width: size, height: size, channels: 3, data };
}

/** Let WebAssembly memories grow only up to `limit` bytes. */
function withMemoryLimit<T>(limit: number, run: () => T): T {
  const grow = WebAssembly.Memory.prototype.grow;
  const spy = vi.spyOn(WebAssembly.Memory.prototype, "grow").mockImplementation(function (this: WebAssembly.Memory, pages) {
    if (this.buffer.byteLength + pages * 65536 > limit) throw new RangeError("Maximum memory size exceeded");
    return grow.call(this, pages);
  });
  try {
    return run();
  } finally {
    spy.mockRestore();
  }
}

test("workingSize follows PreprocessForVectorize", () => {
  expect(workingSize(1920, 1080, 3000000)).toEqual([1920, 1080]);
  expect(workingSize(6000, 4000, 3000000)).toEqual([2121, 1414]);
  expect(workingSize(400, 300, 3000000)).toEqual([800, 600]);
  expect(workingSize(500, 590, 3000000)).toEqual([600, 708]);
  expect(workingSize(580, 590, 3000000)).toEqual([580, 590]);
  expect(workingSize(64, 64, 3000000)).toEqual([256, 256]);
  expect(workingSize(120, 100, 3000000)).toEqual([480, 400]);
});
