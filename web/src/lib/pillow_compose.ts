// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/{AlphaComposite,Crop,Paste,Fill}.c
// (MIT-CMU, https://github.com/python-pillow/Pillow).

import { PyError } from './types.ts';
import { type Raster, bandNames, newRaster } from './pillow_core.ts';

const mismatch = () => new PyError('ValueError', 'images do not match');

/** Blends two bytes: BLEND(mask, in1, in2). */
export const blend = (mask: number, in1: number, in2: number): number => {
  const t = in1 * (255 - mask) + in2 * mask + 128;
  return ((t >> 8) + t) >> 8;
};

/** ImagingAlphaComposite(): RGBA or LA `src` over `dst`. */
export function alphaCompositePixels(dst: Raster, src: Raster): Raster {
  if (dst.mode !== 'RGBA' && dst.mode !== 'LA') throw new PyError('ValueError', 'image has wrong mode');
  if (dst.mode !== src.mode || dst.width !== src.width || dst.height !== src.height) throw mismatch();
  const out = newRaster(dst.mode, dst.width, dst.height);
  const bands = dst.mode === 'RGBA' ? 4 : 2;
  const d = dst.data;
  const s = src.data;
  const o = out.data;
  for (let i = 0; i < o.length; i += bands) {
    const srcAlpha = s[i + bands - 1];
    if (srcAlpha === 0) {
      for (let c = 0; c < bands; c++) o[i + c] = d[i + c];
      continue;
    }
    const outAlpha255 = srcAlpha * 255 + d[i + bands - 1] * (255 - srcAlpha);
    // 7 extra bits of precision, in unsigned 32-bit arithmetic.
    const coef1 = Math.floor((srcAlpha * 255 * 255 * 128) / outAlpha255);
    const coef2 = 255 * 128 - coef1;
    for (let c = 0; c < bands - 1; c++) {
      const t = s[i + c] * coef1 + d[i + c] * coef2 + (0x80 << 7);
      o[i + c] = ((t >> 8) + t) >> 15;
    }
    const a = outAlpha255 + 0x80;
    o[i + bands - 1] = ((a >> 8) + a) >> 8;
  }
  return out;
}

/** ImagingPaste(): pastes all of `src` with its top-left corner at (x0, y0), clipped to `dst`. */
export function pastePixels(dst: Raster, src: Raster, x0: number, y0: number, mask?: Raster): void {
  const bands = bandNames(dst.mode).length;
  if (bandNames(src.mode).length !== bands || src.data.BYTES_PER_ELEMENT !== dst.data.BYTES_PER_ELEMENT) {
    throw mismatch();
  }
  if (mask && (mask.width !== src.width || mask.height !== src.height)) throw mismatch();
  if (mask && mask.mode !== 'L') throw new PyError('ValueError', 'bad transparency mask');
  const sx = Math.max(0, -x0);
  const sy = Math.max(0, -y0);
  const dx = Math.max(0, x0);
  const dy = Math.max(0, y0);
  const width = Math.min(src.width - sx, dst.width - dx);
  const height = Math.min(src.height - sy, dst.height - dy);
  if (width <= 0 || height <= 0) return;
  const overlap = dst.data === src.data && dy > sy;
  for (let row = 0; row < height; row++) {
    const y = overlap ? height - 1 - row : row;
    const from = ((y + sy) * src.width + sx) * bands;
    const to = ((y + dy) * dst.width + dx) * bands;
    if (!mask) {
      dst.data.set(src.data.subarray(from, from + width * bands) as never, to);
      continue;
    }
    const m = (y + sy) * src.width + sx;
    for (let x = 0; x < width; x++) {
      const a = mask.data[m + x];
      for (let c = x * bands; c < (x + 1) * bands; c++) {
        dst.data[to + c] = blend(a, dst.data[to + c], src.data[from + c]);
      }
    }
  }
}

/** ImagingCrop(): areas outside the source are zero. */
export function cropPixels(src: Raster, x0: number, y0: number, x1: number, y1: number): Raster {
  const out = newRaster(src.mode, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
  pastePixels(out, src, -x0, -y0);
  return out;
}
