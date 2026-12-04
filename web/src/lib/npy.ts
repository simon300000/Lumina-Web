// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// numpy.load / save / savez / savez_compressed (always with allow_pickle=False).
// Errors mirror NumPy 2.5.5. Object and structured dtypes are rejected.

import { EOFError, KeyError, ValueError } from '../engine/errors.ts';
import type { TypedArray } from './types.ts';
import { ZipReader, writeZip } from './zip.ts';

export type NpyDType =
  | 'bool'
  | 'uint8'
  | 'int8'
  | 'uint16'
  | 'int16'
  | 'uint32'
  | 'int32'
  | 'uint64'
  | 'int64'
  | 'float16'
  | 'float32'
  | 'float64'
  | 'str'
  | 'bytes';

export interface NpyDataTypes {
  /** 0 or 1. */
  bool: Uint8Array;
  uint8: Uint8Array;
  int8: Int8Array;
  uint16: Uint16Array;
  int16: Int16Array;
  uint32: Uint32Array;
  int32: Int32Array;
  uint64: BigUint64Array;
  int64: BigInt64Array;
  /** float16 values are widened on loading; writing float16 is not supported. */
  float16: Float32Array;
  float32: Float32Array;
  float64: Float64Array;
  /** Fixed-width unicode, with trailing NULs removed as NumPy does. */
  str: string[];
  bytes: Uint8Array[];
}

/** A C-ordered array. Fortran-ordered files are converted to C order while loading. */
export type NpyArray = { [K in NpyDType]: { dtype: K; shape: number[]; data: NpyDataTypes[K] } }[NpyDType];

const valueError = (message: string) => new ValueError(message);
const MAX_HEADER_SIZE = 10000;
const MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];

const NUMERIC: Record<string, [NpyDType, number, (new (b: ArrayBuffer) => TypedArray) | null]> = {
  b1: ['bool', 1, Uint8Array],
  u1: ['uint8', 1, Uint8Array],
  i1: ['int8', 1, Int8Array],
  u2: ['uint16', 2, Uint16Array],
  i2: ['int16', 2, Int16Array],
  u4: ['uint32', 4, Uint32Array],
  i4: ['int32', 4, Int32Array],
  u8: ['uint64', 8, BigUint64Array],
  i8: ['int64', 8, BigInt64Array],
  f2: ['float16', 2, null],
  f4: ['float32', 4, Float32Array],
  f8: ['float64', 8, Float64Array],
};

/** `{ float }` is a Python float: it keeps 3.0 apart from 3, which matters for the text of an error. */
type Literal = string | number | boolean | null | { float: number } | { tuple: Literal[] } | { list: Literal[] } | Map<Literal, Literal>;

