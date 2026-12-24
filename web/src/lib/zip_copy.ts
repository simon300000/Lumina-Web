// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Copies ZIP members like Python 3.12's `zipfile`: with `copy(info)` and `open(info, "w")`, the new
 * entry keeps its name, method, time, comment, versions, attributes and central extra field, but not
 * its flags, local extra field or compressed bytes. Members are decompressed and compressed again in
 * parts. bzip2 and LZMA are not supported.
 * `zip_file.ts` is enough to read members or to write entries without such fields.
 */
import { Inflate } from "fflate";
import {
  BadZipFile, EOFError, KeyError, NotImplementedError, OSError, RuntimeError, UnicodeDecodeError, ValueError,
  ZlibError, isMemoryError,
} from "../engine/errors.ts";
import { type FileWriter, newTempPath, openFileWriter, readFile, removeFile } from "../engine/storage.ts";
import { decodeUtf8 } from "../wasm/call.ts";
import { crc32 } from "./crc32.ts";
import { createDeflate } from "./deflate.ts";
import { pyRepr } from "./py_builtins.ts";

type Bytes = Uint8Array<ArrayBuffer>;

export const CHUNK_BYTES = 1024 * 1024;
// XML can expand more than 10 times, so decompress it in smaller parts.
const INFLATE_BYTES = 64 * 1024;
const ZIP64_LIMIT = 2 ** 31 - 1;
const MAX_COMMENT = 0xffff;
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

/** `zipfile.ZipInfo`. `time` and `date` are in the DOS format. */
export interface ZipInfo {
  filename: string;
  origFilename: string;
  createVersion: number;
  createSystem: number;
  extractVersion: number;
  reserved: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  fileSize: number;
  extra: Bytes;
  comment: Bytes;
  internalAttr: number;
  externalAttr: number;
  headerOffset: number;
  endOffset: number;
}

const asView = (data: Bytes): DataView => new DataView(data.buffer, data.byteOffset, data.byteLength);

async function readRange(blob: Blob, start: number, end: number): Promise<Bytes> {
  return new Uint8Array(await blob.slice(start, Math.max(start, end)).arrayBuffer());
}

/** Yield the data in parts. */
export async function* readParts(blob: Blob): AsyncGenerator<Bytes, void, undefined> {
  for (let offset = 0; offset < blob.size; offset += CHUNK_BYTES) {
    yield await readRange(blob, offset, Math.min(blob.size, offset + CHUNK_BYTES));
  }
}

function decodeName(bytes: Uint8Array, flags: number): string {
  if (flags & 0x800) return decodeUtf8(bytes);
  return Array.from(bytes, (byte) => (byte < 128 ? String.fromCharCode(byte) : CP437_HIGH[byte - 128])).join("");
}

const untilNul = (name: string): string => name.split("\0")[0]!;

/** `repr(bytes)`. */
function reprBytes(bytes: Uint8Array): string {
  const quote = bytes.includes(0x27) && !bytes.includes(0x22) ? '"' : "'";
  const text = Array.from(bytes, (byte) => {
    const char = String.fromCharCode(byte);
    if (char === quote || char === "\\") return `\\${char}`;
    if (char === "\t") return "\\t";
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    return byte < 0x20 || byte >= 0x7f ? `\\x${byte.toString(16).padStart(2, "0")}` : char;
  });
  return `b${quote}${text.join("")}${quote}`;
}

const FILE_TYPES: Readonly<Record<number, string>> = {
  0o010: "p", 0o020: "c", 0o040: "d", 0o060: "b", 0o100: "-", 0o120: "l", 0o140: "s", 0o160: "w",
};
const METHOD_NAMES: Readonly<Record<number, string>> = { 8: "deflate" };

