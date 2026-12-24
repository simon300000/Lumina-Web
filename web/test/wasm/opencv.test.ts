// SPDX-License-Identifier: AGPL-3.0-only
// Compares web/src/wasm/opencv.ts with opencv-python 5.1.0.95 (macOS arm64, default settings).
// Reference data: tools/oracle/gen_numerics_opencv.py. Needs native/wasm/opencv/build.sh.
//
// Standards, fixed before the first comparison with a WebAssembly result:
//   E         every value, shape, type and error message is identical. This is the level of every
//             function with integer pixels or labels: cvtColor, resize, bilateralFilter, medianBlur,
//             GaussianBlur, connectedComponents(WithStats), floodFill, findContours, dilate,
//             morphologyEx, getStructuringElement, threshold, Canny, copyMakeBorder, rotate, split,
//             merge, addWeighted, bitwise_or, all drawing functions, warpPerspective and imdecode;
//             also contourArea, approxPolyDP and the bytes of imencode.
//   N levels  same shape and type, and |web - cv2| <= LIMITS[level](cv2) for every value.
//
// The first N limits (commit 6350cea3, kept below as FIRST_LIMITS) were written before the first
// comparison. LIMITS was written later, AFTER all results had been seen (no stored array differed;
// OPENCV_REPORT did not yet list differences of single numbers within their limits), to follow tests/fixtures/tolerances.json; it was committed before its first run. Each limit may
// only be stricter than before: rgb32f, matrix, length, box and kmeans changed. If one value is NaN
// or infinite, the other must be the same (two NaNs are equal). The reference data did not change.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ImageArray, NumberArray } from '../../src/lib/types.ts';
import { Cv2Error, loadOpenCV } from '../../src/wasm/opencv.ts';
import { fixtureJson, fixtureNpz } from '../lib/fixtures.ts';

/** The largest allowed difference for a finite reference value. */
const LIMITS: Record<string, (reference: number) => number> = {
  E: () => 0,
  gray32f: () => 1e-6, // values in 0..1
  lab32f: () => 1e-4, // L in 0..100, a and b in about -128..127
  rgb32f: () => 1e-6, // values in 0..1
  blur32f: () => 1e-6, // values in 0..1
  matrix: () => 0, // getPerspectiveTransform, float64 + - * / only
  length: () => 0, // arcLength, only + - * sqrt
  box: (e) => Math.min(1e-3, Math.max(1e-6, 1e-6 * Math.abs(e))), // minAreaRect and boxPoints, float32
  // kmeans: labels and the uint8 palette (what upstream uses) must be identical; see also below.
  kmeansCenters: (e) => Math.min(1, Math.max(1e-3, 1e-6 * Math.abs(e))),
  kmeansCompactness: (e) => Math.min(Math.max(1e-3, 1e-6 * Math.abs(e)), 1e-3 * Math.abs(e)),
};

/** Limits of commit 6350cea3: absolute + relative * |cv2|. Only used to check that none was raised. */
const FIRST_LIMITS: Record<string, [absolute: number, relative: number]> = {
  E: [0, 0],
  gray32f: [1e-6, 0],
  lab32f: [1e-4, 0],
  rgb32f: [5e-6, 0],
  blur32f: [1e-6, 0],
  matrix: [0, 1e-10],
  length: [0, 1e-12],
  box: [1e-3, 0],
  kmeansCenters: [1e-3, 1e-6],
  kmeansCompactness: [1e-3, 1e-6],
};

function near(actual: number, reference: number, limit: (reference: number) => number): boolean {
  if (actual === reference || Object.is(actual, reference)) return true;
  if (!Number.isFinite(actual) || !Number.isFinite(reference)) return false;
  return Math.abs(actual - reference) <= limit(reference);
}

interface Case {
  fn: string;
  level: string;
  args: any[];
  results: any[];
}
const { cases } = fixtureJson('opencv/cases.json') as { cases: Case[] };
const inputs = fixtureNpz('opencv/inputs.npz');
const outputs = fixtureNpz('opencv/outputs.npz');
const cv = await loadOpenCV();

function stored(name: string): ImageArray<NumberArray> {
  const { data, shape } = inputs[name]!;
  const [height, width = 1, channels = 1] = shape as [number, number?, number?];
  return { data: data.slice(), height, width, channels };
}

