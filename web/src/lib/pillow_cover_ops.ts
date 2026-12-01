// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The Pillow 13.0.0 operations used by `utils/bambu_3mf_cover.py`, ported from Pillow's integer algorithms:
 * `Image.convert` (to RGB / RGBA / RGBa), `Image.alpha_composite` (`AlphaComposite.c`), `Image.resize`
 * with `LANCZOS` (`Resample.c`, 8 bits per channel, 22-bit fixed-point coefficients), `Image.new`,
 * `Image.paste` and PNG save / open / verify (RGB, RGBA, L, LA, P, 1 and 16-bit gray inputs).
 * Pixels are exact; PNG bytes are not (the zlib stream differs), which only matters for byte comparisons.
 */

import { unzlibSync, zlibSync } from "fflate";
import { crc32 } from "./crc32.ts";
import { PyException, pyRepr } from "./py_builtins.ts";

/** Pillow modes this module can hold. `data` holds one byte per band; `I;16` holds 16-bit values. */
export type PillowMode = "1" | "L" | "LA" | "P" | "RGB" | "RGBA" | "RGBa" | "I;16" | "I" | "CMYK";

export interface PillowImage {
  readonly mode: PillowMode;
  readonly width: number;
  readonly height: number;
  /** Interleaved bands (Uint8Array), or Uint16Array / Int32Array for `I;16` / `I`. */
  readonly data: Uint8Array | Uint16Array | Int32Array;
  /** Mode `P`: RGB triplets (`palette.length / 3` entries). */
  readonly palette?: Uint8Array;
  /** `Image.info`; only `transparency` is used here (`P`: int index or per-index alpha bytes). */
  readonly info: { transparency?: number | Uint8Array | readonly number[] };
}

const BANDS: Record<PillowMode, number> = { "1": 1, L: 1, LA: 2, P: 1, RGB: 3, RGBA: 4, RGBa: 4, "I;16": 1, I: 1, CMYK: 4 };

export function newPillowImage(
  mode: PillowMode, width: number, height: number, data?: PillowImage["data"], extra: Partial<PillowImage> = {},
): PillowImage {
  const length = width * height * BANDS[mode];
  const buffer = data ?? (mode === "I;16" ? new Uint16Array(length) : mode === "I" ? new Int32Array(length) : new Uint8Array(length));
  return { mode, width, height, data: buffer, info: {}, ...extra };
}

/** `Image.new("RGB", size, color)`. */
export function newRgb(width: number, height: number, color: readonly [number, number, number]): PillowImage {
  const data = new Uint8Array(width * height * 3);
  for (let index = 0; index < data.length; index += 3) {
    data[index] = color[0];
    data[index + 1] = color[1];
    data[index + 2] = color[2];
  }
  return newPillowImage("RGB", width, height, data);
}

const conversionError = (from: string, to: string) => new PyException("ValueError", `conversion from ${from} to ${to} not supported`);

/** `Image.convert("RGBA")` for the supported modes. */
export function convertToRgba(image: PillowImage): PillowImage {
  const { mode, width, height } = image;
  const count = width * height;
  const out = new Uint8Array(count * 4);
  const src = image.data as Uint8Array;
  switch (mode) {
    case "RGBA":
      out.set(src);
      break;
    case "RGB":
      for (let i = 0; i < count; i += 1) {
        out[i * 4] = src[i * 3]!; out[i * 4 + 1] = src[i * 3 + 1]!; out[i * 4 + 2] = src[i * 3 + 2]!; out[i * 4 + 3] = 255;
      }
      break;
    case "L":
    case "1":
      for (let i = 0; i < count; i += 1) { const v = src[i]!; out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255; }
      break;
    case "LA":
      for (let i = 0; i < count; i += 1) { const v = src[i * 2]!; out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = src[i * 2 + 1]!; }
      break;
    case "P": {
      const palette = image.palette ?? new Uint8Array(0);
      const alphas = new Uint8Array(256).fill(255);
      const transparency = image.info.transparency;
      if (transparency instanceof Uint8Array) alphas.set(transparency.subarray(0, 256));
      else if (typeof transparency === "number") {
        // putpalettealpha(t, 0)
        if (transparency >= 0 && transparency < 256) alphas[transparency] = 0;
      }
      for (let i = 0; i < count; i += 1) {
        const index = src[i]!;
        out[i * 4] = palette[index * 3] ?? 0; out[i * 4 + 1] = palette[index * 3 + 1] ?? 0; out[i * 4 + 2] = palette[index * 3 + 2] ?? 0;
        out[i * 4 + 3] = alphas[index]!;
      }
      break;
    }
    case "I;16": {
      const wide = image.data as Uint16Array;
      for (let i = 0; i < count; i += 1) { const v = wide[i]! > 255 ? 255 : wide[i]!; out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255; }
      break;
    }
    case "I": {
      const wide = image.data as Int32Array;
      for (let i = 0; i < count; i += 1) { const v = wide[i]! < 0 ? 0 : wide[i]! > 255 ? 255 : wide[i]!; out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255; }
      break;
    }
    case "CMYK":
      for (let i = 0; i < count; i += 1) {
        const [r, g, b] = cmykToRgb(src[i * 4]!, src[i * 4 + 1]!, src[i * 4 + 2]!, src[i * 4 + 3]!);
        out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = 255;
      }
      break;
    default:
      throw conversionError(mode, "RGBA");
  }
  return newPillowImage("RGBA", width, height, out);
}