/** `repr(info)`, which is part of the error for encrypted members. */
function reprInfo(info: ZipInfo): string {
  let result = `<ZipInfo filename=${pyRepr(info.filename)}`;
  if (info.method !== 0) result += ` compress_type=${METHOD_NAMES[info.method] ?? info.method}`;
  const mode = info.externalAttr >>> 16;
  const low = info.externalAttr & 0xffff;
  if (mode) {
    let text = FILE_TYPES[(mode & 0o170000) >> 9] ?? "?";
    for (const [shift, special, char] of [[6, 0o4000, "s"], [3, 0o2000, "s"], [0, 0o1000, "t"]] as const) {
      const bits = mode >> shift;
      const executable = (bits & 1) !== 0;
      text += (bits & 4 ? "r" : "-") + (bits & 2 ? "w" : "-");
      text += mode & special ? (executable ? char : char.toUpperCase()) : executable ? "x" : "-";
    }
    result += ` filemode='${text}'`;
  }
  if (low) result += ` external_attr=0x${low.toString(16)}`;
  const isDir = info.filename.endsWith("/");
  if (!isDir || info.fileSize) result += ` file_size=${info.fileSize}`;
  if ((!isDir || info.compressedSize) && (info.method !== 0 || info.fileSize !== info.compressedSize)) {
    result += ` compress_size=${info.compressedSize}`;
  }
  return `${result}>`;
}

/** `ZipInfo._decodeExtra`. */
function decodeExtra(info: ZipInfo, nameCrc: number): void {
  let { extra } = info;
  while (extra.length >= 4) {
    const view = asView(extra);
    const id = view.getUint16(0, true);
    const size = view.getUint16(2, true);
    if (size + 4 > extra.length) {
      throw new BadZipFile(`Corrupt extra field ${id.toString(16).padStart(4, "0")} (size=${size})`);
    }
    const data = extra.slice(4, size + 4);
    if (id === 1) {
      let offset = 0;
      const read = (field: string): number => {
        if (offset + 8 > data.length) throw new BadZipFile(`Corrupt zip64 extra field. ${field} not found.`);
        offset += 8;
        return Number(asView(data).getBigUint64(offset - 8, true));
      };
      // 2 ** 64 is how a Number holds 0xFFFF_FFFF_FFFF_FFFF.
      if (info.fileSize === 2 ** 64 || info.fileSize === 0xffffffff) info.fileSize = read("File size");
      if (info.compressedSize === 0xffffffff) info.compressedSize = read("Compress size");
      if (info.headerOffset === 0xffffffff) info.headerOffset = read("Header offset");
    } else if (id === 0x7075) {
      if (data.length < 5) throw new BadZipFile("Corrupt unicode path extra field (0x7075)");
      if (data[0] === 1 && asView(data).getUint32(1, true) === nameCrc) {
        try {
          const name = decodeUtf8(data.subarray(5));
          if (name) info.filename = untilNul(name);
        } catch (error) {
          if (!(error instanceof UnicodeDecodeError)) throw error;
          throw new BadZipFile("Corrupt unicode path extra field (0x7075): invalid utf-8 bytes");
        }
      }
    }
    extra = extra.slice(size + 4);
  }
}

interface EndRecord {
  size: number;
  offset: number;
  location: number;
  comment: Bytes;
}

