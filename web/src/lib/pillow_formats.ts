// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/{BmpImagePlugin,GifImagePlugin,WebPImagePlugin}.py
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only the first frame of an animation is available.

import { type CoreImage, WebPFile } from '../wasm/imagecodec.ts';
import { PyError } from './types.ts';
import { type Mode, type Raster, decompressionBombCheck, newRaster } from './pillow_core.ts';
import { byteAt, i16le, i32le, latin1, safeRead, startsWith } from './pillow_exif.ts';
import { ImageFile, type ImagePlugin } from './pillow_file.ts';

// ------------------------------------------------------------------------ BMP

const BMP_MODES: Record<number, [Mode, string]> = {
  1: ['P', 'P;1'], 4: ['P', 'P;4'], 8: ['P', 'P'], 16: ['RGB', 'BGR;15'], 24: ['RGB', 'BGR'], 32: ['RGB', 'BGRX'],
};

const enum Compression {
  Raw,
  Rle8,
  Rle4,
  Bitfields,
}

/** "bits:red,green,blue[,alpha]" masks to raw mode */
const BMP_MASKS: Record<string, string> = {
  '32:ff0000,ff00,ff,0': 'BGRX', '32:ff000000,ff0000,ff00,0': 'XBGR', '32:ff000000,ff00,ff,0': 'BGXR',
  '32:ff000000,ff0000,ff00,ff': 'ABGR', '32:ff,ff00,ff0000,ff000000': 'RGBA',
  '32:ff0000,ff00,ff,ff000000': 'BGRA', '32:ff000000,ff00,ff,ff0000': 'BGAR', '32:0,0,0,0': 'BGRA',
  '24:ff0000,ff00,ff': 'BGR', '16:f800,7e0,1f': 'BGR;16', '16:7c00,3e0,1f': 'BGR;15',
};

class BmpImageFile extends ImageFile {
  private rle: { rle4: boolean; offset: number; direction: number } | undefined;
  private expanded: Uint8Array | undefined;

  constructor(bytes: Uint8Array) {
    super(bytes);
    this.format = 'BMP';
    const { fp } = this;
    const head = fp.read(14);
    if (!startsWith(head, 'BM')) throw new PyError('SyntaxError', 'Not a BMP file');
    let offset = i32le(head, 10);
    const headerSize = i32le(fp.read(4));
    const header = safeRead(fp, headerSize - 4);

    let bits: number;
    let compression: number = Compression.Raw;
    let colors = 0;
    let padding = 3;
    let direction = -1;
    let masks: number[] = [];
    if (headerSize === 12) {
      this.width = i16le(header, 0);
      this.height = i16le(header, 2);
      bits = i16le(header, 6);
    } else if ([40, 52, 56, 64, 108, 124].includes(headerSize)) {
      const flipped = header[7] === 0xff;
      direction = flipped ? 1 : -1;
      this.width = i32le(header, 0);
      this.height = flipped ? 2 ** 32 - i32le(header, 4) : i32le(header, 4);
      bits = i16le(header, 10);
      compression = i32le(header, 12);
      const density = [i32le(header, 20), i32le(header, 24)];
      colors = i32le(header, 28);
      padding = 4;
      if (density[0] || density[1]) this.info.set('dpi', density.map((d) => d / 39.3701));
      if (compression === Compression.Bitfields) {
        if (header.length >= 48) {
          masks = Array.from({ length: header.length >= 52 ? 4 : 3 }, (_, i) => i32le(header, 36 + i * 4));
        } else {
          masks = [0, 1, 2].map(() => i32le(fp.read(4)));
        }
        if (masks.length === 3) masks.push(0);
      }
    } else {
      throw new PyError('OSError', `Unsupported BMP header type (${headerSize})`);
    }

    if (!colors) colors = 2 ** bits;
    if (offset === 14 + headerSize && bits <= 8) offset += padding * colors;
    const known = BMP_MODES[bits];
    if (!known) throw new PyError('OSError', `Unsupported BMP pixel depth (${bits})`);
    let rawMode: string;
    [this.mode, rawMode] = known;
    let isRle = false;
    if (compression === Compression.Bitfields) {
      const used = bits === 32 ? masks : masks.slice(0, 3);
      const masked = BMP_MASKS[`${bits}:${used.map((m) => m.toString(16)).join(',')}`];
      if (!masked) throw new PyError('OSError', 'Unsupported BMP bitfields layout');
      rawMode = masked;
      if (rawMode.includes('A')) this.mode = 'RGBA';
    } else if (compression === Compression.Rle8 || compression === Compression.Rle4) {
      isRle = true;
    } else if (compression !== Compression.Raw) {
      throw new PyError('OSError', `Unsupported BMP compression (${compression})`);
    }

    if (this.mode === 'P') {
      if (!(colors > 0 && colors <= 65536)) throw new PyError('OSError', `Unsupported BMP Palette size (${colors})`);
      const palette = fp.read(padding * colors);
      let isGray = true;
      for (let i = 0; i < colors && isGray; i++) {
        const value = colors === 2 ? i * 255 : i & 255;
        const at = i * padding;
        isGray = palette.length >= at + 3 && [0, 1, 2].every((c) => palette[at + c] === value);
      }
      if (isGray) {
        this.mode = colors <= 2 ? '1' : 'L';
        rawMode = this.mode;
      } else {
        this.rawPalette = { rawMode: padding === 4 ? 'BGRX' : 'BGR', bytes: palette.slice() };
      }
    }
    this.info.set('compression', compression);
    const start = offset || fp.position;
    const stride = Math.floor((this.width * bits + 31) / 8 / 4) * 4;
    if (isRle) this.rle = { rle4: compression === Compression.Rle4, offset: start, direction };
    this.tiles = [
      {
        codec: { name: 'raw', rawMode, stride, step: direction },
        extents: [0, 0, this.width, this.height],
        offset: start,
      },
    ];
    if (Math.min(this.width, this.height) <= 0) {
      throw new PyError('SyntaxError', 'not identified by this driver');
    }
  }