function tiled(name: string, height: number, width: number): ImageArray<NumberArray> {
  const base = stored(name);
  const { channels } = base;
  const data = new (base.data.constructor as new (length: number) => NumberArray)(height * width * channels);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const row = (y + Math.floor(x / base.width) * 13) % base.height;
      const column = (x + Math.floor(y / base.height) * 29) % base.width;
      for (let c = 0; c < channels; c++) data[i++] = base.data[(row * base.width + column) * channels + c]!;
    }
  }
  return { data, height, width, channels };
}

function cube(): ImageArray {
  const data = new Uint8Array(3 << 24);
  for (let i = 0; i < 1 << 24; i++) {
    data[3 * i] = i >> 16;
    data[3 * i + 1] = i >> 8;
    data[3 * i + 2] = i;
  }
  return { data, height: 4096, width: 4096, channels: 3 };
}

const POINT_LISTS = new Set(['contourArea', 'arcLength', 'approxPolyDP', 'minAreaRect', 'getPerspectiveTransform']);

function argument(value: any, fn: string): any {
  if (Array.isArray(value)) return value.map((v) => argument(v, fn));
  if (value === null || typeof value !== 'object') return value;
  if ('polygons' in value) return value.polygons.map((p: number[]) => Int32Array.from(p));
  if ('cube' in value) return cube();
  if ('tile' in value) {
    const image = tiled(value.tile, value.h, value.w);
    if (!value.samples) return image;
    return { data: Float32Array.from(image.data), height: value.h * value.w, width: 3, channels: 1 };
  }
  if (POINT_LISTS.has(fn) || value.a.startsWith('matrix_')) return stored(value.a).data;
  return fn === 'imdecode' ? (stored(value.a).data as Uint8Array) : stored(value.a);
}

/** Calls one function and returns the same list of results as the generator. */
function call(fn: string, args: any[]): any[] {
  const method = (cv as any)[fn].bind(cv);
  try {
    if (fn === 'findContours') {
      const [contours, hierarchy] = cv.findContours(args[0], args[1], args[2]);
      return [
        Int32Array.from(contours.flatMap((c) => [...c])),
        Int32Array.from(contours, (c) => c.length / 2),
        hierarchy ?? 0,
      ];
    }
    if (fn === 'kmeans') {
      const [seed, ...rest] = args;
      cv.setRNGSeed(seed);
      const { compactness, labels, centers } = cv.kmeans(...(rest as Parameters<typeof cv.kmeans>));
      return [compactness, labels, centers];
    }
    if (fn === 'floodFill') return [args[0], ...cv.floodFill(...(args as Parameters<typeof cv.floodFill>)).flat()];
    if (fn === 'imdecode') return [method(...args) ?? 'None'];
    if (fn === 'split') return method(...args);
    const result = method(...args);
    if (result === undefined) return [args[0]]; // drawing functions
    if (fn === 'minAreaRect') return result.flat();
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    if (error instanceof Cv2Error) return [`cv2.error: ${error.message}`];
    throw error;
  }
}

const TYPES: Record<string, string> = {
  '|u1': 'Uint8Array', '|i1': 'Int8Array', '<u2': 'Uint16Array', '<i2': 'Int16Array', '<u4': 'Uint32Array',
  '<i4': 'Int32Array', '<f4': 'Float32Array', '<f8': 'Float64Array',
  int8: 'Int8Array', int16: 'Int16Array', uint32: 'Uint32Array',
  uint8: 'Uint8Array', uint16: 'Uint16Array', int32: 'Int32Array', float32: 'Float32Array', float64: 'Float64Array',
};