/** `zipfile._EndRecData`. */
async function readEndRecord(blob: Blob): Promise<EndRecord> {
  const notZip = (): BadZipFile => new BadZipFile("File is not a zip file");
  const isEnd = (view: DataView, at: number): boolean => view.getUint32(at, true) === 0x06054b50;
  let start = Math.max(blob.size - 22, 0);
  let data = await readRange(blob, start, blob.size);
  let found = 0;
  if (data.length < 22) throw notZip();
  if (!isEnd(asView(data), 0) || asView(data).getUint16(20, true) !== 0) {
    start = Math.max(blob.size - MAX_COMMENT - 22, 0);
    data = await readRange(blob, start, blob.size);
    found = data.length - 4;
    while (found >= 0 && !isEnd(asView(data), found)) found -= 1;
    if (found < 0 || found + 22 > data.length) throw notZip();
  }
  const view = asView(data);
  const record: EndRecord = {
    size: view.getUint32(found + 12, true),
    offset: view.getUint32(found + 16, true),
    location: start + found,
    comment: data.slice(found + 22, found + 22 + view.getUint16(found + 20, true)),
  };

  let offset = record.location - 20;
  if (offset < 0) return record;
  const locator = asView(await readRange(blob, offset, offset + 20));
  if (locator.getUint32(0, true) !== 0x07064b50) return record;
  if (locator.getUint32(4, true) !== 0 || locator.getUint32(16, true) > 1) {
    throw new BadZipFile("zipfiles that span multiple disks are not supported");
  }
  offset -= 56;
  const position = locator.getBigUint64(8, true);
  if (offset < 0 || position > BigInt(offset)) {
    throw new BadZipFile("Corrupt zip64 end of central directory locator");
  }
  let gap = offset - Number(position);
  let end = asView(await readRange(blob, Number(position), Number(position) + 56));
  if (end.getUint32(0, true) !== 0x06064b50 && gap !== 0) {
    // There can be data before the ZIP.
    gap = 0;
    end = asView(await readRange(blob, offset, offset + 56));
  }
  if (end.getUint32(0, true) !== 0x06064b50) {
    throw new BadZipFile("Zip64 end of central directory record not found");
  }
  const size = end.getBigUint64(40, true);
  const directory = end.getBigUint64(48, true);
  if (directory + size !== position || end.getBigUint64(4, true) !== BigInt(44 + gap)) {
    throw new BadZipFile("Corrupt zip64 end of central directory record");
  }
  return { size: Number(size), offset: Number(directory), location: offset - gap, comment: record.comment };
}

export class ZipSource {
  private readonly byName = new Map<string, ZipInfo>();

  private constructor(private readonly blob: Blob, readonly infos: readonly ZipInfo[], readonly comment: Bytes) {
    // The last entry with a name wins.
    for (const info of infos) this.byName.set(info.filename, info);
  }

  /** `zipfile.ZipFile(blob)`. */
  static async open(blob: Blob): Promise<ZipSource> {
    const { size, offset, location, comment } = await readEndRecord(blob);
    const start = location - size;
    if (start < 0) throw new BadZipFile("Bad offset for central directory");
    const shift = start - offset;
    const directory = await readRange(blob, start, location);
    const infos: ZipInfo[] = [];
    for (let position = 0; position < size;) {
      if (position + 46 > directory.length) throw new BadZipFile("Truncated central directory");
      const view = new DataView(directory.buffer, position, 46);
      if (view.getUint32(0, true) !== 0x02014b50) {
        throw new BadZipFile("Bad magic number for central directory");
      }
      const flags = view.getUint16(8, true);
      const nameEnd = position + 46 + view.getUint16(28, true);
      const extraEnd = nameEnd + view.getUint16(30, true);
      const end = extraEnd + view.getUint16(32, true);
      const nameBytes = directory.subarray(position + 46, nameEnd);
      const origFilename = decodeName(nameBytes, flags);
      const extractVersion = view.getUint8(6);
      if (extractVersion > 63) throw new NotImplementedError(`zip file version ${(extractVersion / 10).toFixed(1)}`);
      const info: ZipInfo = {
        filename: untilNul(origFilename),
        origFilename,
        createVersion: view.getUint8(4),
        createSystem: view.getUint8(5),
        extractVersion,
        reserved: view.getUint8(7),
        flags,
        method: view.getUint16(10, true),
        time: view.getUint16(12, true),
        date: view.getUint16(14, true),
        crc: view.getUint32(16, true),
        compressedSize: view.getUint32(20, true),
        fileSize: view.getUint32(24, true),
        extra: directory.slice(nameEnd, extraEnd),
        comment: directory.slice(extraEnd, end),
        internalAttr: view.getUint16(36, true),
        externalAttr: view.getUint32(38, true),
        headerOffset: view.getUint32(42, true),
        endOffset: 0,
      };
      decodeExtra(info, crc32(nameBytes));
      info.headerOffset += shift;
      infos.push(info);
      position = end;
    }
    let end = start;
    for (const info of [...infos].sort((left, right) => left.headerOffset - right.headerOffset).reverse()) {
      info.endOffset = end;
      end = info.headerOffset;
    }
    return new ZipSource(blob, infos, comment);
  }

