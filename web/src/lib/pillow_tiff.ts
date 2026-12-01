// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/TiffImagePlugin.py
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only the first page is available.

import { CoreImage, ImageCodec } from '../wasm/imagecodec.ts';
import { PyError } from './types.ts';
import { type Mode, type Raster, decompressionBombCheck } from './pillow_core.ts';
import { ORIENTATION, type TagValue, TiffDirectory, isTiff } from './pillow_exif.ts';
import { ImageFile, type ImagePlugin } from './pillow_file.ts';
import { orientationMethod } from './pillow_image.ts';
import { transposePixels } from './pillow_geometry.ts';

const COMPRESSIONS: Record<number, string> = {
  1: 'raw', 2: 'tiff_ccitt', 3: 'group3', 4: 'group4', 5: 'tiff_lzw', 6: 'tiff_jpeg', 7: 'jpeg',
  8: 'tiff_adobe_deflate', 32771: 'tiff_raw_16', 32773: 'packbits', 32809: 'tiff_thunderscan',
  32946: 'tiff_deflate', 34676: 'tiff_sgilog', 34677: 'tiff_sgilog24', 34925: 'lzma', 50000: 'zstd', 50001: 'webp',
};

/**
 * "byte order|photometric|sample format|fill order|bits per sample|extra samples" to mode and raw mode.
 * "*" means both byte orders.
 */
