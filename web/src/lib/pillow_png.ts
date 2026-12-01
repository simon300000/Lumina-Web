// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/PngImagePlugin.py and ImageFile._save()
// (MIT-CMU, https://github.com/python-pillow/Pillow). Only the first frame of an APNG is available.

import {
  IndexError, OSError, PySyntaxError, PyTypeError, RuntimeError, StructError, UnboundLocalError, ValueError,
} from '../engine/errors.ts';
import { CoreImage, ImageCodec, deflate, inflate } from '../wasm/imagecodec.ts';
import { crc32 } from './crc32.ts';
import { type Mode, bytesRepr } from './pillow_core.ts';
import { byteAt, i16be, i32be, latin1, safeRead, startsWith } from './pillow_exif.ts';
import { ImageFile, type ImagePlugin, codecError, initImageFile } from './pillow_file.ts';
import type { Image } from './pillow_image.ts';

const MAGIC = '\x89PNG\r\n\x1a\n';
const MAX_TEXT_CHUNK = 1024 * 1024;
const MAX_TEXT_MEMORY = 64 * MAX_TEXT_CHUNK;

/** "bit depth, color type" to mode and raw mode */
const MODES: Record<string, [Mode, string]> = {
  '1,0': ['1', '1'], '2,0': ['L', 'L;2'], '4,0': ['L', 'L;4'], '8,0': ['L', 'L'], '16,0': ['I;16', 'I;16B'],
  '8,2': ['RGB', 'RGB'], '16,2': ['RGB', 'RGB;16B'],
  '1,3': ['P', 'P;1'], '2,3': ['P', 'P;2'], '4,3': ['P', 'P;4'], '8,3': ['P', 'P'],
  '8,4': ['LA', 'LA'], '16,4': ['RGBA', 'LA;16B'],
  '8,6': ['RGBA', 'RGBA'], '16,6': ['RGBA', 'RGBA;16B'],
};

interface Chunk {
  id: Uint8Array;
  name: string;
  position: number;
  length: number;
}

const isWordByte = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);

/** bytes.split(b"\0", 1): undefined when there is no separator. */
function splitNull(data: Uint8Array): [Uint8Array, Uint8Array] | undefined {
  const at = data.indexOf(0);
  return at < 0 ? undefined : [data.subarray(0, at), data.subarray(at + 1)];
}

/** _safe_zlib_decompress(), returning undefined for zlib.error */
function safeInflate(data: Uint8Array): Uint8Array | undefined {
  const out = inflate(data, MAX_TEXT_CHUNK);
  if (out === 'too large') {
    throw new ValueError('Decompressed data too large for PngImagePlugin.MAX_TEXT_CHUNK');
  }
  return out;
}

const decodeUtf8 = (data: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);

/** The length of a string in code points, as len() counts it. */
const pyLength = (text: string) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

class PngImageFile extends ImageFile {
  private queue: Chunk[] = [];
  private rawMode = '';
  private animationFrames: number | undefined;
  private sequence: number | undefined;
  private textMemory = 0;
  private closed = false;
  /** Bytes left in the current IDAT chunk. */
  private idat = 0;
  private verifyPosition = 0;
  private hasMode = false;

  constructor(bytes: Uint8Array) {
    super(bytes);
    this.format = 'PNG';
    if (!startsWith(this.fp.read(8), MAGIC)) throw new PySyntaxError('not a PNG file');
    for (;;) {
      const chunk = this.readChunk();
      let data = this.callChunk(chunk);
      if (data === 'end') {
        this.idat = chunk.name === 'fdAT' ? chunk.length - 4 : chunk.length;
        break;
      }
      data ??= safeRead(this.fp, chunk.length);
      this.checkCrc(chunk, data);
    }
    this.nFrames = this.animationFrames || 1;
    if (this.animationFrames !== undefined && this.info.get('default_image')) this.nFrames++;
    this.isAnimated = this.nFrames > 1;
    this.verifyPosition = this.tiles[0]?.offset ?? -1;
    if (!this.hasMode || Math.min(this.width, this.height) <= 0) {
      throw new PySyntaxError('not identified by this driver');
    }
  }