/** The subset of ast.literal_eval that can occur in .npy headers. */
function literalEval(src: string): Literal {
  let i = 0;
  const fail = () => valueError('Cannot parse header: ' + pyRepr(src));
  const ws = () => {
    while (i < src.length && ' \t\n\r\f'.includes(src[i])) i++;
  };
  const items = (close: string): [Literal[], boolean] => {
    const out: Literal[] = [];
    let comma = false;
    for (;;) {
      ws();
      if (src[i] === close) {
        i++;
        return [out, comma];
      }
      if (out.length && !comma) throw fail();
      out.push(value());
      ws();
      comma = src[i] === ',';
      if (comma) i++;
    }
  };
  const value = (): Literal => {
    ws();
    const c = src[i];
    if (c === '{') {
      i++;
      const map = new Map<Literal, Literal>();
      for (;;) {
        ws();
        if (src[i] === '}') {
          i++;
          return map;
        }
        const key = value();
        ws();
        if (src[i++] !== ':') throw fail();
        map.set(key, value());
        ws();
        if (src[i] === ',') i++;
        else if (src[i] !== '}') throw fail();
      }
    }
    if (c === '(') {
      i++;
      const [list, comma] = items(')');
      return list.length === 1 && !comma ? list[0] : { tuple: list };
    }
    if (c === '[') {
      i++;
      return { list: items(']')[0] };
    }
    if (c === "'" || c === '"') {
      let out = '';
      for (i++; src[i] !== c; i++) {
        if (i >= src.length || src[i] === '\\') throw fail();
        out += src[i];
      }
      i++;
      return out;
    }
    const fm = /^[-+]?(?:(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?|\d+[eE][-+]?\d+)(?![\w.])/.exec(src.slice(i, i + 64));
    if (fm) {
      i += fm[0].length;
      return { float: Number(fm[0]) };
    }
    const m = /^(?:True|False|None|[-+]?\d+)(?![\w.])L?|^[-+]?\d+L(?!\w)/.exec(src.slice(i, i + 64));
    if (!m) throw fail();
    i += m[0].length;
    if (m[0] === 'True') return true;
    if (m[0] === 'False') return false;
    if (m[0] === 'None') return null;
    return Number(m[0].replace('L', ''));
  };
  const out = value();
  ws();
  if (i !== src.length) throw fail();
  return out;
}

/** repr() of a Python float: the shortest digits that read back the same, fixed notation for -4 < decimal point <= 16. */
function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return 'nan';
  if (!Number.isFinite(x)) return x < 0 ? '-inf' : 'inf';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const [mantissa, exponentText] = Math.abs(x).toExponential().split('e');
  const digits = mantissa.replace('.', '');
  const point = Number(exponentText) + 1;
  const sign = x < 0 ? '-' : '';
  if (point > -4 && point <= 16) {
    if (point <= 0) return sign + '0.' + '0'.repeat(-point) + digits;
    if (digits.length <= point) return sign + digits + '0'.repeat(point - digits.length) + '.0';
    return sign + digits.slice(0, point) + '.' + digits.slice(point);
  }
  const exponent = point - 1;
  const body = digits.length === 1 ? digits : digits[0] + '.' + digits.slice(1);
  return sign + body + 'e' + (exponent < 0 ? '-' : '+') + String(Math.abs(exponent)).padStart(2, '0');
}

function pyRepr(v: Literal): string {
  if (v === null) return 'None';
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    const body = v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    return q + (q === "'" ? body.replace(/'/g, "\\'") : body) + q;
  }
  if ('float' in v) return pyFloatRepr(v.float);
  if (v instanceof Map) return '{' + [...v].map(([k, x]) => pyRepr(k) + ': ' + pyRepr(x)).join(', ') + '}';
  if ('list' in v) return '[' + v.list.map(pyRepr).join(', ') + ']';
  return '(' + v.tuple.map(pyRepr).join(', ') + (v.tuple.length === 1 ? ',' : '') + ')';
}

function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 31;
  const f = h & 1023;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1024 + f) * 2 ** (e - 25);
}

/** Reorders a Fortran-ordered buffer to C order. */
function toCOrder<T>(src: ArrayLike<T>, out: { [i: number]: T }, shape: readonly number[]): void {
  const nd = shape.length;
  const strides = new Array<number>(nd);
  let s = 1;
  for (let k = 0; k < nd; k++) {
    strides[k] = s;
    s *= shape[k];
  }
  const idx = new Array<number>(nd).fill(0);
  let pos = 0;
  for (let i = 0; i < src.length; i++) {
    out[i] = src[pos];
    for (let k = nd - 1; k >= 0; k--) {
      pos += strides[k];
      if (++idx[k] < shape[k]) break;
      pos -= strides[k] * shape[k];
      idx[k] = 0;
    }
  }
}

const eofError = (what: string, want: number, got: number) =>
  valueError('EOF: reading ' + what + ', expected ' + want + ' bytes got ' + Math.max(0, got));

interface ParsedHeader {
  /** Offset of the header text. */
  start: number;
  headerLen: number;
  shapeLit: Literal;
  shape: number[];
  fortran: boolean;
  descr: Literal;
}

