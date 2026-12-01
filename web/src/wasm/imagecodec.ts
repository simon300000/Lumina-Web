// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Pillow 13.0.0's codecs with the libraries of its wheel (libjpeg-turbo, zlib-ng, libwebp, libtiff).
 * `native/wasm/imagecodec/build.sh` writes the module to build/wasm/imagecodec/, which is not in Git:
 * run it first. Call `await initImageCodec()` once per thread; everything else is synchronous.
 * Use web/src/lib/pillow_*.ts instead of this file.
 */

import { PyError } from '../lib/types.ts';
import { type Mode, type PixelData, type Raster, newPixels, newRaster } from '../lib/pillow_core.ts';

type Fn = (...args: number[]) => number;

export interface ImageCodecModule {
  HEAPU8: Uint8Array;
  HEAPU32: Uint32Array;
  _malloc: Fn;
  _free: Fn;
  [name: `_ic_${string}`]: Fn;
}

export type ImageCodecFactory = (options?: object) => Promise<ImageCodecModule>;

let instance: ImageCodecModule | undefined;
let loading: Promise<void> | undefined;

/**
 * Loads the module once. `factory` replaces the default build, for example to load the .mjs from
 * another URL, and `options` are Emscripten module options such as `locateFile` or `wasmBinary`.
 */