const muldiv255 = (a: number, b: number): number => {
  const tmp = a * b + 128;
  return ((tmp >> 8) + tmp) >> 8;
};

function cmykToRgb(c: number, m: number, y: number, k: number): [number, number, number] {
  // Convert.c cmyk2rgb
  const clip = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);
  const nk = 255 - k;
  return [clip(nk - muldiv255(c, nk)), clip(nk - muldiv255(m, nk)), clip(nk - muldiv255(y, nk))];
}

/** `Image.convert("RGB")` for the supported modes. */
export function convertToRgb(image: PillowImage): PillowImage {
  const { mode, width, height } = image;
  if (mode === "RGB") return newPillowImage("RGB", width, height, (image.data as Uint8Array).slice());
  const count = width * height;
  const out = new Uint8Array(count * 3);
  const src = image.data as Uint8Array;
  switch (mode) {
    case "RGBA":
    case "RGBa":
      for (let i = 0; i < count; i += 1) { out[i * 3] = src[i * 4]!; out[i * 3 + 1] = src[i * 4 + 1]!; out[i * 3 + 2] = src[i * 4 + 2]!; }
      break;
    case "L":
    case "1":
      for (let i = 0; i < count; i += 1) { const v = src[i]!; out[i * 3] = v; out[i * 3 + 1] = v; out[i * 3 + 2] = v; }
      break;
    case "LA":
      for (let i = 0; i < count; i += 1) { const v = src[i * 2]!; out[i * 3] = v; out[i * 3 + 1] = v; out[i * 3 + 2] = v; }
      break;
    case "P": {
      const palette = image.palette ?? new Uint8Array(0);
      for (let i = 0; i < count; i += 1) {
        const index = src[i]!;
        out[i * 3] = palette[index * 3] ?? 0; out[i * 3 + 1] = palette[index * 3 + 1] ?? 0; out[i * 3 + 2] = palette[index * 3 + 2] ?? 0;
      }
      break;
    }
    case "I;16":
    case "I": {
      const wide = image.data as Uint16Array | Int32Array;
      for (let i = 0; i < count; i += 1) { const v = wide[i]! < 0 ? 0 : wide[i]! > 255 ? 255 : wide[i]!; out[i * 3] = v; out[i * 3 + 1] = v; out[i * 3 + 2] = v; }
      break;
    }
    case "CMYK":
      for (let i = 0; i < count; i += 1) {
        const [r, g, b] = cmykToRgb(src[i * 4]!, src[i * 4 + 1]!, src[i * 4 + 2]!, src[i * 4 + 3]!);
        out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b;
      }
      break;
    default:
      throw conversionError(mode, "RGB");
  }
  return newPillowImage("RGB", width, height, out);
}

const SHIFT_FOR_DIV255 = (value: number): number => ((value >> 8) + value) >> 8;
const ALPHA_PRECISION_BITS = 7;

