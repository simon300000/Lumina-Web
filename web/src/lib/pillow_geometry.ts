// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/Geometry.c and Image.rotate() in src/PIL/Image.py
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only BICUBIC affine transforms are included.

import { fma } from './fma.ts';
import { type Raster, bandNames, newRaster } from './pillow_core.ts';

export type Transpose =
  | 'FLIP_LEFT_RIGHT' | 'FLIP_TOP_BOTTOM' | 'ROTATE_90' | 'ROTATE_180' | 'ROTATE_270' | 'TRANSPOSE' | 'TRANSVERSE';

/** Image.transpose(); ROTATE_* is counterclockwise. */
export function transposePixels(src: Raster, method: Transpose): Raster {
  const { width: w, height: h } = src;
  const swap = method !== 'FLIP_LEFT_RIGHT' && method !== 'FLIP_TOP_BOTTOM' && method !== 'ROTATE_180';
  const out = swap ? newRaster(src.mode, h, w) : newRaster(src.mode, w, h);
  // Source pixel = start + x * stepX + y * stepY for output pixel (x, y).
  const [start, stepX, stepY] = {
    FLIP_LEFT_RIGHT: [w - 1, -1, w],
    FLIP_TOP_BOTTOM: [(h - 1) * w, 1, -w],
    ROTATE_180: [h * w - 1, -1, -w],
    TRANSPOSE: [0, w, 1],
    ROTATE_90: [w - 1, w, -1],
    ROTATE_270: [(h - 1) * w, -w, 1],
    TRANSVERSE: [h * w - 1, -w, -1],
  }[method];
  const bands = bandNames(src.mode).length;
  const s = src.data;
  const d = out.data;
  for (let y = 0, o = 0; y < out.height; y++) {
    let p = (start + y * stepY) * bands;
    const step = stepX * bands;
    for (let x = 0; x < out.width; x++, p += step) {
      for (let c = 0; c < bands; c++) d[o++] = s[p + c];
    }
  }
  return out;
}

// The arm64 reference build fuses multiply-adds. That can change the result only when plain arithmetic
// lands next to a whole number or an image edge, so only those pixels use the much slower fma().
const NEAR = 1e-7;

type MulAdd = (a: number, b: number, c: number) => number;
const mulAdd: MulAdd = (a, b, c) => a * b + c;

const bicubic = (v1: number, v2: number, v3: number, v4: number, d: number, f: MulAdd): number => {
  const p2 = -v1 + v3;
  const p3 = 2 * (v1 - v2) + v3 - v4;
  const p4 = -v1 + v2 - v3 + v4;
  return f(d, f(d, f(d, p4, p3), p2), v2);
};

