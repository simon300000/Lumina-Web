// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_hosted.py and api/feedback_sources.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The parts that upstream runs with `asyncio.to_thread`: proof of work, file hashes and ZIP archives.
import { checkTaskCancelled } from "../../core/task_cancellation";
import { crc32 } from "../../lib/crc32";
import { type FileWriter, openFileWriter, newTempPath } from "../../engine/storage";
import { HostedSubmissionError, PackagingTimeoutError } from "../feedback_errors";
import { Sha256 } from "../feedback_sha256";
import type { JsonPart } from "../session_value_codec";

export const MAX_PROOF_OF_WORK_BITS = 26;
const CHUNK_BYTES = 1024 * 1024;
const CANCEL_CHECK_INTERVAL = 16_384;

/** Find the first decimal nonce whose digest has enough leading zero bits. */
export function solveProofOfWork({ challenge, ticketId, bits }: {
  challenge: string;
  ticketId: string;
  bits: number;
}): string {
  if (!(bits >= 0 && bits <= MAX_PROOF_OF_WORK_BITS)) {
    throw new HostedSubmissionError("ProofOfWorkTooHard", "Server requested an unsupported difficulty.");
  }
  const prefix = new Sha256().update(new TextEncoder().encode(`${challenge}:${ticketId}:`));
  // The nonce as ASCII digits, so that counting does not create strings.
  const digits = new Uint8Array(20).fill(0x30);
  let length = 1;
  for (let count = 0; ; count++) {
    if (count % CANCEL_CHECK_INTERVAL === 0) checkTaskCancelled();
    if (prefix.leadingZeroBits(digits, length) >= bits) {
      return String.fromCharCode(...digits.subarray(0, length));
    }
    let index = length - 1;
    while (index >= 0 && digits[index] === 0x39) digits[index--] = 0x30;
    if (index >= 0) digits[index] += 1;
    else {
      digits[0] = 0x31;
      digits[length++] = 0x30;
    }
  }
}

async function* readChunks(blob: Blob, chunkBytes = CHUNK_BYTES): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (let offset = 0; offset < blob.size; offset += chunkBytes) {
    checkTaskCancelled();
    yield new Uint8Array(await blob.slice(offset, offset + chunkBytes).arrayBuffer());
  }
}

/** SHA-256 of each file, as hexadecimal text. */
export async function hashFiles({ files }: { files: Blob[] }): Promise<string[]> {
  const digests: string[] = [];
  for (const file of files) {
    const digest = new Sha256();
    for await (const chunk of readChunks(file)) digest.update(chunk);
    digests.push(digest.hexdigest());
  }
  return digests;
}

export interface ArchiveEntry {
  name: string;
  parts: (JsonPart | Blob)[];
  /** Milliseconds since the epoch. */
  modified: number;
}

const encoder = new TextEncoder();
/** Divisible by 3, so that the encoded chunks can be joined. */
const BASE64_CHUNK_BYTES = 3 * 256 * 1024;

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

async function* entryChunks(entry: ArchiveEntry): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const part of entry.parts) {
    if (typeof part === "string") yield encoder.encode(part);
    else if (part instanceof Blob) yield* readChunks(part);
    else {
      for await (const chunk of readChunks(part.base64, BASE64_CHUNK_BYTES)) yield encoder.encode(toBase64(chunk));
    }
  }
}

function entrySize(entry: ArchiveEntry): number {
  return entry.parts.reduce((total, part) => {
    // At most 3 bytes for each UTF-16 unit.
    if (typeof part === "string") return total + part.length * 3;
    return total + (part instanceof Blob ? part.size : Math.ceil(part.base64.size / 3) * 4);
  }, 0);
}

const ZIP64_LIMIT = 0x7fffffff;

function record(...fields: [size: 2 | 4 | 8, value: number][]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(fields.reduce((total, [size]) => total + size, 0));
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const [size, value] of fields) {
    if (size === 2) view.setUint16(offset, value, true);
    else if (size === 4) view.setUint32(offset, value, true);
    else view.setBigUint64(offset, BigInt(value), true);
    offset += size;
  }
  return bytes;
}

/**
 * `zipfile.ZipFile(path, "w", compression=ZIP_DEFLATED)` with ZIP64 support. Files can be larger than the
 * memory. `FileWriter` cannot change earlier bytes, so the sizes follow each entry instead of preceding it.
 */