  private readChunk(): Chunk {
    const queued = this.queue.pop();
    if (queued) this.fp.seek(queued.position);
    let chunk = queued;
    if (!chunk) {
      const header = this.fp.read(8);
      const id = header.subarray(4);
      chunk = { id, name: latin1(id), position: this.fp.position, length: i32be(header) };
    }
    if (chunk.id.length < 4 || !chunk.id.every(isWordByte)) {
      throw new PySyntaxError(`broken PNG file (chunk ${bytesRepr(chunk.id)})`);
    }
    return chunk;
  }

  private checkCrc(chunk: Chunk, data: Uint8Array): void {
    const expected = crc32(data, crc32(chunk.id));
    const stored = this.fp.read(4);
    if (stored.length < 4) {
      throw new PySyntaxError(`broken PNG file (incomplete checksum in ${bytesRepr(chunk.id)})`);
    }
    if (expected !== i32be(stored)) {
      throw new PySyntaxError(`broken PNG file (bad header checksum in ${bytesRepr(chunk.id)})`);
    }
  }

  private checkTextMemory(text: string): void {
    this.textMemory += pyLength(text);
    if (this.textMemory > MAX_TEXT_MEMORY) {
      throw new ValueError(`Too much memory used in text chunks: ${this.textMemory}>MAX_TEXT_MEMORY`);
    }
  }

  private truncated(name: string): ValueError {
    return new ValueError(`Truncated ${name} chunk`);
  }