/**
 * numpy.lib.format._read_array_header for a file of format version `major` (1, 2 or 3) whose magic string has been read:
 * the length, the text and its dictionary, with the checks of NumPy. The dtype is left as the literal of `descr`.
 */
function parseHeader(bytes: Uint8Array, major: number): ParsedHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lenSize = major === 1 ? 2 : 4;
  if (bytes.length < 8 + lenSize) throw eofError('array header length', lenSize, bytes.length - 8);
  const headerLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const start = 8 + lenSize;
  if (bytes.length < start + headerLen) throw eofError('array header', headerLen, bytes.length - start);
  const raw = bytes.subarray(start, start + headerLen);
  const header = major === 3 ? new TextDecoder('utf-8', { fatal: true }).decode(raw) : latin1(raw);
  if ([...header].length > MAX_HEADER_SIZE) {
    throw valueError(
      'Header info length (' + [...header].length + ') is large and may not be safe to load securely.\n' +
        'To allow loading, adjust `max_header_size` or fully trust ' +
        'the `.npy` file using `allow_pickle=True`.\n' +
        'For safety against large resource use or crashes, sandboxing may be necessary.',
    );
  }
  const d = literalEval(header);
  if (!(d instanceof Map)) throw valueError('Header is not a dictionary: ' + pyRepr(d));
  const keys = [...d.keys()].sort();
  if (keys.join() !== 'descr,fortran_order,shape') {
    throw valueError('Header does not contain the correct keys: ' + pyRepr({ list: keys }));
  }
  const shapeLit = d.get('shape')!;
  if (
    shapeLit === null || typeof shapeLit !== 'object' || !('tuple' in shapeLit) ||
    !shapeLit.tuple.every((x): x is number => typeof x === 'number')
  ) {
    throw valueError('shape is not valid: ' + pyRepr(shapeLit));
  }
  const shape = shapeLit.tuple as number[];
  const fortran = d.get('fortran_order')!;
  if (typeof fortran !== 'boolean') throw valueError('fortran_order is not a valid bool: ' + pyRepr(fortran));
  const descr = d.get('descr')!;
  return { start, headerLen, shapeLit, shape, fortran, descr };
}

/** repr() of a Python bytes object. */
function pyBytesRepr(raw: Uint8Array): string {
  const quote = raw.includes(39) && !raw.includes(34) ? '"' : "'";
  let out = '';
  for (const b of raw) {
    if (b === 92) out += '\\\\';
    else if (b === 9) out += '\\t';
    else if (b === 10) out += '\\n';
    else if (b === 13) out += '\\r';
    else if (b === quote.charCodeAt(0)) out += '\\' + quote;
    else if (b >= 32 && b < 127) out += String.fromCharCode(b);
    else out += '\\x' + b.toString(16).padStart(2, '0');
  }
  return 'b' + quote + out + quote;
}

/**
 * numpy.lib.format.read_magic: the format version of a .npy file, without reading anything else. Project import
 * (core/projects/dependencies.py) accepts only (1, 0) and (2, 0) and says so in its own words.
 */
export function readNpyMagic(bytes: Uint8Array): [number, number] {
  if (bytes.length < 8) throw eofError('magic string', 8, bytes.length);
  if (!MAGIC.every((b, i) => bytes[i] === b)) {
    throw valueError("the magic string is not correct; expected b'\\x93NUMPY', got " + pyBytesRepr(bytes.subarray(0, 6)));
  }
  return [bytes[6], bytes[7]];
}

/** The part of a numpy dtype that project import looks at. */
export interface NpyDtypeInfo {
  /** numpy's dtype.str (for example '<f8', '|u1', '<U7'); null for a structured dtype. */
  descr: string | null;
  itemsize: number;
  /** numpy's dtype.hasobject: the array would need pickle, which is never allowed. */
  hasObject: boolean;
}

export interface NpyHeader {
  shape: number[];
  fortranOrder: boolean;
  dtype: NpyDtypeInfo;
  /** Offset of the data in the file (numpy's fp.tell() after the header). */
  dataOffset: number;
}

