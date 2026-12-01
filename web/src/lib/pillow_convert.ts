// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/libImaging/{Convert,ConvertYCbCr,Bands}.c
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only conversions from decodable
// modes to L, LA, La, RGB, RGBA, RGBa, I and I;16 are included.

import { PyError } from './types.ts';
import { type Mode, type PixelData, type Raster, newRaster } from './pillow_core.ts';

type Convert = (out: PixelData, src: PixelData, n: number) => void;

/** L24 of one pixel: ITU-R 601-2 luma. */
const luma = (r: number, g: number, b: number) => (r * 19595 + g * 38470 + b * 7471 + 0x8000) >>> 16;

const mulDiv255 = (a: number, b: number) => {
  const t = a * b + 128;
  return ((t >> 8) + t) >> 8;
};

/** Writes one gray value to every color band of the output. */
function gray(bands: number, step: number, value: (src: PixelData, i: number) => number, alphaBand = -1): Convert {
  return (out, src, n) => {
    const colors = bands === 2 || bands === 4 ? bands - 1 : bands;
    for (let i = 0, s = 0, o = 0; i < n; i++, s += step) {
      const v = value(src, s);
      for (let c = 0; c < colors; c++) out[o++] = v;
      if (bands > colors) out[o++] = alphaBand < 0 ? 255 : src[s + alphaBand];
    }
  };
}

const first = (src: PixelData, i: number) => src[i];
const clip8 = (src: PixelData, i: number) => (src[i] <= 0 ? 0 : src[i] >= 255 ? 255 : src[i]);
const saturate16 = (src: PixelData, i: number) => (src[i] > 255 ? 255 : src[i]);
const rgbLuma = (src: PixelData, i: number) => luma(src[i], src[i + 1], src[i + 2]);

/** Copies the first three of `step` source bands, adding opaque alpha when the output has four. */
const copyRgb = (step: 3 | 4, bands: 3 | 4): Convert => (out, src, n) => {
  if (step === 4 && bands === 4) {
    out.set(src);
    for (let o = 3; o < n * 4; o += 4) out[o] = 255;
    return;
  }
  for (let i = 0, s = 0, o = 0; i < n; i++, s += step, o += bands) {
    out[o] = src[s];
    out[o + 1] = src[s + 1];
    out[o + 2] = src[s + 2];
    if (bands === 4) out[o + 3] = 255;
  }
};

const cmykToRgb = (bands: 3 | 4): Convert => (out, src, n) => {
  for (let i = 0, s = 0, o = 0; i < n; i++, s += 4, o += bands) {
    const nk = 255 - src[s + 3];
    for (let c = 0; c < 3; c++) {
      const v = nk - mulDiv255(src[s + c], nk);
      out[o + c] = v <= 0 ? 0 : v;
    }
    if (bands === 4) out[o + 3] = 255;
  }
};

const ycbcrToRgb: Convert = (out, src, n) => {
  const table = (k: number) => Int16Array.from({ length: 256 }, (_, i) => Math.trunc(k * 64 * (i - 128) + 0.5));
  const rCr = table(1.402);
  const gCb = table(-0.34414);
  const gCr = table(-0.71414);
  const bCb = table(1.772);
  const clip = (v: number) => (v <= 0 ? 0 : v >= 255 ? 255 : v);
  for (let i = 0; i < n * 3; i += 3) {
    const y = src[i];
    const cb = src[i + 1];
    const cr = src[i + 2];
    out[i] = clip(y + (rCr[cr] >> 6));
    out[i + 1] = clip(y + ((gCb[cb] + gCr[cr]) >> 6));
    out[i + 2] = clip(y + (bCb[cb] >> 6));
  }
};

/** Multiplies every color band by alpha (RGBA to RGBa, LA to La). */
const premultiply = (bands: 2 | 4): Convert => (out, src, n) => {
  for (let i = 0; i < n * bands; i += bands) {
    const alpha = src[i + bands - 1];
    for (let c = 0; c < bands - 1; c++) out[i + c] = mulDiv255(src[i + c], alpha);
    out[i + bands - 1] = alpha;
  }
};