  /** Handles a chunk. Returns its data, undefined for an unknown chunk, or 'end' for EOFError. */
  private callChunk({ name, position, length }: Chunk): Uint8Array | 'end' | undefined {
    const read = () => safeRead(this.fp, length);
    const { info } = this;
    switch (name) {
      case 'IHDR': {
        const s = read();
        if (length < 13) throw this.truncated('IHDR');
        this.width = i32be(s);
        this.height = i32be(s, 4);
        const mode = MODES[`${s[8]},${s[9]}`];
        if (mode) {
          [this.mode, this.rawMode] = mode;
          this.hasMode = true;
        }
        if (s[12]) info.set('interlace', 1);
        if (s[11]) throw new PySyntaxError('unknown filter category');
        return s;
      }
      case 'IDAT':
        return this.startData(position) ? 'end' : undefined;
      case 'IEND':
        return 'end';
      case 'PLTE': {
        const s = read();
        if (this.hasMode && this.mode === 'P') this.rawPalette = { rawMode: 'RGB', bytes: s.slice() };
        return s;
      }
      case 'tRNS': {
        const s = read();
        const mode = this.hasMode ? this.mode : '';
        if (mode === 'P') {
          // Only one fully transparent entry is stored as its index. "$" also matches before a final newline.
          const simple = /^\xff*\x00\xff*\n?$/.test(latin1(s));
          info.set('transparency', simple ? s.indexOf(0) : s.slice());
        } else if (mode === '1' || mode === 'L' || mode === 'I;16' || mode === 'RGB') {
          if (length < (mode === 'RGB' ? 6 : 2)) throw this.truncated('tRNS');
          if (mode === '1') info.set('transparency', i16be(s) ? 255 : 0);
          else if (mode === 'RGB') info.set('transparency', [i16be(s), i16be(s, 2), i16be(s, 4)]);
          else info.set('transparency', i16be(s));
        }
        return s;
      }
      case 'iCCP': {
        const s = read();
        const i = s.indexOf(0);
        const method = byteAt(s, i + 1);
        if (method !== 0) throw new PySyntaxError(`Unknown compression method ${method} in iCCP chunk`);
        info.set('icc_profile', safeInflate(s.subarray(i + 2)) ?? null);
        return s;
      }
      case 'gAMA': {
        const s = read();
        if (length < 4) throw this.truncated('gAMA');
        info.set('gamma', i32be(s) / 100000);
        return s;
      }
      case 'cHRM': {
        const s = read();
        if (length < 32) throw this.truncated('cHRM');
        info.set('chromaticity', Array.from({ length: 8 }, (_, i) => i32be(s, i * 4) / 100000));
        return s;
      }
      case 'sRGB': {
        const s = read();
        if (length < 1) throw this.truncated('sRGB');
        info.set('srgb', s[0]);
        return s;
      }
      case 'pHYs': {
        const s = read();
        if (length < 9) throw this.truncated('pHYs');
        const px = i32be(s);
        const py = i32be(s, 4);
        if (s[8] === 1) info.set('dpi', [px * 0.0254, py * 0.0254]);
        else if (s[8] === 0) info.set('aspect', [px, py]);
        return s;
      }
      case 'tEXt': {
        const s = read();
        const [key, value] = splitNull(s) ?? [s, new Uint8Array(0)];
        if (key.length) {
          const text = latin1(value);
          const name = latin1(key);
          info.set(name, name === 'exif' ? value.slice() : text);
          this.checkTextMemory(text);
        }
        return s;
      }
      case 'zTXt': {
        const s = read();
        const [key, value] = splitNull(s) ?? [s, new Uint8Array(0)];
        const method = value.length ? value[0] : 0;
        if (method !== 0) throw new PySyntaxError(`Unknown compression method ${method} in zTXt chunk`);
        const text = latin1(safeInflate(value.subarray(1)) ?? new Uint8Array(0));
        if (key.length) {
          info.set(latin1(key), text);
          this.checkTextMemory(text);
        }
        return s;
      }
      case 'iTXt': {
        const s = read();
        const [key, rest] = splitNull(s) ?? [];
        if (!key || !rest || rest.length < 2) return s;
        const [language, rest2] = splitNull(rest.subarray(2)) ?? [];
        const [translated, value] = (rest2 && splitNull(rest2)) ?? [];
        if (!language || !translated || !value) return s;
        let text: Uint8Array | undefined = value;
        if (rest[0] !== 0) {
          if (rest[1] !== 0) return s;
          text = safeInflate(value);
          if (!text) return s;
        }
        if (latin1(key) === 'XML:com.adobe.xmp') info.set('xmp', text.slice());
        let decoded: string;
        try {
          decodeUtf8(language);
          decodeUtf8(translated);
          decoded = decodeUtf8(text);
        } catch {
          return s;
        }
        info.set(latin1(key), decoded);
        this.checkTextMemory(decoded);
        return s;
      }
      case 'eXIf': {
        const s = read();
        const exif = new Uint8Array(s.length + 6);
        exif.set([69, 120, 105, 102, 0, 0]);
        exif.set(s, 6);
        info.set('exif', exif);
        return s;
      }
      case 'acTL': {
        const s = read();
        if (length < 8) throw new ValueError('APNG contains truncated acTL chunk');
        if (this.animationFrames !== undefined) {
          this.animationFrames = undefined;
          return s;
        }
        const frames = i32be(s);
        if (frames === 0 || frames > 0x80000000) return s;
        this.animationFrames = frames;
        info.set('loop', i32be(s, 4));
        return s;
      }
      case 'fcTL': {
        const s = read();
        if (length < 26) throw new ValueError('APNG contains truncated fcTL chunk');
        this.checkSequence(i32be(s), this.sequence === undefined ? 0 : this.sequence + 1);
        const [width, height, x, y] = [4, 8, 12, 16].map((at) => i32be(s, at));
        if (x + width > this.width || y + height > this.height) {
          throw new PySyntaxError('APNG contains invalid frames');
        }
        info.set('bbox', [x, y, x + width, y + height]);
        info.set('duration', (i16be(s, 20) / (i16be(s, 22) || 100)) * 1000);
        info.set('disposal', s[24]);
        info.set('blend', s[25]);
        return s;
      }
      case 'fdAT': {
        if (length < 4) throw new ValueError('APNG contains truncated fDAT chunk');
        const number = i32be(safeRead(this.fp, 4));
        if (this.sequence === undefined) throw new PyTypeError('unsupported operand type(s)');
        this.checkSequence(number, this.sequence + 1);
        // Pillow also continues after these 4 bytes if the chunk turns out to be unknown.
        return this.startData(position + 4) ? 'end' : undefined;
      }
      default:
        return undefined;
    }
  }

  private checkSequence(number: number, expected: number): void {
    if (number !== expected) throw new PySyntaxError('APNG contains frame sequence errors');
    this.sequence = number;
  }