const simpleDtype = (descr: string, badDescr: () => Error): NpyDtypeInfo => {
  const m = /^([<>=|]?)([a-zA-Z?])(\d*)$/.exec(descr);
  if (!m) throw badDescr();
  const [, order, kind, sizeText] = m;
  if (kind === 'O') return { descr: '|O', itemsize: 8, hasObject: true };
  if (!isKnownDescr(kind, sizeText)) throw badDescr();
  const itemsize = kind === 'U' ? Number(sizeText || 0) * 4 : kind === 'S' ? Number(sizeText || 0) : (NUMERIC[kind === '?' ? 'b1' : kind + sizeText][1]);
  const sign = kind === 'S' || itemsize === 1 ? '|' : order === '>' ? '>' : '<';
  const name = kind === '?' ? 'b1' : kind + (sizeText || '');
  return { descr: sign + name, itemsize, hasObject: false };
};

/**
 * numpy.lib.format.read_array_header_1_0 / read_array_header_2_0 (version 1 or 2; 3 reads a UTF-8 header): the header of
 * a .npy file whose magic string is valid, without its data and without pickle. For project import
 * (core/projects/dependencies.py _validate_npy_header), which then checks the dtype and that shape and itemsize fit the
 * size of the member. Negative or huge shapes are returned as they are. Structured dtypes are understood when every
 * field is of a simple kind (enough for hasObject and itemsize); other descr values give the error of NumPy.
 */
export function readNpyArrayHeader(bytes: Uint8Array, version: 1 | 2 | 3): NpyHeader {
  const { start, headerLen, shape, fortran, descr } = parseHeader(bytes, version);
  const badDescr = () => valueError('descr is not a valid dtype descriptor: ' + pyRepr(descr));
  let dtype: NpyDtypeInfo;
  if (typeof descr === 'string') {
    dtype = simpleDtype(descr, badDescr);
  } else if (descr !== null && typeof descr === 'object' && 'list' in descr && descr.list.length > 0) {
    const fields = descr.list.map((field) => {
      if (typeof field !== 'object' || field === null || !('tuple' in field) || field.tuple.length !== 2 || typeof field.tuple[1] !== 'string') {
        throw badDescr();
      }
      return simpleDtype(field.tuple[1], badDescr);
    });
    dtype = { descr: null, itemsize: fields.reduce((n, f) => n + f.itemsize, 0), hasObject: fields.some((f) => f.hasObject) };
  } else {
    throw badDescr();
  }
  return { shape, fortranOrder: fortran, dtype, dataOffset: start + headerLen };
}