const OPEN_INFO: Record<string, [Mode, string]> = {
  '*|0|1|1|1|': ['1', '1;I'], '*|0|1|2|1|': ['1', '1;IR'], '*|1|1|1|1|': ['1', '1'],
  '*|1|1|2|1|': ['1', '1;R'], '*|0|1|1|2|': ['L', 'L;2I'], '*|0|1|2|2|': ['L', 'L;2IR'],
  '*|1|1|1|2|': ['L', 'L;2'], '*|1|1|2|2|': ['L', 'L;2R'], '*|0|1|1|4|': ['L', 'L;4I'],
  '*|0|1|2|4|': ['L', 'L;4IR'], '*|1|1|1|4|': ['L', 'L;4'], '*|1|1|2|4|': ['L', 'L;4R'],
  '*|0|1|1|8|': ['L', 'L;I'], '*|0|1|2|8|': ['L', 'L;IR'], '*|1|1|1|8|': ['L', 'L'], '*|1|2|1|8|': ['L', 'L'],
  '*|1|1|2|8|': ['L', 'L;R'], 'II|1|1|1|12|': ['I;16', 'I;12'], 'II|0|1|1|16|': ['I;16', 'I;16'],
  'II|1|1|1|16|': ['I;16', 'I;16'], 'MM|1|1|1|16|': ['I;16B', 'I;16B'], 'II|1|1|2|16|': ['I;16', 'I;16R'],
  'II|1|2|1|16|': ['I', 'I;16S'], 'MM|1|2|1|16|': ['I', 'I;16BS'], 'II|0|3|1|32|': ['F', 'F;32F'],
  'MM|0|3|1|32|': ['F', 'F;32BF'], 'II|1|1|1|32|': ['I', 'I;32N'], 'II|1|2|1|32|': ['I', 'I;32S'],
  'MM|1|2|1|32|': ['I', 'I;32BS'], 'II|1|3|1|32|': ['F', 'F;32F'], 'MM|1|3|1|32|': ['F', 'F;32BF'],
  '*|1|1|1|8,8|0': ['L', 'LX'], '*|1|1|1|8,8|1': ['La', 'La'], '*|1|1|1|8,8|2': ['LA', 'LA'],
  '*|2|1|1|8,8,8|': ['RGB', 'RGB'], '*|2|1|2|8,8,8|': ['RGB', 'RGB;R'], '*|2|1|1|8,8,8,8|': ['RGBA', 'RGBA'],
  '*|2|1|1|8,8,8,8|0': ['RGB', 'RGBX'], '*|2|1|1|8,8,8,8,8|0,0': ['RGB', 'RGBXX'],
  '*|2|1|1|8,8,8,8,8,8|0,0,0': ['RGB', 'RGBXXX'], '*|2|1|1|8,8,8,8|1': ['RGBA', 'RGBa'],
  '*|2|1|1|8,8,8,8,8|1,0': ['RGBA', 'RGBaX'], '*|2|1|1|8,8,8,8,8,8|1,0,0': ['RGBA', 'RGBaXX'],
  '*|2|1|1|8,8,8,8|2': ['RGBA', 'RGBA'], '*|2|1|1|8,8,8,8,8|2,0': ['RGBA', 'RGBAX'],
  '*|2|1|1|8,8,8,8,8,8|2,0,0': ['RGBA', 'RGBAXX'], '*|2|1|1|8,8,8,8|999': ['RGBA', 'RGBA'],
  'II|2|1|1|16,16,16|': ['RGB', 'RGB;16L'], 'MM|2|1|1|16,16,16|': ['RGB', 'RGB;16B'],
  'II|2|1|1|16,16,16,16|': ['RGBA', 'RGBA;16L'], 'MM|2|1|1|16,16,16,16|': ['RGBA', 'RGBA;16B'],
  'II|2|1|1|16,16,16,16|0': ['RGB', 'RGBX;16L'], 'MM|2|1|1|16,16,16,16|0': ['RGB', 'RGBX;16B'],
  'II|2|1|1|16,16,16,16|1': ['RGBA', 'RGBa;16L'], 'MM|2|1|1|16,16,16,16|1': ['RGBA', 'RGBa;16B'],
  'II|2|1|1|16,16,16,16|2': ['RGBA', 'RGBA;16L'], 'MM|2|1|1|16,16,16,16|2': ['RGBA', 'RGBA;16B'],
  '*|3|1|1|1|': ['P', 'P;1'], '*|3|1|2|1|': ['P', 'P;1R'], '*|3|1|1|2|': ['P', 'P;2'],
  '*|3|1|2|2|': ['P', 'P;2R'], '*|3|1|1|4|': ['P', 'P;4'], '*|3|1|2|4|': ['P', 'P;4R'],
  '*|3|1|1|8|': ['P', 'P'], '*|3|1|1|8,8|0': ['P', 'PX'], '*|3|1|1|8,8|2': ['PA', 'PA'],
  '*|3|1|2|8|': ['P', 'P;R'], '*|5|1|1|8,8,8,8|': ['CMYK', 'CMYK'], '*|5|1|1|8,8,8,8,8|0': ['CMYK', 'CMYKX'],
  '*|5|1|1|8,8,8,8,8,8|0,0': ['CMYK', 'CMYKXX'], 'II|5|1|1|16,16,16,16|': ['CMYK', 'CMYK;16L'],
  'MM|5|1|1|16,16,16,16|': ['CMYK', 'CMYK;16B'], '*|6|1|1|8|': ['L', 'L'],
  '*|6|1|1|8,8,8|': ['YCbCr', 'YCbCr'], '*|8|1|1|8,8,8|': ['LAB', 'LAB'],
};
const MAX_SAMPLES_PER_PIXEL = 6;

const integer = (value: TagValue | undefined): value is number => typeof value === 'number' && Number.isInteger(value);

/** A tuple tag; anything else makes Pillow reject the file. */
function tuple(value: TagValue | undefined, fallback: number[]): number[] {
  if (value === undefined) return fallback;
  if (Array.isArray(value) && value.every((v) => typeof v === 'number')) return value as number[];
  throw new PyError('SyntaxError', 'unknown pixel mode');
}

export class TiffImageFile extends ImageFile {
  /** tag_v2: the tags of the first page. The orientation is removed once the pixels are loaded. */
  readonly tags: TiffDirectory;
  private readonly tileWidth: number;
  private readonly tileHeight: number;
  private useLibTiff = false;

  constructor(bytes: Uint8Array) {
    super(bytes);
    this.format = 'TIFF';
    const { fp } = this;
    let header = fp.read(8);
    if (header.length < 3) throw new PyError('IndexError', 'index out of range');
    if (header[2] === 43) {
      fp.seek(0);
      header = fp.read(16);
    }
    this.tags = new TiffDirectory(header);
    this.tags.tagDataLimit = bytes.length;
    const first = this.tags.next;
    if (!first) throw new PyError('EOFError', 'no more images in TIFF file');
    if (first >= 1n << 63n) throw new PyError('ValueError', 'Unable to seek to frame');
    fp.seek(Number(first));
    this.tags.load(fp);
    this.isAnimated = this.tags.next !== 0n && this.tags.next !== first;

    const xmp = this.tags.get(700);
    if (xmp !== undefined) this.info.set('xmp', Array.isArray(xmp) && xmp.length === 1 ? xmp[0] : xmp);
    [this.tileWidth, this.tileHeight] = this.setup();
    if (Math.min(this.width, this.height) <= 0) {
      throw new PyError('SyntaxError', 'not identified by this driver');
    }
  }