  get names(): string[] {
    return this.infos.map((info) => info.filename);
  }

  /** `ZipFile.open(member)`: check the headers, and return where the data starts. */
  private async locate(info: ZipInfo, label: string): Promise<number> {
    if (info.headerOffset < 0) throw new ValueError(`negative seek value ${info.headerOffset}`);
    const nameStart = info.headerOffset + 30;
    const header = await readRange(this.blob, info.headerOffset, nameStart);
    if (header.length !== 30) throw new BadZipFile("Truncated file header");
    const view = asView(header);
    if (view.getUint32(0, true) !== 0x04034b50) throw new BadZipFile("Bad magic number for file header");
    const name = await readRange(this.blob, nameStart, nameStart + view.getUint16(26, true));
    const start = nameStart + name.length + view.getUint16(28, true);
    if (info.flags & 0x20) throw new NotImplementedError("compressed patched data (flag bit 5)");
    if (info.flags & 0x40) throw new NotImplementedError("strong encryption (flag bit 6)");
    if (decodeName(name, view.getUint16(6, true)) !== info.origFilename) {
      throw new BadZipFile(
        `File name in directory ${pyRepr(info.origFilename)} and header ${reprBytes(name)} differ.`,
      );
    }
    // Python only warns if two entries share a local header.
    if (start + info.compressedSize > info.endOffset && info.endOffset !== info.headerOffset) {
      throw new BadZipFile(`Overlapped entries: ${pyRepr(info.origFilename)} (possible zip bomb)`);
    }
    if (info.flags & 1) throw new RuntimeError(`File ${label} is encrypted, password required for extraction`);
    if (info.method !== 0 && info.method !== 8) {
      throw new NotImplementedError("That compression method is not supported");
    }
    return start;
  }

  /**
   * The content in parts, like `ZipExtFile`: at most the declared size, and only the CRC is checked
   * at the end. Find a member by name, or pass one of `infos`.
   */
  async *stream(member: ZipInfo | string): AsyncGenerator<Bytes, void, undefined> {
    const info = typeof member === "string" ? this.byName.get(member) : member;
    if (!info) throw new KeyError(`There is no item named ${pyRepr(member)} in the archive`);
    const start = await this.locate(info, typeof member === "string" ? pyRepr(member) : reprInfo(info));
    const end = start + info.compressedSize;
    let left = info.fileSize;
    let crc = 0;
    const checkCrc = (): void => {
      if (crc !== info.crc) throw new BadZipFile(`Bad CRC-32 for file ${pyRepr(info.filename)}`);
    };
    let pending: Bytes[] = [];
    const inflate = new Inflate((chunk) => pending.push(chunk as Bytes));
    const step = info.method === 0 ? CHUNK_BYTES : INFLATE_BYTES;
    let position = start;
    do {
      const stop = Math.min(end, position + CHUNK_BYTES);
      const raw = await readRange(this.blob, position, stop);
      if (raw.length === 0 && stop > position) throw new EOFError("");
      position += raw.length;
      for (let part = 0; part < raw.length; part += step) {
        pending = [];
        if (info.method === 0) pending.push(raw);
        else {
          try {
            // Never mark the end: like zlib, use what an unfinished stream contains.
            inflate.push(raw.subarray(part, part + step));
          } catch (error) {
            if (isMemoryError(error)) throw error;
            throw new ZlibError(`Error -3 while decompressing data: ${(error as Error).message}`);
          }
        }
        for (const chunk of pending) {
          const data = chunk.length > left ? chunk.subarray(0, left) : chunk;
          left -= data.length;
          crc = crc32(data, crc);
          if (left <= 0) checkCrc();
          yield data;
          if (left <= 0) return;
        }
      }
    } while (position < end);
    checkCrc();
  }

  async read(name: string): Promise<Bytes> {
    const parts: Bytes[] = [];
    for await (const part of this.stream(name)) parts.push(part);
    return concat(...parts);
  }
}

