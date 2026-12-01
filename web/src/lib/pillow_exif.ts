// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Ported from Pillow 13.0.0 src/PIL/TiffImagePlugin.py (ImageFileDirectory_v2) and the
// parts of src/PIL/Image.py (Exif, getexif) that find the orientation
// (MIT-CMU, https://github.com/python-pillow/Pillow).

import { PyError } from './types.ts';
import { bytesRepr } from './pillow_core.ts';

/** io.BytesIO for reading. */
export class ByteReader {
  position = 0;

  constructor(readonly bytes: Uint8Array) {}

  read(size: number): Uint8Array {
    const start = Math.min(this.position, this.bytes.length);
    const end = size < 0 ? this.bytes.length : Math.min(this.bytes.length, start + size);
    // Reading past the end does not move the position back.
    this.position = Math.max(this.position, end);
    return this.bytes.subarray(start, end);
  }

  seek(position: number): void {
    if (position < 0) throw new PyError('ValueError', `negative seek value ${position}`);
    this.position = position;
  }
}

/** ImageFile._safe_read() */
export function safeRead(fp: ByteReader, size: number): Uint8Array {
  if (size <= 0) return new Uint8Array(0);
  const data = fp.read(size);
  if (data.length < size) throw new PyError('OSError', 'Truncated File Read');
  return data;
}

const structError = (size: number, offset: number, length: number) =>
  new PyError(
    'struct.error',
    `unpack_from requires a buffer of at least ${offset + size} bytes for unpacking ${size} bytes at offset ` +
      `${offset} (actual buffer size is ${length})`,
  );

function unsigned(data: Uint8Array, offset: number, size: 2 | 4, little: boolean): number {
  if (offset + size > data.length) throw structError(size, offset, data.length);
  const view = new DataView(data.buffer, data.byteOffset + offset, size);
  return size === 2 ? view.getUint16(0, little) : view.getUint32(0, little);
}

// PIL._binary: integers read at an offset, which raise struct.error when the data is too short.
export const i16be = (data: Uint8Array, offset = 0): number => unsigned(data, offset, 2, false);
export const i32be = (data: Uint8Array, offset = 0): number => unsigned(data, offset, 4, false);
export const i16le = (data: Uint8Array, offset = 0): number => unsigned(data, offset, 2, true);
export const i32le = (data: Uint8Array, offset = 0): number => unsigned(data, offset, 4, true);

/** data[index], which raises IndexError past the end. */
export function byteAt(data: Uint8Array, index: number): number {
  if (index >= data.length) throw new PyError('IndexError', 'index out of range');
  return data[index];
}

export function startsWith(data: Uint8Array, prefix: string): boolean {
  if (data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix.charCodeAt(i)) return false;
  return true;
}

/** bytes.decode("latin-1") */
export function latin1(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i += 8192) out += String.fromCharCode(...data.subarray(i, i + 8192));
  return out;
}

/** Rationals become floats (NaN for a zero denominator); byte and undefined data stay bytes. */
export type TagItem = number | string | Uint8Array;
export type TagValue = TagItem | TagItem[];

const TIFF_PREFIXES = ['MM\x00\x2a', 'II\x2a\x00', 'MM\x2a\x00', 'II\x00\x2a', 'MM\x00\x2b', 'II\x2b\x00'];
export const isTiff = (prefix: Uint8Array): boolean => TIFF_PREFIXES.some((p) => startsWith(prefix, p));

const TYPE_SIZES: Record<number, number> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8,
};

// TiffTags.lookup(tag).length for the tags used here; every other tag behaves as None.
const SCALAR_TAGS = new Set([
  256, 257, 259, 262, 266, 274, 277, 278, 282, 283, 284, 296, 317, 322, 323, 347, 34675, 45056, 45057, 45058,
]);
const TUPLE_TAGS = new Set([258, 273, 279, 320, 324, 325, 338, 339, 530]);

const PHOTOMETRIC_INTERPRETATION = 262;