export function initImageCodec(factory?: ImageCodecFactory, options?: object): Promise<void> {
  loading ??= (async () => {
    // @ts-ignore -- build output, absent until native/wasm/imagecodec/build.sh runs
    factory ??= (await import('../../../build/wasm/imagecodec/imagecodec.mjs')).default as ImageCodecFactory;
    instance = await factory(options);
  })().catch((error) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

function codec(): ImageCodecModule {
  if (!instance) throw new Error('Call initImageCodec() first');
  return instance;
}

/** Allocates bytes, always at least one; the caller frees them. */
function malloc(size: number): number {
  const pointer = codec()._malloc(Math.max(1, size));
  if (!pointer) throw new PyError('MemoryError', '');
  return pointer;
}

function copyIn(bytes: Uint8Array): number {
  const pointer = malloc(bytes.length);
  codec().HEAPU8.set(bytes, pointer);
  return pointer;
}

/** Passes mode names as C strings, which live only during `body`. */
function withNames<T>(names: string[], body: (...pointers: number[]) => T): T {
  const pointers: number[] = [];
  try {
    for (const name of names) pointers.push(copyIn(new TextEncoder().encode(`${name}\0`)));
    return body(...pointers);
  } finally {
    for (const pointer of pointers) codec()._free(pointer);
  }
}

// Rows are copied in blocks so that the module never holds a second full image.
const BLOCK = 4 << 20;

function swapBytes(data: Uint8Array): void {
  for (let i = 0; i < data.length; i += 2) {
    const low = data[i];
    data[i] = data[i + 1];
    data[i + 1] = low;
  }
}

/** A Pillow ImagingCore in WebAssembly memory. Always call `free()`. */
export class CoreImage {
  readonly pointer: number;

  constructor(readonly mode: Mode, readonly width: number, readonly height: number, pointer?: number) {
    this.pointer = pointer ?? withNames([mode], (name) => codec()._ic_image_new(name, width, height));
    if (!this.pointer) {
      if (codec()._ic_last_error() === 2) throw new PyError('ValueError', 'unrecognized image mode');
      throw new PyError('MemoryError', '');
    }
  }

  /** Copies the pixels into the layout described by `Raster`. */
  toRaster(): Raster {
    const data = newPixels(this.mode, this.width, this.height);
    this.copyRows('export', new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return { mode: this.mode, width: this.width, height: this.height, data };
  }

  static fromRaster(raster: Raster): CoreImage {
    const image = new CoreImage(raster.mode, raster.width, raster.height);
    try {
      const { data } = raster;
      image.copyRows('import', new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return image;
    } catch (error) {
      image.free();
      throw error;
    }
  }

  /** Sets every pixel of an image with one 8-bit band. */
  fill(value: number): void {
    codec()._ic_image_fill(this.pointer, value);
  }

  private copyRows(direction: 'export' | 'import', bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    const module = codec();
    const stride = bytes.length / this.height;
    const rows = Math.max(1, Math.floor(BLOCK / stride));
    // Mode "1" is stored as bytes, not as packed bits.
    const rawMode = this.mode === '1' ? (direction === 'export' ? 'L' : '1;8') : this.mode;
    const swap = this.mode === 'I;16B';
    const buffer = malloc(stride * Math.min(rows, this.height));
    try {
      withNames([rawMode], (name) => {
        for (let y = 0; y < this.height; y += rows) {
          const end = Math.min(this.height, y + rows);
          const block = bytes.subarray(y * stride, end * stride);
          let size: number;
          if (direction === 'import') {
            module.HEAPU8.set(block, buffer);
            if (swap) swapBytes(module.HEAPU8.subarray(buffer, buffer + block.length));
            size = module._ic_image_import(this.pointer, name, y, end, buffer);
          } else {
            size = module._ic_image_export(this.pointer, name, y, end, buffer);
            block.set(module.HEAPU8.subarray(buffer, buffer + block.length));
            if (swap) swapBytes(block);
          }
          if (size !== stride) throw new Error(`Cannot ${direction} pixels of mode ${this.mode}`);
        }
      });
    } finally {
      module._free(buffer);
    }
  }

  free(): void {
    codec()._ic_image_delete(this.pointer);
  }
}

export type CodecSpec =
  | { name: 'raw'; mode: Mode; rawMode: string; stride: number; step: number }
  | { name: 'zip'; mode: Mode; rawMode: string; interlaced: boolean }
  | { name: 'jpeg'; mode: Mode; rawMode: string; jpegMode: string }
  | { name: 'gif'; mode: Mode; bits: number; interlace: boolean; transparency: number }
  | { name: 'packbits'; mode: Mode; rawMode: string }
  | { name: 'libtiff'; mode: Mode; rawMode: string; offset: number }
  | { name: 'zipEncoder'; mode: Mode; rawMode: string; optimize: boolean; level: number; type: number };

function newCodec(spec: CodecSpec): number {
  const m = codec();
  let pointer: number;
  if (spec.name === 'gif') {
    if (spec.mode !== 'L' && spec.mode !== 'P') throw new PyError('ValueError', 'bad image mode');
    pointer = m._ic_gif_decoder(spec.bits, Number(spec.interlace), spec.transparency);
  } else {
    pointer = withNames([spec.mode, spec.rawMode], (mode, raw) => {
      switch (spec.name) {
        case 'raw':
          return m._ic_raw_decoder(mode, raw, spec.stride, spec.step);
        case 'zip':
          return m._ic_zip_decoder(mode, raw, Number(spec.interlaced));
        case 'jpeg':
          return withNames([spec.jpegMode], (jpeg) => m._ic_jpeg_decoder(mode, raw, jpeg));
        case 'packbits':
          return m._ic_packbits_decoder(mode, raw);
        case 'libtiff':
          return m._ic_libtiff_decoder(mode, raw, spec.offset);
        case 'zipEncoder':
          return m._ic_zip_encoder(mode, raw, Number(spec.optimize), spec.level, spec.type);
      }
    });
  }
  if (pointer) return pointer;
  if (m._ic_last_error() === 1) throw new PyError('MemoryError', '');
  throw new PyError(
    'ValueError',
    spec.name === 'zipEncoder'
      ? `No packer found from ${spec.mode} to ${'rawMode' in spec ? spec.rawMode : ''}`
      : 'unknown raw mode for given image mode',
  );
}

/** An ImagingDecoder or ImagingEncoder bound to one image. Always call `free()`. */
export class ImageCodec {
  private readonly pointer: number;

  constructor(spec: CodecSpec, image: CoreImage, extents: readonly number[]) {
    this.pointer = newCodec(spec);
    const error = codec()._ic_codec_setimage(this.pointer, image.pointer, ...extents);
    if (error) {
      this.free();
      throw error === 1
        ? new PyError('MemoryError', '')
        : new PyError('ValueError', 'tile cannot extend outside image');
    }
  }

  /** Returns the number of consumed bytes, which is negative at the end of the data. */
  decode(bytes: Uint8Array): number {
    const buffer = copyIn(bytes);
    try {
      return codec()._ic_decode(this.pointer, buffer, bytes.length);
    } finally {
      codec()._free(buffer);
    }
  }

  /** Calls `write` with every encoded block and returns the final error code. */
  encode(bufferSize: number, write: (bytes: Uint8Array) => void): number {
    const buffer = malloc(bufferSize);
    try {
      for (;;) {
        const size = codec()._ic_encode(this.pointer, buffer, bufferSize);
        write(codec().HEAPU8.slice(buffer, buffer + Math.max(0, size)));
        if (this.errorCode) return this.errorCode;
      }
    } finally {
      codec()._free(buffer);
    }
  }

  get errorCode(): number {
    return codec()._ic_codec_errcode(this.pointer);
  }

  free(): void {
    codec()._ic_codec_delete(this.pointer);
  }
}

/**
 * zlib.decompressobj().decompress(bytes, limit). Returns undefined for zlib.error and 'too large' when
 * input is left over.
 */
export function inflate(bytes: Uint8Array, limit: number): Uint8Array | undefined | 'too large' {
  const m = codec();
  const input = copyIn(bytes);
  try {
    const output = malloc(limit);
    try {
      const size = m._ic_inflate(input, bytes.length, output, limit);
      if (size < 0) return size === -2 ? 'too large' : undefined;
      return m.HEAPU8.slice(output, output + size);
    } finally {
      m._free(output);
    }
  } finally {
    m._free(input);
  }
}

/** zlib.compress(bytes) */
export function deflate(bytes: Uint8Array): Uint8Array {
  const m = codec();
  const bound = m._ic_deflate_bound(bytes.length) >>> 0;
  const input = copyIn(bytes);
  try {
    const output = malloc(bound);
    try {
      const size = m._ic_deflate(input, bytes.length, output, bound);
      if (size < 0) throw new PyError('MemoryError', 'Out of memory while compressing data');
      return m.HEAPU8.slice(output, output + size);
    } finally {
      m._free(output);
    }
  } finally {
    m._free(input);
  }
}

export interface WebPFrame {
  raster: Raster;
  timestamp: number;
}

/**
 * The WebPAnimDecoder calls that Pillow makes to open a file. It keeps the encoded file and decodes
 * pixels later in a new decoder, so nothing stays in WebAssembly memory.
 */
export class WebPFile {
  readonly width: number;
  readonly height: number;
  readonly loop: number;
  readonly background: number;
  readonly frames: number;
  readonly hasAlpha: boolean;
  readonly chunks = new Map<string, Uint8Array>();

  constructor(private readonly bytes: Uint8Array) {
    [this.width, this.height, this.loop, this.background, this.frames, this.hasAlpha] = this.open(
      (decoder, scratch) => {
        const info = [...codec().HEAPU32.subarray(scratch / 4, scratch / 4 + 6)];
        for (const name of ['ICCP', 'EXIF', 'XMP ']) {
          if (!withNames([name], (pointer) => codec()._ic_webp_chunk(decoder, pointer, scratch))) continue;
          const [start, size] = codec().HEAPU32.subarray(scratch / 4, scratch / 4 + 2);
          this.chunks.set(name, codec().HEAPU8.slice(start, start + size));
        }
        return [info[0], info[1], info[2], info[3], info[4], info[5] !== 0] as const;
      },
    );
  }

  private open<T>(body: (decoder: number, scratch: number) => T): T {
    const m = codec();
    const data = copyIn(this.bytes);
    try {
      const scratch = malloc(24);
      try {
        const decoder = m._ic_webp_open(data, this.bytes.length, scratch);
        if (!decoder) throw new PyError('OSError', 'could not create decoder object');
        try {
          return body(decoder, scratch);
        } finally {
          m._ic_webp_delete(decoder);
        }
      } finally {
        m._free(scratch);
      }
    } finally {
      m._free(data);
    }
  }

  /** Decodes the first frame as RGB, or RGBA when the file has alpha. */
  firstFrame(): WebPFrame {
    const raster = newRaster(this.hasAlpha ? 'RGBA' : 'RGB', this.width, this.height);
    return this.open((decoder, scratch) => {
      const frame = codec()._ic_webp_next(decoder, scratch);
      if (!frame) throw new PyError('OSError', 'failed to read next frame');
      const source = codec().HEAPU8.subarray(frame, frame + this.width * this.height * 4);
      if (this.hasAlpha) raster.data.set(source);
      else {
        for (let i = 0, o = 0; i < source.length; i += 4, o += 3) {
          raster.data[o] = source[i];
          raster.data[o + 1] = source[i + 1];
          raster.data[o + 2] = source[i + 2];
        }
      }
      return { raster, timestamp: codec().HEAPU32[scratch / 4] };
    });
  }
}

/** Converts a LAB image to RGB or RGBA with Little CMS. Also returns the sRGB profile, which holds the time. */
export function labToRgb(raster: Raster, mode: 'RGB' | 'RGBA'): { raster: Raster; profile: Uint8Array } {
  const source = CoreImage.fromRaster(raster);
  try {
    const out = malloc(8);
    try {
      const pointer = withNames([mode], (name) => codec()._ic_lab_to_rgb(source.pointer, name, out));
      const [profile, size] = codec().HEAPU32.slice(out / 4, out / 4 + 2);
      if (!pointer) throw new PyError('MemoryError', '');
      const bytes = codec().HEAPU8.slice(profile, profile + size);
      codec()._free(profile);
      const image = new CoreImage(mode, raster.width, raster.height, pointer);
      try {
        return { raster: image.toRaster(), profile: bytes };
      } finally {
        image.free();
      }
    } finally {
      codec()._free(out);
    }
  } finally {
    source.free();
  }
}

function withText<T>(text: string, body: (pointer: number, count: number) => T): T {
  // Python strings hold code points, including unpaired surrogates.
  const points = Uint32Array.from(text, (c) => c.codePointAt(0)!);
  const pointer = copyIn(new Uint8Array(points.buffer));
  try {
    return body(pointer, points.length);
  } finally {
    codec()._free(pointer);
  }
}

function checkFreeType(error: number): void {
  if (error) throw new PyError('OSError', `FreeType error ${error}`);
}

/** FreeTypeFont.getbbox() of ImageFont.load_default() as offsets and a size. */
export function textSize(text: string): { width: number; height: number; left: number; top: number } {
  const out = malloc(16);
  try {
    checkFreeType(withText(text, (pointer, count) => codec()._ic_text_size(pointer, count, out)));
    const [width, height, left, top] = new Int32Array(codec().HEAPU8.slice(out, out + 16).buffer);
    return { width, height, left, top };
  } finally {
    codec()._free(out);
  }
}

/** The mask from FreeTypeFont.getmask2() of ImageFont.load_default(), for a size from `textSize()`. */
export function renderText(text: string, width: number, height: number): Uint8Array {
  const size = width * height;
  const mask = malloc(size);
  try {
    codec().HEAPU8.fill(0, mask, mask + size);
    checkFreeType(withText(text, (p, count) => codec()._ic_text_render(p, count, mask, width, height)));
    return codec().HEAPU8.slice(mask, mask + size);
  } finally {
    codec()._free(mask);
  }
}
