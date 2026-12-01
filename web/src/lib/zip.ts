// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// In-memory ZIP reader/writer covering what the original uses Python's zipfile for
// (stored/deflated entries; bzip2, LZMA and ZIP64 on reading). Checks and errors follow zipfile in CPython 3.12.16.

import { deflateSync } from 'fflate';
import {
  BadZipFile, EOFError, KeyError, LargeZipFile, NotImplementedError, RuntimeError, UnicodeDecodeError,
  ValueError,
} from '../engine/errors.ts';
import { decompressBzip2 } from './bz2.ts';
import { crc32 } from './crc32.ts';
import { inflateRaw } from './inflate.ts';
import { decompressZipLzma } from './lzma.ts';

export interface ZipEntry {
  /** `ZipInfo.filename`. It ends before the first NUL and may come from the Unicode Path field (0x7075). */
  name: string;
  /** `ZipInfo.orig_filename`: the name in the central directory, unchanged. Use it for security checks. */
  origName: string;
  /** `ZipInfo.create_system`. 3 is Unix, which stores the file type and mode in `externalAttr >>> 16`. */
  createSystem: number;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  headerOffset: number;
  externalAttr: number;
  isDir: boolean;
}

const MAX_EXTRACT_VERSION = 63;
/** Python's `repr()` of a string. */
const repr = (value: string) => new KeyError(value).message;

/** Python's `repr()` of bytes. */
function reprBytes(bytes: Uint8Array): string {
  const quote = bytes.includes(39) && !bytes.includes(34) ? '"' : "'";
  let text = '';
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (char === quote || char === '\\') text += '\\' + char;
    else if (char === '\n') text += '\\n';
    else if (char === '\r') text += '\\r';
    else if (char === '\t') text += '\\t';
    else if (byte < 32 || byte > 126) text += '\\x' + byte.toString(16).padStart(2, '0');
    else text += char;
  }
  return 'b' + quote + text + quote;
}

// Code points of bytes 0x80..0xFF in cp437, which zipfile uses without the UTF-8 flag.
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** `bytes.decode('utf-8')`, with Python's error for the first invalid sequence. */
function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    let i = 0;
    for (;;) {
      const first = bytes[i];
      if (first < 0x80) {
        i += 1;
        continue;
      }
      const length = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3
        : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
      if (length === 0) throw new UnicodeDecodeError('utf-8', bytes, i, i + 1, 'invalid start byte');
      let valid = 1;
      while (valid < length && i + valid < bytes.length) {
        const next = bytes[i + valid];
        const low = valid > 1 ? 0x80 : first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
        const high = valid > 1 ? 0xbf : first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
        if (next < low || next > high) {
          throw new UnicodeDecodeError('utf-8', bytes, i, i + valid, 'invalid continuation byte');
        }
        valid += 1;
      }
      if (valid < length) throw new UnicodeDecodeError('utf-8', bytes, i, bytes.length, 'unexpected end of data');
      i += length;
    }
  }
}

function decodeName(raw: Uint8Array, flags: number): string {
  if (flags & 0x800) return decodeUtf8(raw);
  let out = '';
  for (const b of raw) out += b < 128 ? String.fromCharCode(b) : CP437[b - 128];
  return out;
}

const untilNul = (name: string) => name.split('\0', 1)[0];

export class ZipReader {
  readonly entries: ZipEntry[] = [];
  readonly #view: DataView;
  /** Where the next member or the central directory starts. */
  readonly #ends = new Map<ZipEntry, number>();

  constructor(readonly bytes: Uint8Array) {
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.#readDirectory();
  }

  get names(): string[] {
    return this.entries.map((e) => e.name);
  }