  private setup(): [number, number] {
    const { tags, info } = this;
    const number = (tag: number, fallback: number): number => {
      const value = tags.get(tag) ?? fallback;
      if (typeof value !== 'number') throw new PyError('SyntaxError', 'unknown pixel mode');
      return value;
    };
    if (tags.has(0xbc01)) throw new PyError('OSError', 'Windows Media Photo files not yet supported');

    const compression = COMPRESSIONS[number(259, 1)];
    if (!compression) throw new PyError('KeyError', String(tags.get(259)));
    const planar = tags.get(284) ?? 1;
    const photometric = compression === 'tiff_jpeg' ? 6 : number(262, 0);
    let fillOrder = number(266, 1);

    const width = tags.get(256);
    const height = tags.get(257);
    if (width === undefined || height === undefined) throw new PyError('TypeError', 'Missing dimensions');
    if (!integer(width) || !integer(height)) throw new PyError('ValueError', 'Invalid dimensions');
    const orientation = tags.get(ORIENTATION);
    const swap = typeof orientation === 'number' && [5, 6, 7, 8].includes(orientation);
    [this.width, this.height] = swap ? [height, width] : [width, height];

    let sampleFormat = tuple(tags.get(339), [1]);
    if (sampleFormat.length > 1 && sampleFormat.every((v) => v === sampleFormat[0])) sampleFormat = [sampleFormat[0]];
    let bits = tuple(tags.get(258), [1]);
    let extra = tuple(tags.get(338), []);
    let samples = number(277, compression === 'tiff_jpeg' && (photometric === 2 || photometric === 6) ? 3 : 1);
    let bandCount = photometric === 2 || photometric === 6 || photometric === 8 ? 3 : photometric === 5 ? 4 : 1;
    if (planar === 2 && extra.length && Math.max(...extra) === 0) {
      bits = bits.slice(0, -extra.length);
      samples -= extra.length;
      extra = [];
    }
    bandCount += extra.length;
    const actual = bits.length;
    if (samples > MAX_SAMPLES_PER_PIXEL) throw new PyError('SyntaxError', 'Invalid value for samples per pixel');
    if (samples < actual) bits = bits.slice(0, samples);
    else if (samples > actual && actual === 1) bits = new Array<number>(samples).fill(bits[0]);
    if (bits.length !== samples) throw new PyError('SyntaxError', 'unknown data organization');

    const lookup = () => {
      const key = `|${photometric}|${sampleFormat}|${fillOrder}|${bits}|${extra}`;
      const entry = OPEN_INFO[tags.prefix + key] ?? OPEN_INFO[`*${key}`];
      if (!entry) throw new PyError('SyntaxError', 'unknown pixel mode');
      return entry;
    };
    let rawMode: string;
    [this.mode, rawMode] = lookup();
    info.set('compression', compression);

    const xResolution = tags.get(282) ?? 1;
    const yResolution = tags.get(283) ?? 1;
    if (typeof xResolution === 'number' && typeof yResolution === 'number' && xResolution && yResolution) {
      const unit = tags.get(296);
      const resolution = [xResolution, yResolution];
      if (unit === 2 || unit === undefined) info.set('dpi', resolution);
      else if (unit === 3) info.set('dpi', resolution.map((v) => v * 2.54));
      if (unit !== 2 && unit !== 3) info.set('resolution', resolution);
    }

    this.useLibTiff = compression !== 'raw';
    if (this.useLibTiff) {
      // libtiff handles the fill order and returns samples in native byte order.
      if (fillOrder === 2) {
        fillOrder = 1;
        [this.mode, rawMode] = lookup();
      }
      if (photometric === 6) {
        this.mode = 'RGB';
        // Python tests `compression in "jpeg"`.
        rawMode = 'jpeg'.includes(compression) && planar === 1 ? 'RGB' : 'RGBX';
      } else if (rawMode === 'I;16') {
        rawMode = 'I;16N';
      } else if (/;16[BL]$/.test(rawMode)) {
        rawMode = `${rawMode.slice(0, -1)}N`;
      }
      this.tiles = [
        { codec: { name: 'libtiff', rawMode, offset: tags.offset }, extents: [0, 0, width, height], offset: 0 },
      ];
    } else if (tags.has(273) || tags.has(324)) {
      let offsets: number[];
      let tileWidth: number;
      let tileHeight: number;
      if (tags.has(273)) {
        offsets = tuple(tags.get(273), []);
        tileHeight = number(278, height);
        tileWidth = width;
      } else {
        offsets = tuple(tags.get(324), []);
        const w = tags.get(322);
        const h = tags.get(323);
        if (!integer(w) || !integer(h)) throw new PyError('ValueError', 'Invalid tile dimensions');
        [tileWidth, tileHeight] = [w, h];
      }
      if (tileWidth === width && tileHeight === height && planar !== 2) offsets = offsets.slice(-1);
      const pixelBits = bits.reduce((a, b) => a + b, 0);
      let x = 0;
      let y = 0;
      let layer = 0;
      for (const offset of offsets) {
        let stride = x + tileWidth > width ? (tileWidth * pixelBits) / 8 : 0;
        let tileMode = rawMode;
        if (planar === 2) {
          if (layer >= rawMode.length) throw new PyError('IndexError', 'string index out of range');
          tileMode = rawMode[layer];
          stride /= bandCount;
        }
        this.tiles.push({
          codec: { name: 'raw', rawMode: tileMode, stride: Math.trunc(stride), step: 1 },
          extents: [x, y, Math.min(x + tileWidth, width), Math.min(y + tileHeight, height)],
          offset,
        });
        x += tileWidth;
        if (x >= width) {
          x = 0;
          y += tileHeight;
          if (y >= height) {
            y = 0;
            layer++;
          }
        }
      }
    } else {
      throw new PyError('SyntaxError', 'unknown data organization');
    }

    const icc = tags.get(34675);
    if (icc !== undefined) info.set('icc_profile', icc);
    if (this.mode === 'P' || this.mode === 'PA') {
      const map = tags.get(320);
      if (map === undefined) throw new PyError('KeyError', '320');
      this.rawPalette = { rawMode: 'RGB;L', bytes: Uint8Array.from(tuple(map, []), (v) => v >> 8) };
    }
    return [width, height];
  }