  /**
   * chunk_IDAT(). Returns false without a known mode: Pillow has no im_rawmode then, and its AttributeError
   * makes the chunk an unknown one.
   */
  private startData(position: number): boolean {
    // Data chunks after the image only end the search, so they must not add tiles again.
    if (this.closed || this.raster) return true;
    const box = this.info.get('bbox') as [number, number, number, number] | undefined;
    if (!box && this.animationFrames !== undefined) this.info.set('default_image', true);
    if (!this.rawMode) return false;
    const interlaced = this.info.get('interlace') !== undefined;
    this.tiles = [
      {
        codec: { name: 'zip', rawMode: this.rawMode, interlaced },
        extents: box ?? [0, 0, this.width, this.height],
        offset: position,
      },
    ];
    return true;
  }

  override verify(): void {
    if (this.closed) throw new RuntimeError('verify must be called directly after open');
    if (this.verifyPosition < 0) throw new IndexError('list index out of range');
    this.fp.seek(this.verifyPosition - 8);
    for (;;) {
      let chunk: Chunk;
      try {
        chunk = this.readChunk();
      } catch (error) {
        if (error instanceof StructError) {
          throw new OSError('truncated PNG file');
        }
        throw error;
      }
      if (chunk.name === 'IEND') break;
      this.checkCrc(chunk, safeRead(this.fp, chunk.length));
    }
    this.closed = true;
  }

  protected override loadRead(size: number): Uint8Array {
    while (this.idat === 0) {
      this.fp.read(4); // CRC
      const chunk = this.readChunk();
      if (!['IDAT', 'DDAT', 'fdAT'].includes(chunk.name)) {
        this.queue.push(chunk);
        return new Uint8Array(0);
      }
      if (chunk.name === 'fdAT') {
        this.callChunk(chunk);
        this.idat = chunk.length - 4;
      } else {
        this.idat = chunk.length;
      }
    }
    const count = Math.min(size, this.idat);
    this.idat -= count;
    return this.fp.read(count);
  }

  protected override loadEnd(): void {
    if (this.idat !== 0) this.fp.read(this.idat);
    for (;;) {
      this.fp.read(4); // CRC
      let chunk: Chunk;
      try {
        chunk = this.readChunk();
      } catch (error) {
        if (error instanceof StructError || error instanceof PySyntaxError) break;
        throw error;
      }
      if (chunk.name === 'IEND') break;
      if (chunk.name === 'fcTL' && this.isAnimated) {
        this.idat = 0;
        this.queue.push(chunk);
        break;
      }
      const data = this.callChunk(chunk);
      if (data === 'end') safeRead(this.fp, chunk.name === 'fdAT' ? chunk.length - 4 : chunk.length);
      else if (data === undefined) safeRead(this.fp, chunk.length);
    }
  }

  override getOrientation() {
    if (!this.info.has('exif')) this.load();
    return super.getOrientation();
  }
}

export const pngPlugin: ImagePlugin = {
  format: 'PNG',
  accept: (prefix) => startsWith(prefix, MAGIC),
  open: (bytes) => initImageFile(() => new PngImageFile(bytes)),
};

// --------------------------------------------------------------------- writer

/** Mode to raw mode, bit depth and color type */
const OUT_MODES: Record<string, [string, number, number]> = {
  '1': ['1', 1, 0], L: ['L', 8, 0], LA: ['LA', 8, 4], 'I;16': ['I;16B', 16, 0], 'I;16B': ['I;16B', 16, 0],
  'P;1': ['P;1', 1, 3], 'P;2': ['P;2', 2, 3], 'P;4': ['P;4', 4, 3], P: ['P', 8, 3],
  RGB: ['RGB', 8, 2], RGBA: ['RGBA', 8, 6],
};

export interface PngOptions {
  /** 0 to 9; the default is zlib's default level. */
  compressLevel?: number;
  /** Uses level 9 whatever `compressLevel` is. */
  optimize?: boolean;
}