/** ImageFileDirectory_v2 for reading. */
export class TiffDirectory {
  readonly prefix: string;
  readonly little: boolean;
  readonly bigTiff: boolean;
  /** Offset of the next directory; kept as a BigInt because BigTIFF offsets have 64 bits. */
  next: bigint;
  offset = 0;
  tagDataLimit: number | undefined;
  tagDataSize = 0;
  private tagData = new Map<number, { type: number; data: Uint8Array }>();

  constructor(header: Uint8Array) {
    if (!isTiff(header)) {
      throw new PyError('SyntaxError', `not a TIFF file (header ${bytesRepr(header)} not valid)`);
    }
    this.prefix = latin1(header.subarray(0, 2));
    this.little = this.prefix === 'II';
    this.bigTiff = header[2] === 43;
    this.next = this.unpackOffset(header.subarray(this.bigTiff ? 8 : 4));
  }

  private unpackOffset(data: Uint8Array): bigint {
    const size = this.bigTiff ? 8 : 4;
    if (data.length !== size) throw new PyError('struct.error', `unpack requires a buffer of ${size} bytes`);
    const view = new DataView(data.buffer, data.byteOffset, size);
    return this.bigTiff ? view.getBigUint64(0, this.little) : BigInt(view.getUint32(0, this.little));
  }

  /** Reads the directory at the current position. Problems only raise warnings in Pillow, so they are ignored. */
  load(fp: ByteReader): void {
    this.tagData = new Map();
    this.offset = fp.position;
    this.tagDataSize = 0;
    let limit = fp.bytes.length;
    if (this.tagDataLimit !== undefined) limit = Math.min(limit, this.tagDataLimit);
    const entrySize = this.bigTiff ? 20 : 12;
    const inlineSize = this.bigTiff ? 8 : 4;
    const countHeader = fp.read(this.bigTiff ? 8 : 2);
    if (countHeader.length !== (this.bigTiff ? 8 : 2)) return;
    const count = this.bigTiff
      ? Number(this.unpackOffset(countHeader))
      : unsigned(countHeader, 0, 2, this.little);
    let totalSize = 0;
    for (let i = 0; i < count; i++) {
      const entry = fp.read(entrySize);
      if (entry.length !== entrySize) return;
      const view = new DataView(entry.buffer, entry.byteOffset, entrySize);
      const tag = view.getUint16(0, this.little);
      const type = view.getUint16(2, this.little);
      const unitSize = TYPE_SIZES[type];
      if (this.tagData.has(tag) || !unitSize) continue;
      const values = this.bigTiff ? Number(view.getBigUint64(4, this.little)) : view.getUint32(4, this.little);
      const size = values * unitSize;
      let data = entry.subarray(entrySize - inlineSize);
      if (size > inlineSize) {
        const here = fp.position;
        const offset = this.unpackOffset(data);
        if (offset >= 1n << 63n) continue;
        totalSize += size;
        if (totalSize > limit) continue;
        this.tagDataSize += size;
        fp.seek(Number(offset));
        data = fp.read(size);
        // _safe_read() raises OSError, which ends the directory.
        if (data.length < size) return;
        fp.seek(here);
      } else {
        data = data.subarray(0, size);
      }
      if (data.length) this.tagData.set(tag, { type, data });
    }
    const next = fp.read(inlineSize);
    if (next.length === inlineSize) this.next = this.unpackOffset(next);
  }

  has(tag: number): boolean {
    return this.tagData.has(tag);
  }

  delete(tag: number): void {
    this.tagData.delete(tag);
  }

  get(tag: number): TagValue | undefined {
    const entry = this.tagData.get(tag);
    if (!entry) return undefined;
    const { type, data } = entry;
    const values = this.unpackValues(type, data);
    const single = SCALAR_TAGS.has(tag) || type === 1 || (!TUPLE_TAGS.has(tag) && values.length === 1);
    if (!single) return values;
    // Extra values are dropped with a warning, except here, where the tag stays unset.
    if (values.length !== 1 && tag === PHOTOMETRIC_INTERPRETATION) return undefined;
    return values[0];
  }