/** `Image.alpha_composite(destination, source)` (both RGBA, same size). */
export function alphaComposite(destination: PillowImage, source: PillowImage): PillowImage {
  if (destination.mode !== "RGBA" || source.mode !== "RGBA") {
    throw new PyException("ValueError", "images do not match");
  }
  if (destination.width !== source.width || destination.height !== source.height) {
    throw new PyException("ValueError", "images do not match");
  }
  const dst = destination.data as Uint8Array;
  const src = source.data as Uint8Array;
  const out = new Uint8Array(dst.length);
  for (let index = 0; index < dst.length; index += 4) {
    const sa = src[index + 3]!;
    if (sa === 0) {
      out[index] = dst[index]!; out[index + 1] = dst[index + 1]!; out[index + 2] = dst[index + 2]!; out[index + 3] = dst[index + 3]!;
      continue;
    }
    const blend = dst[index + 3]! * (255 - sa);
    const outa255 = sa * 255 + blend;
    // The C code uses 32-bit unsigned arithmetic; products stay below 2^32 here.
    const coef1 = Math.floor((sa * 255 * 255 * (1 << ALPHA_PRECISION_BITS)) / outa255);
    const coef2 = 255 * (1 << ALPHA_PRECISION_BITS) - coef1;
    for (let band = 0; band < 3; band += 1) {
      const tmp = src[index + band]! * coef1 + dst[index + band]! * coef2;
      out[index + band] = SHIFT_FOR_DIV255(tmp + (0x80 << ALPHA_PRECISION_BITS)) >> ALPHA_PRECISION_BITS;
    }
    out[index + 3] = SHIFT_FOR_DIV255(outa255 + 0x80);
  }
  return newPillowImage("RGBA", destination.width, destination.height, out);
}

// ---- LANCZOS resize (Resample.c, 8 bits per channel) ----

const RESAMPLE_PRECISION_BITS = 32 - 8 - 2;
const LANCZOS_SUPPORT = 3.0;

function sincFilter(x: number): number {
  if (x === 0.0) return 1.0;
  const scaled = x * Math.PI;
  return Math.sin(scaled) / scaled;
}

function lanczosFilter(x: number): number {
  if (-3.0 <= x && x < 3.0) return sincFilter(x) * sincFilter(x / 3.0);
  return 0.0;
}

function precomputeCoeffs(inSize: number, in0: number, in1: number, outSize: number) {
  const scale = (in1 - in0) / outSize;
  const filterScale = scale < 1.0 ? 1.0 : scale;
  const support = LANCZOS_SUPPORT * filterScale;
  const ksize = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2);
  const kk = new Int32Array(outSize * ksize);
  const weights = new Float64Array(ksize);
  for (let xx = 0; xx < outSize; xx += 1) {
    const center = in0 + (xx + 0.5) * scale;
    const ss = 1.0 / filterScale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    weights.fill(0);
    let total = 0.0;
    for (let x = 0; x < xmax; x += 1) {
      const weight = lanczosFilter((x + xmin - center + 0.5) * ss);
      weights[x] = weight;
      total += weight;
    }
    for (let x = 0; x < xmax; x += 1) {
      if (total !== 0.0) weights[x] = weights[x]! / total;
    }
    for (let x = 0; x < ksize; x += 1) {
      const value = weights[x]!;
      kk[xx * ksize + x] = value < 0 ? Math.trunc(-0.5 + value * (1 << RESAMPLE_PRECISION_BITS))
        : Math.trunc(0.5 + value * (1 << RESAMPLE_PRECISION_BITS));
    }
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
  }
  return { ksize, bounds, kk };
}

const clip8 = (value: number): number => {
  const shifted = value >> RESAMPLE_PRECISION_BITS;
  return shifted < 0 ? 0 : shifted > 255 ? 255 : shifted;
};

function resampleHorizontal(
  src: Uint8Array, srcWidth: number, channels: number, firstRow: number, rows: number, outWidth: number,
  ksize: number, bounds: Int32Array, kk: Int32Array,
): Uint8Array {
  const out = new Uint8Array(outWidth * rows * channels);
  const initial = 1 << (RESAMPLE_PRECISION_BITS - 1);
  for (let row = 0; row < rows; row += 1) {
    const rowOffset = (row + firstRow) * srcWidth * channels;
    for (let xx = 0; xx < outWidth; xx += 1) {
      const xmin = bounds[xx * 2]!;
      const xmax = bounds[xx * 2 + 1]!;
      const kOffset = xx * ksize;
      for (let band = 0; band < channels; band += 1) {
        let sum = initial;
        for (let x = 0; x < xmax; x += 1) sum += src[rowOffset + (x + xmin) * channels + band]! * kk[kOffset + x]!;
        out[(row * outWidth + xx) * channels + band] = clip8(sum);
      }
    }
  }
  return out;
}