  protected override loadPrepare(): void {
    if (!this.rle) return;
    // BmpRleDecoder is written in Python: it expands the file and passes the pixels to the raw decoder.
    const rawMode = this.mode === '1' || this.mode === 'L' ? 'L' : 'P';
    const { rle4, offset, direction } = this.rle;
    this.fp.seek(offset);
    const data = this.expandRle(rle4);
    if (this.mode === 'RGB') throw new PyError('ValueError', 'unknown raw mode for given image mode');
    if (!data) throw new PyError('ValueError', 'not enough image data');
    this.tiles = [
      { codec: { name: 'raw', rawMode, stride: 0, step: direction }, extents: this.tiles[0].extents, offset: 0 },
    ];
    this.expanded = data;
    this.rle = undefined;
  }

  protected override loadRead(size: number): Uint8Array {
    const { expanded } = this;
    if (!expanded) return super.loadRead(size);
    this.expanded = new Uint8Array(0);
    return expanded;
  }

  private expandRle(rle4: boolean): Uint8Array | undefined {
    const { fp, width } = this;
    const total = width * this.height;
    const data = newRaster('L', width, this.height).data as Uint8Array;
    let length = 0;
    let x = 0;
    const put = (value: number) => {
      // Pillow lets the data grow past the image, but only uses the pixels inside it.
      if (length < total) data[length] = value;
      length++;
    };
    while (length < total) {
      const pair = fp.read(2);
      if (pair.length < 2) break;
      let [pixels] = pair;
      const value = pair[1];
      if (pixels) {
        if (x + pixels > width) pixels = Math.max(0, width - x);
        for (let i = 0; i < pixels; i++) put(rle4 ? (i % 2 ? value & 15 : value >> 4) : value);
        x += pixels;
      } else if (value === 0) {
        while (length % width) put(0);
        x = 0;
      } else if (value === 1) {
        break;
      } else if (value === 2) {
        const delta = fp.read(2);
        if (delta.length < 2) break;
        for (let n = Math.min(total - length, delta[0] + delta[1] * width); n > 0; n--) put(0);
        x = length % width;
      } else {
        const count = Math.min(total - length, value);
        const byteCount = rle4 ? (count + 1) >> 1 : count;
        const literal = fp.read(byteCount);
        literal.forEach((byte, i) => {
          if (!rle4) put(byte);
          else {
            put(byte >> 4);
            if (i * 2 + 1 < count) put(byte & 15);
          }
        });
        if (literal.length < byteCount || length === total) break;
        x += value;
        if (fp.position % 2) fp.position++;
      }
    }
    return length < total ? undefined : data;
  }
}

