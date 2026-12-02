// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// Follows msgpack-python 1.2.4 (Apache-2.0, https://github.com/msgpack/msgpack-python): msgpack/_unpacker.pyx,
// unpack.h, unpack_template.h, _packer.pyx, pack_template.h, ext.py, exceptions.py. Only the calls that
// Lumina-Layers makes are ported: unpackb(data, raw=False) and packb(value, use_bin_type=True).
//
// Python value -> JavaScript value
//   None, bool, str          null, boolean, string
//   int                      number when it is a safe integer, bigint otherwise
//   float                    number, or whatever `FloatCodec.wrap` returns (see below)
//   bytes                    Uint8Array
//   list                     Array
//   dict                     Map, in insertion order (an object would move keys like "10" to the front)
//   ExtType, Timestamp       the classes below
// Python tells 1 from 1.0, JavaScript does not. Without a codec every float is a plain number and every
// integer-valued number is packed as an integer. Pass a codec (for example one that wraps PyFloat) wherever
// that matters, such as when a decoded file is packed again.

import {
  OverflowError,
  PyTypeError,
  registerError,
  UnicodeDecodeError,
  UnicodeEncodeError,
  ValueError,
} from '../engine/errors.ts';

// ------------------------------------------------------------------ exceptions

export class UnpackException extends Error {}
registerError('msgpack.UnpackException', UnpackException);
export class BufferFull extends UnpackException {}
registerError('msgpack.BufferFull', BufferFull);
export class OutOfData extends UnpackException {}
registerError('msgpack.OutOfData', OutOfData);
/** `class FormatError(ValueError, UnpackException)` */
export class FormatError extends UnpackException {}
registerError('msgpack.FormatError', FormatError, ValueError);
/** `class StackError(ValueError, UnpackException)` */
export class StackError extends UnpackException {}
registerError('msgpack.StackError', StackError, ValueError);

/** Raised by unpackb when bytes follow the first object. */
export class ExtraData extends ValueError {
  constructor(
    readonly unpacked: unknown,
    readonly extra: Uint8Array,
  ) {
    super('unpack(b) received extra data.');
  }
}
registerError('msgpack.ExtraData', ExtraData);

// ------------------------------------------------------------------ types

export type Int = number | bigint;

export interface FloatCodec {
  /** Makes the value of a decoded float (float32 values arrive widened to float64). */
  wrap(value: number): unknown;
  /** The number of a float made by `wrap`, or undefined for any other value. */
  unwrap(value: unknown): number | undefined;
}

export interface MsgpackOptions {
  floats?: FloatCodec;
}

const isInt = (v: unknown): v is Int => typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));

/** msgpack.ExtType: `code` is 0..127. */
export class ExtType {
  readonly code: number;
  readonly data: Uint8Array;
  constructor(code: number, data: Uint8Array) {
    if (!isInt(code)) throw new PyTypeError('code must be int');
    if (!(data instanceof Uint8Array)) throw new PyTypeError('data must be bytes');
    if (!(code >= 0 && code <= 127)) throw new ValueError('code must be 0~127');
    this.code = Number(code);
    this.data = data;
  }
}

/** msgpack.Timestamp. Seconds are a bigint when they are not a safe integer. */
export class Timestamp {
  readonly seconds: Int;
  readonly nanoseconds: number;
  constructor(seconds: Int, nanoseconds: number = 0) {
    if (!isInt(seconds)) throw new PyTypeError('seconds must be an integer');
    if (!isInt(nanoseconds)) throw new PyTypeError('nanoseconds must be an integer');
    if (!(nanoseconds >= 0 && nanoseconds < 1e9)) {
      throw new ValueError('nanoseconds must be a non-negative integer less than 999999999.');
    }
    this.seconds = seconds;
    this.nanoseconds = Number(nanoseconds);
  }
}

const toInt = (v: bigint): Int => (v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v);