/** ImagingTransform() with AFFINE and BICUBIC for 8-bit bands; pixels outside the source are zero. */
function affineBicubic(src: Raster, width: number, height: number, a: readonly number[]): Raster {
  const out = newRaster(src.mode, width, height);
  const bands = bandNames(src.mode).length;
  const { width: w, height: h } = src;
  const s = src.data as Uint8Array;
  const d = out.data as Uint8Array;
  const [a0, a1, a2, a3, a4, a5] = a;
  const clipX = (x: number) => (x < 0 ? 0 : x < w ? x : w - 1) * bands;

  /** bicubic_filter8() and bicubic_filter32RGB(). Returns false when the result needs the exact arithmetic. */
  const filter = (x: number, y: number, o: number, f: MulAdd, exact: boolean): boolean => {
    if (!exact && (Math.abs(x) < NEAR || Math.abs(x - w) < NEAR || Math.abs(y) < NEAR || Math.abs(y - h) < NEAR)) {
      return false;
    }
    if (x < 0 || x >= w || y < 0 || y >= h) return true;
    x -= 0.5;
    y -= 0.5;
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const dx = x - fx;
    const dy = y - fy;
    const x0 = clipX(fx - 1);
    const x1 = clipX(fx);
    const x2 = clipX(fx + 1);
    const x3 = clipX(fx + 2);
    const stride = w * bands;
    // The first row is clamped; later rows outside the image repeat the row before them.
    const r0 = Math.min(Math.max(fy - 1, 0), h - 1) * stride;
    const r1 = fy >= 0 && fy < h ? fy * stride : r0;
    const r2 = fy + 1 >= 0 && fy + 1 < h ? (fy + 1) * stride : r1;
    const r3 = fy + 2 >= 0 && fy + 2 < h ? (fy + 2) * stride : r2;
    for (let c = 0; c < bands; c++) {
      const v0 = bicubic(s[r0 + x0 + c], s[r0 + x1 + c], s[r0 + x2 + c], s[r0 + x3 + c], dx, f);
      const v1 = bicubic(s[r1 + x0 + c], s[r1 + x1 + c], s[r1 + x2 + c], s[r1 + x3 + c], dx, f);
      const v2 = bicubic(s[r2 + x0 + c], s[r2 + x1 + c], s[r2 + x2 + c], s[r2 + x3 + c], dx, f);
      const v3 = bicubic(s[r3 + x0 + c], s[r3 + x1 + c], s[r3 + x2 + c], s[r3 + x3 + c], dx, f);
      const value = bicubic(v0, v1, v2, v3, dy, f);
      if (!exact && value > -NEAR && value < 255 + NEAR && Math.abs(value - Math.round(value)) < NEAR) {
        // Equal source values give that value exactly, with and without fused operations.
        const first = s[r0 + x0 + c];
        for (const r of [r0, r1, r2, r3]) {
          for (const p of [x0, x1, x2, x3]) if (s[r + p + c] !== first) return false;
        }
      }
      d[o + c] = value <= 0 ? 0 : value >= 255 ? 255 : value;
    }
    return true;
  };

  for (let oy = 0, o = 0; oy < height; oy++) {
    const yin = oy + 0.5;
    for (let ox = 0; ox < width; ox++, o += bands) {
      const xin = ox + 0.5;
      if (!filter(a0 * xin + a1 * yin + a2, a3 * xin + a4 * yin + a5, o, mulAdd, false)) {
        filter(fma(a0, xin, a1 * yin) + a2, fma(a3, xin, a4 * yin) + a5, o, fma, true);
      }
    }
  }
  return out;
}

/** Python's round(x, 15) */
const round15 = (x: number): number => Number(x.toFixed(15));

const SCALE_BITS = 128n;
const ONE = 1n << SCALE_BITS;

/**
 * Correctly rounded [sin(x), cos(x)] for |x| < 7. Rounding to 15 decimals makes the last bit visible,
 * and the last bit of Math.sin() and Math.cos() depends on the JavaScript engine.
 */
function exactSinCos(x: number): [number, number] {
  // |x| as a fixed-point integer; every double of this size above 2^-76 fits exactly.
  let bits = 0n;
  for (let rest = Math.abs(x), shift = SCALE_BITS; rest > 0 && shift >= 0n; ) {
    const whole = Math.trunc(rest);
    bits += BigInt(whole) << shift;
    rest = (rest - whole) * 2 ** 32;
    shift -= 32n;
  }
  const square = (bits * bits) >> SCALE_BITS;
  const series = (first: bigint, start: bigint): number => {
    let sum = 0n;
    let term = first;
    for (let n = start; term !== 0n; n += 2n) {
      sum += term;
      term = -((term * square) >> SCALE_BITS) / (n * (n + 1n));
    }
    return Number(sum) / Number(ONE);
  };
  const sin = series(bits, 2n);
  return [x < 0 ? -sin : sin, series(ONE, 1n)];
}

/**
 * Image.rotate(angle, BICUBIC, expand=True) for an angle that is not a multiple of 90 degrees.
 * RGBA images must already be premultiplied.
 */
export function rotateBicubicExpand(src: Raster, degrees: number): Raster {
  let w = src.width;
  let h = src.height;
  const cx = w / 2;
  const cy = h / 2;
  const angle = -(degrees * (Math.PI / 180));
  const [exactSin, exactCos] = exactSinCos(angle);
  const cos = round15(exactCos);
  const sin = round15(exactSin);
  const negativeSin = round15(-exactSin);
  const m = [cos, sin, 0, negativeSin, cos, 0];
  const transform = (x: number, y: number): [number, number] => [
    m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5],
  ];
  [m[2], m[5]] = transform(-cx, -cy);
  m[2] += cx;
  m[5] += cy;
  const corners = [transform(0, 0), transform(w, 0), transform(w, h), transform(0, h)];
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  const nw = Math.ceil(Math.max(...xs)) - Math.floor(Math.min(...xs));
  const nh = Math.ceil(Math.max(...ys)) - Math.floor(Math.min(...ys));
  [m[2], m[5]] = transform(-(nw - w) / 2, -(nh - h) / 2);
  w = nw;
  h = nh;
  return affineBicubic(src, w, h, m);
}