async function writeZip(
  output: FileWriter,
  entries: readonly ArchiveEntry[],
  beforeEntry: () => void,
): Promise<void> {
  const directory: Uint8Array<ArrayBuffer>[] = [];
  for (const entry of entries) {
    beforeEntry();
    const name = encoder.encode(entry.name);
    const flags = 0x08 | (/^[\x00-\x7f]*$/.test(entry.name) ? 0 : 0x800);
    const date = new Date(entry.modified);
    const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    const dosDate = (Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    const zip64 = entrySize(entry) * 1.05 > ZIP64_LIMIT;
    const version = zip64 ? 45 : 20;
    const start = output.size;
    output.write(record(
      [4, 0x04034b50], [2, version], [2, flags], [2, 8], [2, dosTime], [2, dosDate], [4, 0],
      [4, zip64 ? 0xffffffff : 0], [4, zip64 ? 0xffffffff : 0], [2, name.length], [2, zip64 ? 20 : 0],
    ));
    output.write(name);
    if (zip64) output.write(record([2, 1], [2, 16], [8, 0], [8, 0]));

    const dataStart = output.size;
    let crc = 0;
    let size = 0;
    const compression = new CompressionStream("deflate-raw");
    const input = compression.writable.getWriter();
    const feed = (async () => {
      try {
        for await (const chunk of entryChunks(entry)) {
          crc = crc32(chunk, crc);
          size += chunk.length;
          await input.write(chunk);
        }
        await input.close();
      } catch (error) {
        // Also ends the reader below.
        await input.abort(error).catch(() => undefined);
        throw error;
      }
    })();
    const drain = (async () => {
      const reader = compression.readable.getReader();
      try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          output.write(next.value as Uint8Array<ArrayBuffer>);
        }
      } catch (error) {
        // Also ends the writer above.
        await reader.cancel(error).catch(() => undefined);
        throw error;
      }
    })();
    const [fed, drained] = await Promise.allSettled([feed, drain]);
    if (fed.status === "rejected") throw fed.reason;
    if (drained.status === "rejected") throw drained.reason;

    const compressed = output.size - dataStart;
    const width = zip64 ? 8 : 4;
    output.write(record([4, 0x08074b50], [4, crc], [width, compressed], [width, size]));

    const extra: [8, number][] = [];
    const field = (value: number): number => {
      if (value <= ZIP64_LIMIT) return value;
      extra.push([8, value]);
      return 0xffffffff;
    };
    const sizeField = field(size);
    const compressedField = field(compressed);
    const startField = field(start);
    const directoryVersion = extra.length > 0 ? 45 : version;
    directory.push(
      record(
        [4, 0x02014b50], [2, (3 << 8) | directoryVersion], [2, directoryVersion], [2, flags], [2, 8], [2, dosTime],
        [2, dosDate], [4, crc], [4, compressedField], [4, sizeField], [2, name.length],
        [2, extra.length > 0 ? 4 + extra.length * 8 : 0], [2, 0], [2, 0], [2, 0], [4, (0o600 << 16) >>> 0],
        [4, startField],
      ),
      name,
    );
    if (extra.length > 0) directory.push(record([2, 1], [2, extra.length * 8], ...extra));
  }
  const directoryStart = output.size;
  for (const part of directory) output.write(part);
  const directorySize = output.size - directoryStart;
  const count = entries.length;
  if (count > 0xffff || directoryStart > ZIP64_LIMIT || directorySize > ZIP64_LIMIT) {
    const end = output.size;
    output.write(record(
      [4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, directorySize],
      [8, directoryStart],
    ));
    output.write(record([4, 0x07064b50], [4, 0], [8, end], [4, 1]));
  }
  output.write(record(
    [4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(count, 0xffff)], [2, Math.min(count, 0xffff)],
    [4, Math.min(directorySize, 0xffffffff)], [4, Math.min(directoryStart, 0xffffffff)], [2, 0],
  ));
}

/** Write a ZIP archive to a temporary file. `timeout` is checked before each entry. */
export async function writeArchive({ entries, timeout = null }: {
  entries: ArchiveEntry[];
  timeout?: { startedAt: number; seconds: number } | null;
}): Promise<{ path: string; size: number }> {
  const output = await openFileWriter(newTempPath(".zip"));
  try {
    await writeZip(output, entries, () => {
      checkTaskCancelled();
      if (timeout !== null && timeout.seconds > 0 && Date.now() - timeout.startedAt >= timeout.seconds * 1000) {
        throw new PackagingTimeoutError(`packing exceeded ${timeout.seconds}s budget`);
      }
    });
  } catch (error) {
    await output.abort();
    throw error;
  }
  return { path: output.path, size: await output.close() };
}