  private unpackValues(type: number, data: Uint8Array): TagItem[] {
    if (type === 1 || type === 7) return [data];
    if (type === 2) return [latin1(data[data.length - 1] === 0 ? data.subarray(0, -1) : data)];
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const little = this.little;
    const out: number[] = [];
    const size = TYPE_SIZES[type];
    for (let i = 0; i < data.length; i += size) {
      switch (type) {
        case 3:
          out.push(view.getUint16(i, little));
          break;
        case 4:
        case 13:
          out.push(view.getUint32(i, little));
          break;
        case 5:
          out.push(ratio(view.getUint32(i, little), view.getUint32(i + 4, little)));
          break;
        case 6:
          out.push(view.getInt8(i));
          break;
        case 8:
          out.push(view.getInt16(i, little));
          break;
        case 9:
          out.push(view.getInt32(i, little));
          break;
        case 10:
          out.push(ratio(view.getInt32(i, little), view.getInt32(i + 4, little)));
          break;
        case 11:
          out.push(view.getFloat32(i, little));
          break;
        case 12:
          out.push(view.getFloat64(i, little));
          break;
        default:
          out.push(Number(view.getBigUint64(i, little)));
      }
    }
    return out;
  }
}

const ratio = (numerator: number, denominator: number) => (denominator === 0 ? NaN : numerator / denominator);

export const ORIENTATION = 274;

function exifStart(data: Uint8Array): number {
  let start = 0;
  // re.sub(b"^(Exif\x00\x00){1,2}", b"", data)
  for (let i = 0; i < 2 && startsWith(data.subarray(start), 'Exif\0\0'); i++) start += 6;
  return start;
}

/** Exif.load(): the main directory, or undefined for empty data. */
export function loadExif(bytes: Uint8Array): TiffDirectory | undefined {
  const data = bytes.subarray(exifStart(bytes));
  if (data.length === 0) return undefined;
  const fp = new ByteReader(data);
  const directory = new TiffDirectory(fp.read(8));
  fp.seek(Number(directory.next));
  directory.load(fp);
  return directory;
}

/**
 * Returns EXIF data without its orientation. Pillow rebuilds the whole block (Exif.tobytes()); nothing
 * upstream reads the result, so this only gives the tag a type that readers ignore.
 */
export function removeOrientation(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  const directory = loadExif(out);
  if (!directory) return out;
  const start = exifStart(out) + directory.offset;
  const view = new DataView(out.buffer, out.byteOffset);
  const { little, bigTiff } = directory;
  const count = bigTiff ? Number(view.getBigUint64(start, little)) : view.getUint16(start, little);
  const size = bigTiff ? 20 : 12;
  for (let i = 0, entry = start + (bigTiff ? 8 : 2); i < count && entry + size <= out.length; i++, entry += size) {
    if (view.getUint16(entry, little) === ORIENTATION) view.setUint16(entry + 2, 0, little);
  }
  return out;
}

/** bytes.fromhex() */
export function bytesFromHex(text: string): Uint8Array {
  const out: number[] = [];
  const isSpace = (c: string) => /[ \t\n\r\v\f]/.test(c);
  for (let i = 0; i < text.length; ) {
    if (isSpace(text[i])) {
      i++;
      continue;
    }
    for (const at of [i, i + 1]) {
      if (at >= text.length) {
        throw new PyError('ValueError', 'fromhex() arg must contain an even number of hexadecimal digits');
      }
      if (!/[0-9a-fA-F]/.test(text[at])) {
        throw new PyError('ValueError', `non-hexadecimal number found in fromhex() arg at position ${at}`);
      }
    }
    out.push(Number.parseInt(text.slice(i, i + 2), 16));
    i += 2;
  }
  return Uint8Array.from(out);
}