  /** zipfile keeps the last entry when a name is duplicated. */
  get(name: string): ZipEntry | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) if (this.entries[i].name === name) return this.entries[i];
    return undefined;
  }

  /** Values that are not exact are far outside every file, so the checks still reject them. */
  #u64(offset: number): number {
    return Number(this.#view.getBigUint64(offset, true));
  }

  #findEnd(): number {
    const v = this.#view;
    const n = v.byteLength;
    if (n < 22) throw new BadZipFile('File is not a zip file');
    if (v.getUint32(n - 22, true) === 0x06054b50 && v.getUint16(n - 2, true) === 0) return n - 22;
    const min = Math.max(0, n - 0xffff - 22);
    for (let p = n - 4; p >= min; p--) {
      if (v.getUint32(p, true) !== 0x06054b50) continue;
      // As in Python, an incomplete last record is not skipped.
      if (p + 22 > n) break;
      return p;
    }
    throw new BadZipFile('File is not a zip file');
  }

  /** Returns the size, offset and end of the central directory. */
  #readEnd(): [size: number, offset: number, end: number] {
    const v = this.#view;
    const eocd = this.#findEnd();
    const locator = eocd - 20;
    if (locator < 0 || v.getUint32(locator, true) !== 0x07064b50) {
      return [v.getUint32(eocd + 12, true), v.getUint32(eocd + 16, true), eocd];
    }
    if (v.getUint32(locator + 4, true) !== 0 || v.getUint32(locator + 16, true) > 1) {
      throw new BadZipFile('zipfiles that span multiple disks are not supported');
    }
    const record = this.#u64(locator + 8);
    const last = locator - 56;
    if (record > last) throw new BadZipFile('Corrupt zip64 end of central directory locator');
    const isRecord = (p: number) => v.getUint32(p, true) === 0x06064b50;
    // Data before the archive moves the record. Then it cannot have extensible data.
    const position = isRecord(record) ? record : last;
    if (!isRecord(position)) throw new BadZipFile('Zip64 end of central directory record not found');
    const size = this.#u64(position + 40);
    const offset = this.#u64(position + 48);
    if (offset + size !== record || this.#u64(position + 4) + 12 !== 56 + (last - position)) {
      throw new BadZipFile('Corrupt zip64 end of central directory record');
    }
    return [size, offset, position];
  }

  #readDirectory(): void {
    const v = this.#view;
    const [size, offset, end] = this.#readEnd();
    const shift = end - size - offset;
    const start = offset + shift;
    if (start < 0) throw new BadZipFile('Bad offset for central directory');
    const stop = start + size;
    let p = start;
    while (p < stop) {
      if (p + 46 > stop) throw new BadZipFile('Truncated central directory');
      if (v.getUint32(p, true) !== 0x02014b50) throw new BadZipFile('Bad magic number for central directory');
      // Python reads from a copy of the directory, so a field can be shorter than its declared length.
      const nameEnd = p + 46 + v.getUint16(p + 28, true);
      const extraEnd = nameEnd + v.getUint16(p + 30, true);
      const next = extraEnd + v.getUint16(p + 32, true);
      const rawName = this.bytes.subarray(Math.min(p + 46, stop), Math.min(nameEnd, stop));
      const extra = this.bytes.subarray(Math.min(nameEnd, stop), Math.min(extraEnd, stop));
      const flags = v.getUint16(p + 8, true);
      const origName = decodeName(rawName, flags);
      const version = this.bytes[p + 6];
      if (version > MAX_EXTRACT_VERSION) {
        throw new NotImplementedError('zip file version ' + (version / 10).toFixed(1));
      }
      const entry: ZipEntry = {
        name: untilNul(origName),
        origName,
        createSystem: this.bytes[p + 5],
        method: v.getUint16(p + 10, true),
        flags,
        crc: v.getUint32(p + 16, true),
        compressedSize: v.getUint32(p + 20, true),
        size: v.getUint32(p + 24, true),
        headerOffset: v.getUint32(p + 42, true),
        externalAttr: v.getUint32(p + 38, true),
        isDir: false,
      };
      this.#readExtra(entry, extra, crc32(rawName));
      entry.isDir = entry.name.endsWith('/');
      entry.headerOffset += shift;
      this.entries.push(entry);
      p = next;
    }

    // A stable sort in reverse, so that the last member with the same offset comes first.
    let memberEnd = start;
    for (const entry of [...this.entries].sort((a, b) => a.headerOffset - b.headerOffset).reverse()) {
      this.#ends.set(entry, memberEnd);
      memberEnd = entry.headerOffset;
    }
  }

  #readExtra(entry: ZipEntry, extra: Uint8Array, nameCrc: number): void {
    const v = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
    for (let p = 0; p + 4 <= extra.length;) {
      const id = v.getUint16(p, true);
      const length = v.getUint16(p + 2, true);
      const start = p + 4;
      const end = start + length;
      if (end > extra.length) {
        throw new BadZipFile('Corrupt extra field ' + id.toString(16).padStart(4, '0') + ' (size=' + length + ')');
      }
      if (id === 0x0001) {
        let q = start;
        const take = (field: string): number => {
          if (q + 8 > end) throw new BadZipFile('Corrupt zip64 extra field. ' + field + ' not found.');
          q += 8;
          return Number(v.getBigUint64(q - 8, true));
        };
        // A second ZIP64 field can replace a size of 2**64 - 1. Larger sizes are not exact, but still too large.
        if (entry.size === 0xffffffff || entry.size === 2 ** 64) entry.size = take('File size');
        if (entry.compressedSize === 0xffffffff) entry.compressedSize = take('Compress size');
        if (entry.headerOffset === 0xffffffff) entry.headerOffset = take('Header offset');
      } else if (id === 0x7075) {
        if (length < 5) throw new BadZipFile('Corrupt unicode path extra field (0x7075)');
        if (extra[start] === 1 && v.getUint32(start + 1, true) === nameCrc) {
          let name: string;
          try {
            name = decodeUtf8(extra.subarray(start + 5, end));
          } catch (error) {
            if (!(error instanceof UnicodeDecodeError)) throw error;
            throw new BadZipFile('Corrupt unicode path extra field (0x7075): invalid utf-8 bytes');
          }
          // Python only warns about an empty name.
          if (name !== '') entry.name = untilNul(name);
        }
      }
      p = end;
    }
  }

  /**
   * `ZipFile.read()`: decompress an entry and check its CRC. As in Python, the result has at most the declared
   * size. If the data ends early and its CRC is correct, the result is shorter. Memory use is limited by the
   * declared size, so check `entry.size` before reading files that are not trusted. LZMA also keeps its
   * dictionary, which is up to 4 GiB. It is never larger than the real size. Also as in Python, all data up to
   * 1 GiB is decompressed, even if the declared size is smaller.
   */
  read(entryOrName: ZipEntry | string): Uint8Array {
    const entry = typeof entryOrName === 'string' ? this.get(entryOrName) : entryOrName;
    if (!entry) throw new KeyError('There is no item named ' + repr(String(entryOrName)) + ' in the archive');
    const v = this.#view;
    const p = entry.headerOffset;
    // This is the error for in-memory data (BytesIO). A caller whose original code opens a file by path must
    // handle a negative position the way that code handles the file's own error.
    if (p < 0) throw new ValueError('negative seek value ' + p);
    if (p + 30 > v.byteLength) throw new BadZipFile('Truncated file header');
    if (v.getUint32(p, true) !== 0x04034b50) throw new BadZipFile('Bad magic number for file header');
    const nameEnd = p + 30 + v.getUint16(p + 26, true);
    const rawName = this.bytes.subarray(p + 30, nameEnd);
    if (entry.flags & 0x20) throw new NotImplementedError('compressed patched data (flag bit 5)');
    if (entry.flags & 0x40) throw new NotImplementedError('strong encryption (flag bit 6)');
    if (decodeName(rawName, v.getUint16(p + 6, true)) !== entry.origName) {
      throw new BadZipFile(
        'File name in directory ' + repr(entry.origName) + ' and header ' + reprBytes(rawName) + ' differ.',
      );
    }
    const start = nameEnd + v.getUint16(p + 28, true);
    const limit = this.#ends.get(entry);
    // Python only warns if another member starts at the same offset.
    if (limit !== undefined && start + entry.compressedSize > limit && limit !== p) {
      throw new BadZipFile('Overlapped entries: ' + repr(entry.origName) + ' (possible zip bomb)');
    }
    if (entry.flags & 0x1) {
      // Upstream always passes a ZipInfo or a name. Python prints it as it was given.
      const given = typeof entryOrName === 'string' ? repr(entryOrName) : reprInfo(entry);
      throw new RuntimeError('File ' + given + ' is encrypted, password required for extraction');
    }
    if (![0, 8, 12, 14].includes(entry.method)) {
      throw new NotImplementedError('That compression method is not supported');
    }
    const raw = this.bytes.subarray(start, start + entry.compressedSize);
    // As in Python, this is an error even if the declared size is 0.
    if (raw.length === 0 && entry.compressedSize > 0) throw new EOFError();
    let out: Uint8Array;
    let finished: boolean;
    if (entry.method === 0) {
      out = raw.subarray(0, entry.size);
      finished = raw.length >= Math.min(entry.compressedSize, entry.size);
    } else {
      const decompress = entry.method === 8 ? inflateRaw : entry.method === 12 ? decompressBzip2 : decompressZipLzma;
      const result = decompress(raw, entry.size);
      out = result.data;
      finished = result.finished || out.length >= entry.size || raw.length === entry.compressedSize;
    }
    if (!finished) throw new EOFError();
    if (crc32(out) !== entry.crc) throw new BadZipFile('Bad CRC-32 for file ' + repr(entry.name));
    return out;
  }
}