/** Holds data in memory while it is small, and in a temporary file after that. */
export class Spool {
  size = 0;
  private chunks: Bytes[] = [];
  private buffered = 0;
  private file: FileWriter | null = null;
  private closed = false;

  add(chunk: Bytes): void {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    this.size += chunk.length;
  }

  async write(chunk: Bytes): Promise<void> {
    this.add(chunk);
    await this.flush();
  }

  /** Call this after some `add` calls. */
  async flush(): Promise<void> {
    if (this.buffered <= CHUNK_BYTES) return;
    this.file ??= await openFileWriter(newTempPath(".tmp"));
    for (const chunk of this.chunks) this.file.write(chunk);
    this.chunks = [];
    this.buffered = 0;
  }

  /** Finish writing and return the data. */
  async blob(): Promise<Blob> {
    if (!this.file) return new Blob(this.chunks);
    for (const chunk of this.chunks) this.file.write(chunk);
    this.chunks = [];
    this.closed = true;
    await this.file.close();
    const file = await readFile(this.file.path);
    if (file === null) throw new OSError("Could not read a temporary file");
    return file;
  }

  async dispose(): Promise<void> {
    if (!this.file) return;
    if (this.closed) await removeFile(this.file.path);
    else await this.file.abort();
  }
}

/** A new entry of `ZipFile.writestr(name, …)` with the current local time. */
export function newZipInfo(filename: string, fileSize: number): ZipInfo {
  const now = new Date();
  return {
    filename, origFilename: filename, fileSize, method: 8,
    createVersion: 20, createSystem: 3, extractVersion: 20, reserved: 0, flags: 0,
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
    date: ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
    crc: 0, compressedSize: 0, headerOffset: 0, endOffset: 0, internalAttr: 0, externalAttr: 0,
    extra: new Uint8Array(0), comment: new Uint8Array(0),
  };
}

/** Little-endian integers as [size, value] pairs. */
function pack(...fields: (readonly [size: 1 | 2 | 4 | 8, value: number])[]): Bytes {
  const result = new Uint8Array(fields.reduce((total, [size]) => total + size, 0));
  const view = asView(result);
  let offset = 0;
  for (const [size, value] of fields) {
    if (size === 1) view.setUint8(offset, value);
    else if (size === 2) view.setUint16(offset, value, true);
    else if (size === 4) view.setUint32(offset, value, true);
    else view.setBigUint64(offset, BigInt(value), true);
    offset += size;
  }
  return result;
}

