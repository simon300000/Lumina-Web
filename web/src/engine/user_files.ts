// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The user's library files, stored in IndexedDB with the same relative paths as on disk, for example
 * `materials/<dir>/material.json` or `lut-preset/Custom/<name>.npy`. Directories exist only through
 * their files.
 *
 * Use `changeUserFiles` to change several files together. To read, compute and then write, hold a lock
 * around all three steps: `withLock("materials", async () => { … })`.
 */
import { type Transaction, prefixRange, transaction } from "./db";
import { FileNotFoundError, OSError } from "./errors";

export interface UserFile {
  path: string;
  blob: Blob;
  size: number;
  /** Seconds since the epoch, like `os.stat().st_mtime`. */
  mtime: number;
}

export type UserFileData = string | Uint8Array<ArrayBuffer> | Blob;

function normalize(path: string): string {
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || /[\\\0]/.test(part))) {
    throw new OSError(`Invalid user file path: ${path}`);
  }
  return path;
}

function directoryPrefix(directory: string): string {
  return directory === "" ? "" : `${normalize(directory)}/`;
}

export function getUserFile(path: string): Promise<UserFile | undefined> {
  return transaction("user_files", "readonly", (tx) => tx.get("user_files", normalize(path)));
}

export async function readUserFileBytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const file = await getUserFile(path);
  if (!file) throw new FileNotFoundError(2, "No such file or directory", path);
  return new Uint8Array(await file.blob.arrayBuffer());
}

export async function readUserFileText(path: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readUserFileBytes(path));
}

/** Every file below `directory`, sorted by path. An empty string lists the whole library. */
export function listUserFiles(directory: string): Promise<UserFile[]> {
  return transaction("user_files", "readonly", (tx) =>
    tx.getAll<UserFile>("user_files", prefixRange(directoryPrefix(directory))),
  );
}

/** Changes to library files inside one transaction. They apply in the order they are called. */
export class UserFileChanges {
  constructor(private readonly tx: Transaction) {}

  get(path: string): Promise<UserFile | undefined> {
    return this.tx.get("user_files", normalize(path));
  }

  async write(path: string, data: UserFileData, mtime = Date.now() / 1000): Promise<void> {
    const blob = data instanceof Blob ? data : new Blob([data]);
    await this.tx.put("user_files", { path: normalize(path), blob, size: blob.size, mtime } satisfies UserFile);
  }

  async remove(path: string): Promise<void> {
    await this.tx.delete("user_files", normalize(path));
  }

  async removeDirectory(directory: string): Promise<void> {
    const range = prefixRange(directoryPrefix(directory));
    if (range === null) throw new OSError("Refusing to delete the whole library");
    await this.tx.delete("user_files", range);
  }

  /** Move a directory. The target must not contain files, like `os.rename` for directories. */
  async moveDirectory(source: string, target: string): Promise<void> {
    const from = directoryPrefix(source);
    const to = directoryPrefix(target);
    if (from === "" || to === "") throw new OSError("Cannot move the whole library");
    if ((await this.tx.getAllKeys("user_files", prefixRange(to))).length > 0) {
      throw new OSError(`[Errno 66] Directory not empty: '${source}' -> '${target}'`);
    }
    for (const file of await this.tx.getAll<UserFile>("user_files", prefixRange(from))) {
      await this.tx.put("user_files", { ...file, path: to + file.path.slice(from.length) });
      await this.tx.delete("user_files", file.path);
    }
  }
}

/**
 * Change files in one atomic transaction. Pass other stores to update their records together.
 *
 *   await changeUserFiles(async (files) => {
 *     await files.removeDirectory("materials/a");
 *     await files.write("materials/a/material.json", text);
 *   });
 */
export function changeUserFiles<T>(
  fn: (files: UserFileChanges, tx: Transaction) => T | Promise<T>,
  otherStores: Parameters<typeof transaction>[0] = [],
): Promise<T> {
  return transaction(["user_files", ...[otherStores].flat()], "readwrite", (tx) => fn(new UserFileChanges(tx), tx));
}
