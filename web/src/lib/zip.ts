// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// In-memory ZIP reader/writer covering what the original uses Python's zipfile for
// (stored/deflated entries, ZIP64 fields on reading). Errors mirror zipfile.

import { deflateSync, inflateSync } from 'fflate';
import { crc32 } from './crc32.ts';
import { PyError } from './types.ts';

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  headerOffset: number;
  externalAttr: number;
  isDir: boolean;
}

const badZip = (message: string) => new PyError('BadZipFile', message);
const utf8 = new TextDecoder();

// Code points of bytes 0x80..0xFF in cp437, which zipfile uses without the UTF-8 flag.
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function decodeName(raw: Uint8Array, flags: number): string {
  if (flags & 0x800) return utf8.decode(raw);
  let out = '';
  for (const b of raw) out += b < 128 ? String.fromCharCode(b) : CP437[b - 128];
  return out;
}

export class ZipReader {
  readonly entries: ZipEntry[] = [];
  readonly #view: DataView;
  #shift = 0;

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

  #u64(offset: number): number {
    const v = this.#view.getBigUint64(offset, true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw badZip('File is not a zip file');
    return Number(v);
  }

  #readDirectory(): void {
    const v = this.#view;
    const n = v.byteLength;
    let eocd = n - 22;
    const isEocd = (p: number) => p >= 0 && v.getUint32(p, true) === 0x06054b50;
    if (!(isEocd(eocd) && v.getUint16(eocd + 20, true) === 0)) {
      const min = Math.max(0, n - (1 << 16) - 22);
      for (eocd = n - 22; eocd >= min && !isEocd(eocd); eocd--);
      if (eocd < min) throw badZip('File is not a zip file');
    }
    let size = v.getUint32(eocd + 12, true);
    let offset = v.getUint32(eocd + 16, true);
    let end = eocd;
    const loc = eocd - 20;
    if (loc >= 0 && v.getUint32(loc, true) === 0x07064b50) {
      const z64 = loc - 56;
      if (z64 >= 0 && v.getUint32(z64, true) === 0x06064b50) {
        size = this.#u64(z64 + 40);
        offset = this.#u64(z64 + 48);
        end = z64;
      }
    }
    const start = end - size;
    this.#shift = start - offset;
    if (start < 0 || this.#shift < 0) throw badZip('Bad offset for central directory');
    let p = start;
    while (p < start + size) {
      if (p + 46 > end) throw badZip('Truncated central directory');
      if (v.getUint32(p, true) !== 0x02014b50) throw badZip('Bad magic number for central directory');
      const nameLen = v.getUint16(p + 28, true);
      const extraLen = v.getUint16(p + 30, true);
      const commentLen = v.getUint16(p + 32, true);
      const flags = v.getUint16(p + 8, true);
      const entry: ZipEntry = {
        name: decodeName(this.bytes.subarray(p + 46, p + 46 + nameLen), flags),
        method: v.getUint16(p + 10, true),
        flags,
        crc: v.getUint32(p + 16, true),
        compressedSize: v.getUint32(p + 20, true),
        size: v.getUint32(p + 24, true),
        headerOffset: v.getUint32(p + 42, true),
        externalAttr: v.getUint32(p + 38, true),
        isDir: false,
      };
      const nul = entry.name.indexOf('\0');
      if (nul >= 0) entry.name = entry.name.slice(0, nul);
      entry.isDir = entry.name.endsWith('/');
      let q = p + 46 + nameLen;
      const qEnd = q + extraLen;
      while (q + 4 <= qEnd) {
        const id = v.getUint16(q, true);
        const len = v.getUint16(q + 2, true);
        if (q + 4 + len > qEnd) throw badZip('Corrupt extra field ' + id.toString(16).padStart(4, '0') + ' (size=' + len + ')');
        if (id === 1) {
          let r = q + 4;
          const take = (what: string): number => {
            if (r + 8 > q + 4 + len) throw badZip('Corrupt zip64 extra field. ' + what + ' not found.');
            r += 8;
            return this.#u64(r - 8);
          };
          if (entry.size === 0xffffffff) entry.size = take('File size');
          if (entry.compressedSize === 0xffffffff) entry.compressedSize = take('Compress size');
          if (entry.headerOffset === 0xffffffff) entry.headerOffset = take('Header offset');
        }
        q += 4 + len;
      }
      entry.headerOffset += this.#shift;
      this.entries.push(entry);
      p = qEnd + commentLen;
    }
  }

  /** Decompresses an entry and checks its size and CRC. */
  read(entryOrName: ZipEntry | string): Uint8Array {
    const entry = typeof entryOrName === 'string' ? this.get(entryOrName) : entryOrName;
    if (!entry) throw new PyError('KeyError', "There is no item named '" + String(entryOrName) + "' in the archive");
    const v = this.#view;
    const p = entry.headerOffset;
    if (p < 0 || p + 30 > v.byteLength) throw badZip('Truncated file header');
    if (v.getUint32(p, true) !== 0x04034b50) throw badZip('Bad magic number for file header');
    if (entry.flags & 0x1) {
      throw new PyError('RuntimeError', "File '" + entry.name + "' is encrypted, password required for extraction");
    }
    const nameLen = v.getUint16(p + 26, true);
    const localName = decodeName(this.bytes.subarray(p + 30, p + 30 + nameLen), v.getUint16(p + 6, true));
    if (localName.split('\0')[0] !== entry.name) {
      throw badZip("File name in directory '" + entry.name + "' and header '" + localName + "' differ.");
    }
    const start = p + 30 + nameLen + v.getUint16(p + 28, true);
    if (start + entry.compressedSize > v.byteLength) throw new PyError('EOFError', '');
    const raw = this.bytes.subarray(start, start + entry.compressedSize);
    let out: Uint8Array;
    if (entry.method === 0) {
      out = raw;
    } else if (entry.method === 8) {
      try {
        // One spare byte makes oversized streams fail instead of being silently cut.
        out = inflateSync(raw, { out: new Uint8Array(entry.size + 1) });
      } catch (e) {
        throw new PyError('error', 'Error -3 while decompressing data: ' + (e as Error).message);
      }
    } else {
      throw new PyError('NotImplementedError', 'That compression method is not supported');
    }
    if (out.length !== entry.size || crc32(out) !== entry.crc) {
      throw badZip("Bad CRC-32 for file '" + entry.name + "'");
    }
    return out;
  }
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
  if (inputs.length > 0xffff) throw new PyError('LargeZipFile', 'Files count would require ZIP64 extensions');
  for (const f of inputs) {
    const name = enc.encode(f.name);
    const deflate = f.compression !== 'store';
    const body = deflate ? deflateSync(f.data, { level: f.level ?? 6 }) : f.data;
    const crc = crc32(f.data);
    if (Math.max(body.length, f.data.length, offset) > 0x7fffffff) {
      throw new PyError('LargeZipFile', 'Filesize would require ZIP64 extensions');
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
  if (offset + centralSize > 0x7fffffff) throw new PyError('LargeZipFile', 'Zipfile size would require ZIP64 extensions');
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