// ------------------------------------------------------------------ UTF-8

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The first error of `bytes` as CPython's UTF-8 decoder reports it: [start, end, reason]. */
function utf8Error(bytes: Uint8Array): [number, number, string] {
  const n = bytes.length;
  const cont = (b: number) => (b & 0xc0) === 0x80;
  for (let i = 0; i < n; ) {
    const b = bytes[i];
    if (b < 0x80) {
      i++;
    } else if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= n) return [i, n, 'unexpected end of data'];
      if (!cont(bytes[i + 1])) return [i, i + 1, 'invalid continuation byte'];
      i += 2;
    } else if (b >= 0xe0 && b <= 0xef) {
      const bad2 = (s: number) => !cont(s) || (b === 0xe0 && s < 0xa0) || (b === 0xed && s >= 0xa0);
      if (i + 1 >= n) return [i, n, 'unexpected end of data'];
      if (bad2(bytes[i + 1])) return [i, i + 1, 'invalid continuation byte'];
      if (i + 2 >= n) return [i, n, 'unexpected end of data'];
      if (!cont(bytes[i + 2])) return [i, i + 2, 'invalid continuation byte'];
      i += 3;
    } else if (b >= 0xf0 && b <= 0xf4) {
      const bad2 = (s: number) => !cont(s) || (b === 0xf0 && s < 0x90) || (b === 0xf4 && s >= 0x90);
      if (i + 1 >= n) return [i, n, 'unexpected end of data'];
      if (bad2(bytes[i + 1])) return [i, i + 1, 'invalid continuation byte'];
      if (i + 2 >= n) return [i, n, 'unexpected end of data'];
      if (!cont(bytes[i + 2])) return [i, i + 2, 'invalid continuation byte'];
      if (i + 3 >= n) return [i, n, 'unexpected end of data'];
      if (!cont(bytes[i + 3])) return [i, i + 3, 'invalid continuation byte'];
      i += 4;
    } else {
      return [i, i + 1, 'invalid start byte'];
    }
  }
  throw new Error('utf8Error called with valid UTF-8');
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    const [start, end, reason] = utf8Error(bytes);
    throw new UnicodeDecodeError('utf-8', bytes.slice(), start, end, reason);
  }
}

// ------------------------------------------------------------------ unpackb

const STACK_SIZE = 1024;

/** Raised inside the reader when the data ends; it becomes Python's `ValueError("Unpack failed: incomplete input")`. */
const INCOMPLETE = Symbol('incomplete');

class Reader {
  readonly view: DataView;
  readonly maxArray: number;
  readonly maxMap: number;
  pos = 0;

  constructor(
    readonly bytes: Uint8Array,
    readonly floats: FloatCodec | undefined,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.maxArray = bytes.length;
    this.maxMap = Math.floor(bytes.length / 2);
  }

  need(count: number): void {
    if (this.bytes.length - this.pos < count) throw INCOMPLETE;
  }

  uint(width: 1 | 2 | 4): number {
    this.need(width);
    const v = width === 1 ? this.view.getUint8(this.pos) : width === 2 ? this.view.getUint16(this.pos) : this.view.getUint32(this.pos);
    this.pos += width;
    return v;
  }