const METHOD_NAMES: Record<number, string> = { 8: 'deflate', 12: 'bzip2', 14: 'lzma' };

/** Python's `repr()` of a `ZipInfo`. */
function reprInfo(entry: ZipEntry): string {
  let text = '<ZipInfo filename=' + repr(entry.name);
  if (entry.method !== 0) text += ' compress_type=' + (METHOD_NAMES[entry.method] ?? String(entry.method));
  const mode = entry.externalAttr >>> 16;
  const low = entry.externalAttr & 0xffff;
  if (mode) text += ' filemode=' + repr(fileMode(mode));
  if (low) text += ' external_attr=0x' + low.toString(16);
  if (!entry.isDir || entry.size) text += ' file_size=' + entry.size;
  if ((!entry.isDir || entry.compressedSize) && (entry.method !== 0 || entry.size !== entry.compressedSize)) {
    text += ' compress_size=' + entry.compressedSize;
  }
  return text + '>';
}

/** `stat.filemode()`. */
function fileMode(mode: number): string {
  const types: Record<number, string> = {
    0o120000: 'l', 0o140000: 's', 0o100000: '-', 0o060000: 'b', 0o040000: 'd', 0o020000: 'c', 0o010000: 'p',
  };
  let text = types[mode & 0o170000] ?? '?';
  [[0o4000, 's'], [0o2000, 's'], [0o1000, 't']].forEach(([special, letter], index) => {
    const bits = mode >> (6 - index * 3);
    const execute = (bits & 1) !== 0;
    text += (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-');
    text += mode & (special as number)
      ? (execute ? (letter as string) : (letter as string).toUpperCase())
      : execute ? 'x' : '-';
  });
  return text;
}

export interface ZipInput {
  name: string;
  data: Uint8Array;
  /** Default 'deflate' (zlib level 6, as zipfile.ZIP_DEFLATED). */
  compression?: 'store' | 'deflate';
  level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  /** [year, month, day, hour, minute, second]; default is zipfile.ZipInfo's 1980-01-01. */
  dateTime?: readonly [number, number, number, number, number, number];
  /** Unix mode bits; default 0o600 as zipfile.writestr(). */
  mode?: number;
}

/** Writes a ZIP32 archive; throws when ZIP64 would be required. */
export function writeZip(inputs: readonly ZipInput[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  let centralSize = 0;
  if (inputs.length > 0xffff) throw new LargeZipFile('Files count would require ZIP64 extensions');
  for (const f of inputs) {
    const name = enc.encode(f.name);
    const deflate = f.compression !== 'store';
    const body = deflate ? deflateSync(f.data, { level: f.level ?? 6 }) : f.data;
    const crc = crc32(f.data);
    if (Math.max(body.length, f.data.length, offset) > 0x7fffffff) {
      throw new LargeZipFile('Filesize would require ZIP64 extensions');
    }
    const [y, mo, d, h, mi, s] = f.dateTime ?? [1980, 1, 1, 0, 0, 0];
    const flags = name.length === f.name.length ? 0 : 0x800;
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(2, flags, true);
    common.setUint16(4, deflate ? 8 : 0, true);
    common.setUint16(6, (h << 11) | (mi << 5) | (s >> 1), true);
    common.setUint16(8, ((y - 1980) << 9) | (mo << 5) | d, true);
    common.setUint32(10, crc, true);
    common.setUint32(14, body.length, true);
    common.setUint32(18, f.data.length, true);
    common.setUint16(22, name.length, true);
    const local = new Uint8Array(30 + name.length);
    new DataView(local.buffer).setUint32(0, 0x04034b50, true);
    local.set(new Uint8Array(common.buffer), 4);
    local.set(name, 30);
    const dir = new Uint8Array(46 + name.length);
    const dv = new DataView(dir.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, (3 << 8) | 20, true);
    dir.set(new Uint8Array(common.buffer), 6);
    dv.setUint32(38, ((f.mode ?? 0o600) << 16) >>> 0, true);
    dv.setUint32(42, offset, true);
    dir.set(name, 46);
    parts.push(local, body);
    central.push(dir);
    offset += local.length + body.length;
    centralSize += dir.length;
  }
  if (offset + centralSize > 0x7fffffff) throw new LargeZipFile('Zipfile size would require ZIP64 extensions');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, inputs.length, true);
  end.setUint16(10, inputs.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let p = 0;
  for (const part of [...parts, ...central, new Uint8Array(end.buffer)]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