/** Divides every color band by alpha (RGBa to RGBA or RGB, La to LA). */
const unpremultiply = (bands: 2 | 4, outBands = bands as 2 | 3 | 4): Convert => (out, src, n) => {
  for (let i = 0, s = 0, o = 0; i < n; i++, s += bands, o += outBands) {
    const alpha = src[s + bands - 1];
    const copy = alpha === 255 || alpha === 0;
    for (let c = 0; c < bands - 1; c++) {
      const v = src[s + c];
      out[o + c] = copy ? v : Math.min(255, ((255 * v) / alpha) | 0);
    }
    if (outBands === bands) out[o + bands - 1] = alpha;
  }
};

const rgbToLa = (step: 3 | 4): Convert => gray(2, step, rgbLuma, step === 4 ? 3 : -1);
const l = gray(1, 1, first);

const CONVERTERS: Partial<Record<Mode, Partial<Record<Mode, Convert>>>> = {
  '1': { L: l, I: l, LA: gray(2, 1, first), RGB: gray(3, 1, first), RGBA: gray(4, 1, first) },
  L: {
    LA: gray(2, 1, first), I: l, RGB: gray(3, 1, first), RGBA: gray(4, 1, first), 'I;16': l, 'I;16B': l,
  },
  LA: {
    L: gray(1, 2, first), La: premultiply(2), RGB: gray(3, 2, first), RGBA: gray(4, 2, first, 1),
  },
  La: { LA: unpremultiply(2) },
  I: {
    L: gray(1, 1, clip8), RGB: gray(3, 1, clip8), RGBA: gray(4, 1, clip8),
    'I;16': gray(1, 1, (s, i) => (s[i] <= 0 ? 0 : s[i] >= 65535 ? 65535 : s[i])),
  },
  // Float values are truncated; values that do not fit in 32 bits saturate (NaN becomes 0) as on arm64.
  F: {
    L: gray(1, 1, (s, i) => (s[i] >= 255 ? 255 : s[i] > 0 ? Math.trunc(s[i]) : 0)),
    I: gray(1, 1, (s, i) => Math.max(-2147483648, Math.min(2147483647, Math.trunc(s[i]) || 0))),
  },
  RGB: {
    L: gray(1, 3, rgbLuma), LA: rgbToLa(3), La: rgbToLa(3), I: gray(1, 3, rgbLuma), 'I;16': gray(1, 3, rgbLuma),
    RGBA: copyRgb(3, 4), RGBa: copyRgb(3, 4),
  },
  RGBA: {
    L: gray(1, 4, rgbLuma), LA: rgbToLa(4), I: gray(1, 4, rgbLuma), RGB: copyRgb(4, 3), RGBa: premultiply(4),
  },
  RGBa: { RGBA: unpremultiply(4), RGB: unpremultiply(4, 3) },
  CMYK: { RGB: cmykToRgb(3), RGBA: cmykToRgb(4) },
  YCbCr: { L: gray(1, 3, first), LA: gray(2, 3, first), RGB: ycbcrToRgb },
  'I;16': { I: l, RGB: gray(3, 1, saturate16), L: gray(1, 1, saturate16), F: l },
  'I;16B': { I: l, L: gray(1, 1, saturate16), F: l },
};

const unsupported = (from: Mode, to: Mode, where = '') =>
  new PyError('ValueError', `conversion from ${from} to ${to} not supported${where}`);

/** ImagingCore.convert() for images without a palette. */
export function convertPixels(src: Raster, mode: Mode): Raster {
  if (src.mode === mode) return { ...src, data: src.data.slice() };
  const convert = CONVERTERS[src.mode]?.[mode];
  if (!convert) throw unsupported(src.mode, mode);
  const out = newRaster(mode, src.width, src.height);
  convert(out.data, src.data, src.width * src.height);
  return out;
}