  protected override tileSize(): [number, number] {
    return [this.tileWidth, this.tileHeight];
  }

  protected override loadPrepare(): void {
    decompressionBombCheck(this.tileWidth, this.tileHeight);
  }

  protected override ownOrientation(): TagValue | undefined {
    return this.tags.get(ORIENTATION);
  }

  protected override loadEnd(): void {
    const method = orientationMethod(this.getOrientation());
    if (method && this.raster) {
      this.raster = transposePixels(this.raster, method);
      this.width = this.raster.width;
      this.height = this.raster.height;
      this.clearOrientation();
    }
    this.tags.delete(ORIENTATION);
  }

  override load(): Raster {
    if (!this.tiles.length || !this.useLibTiff) return super.load();
    this.loadPrepare();
    const [{ codec, extents }] = this.tiles;
    const core = new CoreImage(this.mode, this.tileWidth, this.tileHeight);
    let errorCode: number;
    try {
      this.applyPalette();
      const decoder = new ImageCodec({ ...codec, mode: this.mode } as never, core, extents);
      try {
        decoder.decode(this.fp.bytes);
        errorCode = decoder.errorCode;
      } finally {
        decoder.free();
      }
      this.tiles = [];
      if (errorCode >= 0) this.raster = core.toRaster();
    } finally {
      core.free();
    }
    if (errorCode < 0) throw new PyError('OSError', `decoder error ${errorCode}`);
    this.loadEnd();
    return this.raster!;
  }
}

export const tiffPlugin: ImagePlugin = {
  format: 'TIFF',
  accept: isTiff,
  open: (bytes) => new TiffImageFile(bytes),
};