function resampleVertical(
  src: Uint8Array, width: number, channels: number, outHeight: number,
  ksize: number, bounds: Int32Array, kk: Int32Array,
): Uint8Array {
  const out = new Uint8Array(width * outHeight * channels);
  const initial = 1 << (RESAMPLE_PRECISION_BITS - 1);
  const stride = width * channels;
  for (let yy = 0; yy < outHeight; yy += 1) {
    const ymin = bounds[yy * 2]!;
    const ymax = bounds[yy * 2 + 1]!;
    const kOffset = yy * ksize;
    for (let column = 0; column < stride; column += 1) {
      let sum = initial;
      for (let y = 0; y < ymax; y += 1) sum += src[(y + ymin) * stride + column]! * kk[kOffset + y]!;
      out[yy * stride + column] = clip8(sum);
    }
  }
  return out;
}

function resampleBytes(
  src: Uint8Array, width: number, height: number, channels: number, outWidth: number, outHeight: number,
): Uint8Array {
  // Image.resize returns a copy for an unchanged size; the passes below are only for changed sizes.
  const needHorizontal = outWidth !== width;
  const needVertical = outHeight !== height;
  const horizontal = precomputeCoeffs(width, 0, width, outWidth);
  const vertical = precomputeCoeffs(height, 0, height, outHeight);
  const firstRow = vertical.bounds[0]!;
  const lastRow = vertical.bounds[outHeight * 2 - 2]! + vertical.bounds[outHeight * 2 - 1]!;
  // Pillow 13.0.0 does the vertical pass first when it shrinks the image clearly more than the horizontal
  // one does. The C source is not available here; this condition was derived from, and agrees with, Pillow's
  // output for ~1,300 size pairs (tools/oracle/gen_cover.py checks it again with many more).
  if (needHorizontal && needVertical && outHeight < height && 2 * (width - outWidth) < height - outHeight) {
    const middle = resampleVertical(src, width, channels, outHeight, vertical.ksize, vertical.bounds, vertical.kk);
    return resampleHorizontal(middle, width, channels, 0, outHeight, outWidth, horizontal.ksize, horizontal.bounds, horizontal.kk);
  }
  let current = src;
  if (needHorizontal) {
    // Shift the vertical bounds to the rows kept by the horizontal pass.
    for (let index = 0; index < outHeight; index += 1) vertical.bounds[index * 2] = vertical.bounds[index * 2]! - firstRow;
    current = resampleHorizontal(
      src, width, channels, firstRow, lastRow - firstRow, outWidth, horizontal.ksize, horizontal.bounds, horizontal.kk,
    );
  }
  if (needVertical) {
    current = resampleVertical(current, needHorizontal ? outWidth : width, channels, outHeight, vertical.ksize, vertical.bounds, vertical.kk);
  }
  return current;
}

/** `RGB -> RGBa` (premultiply) from Convert.c `rgba2rgbA`. */
function premultiply(image: PillowImage): PillowImage {
  const src = image.data as Uint8Array;
  const out = new Uint8Array(src.length);
  for (let index = 0; index < src.length; index += 4) {
    const alpha = src[index + 3]!;
    out[index] = muldiv255(src[index]!, alpha);
    out[index + 1] = muldiv255(src[index + 1]!, alpha);
    out[index + 2] = muldiv255(src[index + 2]!, alpha);
    out[index + 3] = alpha;
  }
  return newPillowImage("RGBa", image.width, image.height, out);
}

/** `RGBa -> RGBA` (unpremultiply) from Convert.c `rgbA2rgba`. */
function unpremultiply(image: PillowImage): PillowImage {
  const src = image.data as Uint8Array;
  const out = new Uint8Array(src.length);
  for (let index = 0; index < src.length; index += 4) {
    const alpha = src[index + 3]!;
    if (alpha === 255 || alpha === 0) {
      out[index] = src[index]!; out[index + 1] = src[index + 1]!; out[index + 2] = src[index + 2]!;
    } else {
      for (let band = 0; band < 3; band += 1) {
        const value = Math.trunc((255 * src[index + band]!) / alpha);
        out[index + band] = value > 255 ? 255 : value;
      }
    }
    out[index + 3] = alpha;
  }
  return newPillowImage("RGBA", image.width, image.height, out);
}