function concat(...parts: Uint8Array[]): Bytes {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function encodeName(info: ZipInfo): [name: Bytes, flags: number] {
  const name = new TextEncoder().encode(info.filename);
  return [name, name.length === info.filename.length ? info.flags : info.flags | 0x800];
}

/** `zipfile._strip_extra(extra, (1,))`. */
function withoutZip64(extra: Bytes): Bytes {
  const parts: Bytes[] = [];
  let start = 0;
  for (let index = 0; index + 4 <= extra.length;) {
    const next = index + 4 + asView(extra).getUint16(index + 2, true);
    if (asView(extra).getUint16(index, true) === 1) {
      parts.push(extra.subarray(start, index));
      start = next;
    }
    index = next;
  }
  return concat(...parts, extra.subarray(start));
}

/**
 * `zipfile.ZipFile(output, "w")` on a file that can seek: the local headers contain the sizes.
 * The output here cannot seek, so each member is compressed before its header is written.
 */
export class ZipTarget {
  private offset = 0;
  private readonly infos: ZipInfo[] = [];

  /** `level` is `compresslevel`: 1 is fast, 6 is zlib's default. */
  constructor(
    private readonly sink: (chunk: Bytes) => void | Promise<void>, private readonly level: 1 | 6 = 6,
  ) {}

  private async put(chunk: Bytes): Promise<void> {
    await this.sink(chunk);
    this.offset += chunk.length;
  }

  /** `open(copy(info), "w")`. `info.fileSize` is the expected size, which decides whether ZIP64 is used. */
  async add(source: ZipInfo, parts: AsyncIterable<Bytes>): Promise<void> {
    const zip64 = source.fileSize * 1.05 > ZIP64_LIMIT;
    const info: ZipInfo = {
      ...source,
      crc: 0,
      fileSize: 0,
      flags: 0,
      externalAttr: source.externalAttr || 0o600 * 0x10000,
      createVersion: Math.max(zip64 ? 45 : 0, source.createVersion),
      extractVersion: Math.max(zip64 ? 45 : 0, source.extractVersion),
      headerOffset: this.offset,
    };
    const spool = new Spool();
    try {
      const deflate = createDeflate(this.level, (chunk) => spool.add(chunk as Bytes));
      for await (const part of parts) {
        info.crc = crc32(part, info.crc);
        info.fileSize += part.length;
        if (info.method === 8) deflate.push(part);
        else spool.add(part);
        await spool.flush();
      }
      if (info.method === 8) deflate.push(new Uint8Array(0), true);
      info.compressedSize = spool.size;
      if (!zip64) {
        if (info.fileSize > ZIP64_LIMIT) throw new RuntimeError("File size too large, try using force_zip64");
        if (info.compressedSize > ZIP64_LIMIT) {
          throw new RuntimeError("Compressed size too large, try using force_zip64");
        }
      }
      const [name, flags] = encodeName(info);
      const extra = zip64
        ? concat(info.extra, pack([2, 1], [2, 16], [8, info.fileSize], [8, info.compressedSize]))
        : info.extra;
      await this.put(concat(pack(
        [4, 0x04034b50], [1, info.extractVersion], [1, info.reserved], [2, flags], [2, info.method],
        [2, info.time], [2, info.date], [4, info.crc],
        [4, zip64 ? 0xffffffff : info.compressedSize], [4, zip64 ? 0xffffffff : info.fileSize],
        [2, name.length], [2, extra.length],
      ), name, extra));
      for await (const part of readParts(await spool.blob())) await this.put(part);
    } finally {
      await spool.dispose();
    }
    this.infos.push(info);
  }

  /** Write the central directory and the end records, like `close()`. */
  async finish(comment: Bytes): Promise<void> {
    const start = this.offset;
    for (const info of this.infos) {
      const large: number[] = [];
      let { fileSize, compressedSize, headerOffset, extra } = info;
      if (fileSize > ZIP64_LIMIT || compressedSize > ZIP64_LIMIT) {
        large.push(fileSize, compressedSize);
        fileSize = compressedSize = 0xffffffff;
      }
      if (headerOffset > ZIP64_LIMIT) {
        large.push(headerOffset);
        headerOffset = 0xffffffff;
      }
      if (large.length > 0) {
        extra = concat(
          pack([2, 1], [2, 8 * large.length], ...large.map((value) => [8, value] as const)), withoutZip64(extra),
        );
      }
      const version = large.length > 0 ? 45 : 0;
      const [name, flags] = encodeName(info);
      await this.put(concat(pack(
        [4, 0x02014b50], [1, Math.max(version, info.createVersion)], [1, info.createSystem],
        [1, Math.max(version, info.extractVersion)], [1, info.reserved], [2, flags], [2, info.method],
        [2, info.time], [2, info.date], [4, info.crc], [4, compressedSize], [4, fileSize],
        [2, name.length], [2, extra.length], [2, info.comment.length], [2, 0], [2, info.internalAttr],
        [4, info.externalAttr], [4, headerOffset],
      ), name, extra, info.comment));
    }
    const end = this.offset;
    const size = end - start;
    const count = this.infos.length;
    if (count > 0xffff || start > ZIP64_LIMIT || size > ZIP64_LIMIT) {
      await this.put(pack(
        [4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, size], [8, start],
        [4, 0x07064b50], [4, 0], [8, end], [4, 1],
      ));
    }
    const shortCount = Math.min(count, 0xffff);
    await this.put(concat(pack(
      [4, 0x06054b50], [2, 0], [2, 0], [2, shortCount], [2, shortCount],
      [4, Math.min(size, 0xffffffff)], [4, Math.min(start, 0xffffffff)], [2, comment.length],
    ), comment));
  }
}