/** Differences between one result and its reference; null when they meet the level. */
function compare(actual: any, expected: any, level: string): string | null {
  const single = expected === null || typeof expected !== 'object';
  const name = level === 'kmeans' ? (single ? 'kmeansCompactness' : 'kmeansCenters') : level;
  const limit = LIMITS[name];
  if (!limit) throw new Error(`Unknown level ${level}`);
  if (single) {
    const same =
      typeof expected === 'number' && typeof actual === 'number' ? near(actual, expected, limit) : actual === expected;
    if (same && actual !== expected && process.env.OPENCV_REPORT) report.push(`${level} ${actual} != ${expected}`);
    return same ? null : `${JSON.stringify(actual)} != ${JSON.stringify(expected)}`;
  }
  const data: NumberArray = ArrayBuffer.isView(actual) ? (actual as NumberArray) : actual?.data;
  if (!data) return `got ${JSON.stringify(actual)} instead of an array`;
  const reference = 'a' in expected ? outputs[expected.a]! : null;
  const shape: number[] = reference ? reference.shape : expected.shape;
  const type = TYPES[reference ? reference.dtype : expected.dtype];
  if (data.constructor.name !== type) return `${data.constructor.name} != ${type}`;
  const size = (a: number[]) => a.filter((n) => n !== 1).join(',');
  if ('height' in actual && size([actual.height, actual.width, actual.channels]) !== size(shape)) {
    return `shape ${actual.height},${actual.width},${actual.channels} != ${shape}`;
  }
  if (!reference) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return createHash('sha256').update(bytes).digest('hex') === expected.sha ? null : 'hash differs';
  }
  if (data.length !== reference.data.length) return `length ${data.length} != ${reference.data.length}`;
  let [count, max, sum] = [0, 0, 0];
  let outside = false;
  for (let i = 0; i < data.length; i++) {
    const [a, e] = [data[i]!, reference.data[i]];
    if (Object.is(a, e) || a === e) continue;
    count++;
    sum += Math.abs(a - e);
    max = Math.max(max, Math.abs(a - e));
    if (!near(a, e, limit)) outside = true;
    // numpy's centers.astype(np.uint8)
    if (level === 'kmeans' && type === 'Float32Array' && Math.trunc(a) !== Math.trunc(e)) outside = true;
  }
  if (level === 'kmeans' && type === 'Int32Array' && count) outside = true;
  const text = `${count}/${data.length} differ, max ${max}, mean ${sum / data.length}`;
  if (count && process.env.OPENCV_REPORT) report.push(`${level} ${text}`);
  return outside ? text : null;
}
const report: string[] = [];

const numbered = cases.map((c, index) => ({ ...c, index }));
for (const fn of new Set(cases.map((c) => c.fn))) {
  const list = numbered.filter((c) => c.fn === fn);
  describe(fn, () => {
    it(`matches cv2 in ${list.length} cases`, () => {
      const failures: string[] = [];
      for (const { index, level, args, results } of list) {
        const actual = call(fn, args.map((a) => argument(a, fn)));
        const name = `#${index} ${JSON.stringify(args).slice(0, 160)}`;
        if (actual.length !== results.length) {
          failures.push(`${name}: ${JSON.stringify(actual.map((a) => (typeof a === 'object' ? '...' : a)))} instead of ${results.length} results`);
          continue;
        }
        results.forEach((expected, i) => {
          report.length = 0;
          const difference = compare(actual[i], expected, level);
          if (difference) failures.push(`${name} [${i}]: ${difference}`);
          else for (const line of report) console.log(`${fn} ${name} [${i}]: within ${line}`);
        });
      }
      expect(failures.length, `${failures.length} failures\n${failures.slice(0, Number(process.env.OPENCV_FAILURES ?? 20)).join('\n')}`).toBe(0);
    }, 300_000);
  });
}

describe('limits', () => {
  const FINITE = [0, 5e-324, 1e-9, 1e-3, 0.5, 1, 255, 999, 1000, 1001, 1e6, 1e9, 1e300].flatMap((v) => [v, -v]);

  it('are never larger than the first ones', () => {
    expect(Object.keys(LIMITS).sort()).toEqual(Object.keys(FIRST_LIMITS).sort());
    for (const [level, limit] of Object.entries(LIMITS)) {
      const [absolute, relative] = FIRST_LIMITS[level]!;
      for (const e of FINITE) expect(limit(e), `${level} ${e}`).toBeLessThanOrEqual(absolute + relative * Math.abs(e));
    }
  });

  it('keep the box and k-means caps', () => {
    expect([0, 1, 100, 2000, 1e6].map((e) => LIMITS.box!(e))).toEqual([1e-6, 1e-6, 1e-6 * 100, 1e-3, 1e-3]);
    expect(LIMITS.kmeansCompactness!(0)).toBe(0);
    for (const e of FINITE) {
      expect(LIMITS.kmeansCompactness!(e)).toBeLessThanOrEqual(1e-3 * Math.abs(e));
      expect(LIMITS.kmeansCenters!(e)).toBeLessThanOrEqual(1);
    }
  });

  it('only accept NaN and infinite values that are the same on both sides', () => {
    const special = [NaN, Infinity, -Infinity];
    for (const [level, limit] of Object.entries(LIMITS)) {
      for (const a of special) {
        for (const b of special) expect(near(a, b, limit), `${level} ${a} ${b}`).toBe(Object.is(a, b));
        for (const finite of FINITE) {
          expect(near(a, finite, limit), `${level} ${a} ${finite}`).toBe(false);
          expect(near(finite, a, limit), `${level} ${finite} ${a}`).toBe(false);
        }
      }
      expect(near(-0, 0, limit)).toBe(true);
    }
  });
});

