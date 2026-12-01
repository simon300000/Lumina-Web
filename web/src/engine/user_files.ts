// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The user's library files, stored in IndexedDB with the same relative paths as on disk, for example
 * `materials/<dir>/material.json` or `lut-preset/Custom/<name>.npy`. Directories exist only through
 * their files.
 *
 * Use `changeUserFiles` to change several files together. To read, compute and then write, hold a lock
 * around all three steps: `withLock("materials", async () => { … })`.
 *
 * Saved materials are listed by the modification time of their directories, like upstream. These times are
 * kept for each directory `materials/<first>/…`, except where `<first>` is an internal directory.
 * `UserFileChanges` updates them in the same transaction and by the rules of a file system: the time of a
 * directory changes when an entry is added or removed, but not when a file is overwritten. All directories that
 * one change updates get the same time. A directory without files does not exist and has no time.
 *
 * Limits: Times always increase in one thread, but a thread does not know the times of the others. Two tabs
 * that change directories at the same moment can record equal or reversed times. So can a new session
 * after the system clock was set back, a browser that reduces the precision of its clock, and an open tab
 * after the computer was asleep, if the browser stops `performance.now()` during that time. Directories with
 * equal times keep the order of their paths, while upstream keeps the order of the file system.
 */
import { pyCasefold } from "../lib/py_builtins";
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

interface DirectoryTime {
  path: string;
  /** Seconds since the epoch. */
  time: number;
}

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

function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** Whether the time of a directory is kept. Only the first level can be internal (`material_files.py`). */
function hasDirectoryTime(directory: string): boolean {
  const [root, first] = directory.split("/");
  return root === "materials" && first !== undefined && !["_sync", "_solver_cache"].includes(pyCasefold(first));
}

let lastDirectoryTime = 0;

/** The current time for a directory, in seconds. It is always later than the last one of this thread. */
export function nextDirectoryTime(): number {
  const now = (performance.timeOrigin + performance.now()) / 1000;
  lastDirectoryTime = now > lastDirectoryTime ? now : lastDirectoryTime + 1e-6;
  return lastDirectoryTime;
}

export interface UserDirectory {
  /** Every file below the directory, sorted by path. */
  files: UserFile[];
  /**
   * The times of the directory and of all directories below it. If a record is missing, the value is the
   * newest `mtime` of the files below that directory. This is only for recovery: upstream's time can differ.
   * Directories whose time is not kept always have this value.
   */
  directoryTimes: Map<string, number>;
}