/** `Image.resize((width, height), Image.Resampling.LANCZOS)` for RGB and RGBA images. */
export function resizeLanczos(image: PillowImage, width: number, height: number): PillowImage {
  if (image.width === width && image.height === height) {
    return newPillowImage(image.mode, width, height, (image.data as Uint8Array).slice(), { palette: image.palette, info: { ...image.info } });
  }
  if (image.mode === "RGBA") {
    const scaled = resizeLanczos(premultiply(image), width, height);
    return unpremultiply(scaled);
  }
  if (image.mode !== "RGB" && image.mode !== "RGBa" && image.mode !== "L") {
    throw new PyException("ValueError", `resize of mode ${image.mode} is not supported here`);
  }
  const channels = BANDS[image.mode];
  return newPillowImage(image.mode, width, height, resampleBytes(image.data as Uint8Array, image.width, image.height, channels, width, height));
}

/** `canvas.paste(image, (x, y))` for same-mode RGB images; the box is clipped like Pillow. */
export function pasteRgb(canvas: PillowImage, image: PillowImage, x: number, y: number): void {
  const target = canvas.data as Uint8Array;
  const source = image.data as Uint8Array;
  for (let row = 0; row < image.height; row += 1) {
    const targetRow = y + row;
    if (targetRow < 0 || targetRow >= canvas.height) continue;
    for (let column = 0; column < image.width; column += 1) {
      const targetColumn = x + column;
      if (targetColumn < 0 || targetColumn >= canvas.width) continue;
      const from = (row * image.width + column) * 3;
      const to = (targetRow * canvas.width + targetColumn) * 3;
      target[to] = source[from]!; target[to + 1] = source[from + 1]!; target[to + 2] = source[from + 2]!;
    }
  }
}

// ---- PNG ----

const PNG_MAGIC = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const u32 = (view: DataView, offset: number): number => view.getUint32(offset);

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let index = 0; index < 4; index += 1) out[4 + index] = type.charCodeAt(index);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

const PNG_OUT: Partial<Record<PillowMode, [bands: number, colorType: number]>> = { L: [1, 0], LA: [2, 4], RGB: [3, 2], RGBA: [4, 6] };

