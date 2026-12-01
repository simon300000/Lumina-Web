// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/Geometry.c and Image.rotate() in src/PIL/Image.py
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only BICUBIC affine transforms are included.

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

const bicubic = (v1: number, v2: number, v3: number, v4: number, d: number): number => {
  const p2 = -v1 + v3;
  const p3 = 2 * (v1 - v2) + v3 - v4;
  const p4 = -v1 + v2 - v3 + v4;
  return v2 + d * (p2 + d * (p3 + d * p4));
};

/** ImagingTransform() with AFFINE and BICUBIC for 8-bit bands; pixels outside the source are zero. */
function affineBicubic(src: Raster, width: number, height: number, a: readonly number[]): Raster {
  const out = newRaster(src.mode, width, height);
  const bands = bandNames(src.mode).length;
  const { width: w, height: h } = src;
  const s = src.data as Uint8Array;
  const d = out.data as Uint8Array;
  const clipX = (x: number) => (x < 0 ? 0 : x < w ? x : w - 1) * bands;
  const rows = new Int32Array(4);
  const v = new Float64Array(4);
  for (let oy = 0, o = 0; oy < height; oy++) {
    const yin = oy + 0.5;
    for (let ox = 0; ox < width; ox++, o += bands) {
      const xin = ox + 0.5;
      let x = a[0] * xin + a[1] * yin + a[2];
      let y = a[3] * xin + a[4] * yin + a[5];
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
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
      rows[0] = Math.min(Math.max(fy - 1, 0), h - 1);
      // Rows outside the image repeat the row above them.
      for (let i = 1; i < 4; i++) rows[i] = fy - 1 + i >= 0 && fy - 1 + i < h ? fy - 1 + i : rows[i - 1];
      for (let c = 0; c < bands; c++) {
        for (let i = 0; i < 4; i++) {
          const row = rows[i] * w * bands + c;
          v[i] = bicubic(s[row + x0], s[row + x1], s[row + x2], s[row + x3], dx);
        }
        const value = bicubic(v[0], v[1], v[2], v[3], dy);
        d[o + c] = value <= 0 ? 0 : value >= 255 ? 255 : value;
      }
    }
  }
  return out;
}

/** Python's round(x, 15) */
const round15 = (x: number): number => Number(x.toFixed(15));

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
  const cos = round15(Math.cos(angle));
  const sin = round15(Math.sin(angle));
  const negativeSin = round15(-Math.sin(angle));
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
