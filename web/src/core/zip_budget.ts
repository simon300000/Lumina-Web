// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/zip_budget.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Limits for ZIP uploads. The sizes are checked before anything is allocated, and the bytes that the
// decompressor really returns are counted. `preflightZipDirectory` reads the central directory (at most 8 MiB)
// at once, not one header at a time.
import {
  BadZipFile, EOFError, OSError, RuntimeError, ZlibError, registerError,
} from "../engine/errors";
import type { ZipEntry, ZipReader } from "../lib/zip";
import { type ZipFile, type ZipFileEntry, readZipEnd } from "../lib/zip_file";
import { CoreError } from "./errors";

export const ZIP_MAX_CENTRAL_DIRECTORY_BYTES = 8 * 1024 ** 2;
const HEADER_BYTES = 46;

/** A ZIP upload exceeded a compressed, expanded, or entry budget. */
export class ZipBudgetError extends CoreError {}
registerError("ZipBudgetError", ZipBudgetError);

export function checkZipArchiveSize(size: number, limit: number): void {
  if (size > limit) throw new ZipBudgetError(`ZIP compressed size exceeds ${limit} bytes.`, "zip_archive_too_large");
}

function checkEntryCount(count: number, limit: number): void {
  if (count > limit) throw new ZipBudgetError(`ZIP contains more than ${limit} entries.`, "zip_too_many_entries");
}

function checkEntrySize(size: number, limit: number): void {
  if (size > limit) {
    throw new ZipBudgetError(`ZIP entry expanded size exceeds ${limit} bytes.`, "zip_entry_too_large");
  }
}

/** Check the size and record count of the central directory. Call it before `openZipFile` or `ZipReader`. */
export async function preflightZipDirectory(file: Blob | Uint8Array<ArrayBuffer>, maxEntries: number): Promise<void> {
  const blob = file instanceof Blob ? file : new Blob([file]);
  const end = await readZipEnd(blob);
  if (end === null) throw new BadZipFile("ZIP end record not found");
  checkEntryCount(end.entryCount, maxEntries);
  const size = end.directorySize;
  if (size > ZIP_MAX_CENTRAL_DIRECTORY_BYTES) {
    throw new ZipBudgetError(
      `ZIP central directory exceeds ${ZIP_MAX_CENTRAL_DIRECTORY_BYTES} bytes.`, "zip_central_directory_too_large",
    );
  }
  const start = end.directoryEnd - size;
  if (start < 0) throw new BadZipFile("Invalid ZIP central directory offset");

  // The count in the end record is only a declaration, so count the headers.
  const view = new DataView(await blob.slice(start, end.directoryEnd + HEADER_BYTES).arrayBuffer());
  let count = 0;
  let position = 0;
  while (position < size) {
    if (position + HEADER_BYTES > view.byteLength) throw new BadZipFile("Truncated ZIP central directory header");
    const signature = view.getUint32(position, true);
    position += HEADER_BYTES + view.getUint16(position + 28, true) + view.getUint16(position + 30, true) +
      view.getUint16(position + 32, true);
    if (signature !== 0x02014b50 || position > size) throw new BadZipFile("Invalid ZIP central directory header");
    count += 1;
    checkEntryCount(count, maxEntries);
  }
}

function unreadableMember(error: unknown): unknown {
  if (error instanceof EOFError || error instanceof RuntimeError || error instanceof ZlibError ||
      (error instanceof OSError && error.errno === null)) {
    return new BadZipFile("Unreadable ZIP member", { cause: error });
  }
  return error;
}

export class ZipBudget {
  expandedBytes = 0;

  constructor(readonly maxEntries: number, readonly maxEntryBytes: number, readonly maxExpandedBytes: number) {}

  private checkExpandedSize(size: number): void {
    if (size > this.maxExpandedBytes) {
      throw new ZipBudgetError(
        `ZIP total expanded size exceeds ${this.maxExpandedBytes} bytes.`, "zip_expanded_too_large",
      );
    }
  }

  /** Check the declared sizes. Parts that are not in `selectedParts` count towards the total only. */
  preflight(
    entries: readonly { name: string; size: number }[], selectedParts: ReadonlySet<string> | null = null,
  ): void {
    checkEntryCount(entries.length, this.maxEntries);
    let total = 0;
    for (const member of entries) {
      if (selectedParts === null || selectedParts.has(member.name)) checkEntrySize(member.size, this.maxEntryBytes);
      else this.expandedBytes += member.size;
      total += member.size;
      this.checkExpandedSize(total);
    }
  }

  private count(entryBytes: number, newBytes: number): void {
    this.expandedBytes += newBytes;
    checkEntrySize(entryBytes, this.maxEntryBytes);
    this.checkExpandedSize(this.expandedBytes);
  }

  /** Decompress a member of a file on disk in chunks. */
  async *chunks(archive: ZipFile, member: ZipFileEntry): AsyncGenerator<Uint8Array<ArrayBuffer>, void, undefined> {
    const source = archive.stream(member, { allData: true });
    let size = 0;
    try {
      for (;;) {
        let item: IteratorResult<Uint8Array<ArrayBuffer>, void>;
        try {
          item = await source.next();
        } catch (error) {
          throw unreadableMember(error);
        }
        if (item.done) break;
        size += item.value.length;
        this.count(size, item.value.length);
        yield item.value;
      }
    } finally {
      await source.return();
    }
    if (size !== member.size) throw new BadZipFile("ZIP member expanded size differs from its declaration");
  }

  /** The same for an archive in memory. Returns the whole member. */
  read(archive: ZipReader, member: ZipEntry): Uint8Array {
    let data: Uint8Array;
    try {
      data = archive.readActual(member, Math.min(this.maxEntryBytes, this.maxExpandedBytes - this.expandedBytes));
    } catch (error) {
      throw unreadableMember(error);
    }
    this.count(data.length, data.length);
    if (data.length !== member.size) throw new BadZipFile("ZIP member expanded size differs from its declaration");
    return data;
  }
}