/** image.save(buffer, "PNG", compress_level=..., optimize=...) */
export function encodePng(image: Image, { compressLevel = -1, optimize = false }: PngOptions = {}): Uint8Array {
  const raster = image.load();
  const { width, height, mode, info } = image;
  const palette = mode === 'P' ? image.palette : null;
  let colors = 1;
  let outMode: string = mode;
  if (mode === 'P') {
    if (!image.hasPalette) {
      throw new UnboundLocalError(
        "cannot access local variable 'palette' where it is not associated with a value",
      );
    }
    colors = Math.max(1, Math.min(256, palette?.size ?? 0));
    if (colors <= 16) outMode += colors <= 2 ? ';1' : colors <= 4 ? ';2' : ';4';
  }
  const out = OUT_MODES[outMode];
  if (!out) throw new OSError(`cannot write mode ${mode} as PNG`);
  const [rawMode, depth, colorType] = out;

  const parts: Uint8Array[] = [Uint8Array.from(MAGIC, (c) => c.charCodeAt(0))];
  const chunk = (name: string, data: Uint8Array) => {
    const bytes = new Uint8Array(data.length + 12);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) bytes[4 + i] = name.charCodeAt(i);
    bytes.set(data, 8);
    view.setUint32(data.length + 8, crc32(bytes.subarray(4, data.length + 8)));
    parts.push(bytes);
  };
  const shorts = (...values: number[]) => {
    const view = new DataView(new ArrayBuffer(values.length * 2));
    values.forEach((v, i) => {
      if (v < 0 || v > 65535) throw new StructError("'H' format requires 0 <= number <= 65535");
      view.setUint16(i * 2, v);
    });
    return new Uint8Array(view.buffer);
  };

  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, depth);
  header.setUint8(9, colorType);
  chunk('IHDR', new Uint8Array(header.buffer));

  const icc = info.get('icc_profile') as Uint8Array | null | undefined;
  if (icc?.length) {
    const compressed = deflate(icc);
    const name = 'ICC Profile\0\0';
    const data = new Uint8Array(name.length + compressed.length);
    for (let i = 0; i < name.length; i++) data[i] = name.charCodeAt(i);
    data.set(compressed, name.length);
    chunk('iCCP', data);
  }

  if (mode === 'P') {
    const entries = new Uint8Array(colors * 3);
    for (let i = 0; i < Math.min(colors, palette?.size ?? 0); i++) {
      entries.set(palette!.rgba.subarray(i * 4, i * 4 + 3), i * 3);
    }
    chunk('PLTE', entries);
  }

  const transparency = info.get('transparency');
  if (transparency !== undefined && transparency !== null) {
    if (mode === 'P') {
      if (transparency instanceof Uint8Array) chunk('tRNS', transparency.subarray(0, colors));
      else if (typeof transparency === 'number') {
        const index = Math.max(0, Math.min(255, transparency));
        const alpha = new Uint8Array(index + 1).fill(255);
        alpha[index] = 0;
        chunk('tRNS', alpha.subarray(0, colors));
      } else {
        throw new ValueError('transparency for P must be an integer or bytes');
      }
    } else if (mode === '1' || mode === 'L' || mode === 'I;16') {
      if (typeof transparency !== 'number') {
        throw new ValueError(`transparency for ${mode} must be an integer`);
      }
      chunk('tRNS', shorts(Math.max(0, Math.min(65535, transparency))));
    } else if (mode === 'RGB') {
      if (!Array.isArray(transparency)) {
        throw new ValueError('transparency for RGB must be list or tuple');
      }
      if (transparency.length !== 3) throw new ValueError('transparency for RGB must have length 3');
      chunk('tRNS', shorts(...transparency));
    }
  }

  if (width === 0 || height === 0) throw new ValueError('cannot write empty image');
  const core = CoreImage.fromRaster(raster);
  try {
    const encoder = new ImageCodec(
      { name: 'zipEncoder', mode, rawMode, optimize, level: compressLevel, type: -1 },
      core,
      [0, 0, width, height],
    );
    try {
      const error = encoder.encode(Math.max(65536, width * 4), (data) => chunk('IDAT', data));
      if (error < 0) throw codecError(error, true);
    } finally {
      encoder.free();
    }
  } finally {
    core.free();
  }
  chunk('IEND', new Uint8Array(0));

  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
