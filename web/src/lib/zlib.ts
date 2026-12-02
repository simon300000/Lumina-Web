// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Reading zlib and gzip data as CPython 3.12.16 does, with a limit for the output. The checks after the limit
 * are not done, as in Python. Errors have Python's classes and texts.
 */
import { BadGzipFile, EOFError, ZlibError } from "../engine/errors.ts";
import { crc32 } from "./crc32.ts";
import { inflateRawLimited } from "./inflate.ts";

export interface ZlibResult {
  data: Uint8Array;
  /** Python's `eof`: the stream and its checksum were read. */
  eof: boolean;
  /** Python's `unused_data`: the bytes after the end of the stream. */
  unusedData: Uint8Array;
}

const fail = (message: string): never => {
  throw new ZlibError(`Error -3 while decompressing data: ${message}`);
};

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let start = 0; start < data.length; start += 5552) {
    const end = Math.min(start + 5552, data.length);
    for (let index = start; index < end; index++) {
      a += data[index];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** `zlib.decompressobj().decompress(input, maxLength)`. A `maxLength` of 0 means no limit, as in Python. */
export function zlibDecompress(input: Uint8Array, maxLength: number): ZlibResult {
  const nothing = { data: new Uint8Array(0), eof: false, unusedData: new Uint8Array(0) };
  if (input.length < 2) return nothing;
  const [cmf, flg] = input;
  if ((cmf * 256 + flg) % 31 !== 0) fail("incorrect header check");
  if ((cmf & 15) !== 8) fail("unknown compression method");
  if ((cmf >> 4) + 8 > 15) fail("invalid window size");
  // Python reports Z_NEED_DICT without a text.
  if (flg & 0x20) throw new ZlibError("Error 2 while decompressing data");
  const body = input.subarray(2);
  const { data, finished, consumed } = inflateRawLimited(body, maxLength === 0 ? Infinity : maxLength);
  if (!finished || consumed + 4 > body.length) return { ...nothing, data };
  const check = body.subarray(consumed, consumed + 4);
  if (((check[0] << 24) | (check[1] << 16) | (check[2] << 8) | check[3]) >>> 0 !== adler32(data)) {
    fail("incorrect data check");
  }
  return { data, eof: true, unusedData: body.slice(consumed + 4) };
}

const ENDED = "Compressed file ended before the end-of-stream marker was reached";

/**
 * `gzip.GzipFile(fileobj=BytesIO(input)).read(limit)`. Members follow each other, and zero bytes between them
 * are skipped. The whole result is kept in memory, so `limit` must fit there.
 */
export function gzipRead(input: Uint8Array, limit: number): Uint8Array {
  const parts: Uint8Array[] = [];
  let size = 0;
  let position = 0;
  const take = (count: number): Uint8Array => {
    if (position + count > input.length) throw new EOFError(ENDED);
    const part = input.subarray(position, position + count);
    position += count;
    return part;
  };
  const skipText = () => {
    for (;;) if (take(1)[0] === 0) return;
  };
  for (;;) {
    while (input[position] === 0 && parts.length > 0) position++;
    if (position >= input.length) break;
    const magic = input.subarray(position, position + 2);
    position += magic.length;
    if (magic.length < 2 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
      const text = Array.from(magic, (byte) =>
        byte >= 0x20 && byte < 0x7f && byte !== 0x27 && byte !== 0x5c
          ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, "0")}`).join("");
      throw new BadGzipFile(`Not a gzipped file (b'${text}')`);
    }
    const [method, flags] = take(8);
    if (method !== 8) throw new BadGzipFile("Unknown compression method");
    if (flags & 4) {
      const [low, high] = take(2);
      take(low | (high << 8));
    }
    if (flags & 8) skipText();
    if (flags & 16) skipText();
    if (flags & 2) take(2);
    const body = input.subarray(position);
    const result = inflateRawLimited(body, limit - size);
    parts.push(result.data);
    size += result.data.length;
    if (result.stopped || (size >= limit && !result.finished)) break;
    if (!result.finished) throw new EOFError(ENDED);
    position += result.consumed;
    const trailer = take(8);
    const view = new DataView(trailer.buffer, trailer.byteOffset, 8);
    const expected = crc32(result.data);
    if (view.getUint32(0, true) !== expected) {
      throw new BadGzipFile(`CRC check failed 0x${view.getUint32(0, true).toString(16)} != 0x${expected.toString(16)}`);
    }
    if (view.getUint32(4, true) !== (result.data.length >>> 0)) {
      throw new BadGzipFile("Incorrect length of data produced");
    }
    if (size >= limit) break;
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}