describe('wrapper', () => {
  const picture = () => stored('picture') as ImageArray;

  it('draws on a Mat like on an array, and keeps the input of other functions', () => {
    const image = picture();
    const before = image.data.slice();
    const mat = cv.mat(image);
    cv.circle(mat, [30, 30], 12, [1, 2, 3], -1);
    cv.fillPoly(mat, [Int32Array.of(5, 5, 60, 9, 30, 70)], [9, 8, 7]);
    expect(image.data).toEqual(before);
    const lab = cv.cvtColor(mat, 45);
    const result = mat.toImage();
    mat.free();
    cv.circle(image, [30, 30], 12, [1, 2, 3], -1);
    cv.fillPoly(image, [Int32Array.of(5, 5, 60, 9, 30, 70)], [9, 8, 7]);
    expect(result).toEqual(image);
    expect(lab).toEqual(cv.cvtColor(image, 45));
    expect(() => cv.cvtColor(mat, 45)).toThrow('This Mat was freed');
  });

  it('works on a view with an offset and changes only that view', () => {
    const { data, ...shape } = picture();
    const buffer = new Uint8Array(data.length + 14).fill(77);
    buffer.set(data, 7);
    const view = { data: buffer.subarray(7, 7 + data.length), ...shape };
    expect(cv.medianBlur(view, 3)).toEqual(cv.medianBlur(picture(), 3));
    cv.rectangle(view, [0, 0], [5, 5], [0, 0, 0], -1);
    expect(view.data[0]).toBe(0);
    expect([...buffer.slice(0, 7), ...buffer.slice(-7)]).toEqual(Array(14).fill(77));
  });

  it('rejects arrays that do not match their shape', () => {
    expect(() => cv.medianBlur({ ...picture(), width: 5 }, 3)).toThrow(RangeError);
  });

  it('keeps working after an error and after the memory grows, and frees its memory', async () => {
    const fresh = await loadOpenCV();
    const image = picture();
    const expected = cv.bilateralFilter(image, 9, 10, 10);
    expect(() => fresh.medianBlur(image, 2)).toThrow('ksize % 2 == 1');
    const mat = fresh.mat(image);
    const start = fresh.memoryBytes;
    const large = { data: new Uint8Array(6000 * 4000 * 3).fill(9), height: 4000, width: 6000, channels: 3 };
    for (let i = 0; i < 3; i++) fresh.cvtColor(large, 4); // the heap settles after two calls
    const grown = fresh.memoryBytes;
    expect(grown).toBeGreaterThan(start);
    expect(fresh.bilateralFilter(mat, 9, 10, 10)).toEqual(expected);
    for (let i = 0; i < 20; i++) fresh.cvtColor(large, 4);
    expect(fresh.memoryBytes).toBe(grown);
    expect(mat.toImage()).toEqual(image);
    mat.free();
  });

  it('gives each instance its own random state', async () => {
    const other = await loadOpenCV();
    const data = stored('samples_noise') as ImageArray<Float32Array>;
    const run = (instance: typeof cv) => instance.kmeans(data, 8, null, [3, 50, 0.5], 3, 2);
    cv.setRNGSeed(5);
    other.setRNGSeed(5);
    const first = run(cv);
    run(cv);
    expect(run(other)).toEqual(first);
  });
});