/** numpy.load() of a .npy file. */
export function loadNpy(bytes: Uint8Array): NpyArray {
  if (bytes.length === 0) throw new EOFError('No data left in file');
  if (!MAGIC.every((b, i) => bytes[i] === b)) {
    throw valueError(
      'This file contains pickled (object) data. If you trust ' +
        'the file you can load it unsafely using the ' +
        '`allow_pickle=` keyword argument or `pickle.load()`.',
    );
  }
  if (bytes.length < 8) throw eofError('magic string', 8, bytes.length);
  const [major, minor] = [bytes[6], bytes[7]];
  if (minor !== 0 || major < 1 || major > 3) {
    throw valueError('we only support format version (1,0), (2,0), and (3,0), not (' + major + ', ' + minor + ')');
  }
  const { start, headerLen, shapeLit, shape, fortran, descr } = parseHeader(bytes, major);
  const badDescr = () => valueError('descr is not a valid dtype descriptor: ' + pyRepr(descr));
  if (typeof descr !== 'string') {
    if (descr !== null && typeof descr === 'object' && 'list' in descr && /'[|<>=]?O\d*'/.test(pyRepr(descr))) {
      throw valueError('Object arrays cannot be loaded when allow_pickle=False');
    }
    throw badDescr();
  }
  const m = /^([<>=|]?)([a-zA-Z])(\d*)$/.exec(descr);
  if (!m) throw badDescr();
  const [, order, kind, sizeText] = m;
  if (kind === 'O') throw valueError('Object arrays cannot be loaded when allow_pickle=False');
  if (!isKnownDescr(kind, sizeText)) throw badDescr();
  if (shape.some((x) => x < 0)) {
    // numpy.load of a file: the count is the int64 product of the shape; a negative count reads everything that is left
    const wrapped = BigInt.asIntN(64, shape.reduce((a, b) => a * BigInt(b), 1n));
    if (wrapped >= 0n) throw valueError('negative dimensions are not allowed');
    const itemSize = kind === 'U' ? Number(sizeText || 0) * 4 : kind === 'S' ? Number(sizeText || 0) : NUMERIC[kind + sizeText]?.[1] ?? 1;
    const left = start + headerLen <= bytes.length ? bytes.length - start - headerLen : 0;
    throw valueError(
      'Failed to read all data for array. Expected ' + pyRepr(shapeLit) + ' = ' + wrapped + ' elements, could only read ' +
        (itemSize ? Math.floor(left / itemSize) : 0) + ' elements. (file seems not fully written?)',
    );
  }
  const count = shape.reduce((a, b) => a * b, 1);
  if (!Number.isSafeInteger(count)) throw valueError('array is too big; `arr.size * arr.dtype.itemsize` is larger than the maximum possible size.');
  const swap = order === '>';
  const body = bytes.subarray(start + headerLen);
  const checkData = (itemSize: number) => {
    if (body.length < count * itemSize) {
      const got = Math.floor(body.length / itemSize);
      throw valueError(
        'Failed to read all data for array. Expected ' + pyRepr(shapeLit) + ' = ' + count + ' elements, could only read ' +
          got + ' elements. (file seems not fully written?)',
      );
    }
  };

  if (kind === 'U' || kind === 'S') {
    const chars = Number(sizeText || 0);
    const size = chars * (kind === 'U' ? 4 : 1);
    if (size) checkData(size);
    const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const list: (string | Uint8Array)[] = [];
    for (let i = 0; i < count; i++) {
      let n = chars;
      const p = i * size;
      if (kind === 'U') {
        const cps: number[] = [];
        for (let k = 0; k < chars; k++) cps.push(bv.getUint32(p + 4 * k, !swap));
        while (n > 0 && cps[n - 1] === 0) n--;
        let text = '';
        for (let k = 0; k < n; k++) text += String.fromCodePoint(cps[k]);
        list.push(text);
      } else {
        while (n > 0 && body[p + n - 1] === 0) n--;
        list.push(body.slice(p, p + n));
      }
    }
    const out = fortran && shape.length > 1 ? new Array<string | Uint8Array>(count) : list;
    if (out !== list) toCOrder(list, out, shape);
    return { dtype: kind === 'U' ? 'str' : 'bytes', shape, data: out } as NpyArray;
  }

  const info = NUMERIC[kind + sizeText] ?? (kind === '?' && !sizeText ? NUMERIC.b1 : undefined);
  if (!info) throw badDescr();
  const [dtype, size, ctor] = info;
  checkData(size);
  // slice() copies to an aligned buffer.
  const buf = body.slice(0, count * size);
  if (swap && size > 1) {
    for (let i = 0; i < buf.length; i += size) buf.subarray(i, i + size).reverse();
  }
  let data: TypedArray = ctor
    ? new ctor(buf.buffer as ArrayBuffer)
    : Float32Array.from(new Uint16Array(buf.buffer as ArrayBuffer), halfToFloat);
  if (dtype === 'bool') for (let i = 0; i < buf.length; i++) if (buf[i] > 1) buf[i] = 1;
  if (fortran && shape.length > 1) {
    const src = data;
    data = new (src.constructor as new (n: number) => TypedArray)(count);
    toCOrder(src as ArrayLike<number>, data as { [i: number]: number }, shape);
  }
  return { dtype, shape, data } as NpyArray;
}

