// SPDX-License-Identifier: AGPL-3.0-only

/** Large files in OPFS that stay after a reload, such as solver caches and ticket attachments. */
import { prefixRange, transaction } from "./db";
import { FileNotFoundError } from "./errors";
import { readFile, removeFile } from "./storage";

export interface LargeFileRecord {
  key: string;
  path: string;
  size: number;
  updated_at: number;
  /** Small JSON data that must change together with the file. */
  meta: unknown;
}

/**
 * Make a finished file (from `writeFile` or a closed `FileWriter`) available under `key`. The record is
 * switched first; only then is the previous file deleted, so a reader always sees a complete file.
 */
export async function publishLargeFile(key: string, path: string, meta: unknown = null): Promise<LargeFileRecord> {
  const file = await readFile(path);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", path);
  const record: LargeFileRecord = { key, path, size: file.size, updated_at: Date.now() / 1000, meta };
  const previous = await transaction("large_files", "readwrite", async (tx) => {
    const current = await tx.get<LargeFileRecord>("large_files", key);
    await tx.put("large_files", record);
    return current;
  });
  if (previous && previous.path !== path) await removeFile(previous.path);
  return record;
}

/** The record and file, or null if it is missing or incomplete. */
export async function readLargeFile(key: string): Promise<{ record: LargeFileRecord; file: File } | null> {
  const record = await transaction("large_files", "readonly", (tx) => tx.get<LargeFileRecord>("large_files", key));
  if (!record) return null;
  const file = await readFile(record.path);
  return file !== null && file.size === record.size ? { record, file } : null;
}

export function listLargeFiles(prefix: string): Promise<LargeFileRecord[]> {
  return transaction("large_files", "readonly", (tx) => tx.getAll("large_files", prefixRange(prefix)));
}

/** Returns whether a record existed. */
export async function deleteLargeFile(key: string): Promise<boolean> {
  const record = await transaction("large_files", "readwrite", async (tx) => {
    const current = await tx.get<LargeFileRecord>("large_files", key);
    if (current) await tx.delete("large_files", key);
    return current;
  });
  if (!record) return false;
  await removeFile(record.path);
  return true;
}
