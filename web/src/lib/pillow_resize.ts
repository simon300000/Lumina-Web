// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/{Resample,Geometry}.c and _resize() in src/_imaging.c
// (MIT-CMU, https://github.com/python-pillow/Pillow). Upstream only uses NEAREST and LANCZOS.

import { MemoryError, ValueError } from '../engine/errors.ts';
import { type PixelData, type Raster, bandNames, newRaster } from './pillow_core.ts';

const PRECISION_BITS = 32 - 8 - 2;

const sinc = (x: number): number => {
  if (x === 0) return 1;
  x *= Math.PI;
  return Math.sin(x) / x;
};
const lanczos = (x: number): number => (x >= -3 && x < 3 ? sinc(x) * sinc(x / 3) : 0);

/** One source range per output pixel, and 22-bit fixed-point weights. */
interface Coefficients {
  ksize: number;
  bounds: Int32Array;
  weights: Int32Array;
}

/** For the part `from` to `to` of the input. */
function precomputeCoefficients(inSize: number, outSize: number, from: number, to: number): Coefficients {
  const scale = Math.fround(to - from) / outSize;
  const filterScale = Math.max(1, scale);
  const support = 3 * filterScale;
  const ksize = Math.ceil(support) * 2 + 1;
  if (outSize > Math.floor(0x7fffffff / (ksize * 8))) throw new MemoryError();
  const bounds = new Int32Array(outSize * 2);
  const weights = new Int32Array(outSize * ksize);
  const k = new Float64Array(ksize);
  const inverse = 1 / filterScale;
  for (let i = 0; i < outSize; i++) {
    const center = from + (i + 0.5) * scale;
    const min = Math.max(0, Math.trunc(center - support + 0.5));
    const count = Math.min(inSize, Math.trunc(center + support + 0.5)) - min;
    let sum = 0;
    for (let x = 0; x < count; x++) sum += k[x] = lanczos((x + min - center + 0.5) * inverse);
    for (let x = 0; x < count; x++) {
      const w = sum !== 0 ? k[x] / sum : k[x];
      weights[i * ksize + x] = Math.trunc((w < 0 ? -0.5 : 0.5) + w * (1 << PRECISION_BITS));
    }
    bounds[i * 2] = min;
    bounds[i * 2 + 1] = count;
  }
  return { ksize, bounds, weights };
}

const ROUND = 1 << (PRECISION_BITS - 1);
const clip8 = (v: number): number => {
  v >>= PRECISION_BITS;
  return v < 0 ? 0 : v > 255 ? 255 : v;
};

function horizontalPass(src: Raster, width: number, rows: number, offset: number, coeff: Coefficients): Raster {
  const out = newRaster(src.mode, width, rows);
  const bands = bandNames(src.mode).length;
  const { ksize, bounds, weights } = coeff;
  const s = src.data as Uint8Array;
  const d = out.data as Uint8Array;
  for (let y = 0, o = 0; y < rows; y++) {
    const row = (y + offset) * src.width * bands;
    for (let x = 0; x < width; x++, o += bands) {
      const first = row + bounds[x * 2] * bands;
      const k0 = x * ksize;
      const k1 = k0 + bounds[x * 2 + 1];
      if (bands === 4) {
        let s0 = ROUND;
        let s1 = ROUND;
        let s2 = ROUND;
        let s3 = ROUND;
        for (let k = k0, p = first; k < k1; k++, p += 4) {
          const w = weights[k];
          s0 = (s0 + s[p] * w) | 0;
          s1 = (s1 + s[p + 1] * w) | 0;
          s2 = (s2 + s[p + 2] * w) | 0;
          s3 = (s3 + s[p + 3] * w) | 0;
        }
        d[o] = clip8(s0);
        d[o + 1] = clip8(s1);
        d[o + 2] = clip8(s2);
        d[o + 3] = clip8(s3);
      } else if (bands === 3) {
        let s0 = ROUND;
        let s1 = ROUND;
        let s2 = ROUND;
        for (let k = k0, p = first; k < k1; k++, p += 3) {
          const w = weights[k];
          s0 = (s0 + s[p] * w) | 0;
          s1 = (s1 + s[p + 1] * w) | 0;
          s2 = (s2 + s[p + 2] * w) | 0;
        }
        d[o] = clip8(s0);
        d[o + 1] = clip8(s1);
        d[o + 2] = clip8(s2);
      } else {
        for (let c = 0; c < bands; c++) {
          let sum = ROUND;
          for (let k = k0, p = first + c; k < k1; k++, p += bands) sum = (sum + s[p] * weights[k]) | 0;
          d[o + c] = clip8(sum);
        }
      }
    }
  }
  return out;
}

