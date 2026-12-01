// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Follows Pillow 13.0.0 (MIT-CMU, https://github.com/python-pillow/Pillow): libImaging/Storage.c, Image.py.

import { PyError } from './types.ts';

export type Mode =
  | '1' | 'L' | 'LA' | 'La' | 'P' | 'PA' | 'RGB' | 'RGBA' | 'RGBa' | 'RGBX'
  | 'CMYK' | 'YCbCr' | 'LAB' | 'I' | 'F' | 'I;16' | 'I;16B';

export type PixelData = Uint8Array | Uint16Array | Int32Array | Float32Array;

/**
 * Pixels as numpy.array(image) returns them: interleaved rows without padding. The exception is mode
 * "1", which holds 0 or 255 as in Pillow. "I;16" and "I;16B" hold native 16-bit values.
 */
export interface Raster {
  mode: Mode;
  width: number;
  height: number;
  data: PixelData;
}

const BANDS: Record<Mode, readonly string[]> = {
  '1': ['1'], L: ['L'], LA: ['L', 'A'], La: ['L', 'a'], P: ['P'], PA: ['P', 'A'],
  RGB: ['R', 'G', 'B'], RGBA: ['R', 'G', 'B', 'A'], RGBa: ['R', 'G', 'B', 'a'], RGBX: ['R', 'G', 'B', 'X'],
  CMYK: ['C', 'M', 'Y', 'K'], YCbCr: ['Y', 'Cb', 'Cr'], LAB: ['L', 'A', 'B'],
  I: ['I'], F: ['F'], 'I;16': ['I'], 'I;16B': ['I'],
};

export const bandNames = (mode: Mode): readonly string[] => BANDS[mode];

export function newPixels(mode: Mode, width: number, height: number): PixelData {
  const size = width * height;
  // Pillow's overflow checks use its own row size: 4 bytes for every multi-band pixel.
  if (width > 0x7fffffff / 4 - 1) throw new PyError('MemoryError', '');
  try {
    switch (mode) {
      case 'I':
        return new Int32Array(size);
      case 'F':
        return new Float32Array(size);
      case 'I;16':
      case 'I;16B':
        return new Uint16Array(size);
      default:
        return new Uint8Array(size * BANDS[mode].length);
    }
  } catch (e) {
    if (e instanceof RangeError) throw new PyError('MemoryError', '');
    throw e;
  }
}

export const newRaster = (mode: Mode, width: number, height: number): Raster => ({
  mode, width, height, data: newPixels(mode, width, height),
});

/** Python base classes of the exceptions that Pillow raises (other types derive from Exception only). */
const BASES: Record<string, string> = {
  UnidentifiedImageError: 'OSError',
  FileNotFoundError: 'OSError',
  UnicodeDecodeError: 'ValueError',
  IndexError: 'LookupError',
  KeyError: 'LookupError',
  DecompressionBombWarning: 'RuntimeWarning',
};

/** `isinstance(error, types)` for a Python exception. */
export function isPyError(error: unknown, ...types: string[]): error is PyError {
  if (!(error instanceof PyError)) return false;
  for (let type: string | undefined = error.pyType; type; type = BASES[type]) {
    if (types.includes(type)) return true;
  }
  return types.includes('Exception');
}

/** repr(bytes) */
export function bytesRepr(bytes: Uint8Array): string {
  const quote = bytes.includes(39) && !bytes.includes(34) ? '"' : "'";
  let out = `b${quote}`;
  for (const c of bytes) {
    if (c === 92 || c === quote.charCodeAt(0)) out += `\\${String.fromCharCode(c)}`;
    else if (c === 9) out += '\\t';
    else if (c === 10) out += '\\n';
    else if (c === 13) out += '\\r';
    else if (c < 32 || c > 126) out += `\\x${c.toString(16).padStart(2, '0')}`;
    else out += String.fromCharCode(c);
  }
  return out + quote;
}

export const MAX_IMAGE_PIXELS = Math.floor((1024 * 1024 * 1024) / 4 / 3);

let bombWarningIsError = false;

/** Runs `body` under `warnings.simplefilter("error", Image.DecompressionBombWarning)`. */
export function withBombWarningAsError<T>(body: () => T): T {
  const previous = bombWarningIsError;
  bombWarningIsError = true;
  try {
    return body();
  } finally {
    bombWarningIsError = previous;
  }
}

/** Image._decompression_bomb_check(); call it before allocating pixels. */
export function decompressionBombCheck(width: number, height: number, errorOnly = false): void {
  const pixels = BigInt(Math.max(1, width)) * BigInt(Math.max(1, height));
  if (pixels > 2n * BigInt(MAX_IMAGE_PIXELS)) {
    throw new PyError(
      'DecompressionBombError',
      `Image size (${pixels} pixels) exceeds limit of ${2 * MAX_IMAGE_PIXELS} pixels, ` +
        'could be decompression bomb DOS attack.',
    );
  }
  if (!errorOnly && bombWarningIsError && pixels > BigInt(MAX_IMAGE_PIXELS)) {
    throw new PyError(
      'DecompressionBombWarning',
      `Image size (${pixels} pixels) exceeds limit of ${MAX_IMAGE_PIXELS} pixels, ` +
        'could be decompression bomb DOS attack.',
    );
  }
}

/** Python's round(x) for a float: half to even. */
export function pyRound(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}