export const bmpPlugin: ImagePlugin = {
  format: 'BMP',
  accept: (prefix) => startsWith(prefix, 'BM'),
  open: (bytes) => new BmpImageFile(bytes),
};

// ------------------------------------------------------------------------ GIF

/** Tells whether a palette differs from the gray ramp. */
function isPaletteNeeded(palette: Uint8Array): boolean {
  for (let i = 0; i < palette.length; i += 3) {
    const value = i / 3;
    if (palette[i] !== value) return true;
    if (byteAt(palette, i + 1) !== value || byteAt(palette, i + 2) !== value) return true;
  }
  return false;
}

class GifImageFile extends ImageFile {
  private transparency: number | undefined;

  constructor(bytes: Uint8Array) {
    super(bytes);
    this.format = 'GIF';
    const { fp, info } = this;
    const header = fp.read(13);
    if (!gifPlugin.accept(header)) throw new PyError('SyntaxError', 'not a GIF file');
    info.set('version', header.slice(0, 6));
    this.width = i16le(header, 6);
    this.height = i16le(header, 8);
    const flags = byteAt(header, 10);
    let palette: Uint8Array | undefined;
    if (flags & 128) {
      info.set('background', byteAt(header, 11));
      const colors = fp.read(3 << ((flags & 7) + 1));
      if (isPaletteNeeded(colors)) palette = colors;
    }

    const block = (): Uint8Array | undefined => {
      const size = fp.read(1);
      return size.length && size[0] ? fp.read(size[0]) : undefined;
    };
    const comments: Uint8Array[] = [];
    let duration: number | undefined;
    let extension: [Uint8Array, number] | undefined;
    for (;;) {
      const s = fp.read(1);
      if (!s.length || s[0] === 0x3b) throw new PyError('EOFError', 'image not found in GIF frame');
      if (s[0] === 0x21) {
        const type = fp.read(1);
        let data = block();
        const label = byteAt(type, 0);
        if (label === 249 && data) {
          if (byteAt(data, 0) & 1) this.transparency = byteAt(data, 3);
          duration = i16le(data, 1) * 10;
        } else if (label === 254) {
          if (data?.length && comments.length) comments.push(Uint8Array.of(10));
          while (data?.length) {
            comments.push(data);
            data = block();
          }
          continue;
        } else if (label === 255 && data) {
          extension = [data.slice(), fp.position];
          if (startsWith(data, 'NETSCAPE2.0')) {
            const loop = block();
            if (loop && loop.length >= 3 && loop[0] === 1) info.set('loop', i16le(loop, 1));
          }
        }
        while (block()?.length);
      } else if (s[0] === 0x2c) {
        const local = fp.read(9);
        const x0 = i16le(local, 0);
        const y0 = i16le(local, 2);
        const x1 = x0 + i16le(local, 4);
        const y1 = y0 + i16le(local, 6);
        if (x1 > this.width || y1 > this.height) {
          const width = Math.max(x1, this.width);
          const height = Math.max(y1, this.height);
          decompressionBombCheck(width, height);
          this.width = width;
          this.height = height;
        }
        const localFlags = byteAt(local, 8);
        if (localFlags & 128) {
          const colors = fp.read(3 << ((localFlags & 7) + 1));
          palette = isPaletteNeeded(colors) ? colors : undefined;
        }
        const bits = byteAt(fp.read(1), 0);
        this.tiles = [
          {
            codec: { name: 'gif', bits, interlace: (localFlags & 64) !== 0, transparency: -1 },
            extents: [x0, y0, x1, y1],
            offset: fp.position,
          },
        ];
        break;
      }
    }
    this.mode = palette ? 'P' : 'L';
    if (palette) this.rawPalette = { rawMode: 'RGB', bytes: palette.slice() };
    if (this.transparency !== undefined) info.set('transparency', this.transparency);
    if (comments.length) {
      const text = comments.map(latin1).join('');
      info.set('comment', Uint8Array.from(text, (c) => c.charCodeAt(0)));
    }
    if (duration !== undefined) info.set('duration', duration);
    if (extension) info.set('extension', extension);
    if (Math.min(this.width, this.height) <= 0) {
      throw new PyError('SyntaxError', 'not identified by this driver');
    }
  }

