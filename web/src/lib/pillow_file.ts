// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/ImageFile.py
// (MIT-CMU, https://github.com/python-pillow/Pillow). LOAD_TRUNCATED_IMAGES is always False.

import {
  EOFError, IndexError, KeyError, OSError, PySyntaxError, PyTypeError, StructError, ValueError,
} from '../engine/errors.ts';
import { CoreImage, ImageCodec, type CodecSpec } from '../wasm/imagecodec.ts';
import { type Raster } from './pillow_core.ts';
import { ByteReader } from './pillow_exif.ts';
import { Image, newPalette } from './pillow_image.ts';

const MAXBLOCK = 65536;

const CODEC_STATUS: Record<number, string> = {
  [-1]: 'buffer overrun',
  [-2]: 'broken data stream',
  [-3]: 'unrecognized data stream contents',
  [-8]: 'codec configuration error',
  [-9]: 'out of memory',
};

/** ImageFile._get_oserror() */
export function codecError(code: number, encoder: boolean): OSError {
  const message = CODEC_STATUS[code] ?? `${encoder ? 'encoder' : 'decoder'} error ${code}`;
  return new OSError(`${message} when ${encoder ? 'writing' : 'reading'} image file`);
}

type WithoutMode<T> = T extends unknown ? Omit<T, 'mode'> : never;

export interface Tile {
  codec: WithoutMode<CodecSpec>;
  extents: [number, number, number, number];
  offset: number;
}

/** A palette as the file stores it, with the raw mode of its entries. */
export interface RawPalette {
  rawMode: 'RGB' | 'BGR' | 'BGRX' | 'RGB;L';
  bytes: Uint8Array;
}

const keyOf = (tile: Tile) => JSON.stringify([tile.codec, tile.extents]);

/** ImageFile.ImageFile: subclasses read the header in their constructor. */
export class ImageFile extends Image {
  protected fp: ByteReader;
  protected tiles: Tile[] = [];
  protected rawPalette: RawPalette | null = null;

  constructor(bytes: Uint8Array) {
    super('1', 0, 0);
    this.fp = new ByteReader(bytes);
  }

  protected tileSize(): [number, number] {
    return [this.width, this.height];
  }

  /** Reads the next data of the current tile. */
  protected loadRead(size: number): Uint8Array {
    return this.fp.read(size);
  }

  protected loadSeek(position: number): void {
    this.fp.seek(position);
  }

  /** Runs before the pixels are allocated. */
  protected loadPrepare(): void {}

  protected loadEnd(): void {}

  /** im.putpalette() */
  protected applyPalette(): void {
    if (this.mode !== 'P' && this.mode !== 'PA') return;
    this.palette = newPalette();
    this.hasPalette = this.rawPalette !== null;
    if (!this.rawPalette) return;
    const { rawMode, bytes } = this.rawPalette;
    const step = rawMode === 'BGRX' ? 4 : 3;
    const size = Math.floor(bytes.length / step);
    if (size > 256) throw new ValueError('invalid palette size');
    this.palette.size = size;
    for (let i = 0; i < size; i++) {
      for (let c = 0; c < 3; c++) {
        const from = rawMode === 'RGB;L' ? i + c * size : i * step + (rawMode === 'RGB' ? c : 2 - c);
        this.palette.rgba[i * 4 + c] = bytes[from];
      }
    }
  }

  override load(): Raster {
    if (!this.tiles.length) return super.load();
    this.loadPrepare();
    const [width, height] = this.tileSize();
    const core = new CoreImage(this.mode, width, height);
    let errorCode = -3;
    let raster: Raster;
    try {
      this.applyPalette();
      this.initPixels(core);
      this.tiles.sort((a, b) => a.offset - b.offset);
      // Of consecutive tiles that differ only in their offset, keep the last one.
      const tiles = this.tiles.filter((t, i, all) => i + 1 === all.length || keyOf(t) !== keyOf(all[i + 1]));
      tiles.forEach((tile, i) => {
        this.loadSeek(tile.offset);
        const decoder = new ImageCodec({ ...tile.codec, mode: this.mode } as CodecSpec, core, tile.extents);
        try {
          errorCode = this.decodeTile(decoder, tile, tiles[i + 1]?.offset);
        } finally {
          decoder.free();
        }
      });
      this.tiles = [];
      // Read the pixels only when the decoder succeeded.
      raster = errorCode < 0 ? { mode: this.mode, width, height, data: new Uint8Array(0) } : core.toRaster();
    } finally {
      core.free();
    }
    this.raster = raster;
    this.loadEnd();
    if (errorCode < 0) {
      this.raster = null;
      throw codecError(errorCode, false);
    }
    return this.raster;
  }

  /** Runs after the palette is set and before decoding, for example to set pixels that stay unchanged. */
  protected initPixels(_core: CoreImage): void {}

  private decodeTile(decoder: ImageCodec, tile: Tile, nextOffset: number | undefined): number {
    let pending: Uint8Array = new Uint8Array(0);
    for (;;) {
      const size = nextOffset !== undefined && nextOffset > tile.offset ? nextOffset - tile.offset : MAXBLOCK;
      const block = this.readBlock(size);
      if (!block.length) {
        throw new OSError(`image file is truncated (${pending.length} bytes not processed)`);
      }
      if (pending.length) {
        const joined = new Uint8Array(pending.length + block.length);
        joined.set(pending);
        joined.set(block, pending.length);
        pending = joined;
      } else {
        pending = block;
      }
      const consumed = decoder.decode(pending);
      if (consumed < 0) return decoder.errorCode;
      pending = pending.subarray(consumed);
    }
  }

  private readBlock(size: number): Uint8Array {
    try {
      return this.loadRead(size);
    } catch (error) {
      if (error instanceof IndexError || error instanceof StructError) {
        throw new OSError('image file is truncated');
      }
      throw error;
    }
  }
}

/** The arguments of Image.register_open(), and the WebAssembly modules that the plugin needs. */
export interface ImagePlugin {
  format: string;
  /** Gets the first 16 bytes. Plugins without accept() are always tried. */
  accept: ((prefix: Uint8Array) => boolean) | null;
  /**
   * Returns an image that is not loaded. Use `initImageFile()` for what ImageFile.__init__() does. Throws
   * a Python error such as PySyntaxError when the file is not valid.
   */
  open(bytes: Uint8Array): Image;
  /**
   * Tells whether the modules for `open()` and the later `load()` of this file are loaded, also those for
   * images inside it. Plugins that need such modules have both `ready()` and `prepare()`, which loads them.
   */
  ready?(bytes: Uint8Array): boolean;
  prepare?(bytes: Uint8Array): Promise<void>;
}

/** ImageFile.__init__(): runs `create` as `_open()`. Only these Python errors become SyntaxError. */
export function initImageFile<T extends Image>(create: () => T): T {
  let image: T;
  try {
    image = create();
  } catch (error) {
    if (
      error instanceof IndexError || error instanceof PyTypeError || error instanceof KeyError ||
      error instanceof EOFError || error instanceof StructError
    ) {
      throw new PySyntaxError(error.message, { cause: error });
    }
    throw error;
  }
  if (!image.mode || Math.min(image.width, image.height) <= 0) throw new PySyntaxError('not identified by this driver');
  return image;
}