  take(length: number): Uint8Array {
    this.need(length);
    const slice = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  float(value: number): unknown {
    return this.floats ? this.floats.wrap(value) : value;
  }

  read(depth: number): unknown {
    this.need(1);
    const b = this.bytes[this.pos++];
    if (b <= 0x7f) return b;
    if (b >= 0xe0) return b - 256;
    if (b >= 0xa0 && b <= 0xbf) return decodeUtf8(this.take(b & 0x1f));
    if (b >= 0x90 && b <= 0x9f) return this.array(b & 0x0f, depth);
    if (b >= 0x80 && b <= 0x8f) return this.map(b & 0x0f, depth);
    switch (b) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return this.take(this.uint(1)).slice();
      case 0xc5: return this.take(this.uint(2)).slice();
      case 0xc6: return this.take(this.uint(4)).slice();
      case 0xc7: return this.ext(this.uint(1));
      case 0xc8: return this.ext(this.uint(2));
      case 0xc9: return this.ext(this.uint(4));
      case 0xca: {
        this.need(4);
        const v = this.view.getFloat32(this.pos);
        this.pos += 4;
        return this.float(v);
      }
      case 0xcb: {
        this.need(8);
        const v = this.view.getFloat64(this.pos);
        this.pos += 8;
        return this.float(v);
      }
      case 0xcc: return this.uint(1);
      case 0xcd: return this.uint(2);
      case 0xce: return this.uint(4);
      case 0xcf: {
        this.need(8);
        const v = this.view.getBigUint64(this.pos);
        this.pos += 8;
        return toInt(v);
      }
      case 0xd0: {
        this.need(1);
        return this.view.getInt8(this.pos++);
      }
      case 0xd1: {
        this.need(2);
        const v = this.view.getInt16(this.pos);
        this.pos += 2;
        return v;
      }
      case 0xd2: {
        this.need(4);
        const v = this.view.getInt32(this.pos);
        this.pos += 4;
        return v;
      }
      case 0xd3: {
        this.need(8);
        const v = this.view.getBigInt64(this.pos);
        this.pos += 8;
        return toInt(v);
      }
      case 0xd4: return this.ext(1);
      case 0xd5: return this.ext(2);
      case 0xd6: return this.ext(4);
      case 0xd7: return this.ext(8);
      case 0xd8: return this.ext(16);
      case 0xd9: return decodeUtf8(this.take(this.uint(1)));
      case 0xda: return decodeUtf8(this.take(this.uint(2)));
      case 0xdb: return decodeUtf8(this.take(this.uint(4)));
      case 0xdc: return this.array(this.uint(2), depth);
      case 0xdd: return this.array(this.uint(4), depth);
      case 0xde: return this.map(this.uint(2), depth);
      case 0xdf: return this.map(this.uint(4), depth);
      default: throw new FormatError();
    }
  }

  array(count: number, depth: number): unknown[] {
    if (depth >= STACK_SIZE) throw new StackError();
    if (count > this.maxArray) throw new ValueError(`${count} exceeds max_array_len(${this.maxArray})`);
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) items.push(this.read(depth + 1));
    return items;
  }

  map(count: number, depth: number): Map<unknown, unknown> {
    if (depth >= STACK_SIZE) throw new StackError();
    if (count > this.maxMap) throw new ValueError(`${count} exceeds max_map_len(${this.maxMap})`);
    const result = new Map<unknown, unknown>();
    // bytes keys compare by value in Python; the first Uint8Array of each value stays the key
    let byteKeys: Map<string, Uint8Array> | undefined;
    for (let i = 0; i < count; i++) {
      const kind = this.bytes[this.pos]; // the key's first byte; read() reports the end of data
      let key = this.read(depth + 1);
      const value = this.read(depth + 1);
      if (typeof key !== 'string' && !(key instanceof Uint8Array)) {
        throw new ValueError(`${typeName(kind, key)} is not allowed for map key when strict_map_key=True`);
      }
      if (key instanceof Uint8Array) {
        byteKeys ??= new Map();
        const id = byteString(key);
        const first = byteKeys.get(id);
        if (first) key = first;
        else byteKeys.set(id, key);
      }
      result.set(key, value);
    }
    return result;
  }

  ext(length: number): unknown {
    // C adds 1 to the 32-bit length for the type byte: 2^32-1 wraps to 0 and the length check then reports 0
    if (length === 0xffffffff) throw new ValueError(`0 exceeds max_ext_len(${this.bytes.length})`);
    this.need(length + 1);
    const code = this.view.getInt8(this.pos);
    const body = this.bytes.subarray(this.pos + 1, this.pos + 1 + length);
    this.pos += length + 1;
    if (code !== -1) return new ExtType(code, body.slice());
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    let seconds: Int;
    let nanoseconds = 0;
    if (length === 4) {
      seconds = view.getUint32(0);
    } else if (length === 8) {
      const v = view.getBigUint64(0);
      nanoseconds = Number(v >> 34n);
      seconds = Number(v & 0x3ffffffffn);
    } else if (length === 12) {
      nanoseconds = view.getUint32(0);
      seconds = toInt(view.getBigInt64(4));
    } else {
      throw new ValueError(`invalid timestamp data (length ${length})`);
    }
    if (nanoseconds > 999999999) {
      throw new ValueError('nanoseconds must be a non-negative integer not greater than 999999999.');
    }
    return new Timestamp(seconds, nanoseconds);
  }
}