function verticalPass(src: Raster, height: number, coeff: Coefficients): Raster {
  const out = newRaster(src.mode, src.width, height);
  const stride = src.width * bandNames(src.mode).length;
  const { ksize, bounds, weights } = coeff;
  const s = src.data as Uint8Array;
  const d = out.data as Uint8Array;
  // Sums whole rows instead of one pixel at a time; integer sums do not depend on the order.
  const sums = new Int32Array(stride);
  for (let y = 0; y < height; y++) {
    sums.fill(ROUND);
    for (let k = 0; k < bounds[y * 2 + 1]; k++) {
      const w = weights[y * ksize + k];
      const row = (bounds[y * 2] + k) * stride;
      for (let x = 0; x < stride; x++) sums[x] += s[row + x] * w;
    }
    const o = y * stride;
    for (let x = 0; x < stride; x++) d[o + x] = clip8(sums[x]);
  }
  return out;
}

/** The part of an image to resize, in pixels. */
export type ResizeBox = readonly [left: number, upper: number, right: number, lower: number];

/** ImagingResample() with LANCZOS, for 8-bit bands. */
export function resizeLanczos(src: Raster, width: number, height: number, box?: ResizeBox): Raster {
  if (src.mode === 'P' || src.mode === '1') throw new ValueError('image has wrong mode');
  if (!(src.data instanceof Uint8Array)) {
    throw new ValueError(`LANCZOS is not supported for mode ${src.mode}`);
  }
  // Pillow keeps the box as 32-bit floats.
  const [x0, y0, x1, y1] = (box ?? [0, 0, src.width, src.height]).map(Math.fround) as [number, number, number, number];
  if (x0 < 0 || y0 < 0) throw new ValueError("box offset can't be negative");
  if (x1 > src.width || y1 > src.height) throw new ValueError("box can't exceed original image size");
  if (x1 - x0 < 0 || y1 - y0 < 0) throw new ValueError("box can't be empty");
  const horizontal = width !== src.width || x0 !== 0 || x1 !== width;
  const vertical = height !== src.height || y0 !== 0 || y1 !== height;
  const horizontalFirst = !(src.height - height > 0 && src.height - height > (src.width - width) * 2);
  let out = src;
  if (horizontalFirst) {
    const v = horizontal || vertical ? precomputeCoefficients(src.height, height, y0, y1) : undefined;
    if (horizontal && v) {
      const firstRow = v.bounds[0];
      const lastRow = v.bounds[height * 2 - 2] + v.bounds[height * 2 - 1];
      for (let i = 0; i < height; i++) v.bounds[i * 2] -= firstRow;
      out = horizontalPass(
        out, width, lastRow - firstRow, firstRow, precomputeCoefficients(src.width, width, x0, x1));
    }
    if (vertical && v) out = verticalPass(out, height, v);
  } else {
    out = verticalPass(out, height, precomputeCoefficients(src.height, height, y0, y1));
    if (horizontal) out = horizontalPass(out, width, height, 0, precomputeCoefficients(src.width, width, x0, x1));
  }
  return out === src ? { ...src, data: src.data.slice() } : out;
}

/** COORD() over positions that start at `first` and advance by `step`, as ImagingScaleAffine() does. */
export function nearestPositions(outSize: number, inSize: number): Int32Array {
  const step = inSize / outSize;
  let position = step * 0.5;
  const out = new Int32Array(outSize);
  for (let i = 0; i < outSize; i++) {
    const p = Math.trunc(position);
    out[i] = p < inSize ? p : -1;
    position += step;
  }
  return out;
}

/** _resize() with NEAREST (ImagingScaleAffine); out-of-range positions are filled with zero. */
export function resizeNearest(src: Raster, width: number, height: number): Raster {
  if (src.data instanceof Uint16Array) {
    throw new ValueError(`NEAREST is not supported for mode ${src.mode}`);
  }
  const bands = bandNames(src.mode).length;
  const out = newRaster(src.mode, width, height);
  const xs = nearestPositions(width, src.width);
  const ys = nearestPositions(height, src.height);
  // Copy whole four-byte pixels when possible.
  const wide = bands === 4;
  const words = (data: PixelData) => new Uint32Array(data.buffer as ArrayBuffer, data.byteOffset, data.length / 4);
  const aligned = wide && src.data.byteOffset % 4 === 0;
  const s: PixelData | Uint32Array = aligned ? words(src.data) : src.data;
  const d: PixelData | Uint32Array = aligned ? words(out.data) : out.data;
  const step = aligned ? 1 : bands;
  let previous = -1;
  for (let y = 0; y < height; y++) {
    if (ys[y] < 0) continue;
    const to = y * width * step;
    if (ys[y] === previous) {
      d.copyWithin(to, to - width * step, to);
      continue;
    }
    previous = ys[y];
    const from = ys[y] * src.width * step;
    if (step === 1) {
      for (let x = 0; x < width; x++) if (xs[x] >= 0) d[to + x] = s[from + xs[x]];
    } else {
      for (let x = 0, o = to; x < width; x++, o += step) {
        if (xs[x] < 0) continue;
        const p = from + xs[x] * step;
        for (let c = 0; c < step; c++) d[o + c] = s[p + c];
      }
    }
  }
  return out;
}