/** Whether numpy.dtype() accepts this kind and size, among the dtypes that this module reads. */
function isKnownDescr(kind: string, sizeText: string): boolean {
  return kind === 'U' || kind === 'S' || kind + sizeText in NUMERIC || (kind === '?' && !sizeText);
}

function latin1(raw: Uint8Array): string {
  let out = '';
  for (const b of raw) out += String.fromCharCode(b);
  return out;
}

const DESCR: Record<string, string> = {
  bool: '|b1', uint8: '|u1', int8: '|i1', uint16: '<u2', int16: '<i2', uint32: '<u4', int32: '<i4',
  uint64: '<u8', int64: '<i8', float32: '<f4', float64: '<f8',
};

/** numpy.save(): byte-identical to NumPy for C-contiguous little-endian arrays. */
export function saveNpy(array: NpyArray): Uint8Array {
  const [header, body] = saveNpyParts(array);
  const out = new Uint8Array(header.length + body.length);
  out.set(header);
  out.set(body, header.length);
  return out;
}

/**
 * The bytes of saveNpy() as [header, data]. For numeric arrays the data is a view of `array.data` (no copy), so
 * large arrays can be written in parts; it must not change until the bytes have been written.
 */
export function saveNpyParts(array: NpyArray): [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>] {
  const { dtype, shape } = array;
  const count = shape.reduce((a, b) => a * b, 1);
  if (array.data.length !== count) throw new Error('npy data length ' + array.data.length + ' does not match shape ' + shape.join('x'));
  let body: Uint8Array<ArrayBuffer>;
  let descr: string;
  if (array.dtype === 'str') {
    const cps = array.data.map((s) => [...s].map((c) => c.codePointAt(0)!));
    const width = Math.max(1, ...cps.map((c) => c.length));
    descr = '<U' + width;
    const u = new Uint32Array(count * width);
    cps.forEach((c, i) => u.set(c, i * width));
    body = new Uint8Array(u.buffer);
  } else if (array.dtype === 'bytes') {
    const width = Math.max(1, ...array.data.map((b) => b.length));
    descr = '|S' + width;
    body = new Uint8Array(count * width);
    array.data.forEach((b, i) => body.set(b, i * width));
  } else {
    descr = DESCR[dtype];
    if (!descr) throw new Error('cannot save dtype ' + dtype);
    const data = array.data;
    body = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  }
  const shapeText = '(' + shape.join(', ') + (shape.length === 1 ? ',' : '') + ')';
  let header = "{'descr': '" + descr + "', 'fortran_order': False, 'shape': " + shapeText + ', }';
  if (shape.length) header += ' '.repeat(Math.max(0, 21 - String(shape[0]).length));
  const hlen = header.length + 1;
  const pad = 64 - ((10 + hlen) % 64);
  header += ' '.repeat(pad) + '\n';
  const head = new Uint8Array(10 + header.length);
  head.set(MAGIC);
  head[6] = 1;
  new DataView(head.buffer).setUint16(8, header.length, true);
  for (let i = 0; i < header.length; i++) head[10 + i] = header.charCodeAt(i);
  return [head, body];
}

/**
 * loadNpy() of a .npy that arrives in chunks of `size` bytes in all (for example a ZIP member). A C-order
 * little-endian numeric array whose data fills the rest exactly is copied straight into its typed array; anything
 * else is joined and given to loadNpy(), so results and errors are those of loadNpy().
 */