/** `image.save(buffer, format="PNG", optimize=...)` for 8-bit L / LA / RGB / RGBA images. */
export function encodePng(image: PillowImage, options: { optimize?: boolean } = {}): Uint8Array {
  const spec = PNG_OUT[image.mode];
  if (spec === undefined) throw new PyException("OSError", `cannot write mode ${image.mode} as PNG`);
  const [bands, colorType] = spec;
  const { width, height } = image;
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = colorType;
  const stride = width * bands;
  const raw = new Uint8Array(height * (stride + 1));
  const src = image.data as Uint8Array;
  const candidates = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y += 1) {
    const line = src.subarray(y * stride, (y + 1) * stride);
    const previous = y > 0 ? src.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bands ? line[x - bands]! : 0;
      const up = previous ? previous[x]! : 0;
      const upLeft = previous && x >= bands ? previous[x - bands]! : 0;
      const value = line[x]!;
      candidates[0]![x] = value;
      candidates[1]![x] = (value - left) & 255;
      candidates[2]![x] = (value - up) & 255;
      candidates[3]![x] = (value - ((left + up) >> 1)) & 255;
      const p = left + up - upLeft;
      const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - upLeft);
      candidates[4]![x] = (value - (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 255;
    }
    let best = 0;
    let bestScore = Infinity;
    candidates.forEach((candidate, filter) => {
      let score = 0;
      for (let x = 0; x < stride; x += 1) { const v = candidate[x]!; score += v < 128 ? v : 256 - v; }
      if (score < bestScore) { bestScore = score; best = filter; }
    });
    raw[y * (stride + 1)] = best;
    raw.set(candidates[best]!, y * (stride + 1) + 1);
  }
  const compressed = zlibSync(raw, { level: options.optimize ? 9 : 6 });
  const parts = [PNG_MAGIC, chunk("IHDR", header), chunk("IDAT", compressed), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

interface PngChunk { type: string; data: Uint8Array }

/** `repr(bytes)` of a 4-letter chunk id, as in Pillow's checksum error. */
const bytesRepr = (text: string): string => `b'${text}'`;

function readChunks(bytes: Uint8Array, verifyOnly = false, name?: string): PngChunk[] {
  let sawIdat = false;
  try {
    return readChunksInner(bytes, verifyOnly, (type) => { if (type === "IDAT") sawIdat = true; });
  } catch (error) {
    // Errors before the first IDAT happen while Pillow identifies the file.
    if (!sawIdat && !verifyOnly) throw unidentified(name);
    throw error;
  }
}

function unidentified(name?: string): PyException {
  return new PyException("UnidentifiedImageError", `cannot identify image file ${name === undefined ? "<_io.BytesIO object>" : pyRepr(name)}`);
}

function readChunksInner(bytes: Uint8Array, verifyOnly: boolean, seen: (type: string) => void): PngChunk[] {
  const chunks: PngChunk[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  for (;;) {
    if (offset + 8 > bytes.length) throw new PyException("OSError", "image file is truncated");
    const length = u32(view, offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    seen(type);
    if (offset + 12 + length > bytes.length) throw new PyException("OSError", "image file is truncated");
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    const expected = u32(view, offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== expected) {
      throw new PyException("SyntaxError", `broken PNG file (bad header checksum in ${bytesRepr(type)})`);
    }
    chunks.push({ type, data: verifyOnly ? new Uint8Array(0) : body });
    offset += 12 + length;
    if (type === "IEND") return chunks;
  }
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && PNG_MAGIC.every((value, index) => bytes[index] === value);
}

/** `Image.open(BytesIO(png)).verify()`: checks the signature and every chunk checksum. */
export function verifyPng(bytes: Uint8Array): void {
  if (!hasPngSignature(bytes)) throw unidentified();
  readChunks(bytes, true);
}

const MAX_IMAGE_PIXELS = 89478485;

const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;

/** Default decoder: PNG (all colour types, bit depths and Adam7) as Pillow opens it. */
export function decodePng(bytes: Uint8Array, options: { path?: string } = {}): PillowImage {
  if (!hasPngSignature(bytes)) throw unidentified(options.path);
  const chunks = readChunks(bytes, false, options.path);
  const ihdr = chunks.find((item) => item.type === "IHDR")?.data;
  if (!ihdr || ihdr.length < 13) throw new PyException("SyntaxError", "broken PNG file (missing IHDR)");
  const header = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);
  const width = header.getUint32(0);
  const height = header.getUint32(4);
  const depth = ihdr[8]!;
  const colorType = ihdr[9]!;
  const interlace = ihdr[12]!;
  if (width * height > MAX_IMAGE_PIXELS * 2) {
    throw new PyException(
      "DecompressionBombError",
      `Image size (${width * height} pixels) exceeds limit of ${MAX_IMAGE_PIXELS * 2} pixels, could be decompression bomb DOS attack.`,
    );
  }
  const channelsByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (channels === undefined || ![1, 2, 4, 8, 16].includes(depth)) throw new PyException("OSError", "unsupported PNG image mode");
  const idat = chunks.filter((item) => item.type === "IDAT");
  const joined = new Uint8Array(idat.reduce((total, item) => total + item.data.length, 0));
  let cursor = 0;
  for (const item of idat) { joined.set(item.data, cursor); cursor += item.data.length; }
  let inflated: Uint8Array;
  try {
    inflated = unzlibSync(joined);
  } catch (error) {
    throw new PyException("OSError", `broken data stream when reading image file: ${(error as Error).message}`);
  }
  const bitsPerPixel = channels * depth;
  const bytesPerPixel = Math.max(1, bitsPerPixel >> 3);
  const samples = new Uint16Array(width * height * channels);
  let position = 0;
  const passes = interlace === 1 ? ADAM7 : ([[0, 0, 1, 1]] as const);
  for (const [x0, y0, dx, dy] of passes) {
    const passWidth = Math.ceil((width - x0) / dx);
    const passHeight = Math.ceil((height - y0) / dy);
    if (passWidth <= 0 || passHeight <= 0) continue;
    const stride = Math.ceil((passWidth * bitsPerPixel) / 8);
    let previous = new Uint8Array(stride);
    for (let row = 0; row < passHeight; row += 1) {
      if (position + 1 + stride > inflated.length) throw new PyException("OSError", "image file is truncated");
      const filter = inflated[position]!;
      const line = inflated.slice(position + 1, position + 1 + stride);
      position += 1 + stride;
      for (let x = 0; x < stride; x += 1) {
        const left = x >= bytesPerPixel ? line[x - bytesPerPixel]! : 0;
        const up = previous[x]!;
        const upLeft = x >= bytesPerPixel ? previous[x - bytesPerPixel]! : 0;
        let predictor = 0;
        if (filter === 1) predictor = left;
        else if (filter === 2) predictor = up;
        else if (filter === 3) predictor = (left + up) >> 1;
        else if (filter === 4) {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - upLeft);
          predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        } else if (filter !== 0) throw new PyException("OSError", "unknown filter type");
        line[x] = (line[x]! + predictor) & 255;
      }
      for (let column = 0; column < passWidth; column += 1) {
        const target = ((y0 + row * dy) * width + (x0 + column * dx)) * channels;
        for (let band = 0; band < channels; band += 1) {
          const sampleIndex = column * channels + band;
          let value: number;
          if (depth === 8) value = line[sampleIndex]!;
          else if (depth === 16) value = (line[sampleIndex * 2]! << 8) | line[sampleIndex * 2 + 1]!;
          else {
            const bit = sampleIndex * depth;
            value = (line[bit >> 3]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
          }
          samples[target + band] = value;
        }
      }
      previous = line;
    }
  }
  const scale = (value: number): number => (depth >= 8 ? value : Math.floor((value * 255) / ((1 << depth) - 1)));
  const info: PillowImage["info"] = {};
  const count = width * height;
  if (colorType === 3) {
    const plte = chunks.find((item) => item.type === "PLTE")?.data ?? new Uint8Array(0);
    const trns = chunks.find((item) => item.type === "tRNS")?.data;
    if (trns) {
      // PngImagePlugin: a "simple" palette (all 255 but a single 0) becomes an index.
      const zero = trns.indexOf(0);
      const simple = zero >= 0 && trns.every((value, index) => (index === zero ? value === 0 : value === 255));
      if (simple) info.transparency = zero;
      else info.transparency = trns.slice();
    }
    const data = new Uint8Array(count);
    for (let index = 0; index < count; index += 1) data[index] = samples[index]!;
    return newPillowImage("P", width, height, data, { palette: plte.slice(), info });
  }
  if (colorType === 0) {
    if (depth === 1) {
      const data = new Uint8Array(count);
      for (let index = 0; index < count; index += 1) data[index] = samples[index]! ? 255 : 0;
      return newPillowImage("1", width, height, data);
    }
    if (depth === 16) return newPillowImage("I;16", width, height, Uint16Array.from(samples.subarray(0, count)));
    const data = new Uint8Array(count);
    for (let index = 0; index < count; index += 1) data[index] = scale(samples[index]!);
    return newPillowImage("L", width, height, data);
  }
  const high = (value: number): number => (depth === 16 ? value >> 8 : value);
  if (colorType === 2) {
    const data = new Uint8Array(count * 3);
    for (let index = 0; index < count * 3; index += 1) data[index] = high(samples[index]!);
    return newPillowImage("RGB", width, height, data);
  }
  if (colorType === 4) {
    if (depth === 16) {
      // Pillow reads 16-bit gray+alpha as RGBA.
      const data = new Uint8Array(count * 4);
      for (let index = 0; index < count; index += 1) {
        const v = high(samples[index * 2]!);
        data[index * 4] = v; data[index * 4 + 1] = v; data[index * 4 + 2] = v; data[index * 4 + 3] = high(samples[index * 2 + 1]!);
      }
      return newPillowImage("RGBA", width, height, data);
    }
    const data = new Uint8Array(count * 2);
    for (let index = 0; index < count * 2; index += 1) data[index] = samples[index]!;
    return newPillowImage("LA", width, height, data);
  }
  const data = new Uint8Array(count * 4);
  for (let index = 0; index < count * 4; index += 1) data[index] = high(samples[index]!);
  return newPillowImage("RGBA", width, height, data);
}
