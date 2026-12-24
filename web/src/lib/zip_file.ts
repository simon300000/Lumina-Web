// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * ZIP files that are too large to keep in memory, such as 3MF exports. `openZipFile` reads
 * a Blob (for example an OPFS file) on demand, with the checks of Python's `zipfile`.
 * `ZipFileWriter` writes entries in order through a synchronous sink.
 * Use `zip.ts` for small archives that are already in memory.
 */
import { Inflate } from "fflate";
import {
  BadZipFile, EOFError, KeyError, NotImplementedError, OSError, RuntimeError, ZlibError,
} from "../engine/errors.ts";
import { crc32 } from "./crc32.ts";
import { createDeflate } from "./deflate.ts";

const CHUNK_BYTES = 1024 * 1024;
// XML can expand more than 10 times, so decompress it in smaller parts.
const INFLATE_BYTES = 64 * 1024;
const MAX_32 = 0xffffffff;

export interface ZipFileEntry {
  readonly name: string;
  readonly method: number;
  readonly flags: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly headerOffset: number;
}

/** A package whose members can be read by name. */
export interface PackageReader {
  has(name: string): boolean;
  read(name: string): Promise<Uint8Array<ArrayBuffer>>;
}

async function readRange(blob: Blob, start: number, end: number): Promise<DataView<ArrayBuffer>> {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

function decodeName(view: DataView<ArrayBuffer>, offset: number, length: number, flags: number): string {
  const bytes = new Uint8Array(view.buffer, offset, length);
  // Names without the UTF-8 flag are cp437; only their ASCII part matters here.
  const name = flags & 0x800 ? new TextDecoder().decode(bytes) : String.fromCharCode(...bytes);
  return name.split("\0")[0]!;
}

export class ZipFile implements PackageReader {
  private readonly byName = new Map<string, ZipFileEntry>();

  constructor(private readonly blob: Blob, readonly entries: readonly ZipFileEntry[]) {
    // As in zipfile, the last entry with a name wins.
    for (const entry of entries) this.byName.set(entry.name, entry);
  }

  get names(): string[] {
    return this.entries.map((entry) => entry.name);
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  /**
   * Decompress an entry in chunks. The size and CRC are checked at the end. With `allData`, data after the
   * declared size is returned too and only the CRC is checked (`core/zip_budget.ts` checks the size).
   */
  async *stream(
    nameOrEntry: string | ZipFileEntry, { allData = false } = {},
  ): AsyncGenerator<Uint8Array<ArrayBuffer>, void, undefined> {
    const entry = typeof nameOrEntry === "string" ? this.byName.get(nameOrEntry) : nameOrEntry;
    if (!entry) {
      throw new KeyError(`There is no item named '${nameOrEntry as string}' in the archive`);
    }
    const header = await readRange(this.blob, entry.headerOffset, entry.headerOffset + 30);
    if (header.byteLength !== 30) throw new BadZipFile("Truncated file header");
    if (header.getUint32(0, true) !== 0x04034b50) throw new BadZipFile("Bad magic number for file header");
    if (entry.flags & 1) {
      throw new RuntimeError(`File '${entry.name}' is encrypted, password required for extraction`);
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new NotImplementedError("That compression method is not supported");
    }
    const nameStart = entry.headerOffset + 30;
    const nameLength = header.getUint16(26, true);
    const nameBytes = await readRange(this.blob, nameStart, nameStart + nameLength);
    const localName = decodeName(nameBytes, 0, nameBytes.byteLength, header.getUint16(6, true));
    if (localName !== entry.name) {
      throw new BadZipFile(`File name in directory '${entry.name}' and header '${localName}' differ.`);
    }
    const start = nameStart + nameLength + header.getUint16(28, true);
    const end = start + entry.compressedSize;
    if (end > this.blob.size) throw new EOFError("");

    let crc = 0;
    let size = 0;
    let pending: Uint8Array<ArrayBuffer>[] = [];
    let finished = entry.method === 0;
    const inflate = new Inflate((chunk, final) => {
      pending.push(chunk as Uint8Array<ArrayBuffer>);
      finished ||= final;
    });
    for (let offset = start; offset < end; offset += CHUNK_BYTES) {
      const stop = Math.min(end, offset + CHUNK_BYTES);
      const raw = new Uint8Array((await readRange(this.blob, offset, stop)).buffer);
      const step = entry.method === 0 ? raw.length : INFLATE_BYTES;
      for (let part = 0; part < raw.length; part += step) {
        pending = [];
        if (entry.method === 0) pending.push(raw);
        else {
          try {
            inflate.push(raw.subarray(part, part + step), stop === end && part + step >= raw.length);
          } catch (error) {
            throw new ZlibError(`Error -3 while decompressing data: ${(error as Error).message}`);
          }
        }
        for (const chunk of pending) {
          size += chunk.length;
          if (size > entry.size && !allData) throw new BadZipFile(`Bad CRC-32 for file '${entry.name}'`);
          crc = crc32(chunk, crc);
          yield chunk;
        }
      }
    }
    if (!finished && entry.size > 0) throw new EOFError("");
    if ((size !== entry.size && !allData) || crc !== entry.crc) throw new BadZipFile(`Bad CRC-32 for file '${entry.name}'`);
  }

  async read(name: string): Promise<Uint8Array<ArrayBuffer>> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for await (const chunk of this.stream(name)) {
      chunks.push(chunk.slice());
      size += chunk.length;
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }
}

export interface ZipEnd {
  /** The number of entries that the file declares. */
  entryCount: number;
  directorySize: number;
  directoryOffset: number;
  /** Where the central directory ends: the position of the ZIP64 or the classic end record. */
  directoryEnd: number;
}

/** `zipfile._EndRecData`: the end record, with the ZIP64 values if there are any. Null if there is no record. */
export async function readZipEnd(blob: Blob): Promise<ZipEnd | null> {
  const tailStart = Math.max(0, blob.size - (0xffff + 22));
  const tail = await readRange(blob, tailStart, blob.size);
  const isEnd = (offset: number): boolean => tail.getUint32(offset, true) === 0x06054b50;
  let eocd = tail.byteLength - 22;
  if (eocd < 0) return null;
  if (!isEnd(eocd) || tail.getUint16(eocd + 20, true) !== 0) {
    eocd = tail.byteLength - 4;
    while (eocd >= 0 && !isEnd(eocd)) eocd -= 1;
    // As in Python, an incomplete last record is not skipped.
    if (eocd < 0 || eocd + 22 > tail.byteLength) return null;
  }
  const classic: ZipEnd = {
    entryCount: tail.getUint16(eocd + 10, true),
    directorySize: tail.getUint32(eocd + 12, true),
    directoryOffset: tail.getUint32(eocd + 16, true),
    directoryEnd: tailStart + eocd,
  };

  const locatorStart = classic.directoryEnd - 20;
  if (locatorStart < 0) return classic;
  const locator = await readRange(blob, locatorStart, locatorStart + 20);
  if (locator.getUint32(0, true) !== 0x07064b50) return classic;
  if (locator.getUint32(4, true) !== 0 || locator.getUint32(16, true) > 1) {
    throw new BadZipFile("zipfiles that span multiple disks are not supported");
  }
  const declared = Number(locator.getBigUint64(8, true));
  const last = locatorStart - 56;
  if (declared > last) throw new BadZipFile("Corrupt zip64 end of central directory locator");
  const isRecord = (view: DataView): boolean => view.getUint32(0, true) === 0x06064b50;
  let position = declared;
  let record = await readRange(blob, position, position + 56);
  if (!isRecord(record)) {
    // Data before the archive moves the record. Then it cannot have extensible data.
    position = last;
    record = await readRange(blob, position, position + 56);
    if (!isRecord(record)) throw new BadZipFile("Zip64 end of central directory record not found");
  }
  const directorySize = Number(record.getBigUint64(40, true));
  const directoryOffset = Number(record.getBigUint64(48, true));
  if (directoryOffset + directorySize !== declared ||
      Number(record.getBigUint64(4, true)) + 12 !== 56 + (last - position)) {
    throw new BadZipFile("Corrupt zip64 end of central directory record");
  }
  return {
    entryCount: Number(record.getBigUint64(32, true)), directorySize, directoryOffset, directoryEnd: position,
  };
}

/** `zipfile.ZipFile(blob)`. */
export async function openZipFile(blob: Blob): Promise<ZipFile> {
  const end = await readZipEnd(blob);
  if (end === null) throw new BadZipFile("File is not a zip file");
  const { directorySize, directoryOffset, directoryEnd } = end;
  const directoryStart = directoryEnd - directorySize;
  const shift = directoryStart - directoryOffset;
  if (directoryStart < 0 || shift < 0) throw new BadZipFile("Bad offset for central directory");

  const view = await readRange(blob, directoryStart, directoryEnd);
  const entries: ZipFileEntry[] = [];
  let position = 0;
  while (position < view.byteLength) {
    if (position + 46 > view.byteLength) throw new BadZipFile("Truncated central directory");
    if (view.getUint32(position, true) !== 0x02014b50) {
      throw new BadZipFile("Bad magic number for central directory");
    }
    const flags = view.getUint16(position + 8, true);
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const next = position + 46 + nameLength + extraLength + commentLength;
    if (next > view.byteLength) throw new BadZipFile("Truncated central directory");
    const entry = {
      name: decodeName(view, position + 46, nameLength, flags),
      method: view.getUint16(position + 10, true),
      flags,
      crc: view.getUint32(position + 16, true),
      compressedSize: view.getUint32(position + 20, true),
      size: view.getUint32(position + 24, true),
      headerOffset: view.getUint32(position + 42, true),
    };
    let extra = position + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = view.getUint16(extra, true);
      const length = view.getUint16(extra + 2, true);
      const fieldEnd = extra + 4 + length;
      if (fieldEnd > extraEnd) {
        throw new BadZipFile(`Corrupt extra field ${id.toString(16).padStart(4, "0")} (size=${length})`);
      }
      if (id === 1) {
        let field = extra + 4;
        for (const [key, label] of [
          ["size", "File size"], ["compressedSize", "Compress size"], ["headerOffset", "Header offset"],
        ] as const) {
          if (entry[key] !== MAX_32) continue;
          if (field + 8 > fieldEnd) throw new BadZipFile(`Corrupt zip64 extra field. ${label} not found.`);
          entry[key] = Number(view.getBigUint64(field, true));
          field += 8;
        }
      }
      extra = fieldEnd;
    }
    entry.headerOffset += shift;
    entries.push(entry);
    position = next;
  }
  return new ZipFile(blob, entries);
}

/**
 * Write a ZIP in order, like `zipfile.ZipFile(..., "w")` on an output that cannot seek: sizes
 * follow the data. Entries and the archive must stay below 4 GiB.
 */
export class ZipFileWriter {
  private offset = 0;
  private readonly directory: Uint8Array[] = [];
  private directorySize = 0;
  private readonly sink: (chunk: Uint8Array<ArrayBuffer>) => void;

  constructor(sink: (chunk: Uint8Array<ArrayBuffer>) => void) {
    this.sink = sink;
  }

  private put(chunk: Uint8Array<ArrayBuffer>): void {
    if (this.offset + chunk.length >= MAX_32) {
      throw new OSError("ZIP files and entries of 4 GiB or more are not supported");
    }
    this.sink(chunk);
    this.offset += chunk.length;
  }

  /**
   * Add an entry. `data` is a Blob or the entry's bytes in parts; parts are read in chunks without joining them
   * (for large typed-array views) and must not change until add() returns.
   */
  async add(name: string, data: Blob | readonly Uint8Array[], method: "store" | "deflate" = "deflate"): Promise<void> {
    const size = data instanceof Blob ? data.size : data.reduce((total, part) => total + part.length, 0);
    if (size >= MAX_32) throw new OSError("ZIP files and entries of 4 GiB or more are not supported");
    const nameBytes = new TextEncoder().encode(name);
    const methodId = method === "deflate" ? 8 : 0;
    const headerOffset = this.offset;
    // 1980-01-01 00:00, a data descriptor (bit 3) and a UTF-8 name (bit 11).
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(2, 0x0808, true);
    common.setUint16(4, methodId, true);
    common.setUint16(8, 0x21, true);
    common.setUint16(22, nameBytes.length, true);
    this.put(new Uint8Array([0x50, 0x4b, 3, 4, ...new Uint8Array(common.buffer), ...nameBytes]));

    const start = this.offset;
    let crc = 0;
    const deflate = createDeflate(6, (chunk) => this.put(chunk as Uint8Array<ArrayBuffer>));
    let position = 0;
    const write = (chunk: Uint8Array<ArrayBuffer>) => {
      crc = crc32(chunk, crc);
      position += chunk.length;
      if (methodId === 8) deflate.push(chunk, position === size);
      else this.put(chunk);
    };
    if (data instanceof Blob) {
      do {
        const stop = Math.min(size, position + CHUNK_BYTES);
        const chunk = new Uint8Array(await data.slice(position, stop).arrayBuffer());
        if (chunk.length !== stop - position) throw new OSError(`Could not read all of ${name}`);
        write(chunk);
      } while (position < size);
    } else if (size === 0) {
      write(new Uint8Array(0));
    } else {
      for (const part of data) {
        for (let offset = 0; offset < part.length; offset += CHUNK_BYTES) {
          write(part.subarray(offset, offset + CHUNK_BYTES) as Uint8Array<ArrayBuffer>);
        }
      }
    }

    common.setUint32(10, crc, true);
    common.setUint32(14, this.offset - start, true);
    common.setUint32(18, size, true);
    this.put(new Uint8Array([0x50, 0x4b, 7, 8, ...new Uint8Array(common.buffer, 10, 12)]));

    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(6, 0o600 * 0x10000, true);
    tail.setUint32(10, headerOffset, true);
    const record = new Uint8Array([
      0x50, 0x4b, 1, 2, 20, 3, ...new Uint8Array(common.buffer), ...new Uint8Array(tail.buffer), ...nameBytes,
    ]);
    this.directory.push(record);
    this.directorySize += record.length;
  }

  finish(): void {
    const start = this.offset;
    for (const record of this.directory) this.put(record as Uint8Array<ArrayBuffer>);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.directory.length, true);
    end.setUint16(10, this.directory.length, true);
    end.setUint32(12, this.directorySize, true);
    end.setUint32(16, start, true);
    this.put(new Uint8Array(end.buffer));
  }
}