/** frompalette(): `palette` holds 256 RGBA entries. */
export function convertFromPalette(src: Raster, mode: Mode, palette: Uint8Array): Raster {
  const step = src.mode === 'PA' ? 2 : 1;
  const bands = { L: 1, I: 1, LA: 2, RGB: 3, RGBA: 4 }[mode as string];
  if (!bands) throw new PyError('ValueError', 'conversion not supported');
  const out = newRaster(mode, src.width, src.height);
  const n = src.width * src.height;
  const data = out.data;
  const index = src.data;
  if (mode === 'RGBA' && step === 1) {
    const entries = new Uint32Array(palette.slice().buffer);
    const pixels = new Uint32Array(data.buffer);
    for (let i = 0; i < n; i++) pixels[i] = entries[index[i]];
    return out;
  }
  for (let i = 0, o = 0; i < n; i++) {
    const p = index[i * step] * 4;
    if (bands < 3) data[o++] = luma(palette[p], palette[p + 1], palette[p + 2]);
    else {
      data[o++] = palette[p];
      data[o++] = palette[p + 1];
      data[o++] = palette[p + 2];
    }
    if (bands % 2 === 0) data[o++] = step === 2 ? index[i * 2 + 1] : palette[p + 3];
  }
  return out;
}

/** ImagingConvertTransparent(): pixels of the given color become transparent. */
export function convertTransparent(src: Raster, mode: Mode, color: number | number[]): Raster {
  const alpha = mode === 'RGBA' || mode === 'LA';
  const isRgb = src.mode === 'RGB' && (alpha || mode === 'RGBa' || mode === 'La');
  const isGray = alpha && (src.mode === '1' || src.mode === 'I' || src.mode === 'I;16' || src.mode === 'L');
  if (!isRgb && !isGray) throw unsupported(src.mode, mode, ' in convert_transparent');
  if (Array.isArray(color) && color.length !== 3) {
    throw new PyError('TypeError', `function takes exactly 3 arguments (${color.length} given)`);
  }
  // A single number fills only the first value, which matters for RGB images.
  const [r, g, b] = (isGray ? new Array<number>(3).fill(Array.isArray(color) ? color[0] : color) : Array.isArray(color) ? color : [color, 0, 0]).map((v) => v & 255);

  // Every mode here expands to equal gray bands, and the 16-bit and 32-bit values saturate first.
  const base = isRgb ? src : convertPixels(src, src.mode === 'I' || src.mode === 'I;16' ? 'RGB' : 'L');
  const step = base.mode === 'RGB' ? 3 : 1;
  const n = src.width * src.height;
  const out = newRaster(mode, src.width, src.height);
  const bands = mode === 'RGBA' || mode === 'RGBa' ? 4 : 2;
  const keep = mode === 'RGBA' || mode === 'LA';
  const toLuma = isRgb && bands === 2;
  const data = out.data;
  const s = base.data;
  for (let i = 0, p = 0, o = 0; i < n; i++, p += step, o += bands) {
    const v0 = s[p];
    const v1 = step === 3 ? s[p + 1] : v0;
    const v2 = step === 3 ? s[p + 2] : v0;
    const match = v0 === r && v1 === g && v2 === b;
    if (toLuma) {
      // rgbT2a() writes the matched source color, so its red value lands in the L band.
      data[o] = match ? (keep ? r : 0) : luma(v0, v1, v2);
    } else if (!match || keep) {
      data[o] = v0;
      if (bands === 4) {
        data[o + 1] = v1;
        data[o + 2] = v2;
      }
    }
    data[o + bands - 1] = match ? 0 : 255;
  }
  return out;
}

/** ImagingGetBand() */
export function getBand(src: Raster, band: number, bands: number): Raster {
  if (band < 0 || band >= bands) throw new PyError('ValueError', 'band index out of range');
  if (bands === 1) return { ...src, data: src.data.slice() };
  const out = newRaster('L', src.width, src.height);
  for (let i = 0, p = band; i < out.data.length; i++, p += bands) out.data[i] = src.data[p];
  return out;
}

/** ImagingPutBand() */
export function putBand(dst: Raster, src: Raster, band: number, bands: number): void {
  if (src.width !== dst.width || src.height !== dst.height) throw new PyError('ValueError', 'images do not match');
  for (let i = 0, p = band; i < src.data.length; i++, p += bands) dst.data[p] = src.data[i];
}