async function readDirectory(tx: Transaction, directory: string): Promise<UserDirectory> {
  const prefix = directoryPrefix(directory);
  const range = prefixRange(prefix);
  const files = await tx.getAll<UserFile>("user_files", range);
  const records = await tx.getAll<DirectoryTime>("material_dir_times", range);
  const own = directory === "" ? undefined : await tx.get<DirectoryTime>("material_dir_times", directory);
  const recorded = new Map([...records, ...(own ? [own] : [])].map(({ path, time }) => [path, time]));
  const directoryTimes = new Map<string, number>();
  for (const { path, mtime } of files) {
    for (let parent = parentPath(path); parent !== "" && `${parent}/`.startsWith(prefix); parent = parentPath(parent)) {
      directoryTimes.set(parent, recorded.get(parent) ?? Math.max(directoryTimes.get(parent) ?? mtime, mtime));
    }
  }
  return { files, directoryTimes };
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

/** Read the files and the directory times at the same moment. */
export function readUserDirectory(directory: string): Promise<UserDirectory> {
  return transaction(["user_files", "material_dir_times"], "readonly", (tx) => readDirectory(tx, directory));
}

/** Undefined if the directory does not exist, or if its time is not kept. */
export async function readDirectoryTime(directory: string): Promise<number | undefined> {
  const { directoryTimes } = await readUserDirectory(directory);
  return hasDirectoryTime(directory) ? directoryTimes.get(directory) : undefined;
}

/**
 * Changes to library files inside one transaction. They apply in the order they are called.
 * Await each change before the next one.
 */
export class UserFileChanges {
  constructor(private readonly tx: Transaction) {}

  get(path: string): Promise<UserFile | undefined> {
    return this.tx.get("user_files", normalize(path));
  }

  private async directoryExists(directory: string): Promise<boolean> {
    const range = prefixRange(directoryPrefix(directory));
    return (await this.tx.getAll("user_files", range, undefined, 1)).length > 0;
  }

  private async saveDirectoryTime(path: string, time: number): Promise<void> {
    if (hasDirectoryTime(path)) await this.tx.put("material_dir_times", { path, time } satisfies DirectoryTime);
  }

  /** Before an entry is added to `directory`. Directories without files are new, and so their parents change too. */
  private async updateBeforeAddition(directory: string, time: number): Promise<void> {
    if (!hasDirectoryTime(directory)) return;
    if (!(await this.directoryExists(directory))) await this.updateBeforeAddition(parentPath(directory), time);
    await this.saveDirectoryTime(directory, time);
  }

  /** After an entry of `directory` was removed, or all of its files. Directories without files disappear. */
  private async updateAfterRemoval(directory: string, time: number): Promise<void> {
    while (hasDirectoryTime(directory) && !(await this.directoryExists(directory))) {
      await this.tx.delete("material_dir_times", directory);
      directory = parentPath(directory);
    }
    await this.saveDirectoryTime(directory, time);
  }

  async write(path: string, data: UserFileData, mtime = Date.now() / 1000): Promise<void> {
    const blob = data instanceof Blob ? data : new Blob([data]);
    const directory = parentPath(normalize(path));
    if (hasDirectoryTime(directory) && (await this.get(path)) === undefined) {
      await this.updateBeforeAddition(directory, nextDirectoryTime());
    }
    await this.tx.put("user_files", { path, blob, size: blob.size, mtime } satisfies UserFile);
  }

  async remove(path: string): Promise<void> {
    const directory = parentPath(normalize(path));
    const changed = hasDirectoryTime(directory) && (await this.get(path)) !== undefined;
    await this.tx.delete("user_files", path);
    if (changed) await this.updateAfterRemoval(directory, nextDirectoryTime());
  }

  async removeDirectory(directory: string): Promise<void> {
    const range = prefixRange(directoryPrefix(directory));
    if (range === null) throw new OSError("Refusing to delete the whole library");
    const changed = hasDirectoryTime(directory) && (await this.directoryExists(directory));
    await this.tx.delete("user_files", range);
    await this.tx.delete("material_dir_times", range);
    if (changed) await this.updateAfterRemoval(directory, nextDirectoryTime());
  }

  /**
   * Move a directory. The target must not contain files, like `os.rename` for directories. The moved
   * directories keep their times.
   */
  async moveDirectory(source: string, target: string): Promise<void> {
    const from = directoryPrefix(source);
    const to = directoryPrefix(target);
    if (from === "" || to === "") throw new OSError("Cannot move the whole library");
    if ((await this.tx.getAllKeys("user_files", prefixRange(to))).length > 0) {
      throw new OSError(`[Errno 66] Directory not empty: '${source}' -> '${target}'`);
    }
    const { files, directoryTimes } = await readDirectory(this.tx, source);
    if (files.length === 0) return;
    // One change changes both parents.
    const time = nextDirectoryTime();
    await this.updateBeforeAddition(parentPath(target), time);
    for (const file of files) {
      await this.tx.put("user_files", { ...file, path: to + file.path.slice(from.length) });
      await this.tx.delete("user_files", file.path);
    }
    await this.tx.delete("material_dir_times", prefixRange(from)!);
    await this.updateAfterRemoval(source, time);
    for (const [path, moved] of directoryTimes) {
      await this.saveDirectoryTime(target + path.slice(source.length), moved);
    }
  }

  /** Like `os.utime` or `shutil.copystat`. Later changes update the time again. Other directories are ignored. */
  async setDirectoryTime(directory: string, time: number): Promise<void> {
    if (!hasDirectoryTime(normalize(directory))) return;
    if (!(await this.directoryExists(directory))) {
      throw new FileNotFoundError(2, "No such file or directory", directory);
    }
    await this.saveDirectoryTime(directory, time);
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
  const stores = ["user_files", "material_dir_times", ...[otherStores].flat()] as const;
  return transaction([...stores], "readwrite", (tx) => fn(new UserFileChanges(tx), tx));
}