/** The bytes as a string of one character per byte, which can be compared and used as a Map key. */
function byteString(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

/** The name of a decoded map key's Python type, from its first byte and its value. */
function typeName(first: number, value: unknown): string {
  if (value instanceof Timestamp) return 'Timestamp';
  if (value instanceof ExtType) return 'ExtType';
  if (Array.isArray(value)) return 'list';
  if (value instanceof Map) return 'dict';
  if (value === null) return 'NoneType';
  if (typeof value === 'boolean') return 'bool';
  if (first === 0xca || first === 0xcb) return 'float';
  return 'int';
}

/** `msgpack.unpackb(data, raw=False)`. */
export function unpackb(data: Uint8Array, options: MsgpackOptions = {}): unknown {
  const reader = new Reader(data, options.floats);
  let value: unknown;
  try {
    value = reader.read(0);
  } catch (error) {
    if (error === INCOMPLETE) throw new ValueError('Unpack failed: incomplete input');
    throw error;
  }
  if (reader.pos < data.length) throw new ExtraData(value, data.slice(reader.pos));
  return value;
}

// ------------------------------------------------------------------ packb

const RECURSE_LIMIT = 1024;
const TWO_64 = 2n ** 64n;
const MIN_INT64 = -(2n ** 63n);
/** With the u flag, only a surrogate that is not part of a pair is a code point of its own. */
const LONE_SURROGATE = /[\ud800-\udfff]/u;
const INT64_OVERFLOW = 'Python int too large to convert to C long';

class Writer {
  buf = new Uint8Array(256);
  view = new DataView(this.buf.buffer);
  length = 0;

  constructor(readonly floats: FloatCodec | undefined) {}

  reserve(extra: number): void {
    if (this.length + extra <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): void {
    this.reserve(1);
    this.buf[this.length++] = v;
  }

  u16(v: number): void {
    this.reserve(2);
    this.view.setUint16(this.length, v);
    this.length += 2;
  }

  u32(v: number): void {
    this.reserve(4);
    this.view.setUint32(this.length, v);
    this.length += 4;
  }

  body(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
  }

  uint(v: Int): void {
    if (typeof v === 'number' && v < 4294967296) {
      if (v < 128) this.u8(v);
      else if (v < 256) (this.u8(0xcc), this.u8(v));
      else if (v < 65536) (this.u8(0xcd), this.u16(v));
      else (this.u8(0xce), this.u32(v));
      return;
    }
    this.u8(0xcf);
    this.reserve(8);
    this.view.setBigUint64(this.length, BigInt(v));
    this.length += 8;
  }

  int(v: Int): void {
    if (typeof v === 'number' && v >= -2147483648) {
      if (v >= -32) this.u8(v & 0xff);
      else if (v >= -128) (this.u8(0xd0), this.u8(v & 0xff));
      else if (v >= -32768) (this.u8(0xd1), this.u16(v & 0xffff));
      else (this.u8(0xd2), this.u32(v >>> 0));
      return;
    }
    this.u8(0xd3);
    this.reserve(8);
    this.view.setBigInt64(this.length, BigInt(v));
    this.length += 8;
  }

  integer(v: Int): void {
    const big = typeof v === 'bigint' ? v : BigInt(v);
    if (big > 0n) {
      if (big >= TWO_64) throw new OverflowError('Integer value out of range');
      this.uint(big <= 9007199254740991n ? Number(big) : big);
    } else {
      if (big < MIN_INT64) throw new OverflowError('Integer value out of range');
      this.int(big >= -9007199254740991n ? Number(big) : big);
    }
  }

  double(v: number): void {
    this.u8(0xcb);
    this.reserve(8);
    this.view.setFloat64(this.length, v);
    this.length += 8;
  }

  header(kind: 'array' | 'map', n: number): void {
    const [fix, w16, w32] = kind === 'array' ? [0x90, 0xdc, 0xdd] : [0x80, 0xde, 0xdf];
    if (n < 16) this.u8(fix | n);
    else if (n < 65536) (this.u8(w16), this.u16(n));
    else (this.u8(w32), this.u32(n));
  }

  str(text: string): void {
    if (LONE_SURROGATE.test(text)) throwSurrogates(text);
    const encoded = new TextEncoder().encode(text);
    const n = encoded.length;
    if (n < 32) this.u8(0xa0 | n);
    else if (n < 256) (this.u8(0xd9), this.u8(n));
    else if (n < 65536) (this.u8(0xda), this.u16(n));
    else (this.u8(0xdb), this.u32(n));
    this.body(encoded);
  }

  bin(bytes: Uint8Array): void {
    const n = bytes.length;
    if (n < 256) (this.u8(0xc4), this.u8(n));
    else if (n < 65536) (this.u8(0xc5), this.u16(n));
    else (this.u8(0xc6), this.u32(n));
    this.body(bytes);
  }

  extHeader(code: number, n: number): void {
    const fixed: Record<number, number> = { 1: 0xd4, 2: 0xd5, 4: 0xd6, 8: 0xd7, 16: 0xd8 };
    if (n in fixed) (this.u8(fixed[n]), this.u8(code & 0xff));
    else if (n < 256) (this.u8(0xc7), this.u8(n), this.u8(code & 0xff));
    else if (n < 65536) (this.u8(0xc8), this.u16(n), this.u8(code & 0xff));
    else (this.u8(0xc9), this.u32(n), this.u8(code & 0xff));
  }

  timestamp(seconds: Int, nanoseconds: number): void {
    const s = BigInt(seconds);
    if (s < MIN_INT64 || s > 2n ** 63n - 1n) throw new OverflowError(INT64_OVERFLOW);
    if (s >> 34n === 0n) {
      const data64 = (BigInt(nanoseconds) << 34n) | s;
      if ((data64 & 0xffffffff00000000n) === 0n) {
        this.extHeader(-1, 4);
        this.u32(Number(data64));
      } else {
        this.extHeader(-1, 8);
        this.reserve(8);
        this.view.setBigUint64(this.length, data64);
        this.length += 8;
      }
    } else {
      this.extHeader(-1, 12);
      this.u32(nanoseconds);
      this.reserve(8);
      this.view.setBigInt64(this.length, s);
      this.length += 8;
    }
  }

  pack(value: unknown, nestLimit: number): void {
    if (nestLimit < 0) throw new ValueError('recursion limit exceeded.');
    nestLimit -= 1;
    if (value === null) return this.u8(0xc0);
    if (value === true) return this.u8(0xc3);
    if (value === false) return this.u8(0xc2);
    if (typeof value === 'bigint') return this.integer(value);
    const asFloat = this.floats?.unwrap(value);
    if (asFloat !== undefined) return this.double(asFloat);
    if (typeof value === 'number') {
      if (Number.isInteger(value) && !Object.is(value, -0)) return this.integer(value);
      return this.double(value);
    }
    if (value instanceof Uint8Array) return this.bin(value);
    if (typeof value === 'string') return this.str(value);
    if (value instanceof Map) {
      this.header('map', value.size);
      for (const [k, v] of value) {
        this.pack(k, nestLimit);
        this.pack(v, nestLimit);
      }
      return;
    }
    if (value instanceof ExtType) {
      this.extHeader(value.code, value.data.length);
      return this.body(value.data);
    }
    if (value instanceof Timestamp) return this.timestamp(value.seconds, value.nanoseconds);
    if (Array.isArray(value)) {
      this.header('array', value.length);
      for (const item of value) this.pack(item, nestLimit);
      return;
    }
    throw new PyTypeError(`can not serialize '${describe(value)}' object`);
  }
}

function describe(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'object' && value !== null) return value.constructor?.name || 'object';
  return typeof value;
}

/** Python refuses lone surrogates: `UnicodeEncodeError` with the range of the first run of them. */
function throwSurrogates(text: string): never {
  let index = 0;
  let start = -1;
  let end = -1;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const lone = code >= 0xd800 && code <= 0xdfff;
    if (lone && start < 0) start = index;
    if (!lone && start >= 0) {
      end = index;
      break;
    }
    index++;
  }
  throw new UnicodeEncodeError('utf-8', text, start, end < 0 ? index : end, 'surrogates not allowed');
}

/** `msgpack.packb(value, use_bin_type=True)`. */
export function packb(value: unknown, options: MsgpackOptions = {}): Uint8Array {
  const writer = new Writer(options.floats);
  writer.pack(value, RECURSE_LIMIT);
  return writer.buf.slice(0, writer.length);
}