  /** The canvas starts with the transparent color when there is one. */
  protected override initPixels(core: CoreImage): void {
    if (this.transparency) core.fill(this.transparency);
  }
}

export const gifPlugin: ImagePlugin = {
  format: 'GIF',
  accept: (prefix) => startsWith(prefix, 'GIF87a') || startsWith(prefix, 'GIF89a'),
  open: (bytes) => new GifImageFile(bytes),
};

// ----------------------------------------------------------------------- WebP

/** The canvas size from the file header. */
function webpSize(s: Uint8Array): [number, number] | undefined {
  const type = latin1(s.subarray(12, 16));
  if (type === 'VP8 ') {
    if (s.length >= 30 && s[23] === 0x9d && s[24] === 1 && s[25] === 0x2a) {
      return [i16le(s, 26) & 0x3fff, i16le(s, 28) & 0x3fff];
    }
  } else if (type === 'VP8X') {
    if (s.length >= 30) {
      const size24 = (at: number) => s[at] + (s[at + 1] << 8) + (s[at + 2] << 16) + 1;
      return [size24(24), size24(27)];
    }
  } else if (type === 'VP8L') {
    if (s.length >= 25 && s[20] === 0x2f) {
      const bits = i32le(s, 21);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
  }
  return undefined;
}

class WebPImageFile extends ImageFile {
  private readonly webp: WebPFile;

  constructor(bytes: Uint8Array) {
    super(bytes);
    this.format = 'WEBP';
    const header = bytes.subarray(0, 30);
    if (!webpPlugin.accept(header)) throw new PyError('SyntaxError', 'not a WEBP file');
    const size = webpSize(header);
    if (size) decompressionBombCheck(size[0], size[1], true);
    this.webp = new WebPFile(bytes);
    this.width = this.webp.width;
    this.height = this.webp.height;
    this.mode = this.webp.hasAlpha ? 'RGBA' : 'RGB';
    this.nFrames = this.webp.frames;
    this.isAnimated = this.nFrames > 1;
    const { background, loop, chunks } = this.webp;
    this.info.set('loop', loop);
    this.info.set('background', [16, 8, 0, 24].map((shift) => (background >>> shift) & 255));
    for (const [key, name] of [['icc_profile', 'ICCP'], ['exif', 'EXIF'], ['xmp', 'XMP ']]) {
      const chunk = chunks.get(name);
      if (chunk?.length) this.info.set(key, chunk);
    }
    if (Math.min(this.width, this.height) <= 0) {
      throw new PyError('SyntaxError', 'not identified by this driver');
    }
  }

  override load(): Raster {
    if (!this.raster) {
      const { raster, timestamp } = this.webp.firstFrame();
      // libwebp reports the end of the frame.
      this.info.set('timestamp', 0);
      this.info.set('duration', timestamp);
      this.raster = raster;
    }
    return this.raster;
  }
}

export const webpPlugin: ImagePlugin = {
  format: 'WEBP',
  accept: (prefix) =>
    startsWith(prefix, 'RIFF') &&
    startsWith(prefix.subarray(8), 'WEBP') &&
    ['VP8 ', 'VP8X', 'VP8L'].includes(latin1(prefix.subarray(12, 16))),
  open: (bytes) => new WebPImageFile(bytes),
};