export async function loadNpyChunks(chunks: AsyncIterable<Uint8Array>, size: number): Promise<NpyArray> {
  const iterator = chunks[Symbol.asyncIterator]();
  const prefix: Uint8Array[] = [];
  let prefixSize = 0;
  const joinRest = async (): Promise<NpyArray> => {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      prefix.push(next.value.slice());
      prefixSize += next.value.length;
    }
    return loadNpy(joined());
  };
  const joined = () => {
    const all = new Uint8Array(prefixSize);
    let offset = 0;
    for (const part of prefix) {
      all.set(part, offset);
      offset += part.length;
    }
    return all;
  };
  // Read until the header is complete (or the stream ends).
  let needed = 12;
  for (;;) {
    if (prefixSize >= needed) {
      const head = joined();
      const major = head[6];
      if (!MAGIC.every((b, i) => head[i] === b) || head[7] !== 0 || (major !== 1 && major !== 2)) return joinRest();
      const view = new DataView(head.buffer);
      const end = major === 1 ? 10 + view.getUint16(8, true) : 12 + view.getUint32(8, true);
      if (prefixSize >= end) break;
      needed = end;
    }
    const next = await iterator.next();
    if (next.done) return joinRest();
    prefix.push(next.value.slice());
    prefixSize += next.value.length;
  }
  const head = joined();
  let parsed: ParsedHeader;
  try {
    parsed = parseHeader(head, head[6]);
  } catch {
    return joinRest();
  }
  const { start, headerLen, shape, fortran, descr } = parsed;
  const m = typeof descr === 'string' ? /^([<=|]?)([a-zA-Z?])(\d*)$/.exec(descr) : null;
  const info = m ? (m[2] === '?' && !m[3] ? NUMERIC.b1 : NUMERIC[m[2] + m[3]]) : undefined;
  const count = shape.reduce((a, b) => a * b, 1);
  if (
    !info || !info[2] || (fortran && shape.length > 1) || shape.some((x) => x < 0) ||
    !Number.isSafeInteger(count) || start + headerLen + count * info[1] !== size
  ) {
    return joinRest();
  }
  const [dtype, itemSize, ctor] = info;
  const buffer = new ArrayBuffer(count * itemSize);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  const put = (chunk: Uint8Array) => {
    if (offset + chunk.length > bytes.length) throw valueError('npy data is longer than its header says');
    bytes.set(chunk, offset);
    offset += chunk.length;
  };
  put(head.subarray(start + headerLen));
  prefix.length = 0;
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) put(next.value);
  if (offset !== bytes.length) {
    throw valueError(
      'Failed to read all data for array. Expected ' + pyRepr(parsed.shapeLit) + ' = ' + count + ' elements, could only read ' +
        Math.floor(offset / itemSize) + ' elements. (file seems not fully written?)',
    );
  }
  if (dtype === 'bool') for (let i = 0; i < bytes.length; i++) if (bytes[i] > 1) bytes[i] = 1;
  return { dtype, shape, data: new ctor(buffer) } as NpyArray;
}

/** numpy.lib.npyio.NpzFile with lazily decoded members. */
export class NpzFile {
  readonly files: string[];
  readonly #names = new Map<string, string>();

  constructor(readonly zip: ZipReader) {
    const names = zip.names;
    this.files = names.map((n) => (n.endsWith('.npy') ? n.slice(0, -4) : n));
    this.files.forEach((f, i) => this.#names.set(f, names[i]));
    for (const n of names) this.#names.set(n, n);
  }

  has(key: string): boolean {
    return this.#names.has(key);
  }

  /** Throws KeyError when missing. Members that are not .npy data are rejected. */
  get(key: string): NpyArray {
    const name = this.#names.get(key);
    if (name === undefined) throw new KeyError(key + ' is not a file in the archive');
    return loadNpy(this.zip.read(name));
  }
}

export function loadNpz(bytes: Uint8Array): NpzFile {
  return new NpzFile(new ZipReader(bytes));
}

/** numpy.load(allow_pickle=False): chooses .npy or .npz by content, as NumPy does. */
export function npLoad(bytes: Uint8Array): NpyArray | NpzFile {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && ((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6))) {
    return loadNpz(bytes);
  }
  return loadNpy(bytes);
}

/** numpy.savez() / numpy.savez_compressed(). */
export function saveNpz(arrays: Record<string, NpyArray>, compressed = false): Uint8Array {
  return writeZip(
    Object.entries(arrays).map(([name, array]) => ({
      name: name + '.npy',
      data: saveNpy(array),
      compression: compressed ? ('deflate' as const) : ('store' as const),
    })),
  );
}
