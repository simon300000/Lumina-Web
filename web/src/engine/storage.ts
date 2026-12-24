// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Temporary and large files, stored in OPFS (or in memory when running tests in Node).
 *
 * Every engine writes new files to its own directory, `lumina/<engine id>/<name>`. A path such as
 * `<engine id>/<name>` takes the place of a path in Python's TEMP_DIR. A file becomes available to others
 * only after it was closed, its size was checked, and a record in `files` or `large_files` points to it.
 * After the engine stops, files without such a record are deleted (see `cleanupAbandonedFiles`).
 *
 * `writeFile` and `openFileWriter` need a dedicated Worker: the engine or a compute Worker.
 */
import { transaction, toStorageError } from "./db";
import { FileNotFoundError, OSError, registerError } from "./errors";

const ROOT = "lumina";

/**
 * Storage accepted fewer bytes than were written, without another error. Like NumPy's `tofile`, which reports
 * `OSError("<requested> requested and <written> written")` without an errno. Counts are bytes.
 */
export class ShortWriteError extends OSError {
  constructor(readonly requested: number, readonly written: number) {
    super(`${requested} requested and ${written} written`);
  }
}
registerError("ShortWriteError", ShortWriteError);

export type FileData = string | BufferSource | Blob;

/** Writes a file in order. Call `close()` to finish, or `abort()` to delete it. */
export interface FileWriter {
  readonly path: string;
  readonly size: number;
  write(data: BufferSource): void;
  close(): Promise<number>;
  abort(): Promise<void>;
}

interface Backend {
  open(path: string): Promise<FileWriter>;
  /** A snapshot of the file, or null if it does not exist. */
  read(path: string): Promise<File | null>;
  /** Delete one file. Returns false if it was already missing, which is not an error. */
  remove(path: string): Promise<boolean>;
  list(): Promise<string[]>;
}

function splitPath(path: string): [string, string] {
  const parts = path.split("/");
  if (parts.length !== 2 || parts.some((part) => !/^[\w.-]+$/.test(part) || /^\.+$/.test(part))) {
    throw new OSError(`Invalid storage path: ${path}`);
  }
  return parts as [string, string];
}

function toBytes(data: BufferSource): Uint8Array<ArrayBuffer> {
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

class OpfsWriter implements FileWriter {
  size = 0;

  constructor(
    readonly path: string,
    private readonly handle: FileSystemSyncAccessHandle,
    private readonly backend: OpfsBackend,
  ) {}

  write(data: BufferSource): void {
    let bytes = toBytes(data);
    const requested = bytes.byteLength;
    while (bytes.byteLength > 0) {
      let written: number;
      try {
        written = this.handle.write(bytes, { at: this.size });
      } catch (error) {
        throw toStorageError(error);
      }
      if (written <= 0) throw new ShortWriteError(requested, requested - bytes.byteLength);
      this.size += written;
      bytes = bytes.subarray(written);
    }
  }

  async close(): Promise<number> {
    try {
      this.handle.flush();
      const stored = this.handle.getSize();
      if (stored !== this.size) throw new OSError(`Incomplete file: wrote ${this.size} bytes, stored ${stored}`);
    } catch (error) {
      await this.abort();
      throw toStorageError(error);
    }
    this.handle.close();
    const file = await this.backend.read(this.path);
    if (file?.size !== this.size) {
      await this.backend.remove(this.path);
      throw new OSError(`Incomplete file: wrote ${this.size} bytes, stored ${file?.size ?? 0}`);
    }
    return this.size;
  }

  async abort(): Promise<void> {
    this.handle.close();
    await this.backend.remove(this.path);
  }
}

class OpfsBackend implements Backend {
  private async directory(name: string | null, create: boolean): Promise<FileSystemDirectoryHandle> {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create });
    return name === null ? root : root.getDirectoryHandle(name, { create });
  }

  async open(path: string): Promise<FileWriter> {
    const [directory, name] = splitPath(path);
    try {
      const file = await (await this.directory(directory, true)).getFileHandle(name, { create: true });
      const handle = await file.createSyncAccessHandle();
      handle.truncate(0);
      return new OpfsWriter(path, handle, this);
    } catch (error) {
      throw toStorageError(error);
    }
  }

  async read(path: string): Promise<File | null> {
    const [directory, name] = splitPath(path);
    try {
      return await (await (await this.directory(directory, false)).getFileHandle(name)).getFile();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw toStorageError(error);
    }
  }

  async remove(path: string): Promise<boolean> {
    const [directory, name] = splitPath(path);
    try {
      await (await this.directory(directory, false)).removeEntry(name);
      return true;
    } catch (error) {
      if (!isNotFound(error)) throw toStorageError(error);
      return false;
    }
  }

  async list(): Promise<string[]> {
    const paths: string[] = [];
    try {
      const root = await this.directory(null, false);
      for await (const [directory, handle] of root.entries()) {
        if (handle.kind !== "directory") continue;
        for await (const name of (handle as FileSystemDirectoryHandle).keys()) paths.push(`${directory}/${name}`);
      }
    } catch (error) {
      if (!isNotFound(error)) throw toStorageError(error);
    }
    return paths;
  }
}

class MemoryWriter implements FileWriter {
  size = 0;
  private readonly chunks: Uint8Array<ArrayBuffer>[] = [];

  constructor(readonly path: string, private readonly files: Map<string, File>) {}

  write(data: BufferSource): void {
    const bytes = toBytes(data).slice();
    this.chunks.push(bytes);
    this.size += bytes.byteLength;
  }

  async close(): Promise<number> {
    this.files.set(this.path, new File(this.chunks, splitPath(this.path)[1]));
    return this.size;
  }

  async abort(): Promise<void> {}
}

class MemoryBackend implements Backend {
  private readonly files = new Map<string, File>();

  async open(path: string): Promise<FileWriter> {
    splitPath(path);
    return new MemoryWriter(path, this.files);
  }

  async read(path: string): Promise<File | null> {
    splitPath(path);
    return this.files.get(path) ?? null;
  }

  async remove(path: string): Promise<boolean> {
    return this.files.delete(path);
  }

  async list(): Promise<string[]> {
    return [...this.files.keys()];
  }
}

const backend: Backend =
  typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function"
    ? new OpfsBackend()
    : new MemoryBackend();

// Compute Workers write into the directory of the engine that started them.
let engineId: string = crypto.randomUUID();

export function getEngineId(): string {
  return engineId;
}

export function setEngineId(id: string): void {
  engineId = id;
}

/** A new path in this engine's directory, like `tempfile.mkstemp(suffix=…, dir=TEMP_DIR)`. */
export function newTempPath(suffix = ""): string {
  return `${engineId}/${crypto.randomUUID()}${/^(\.[\w-]+)+$/.test(suffix) ? suffix : ""}`;
}

export function openFileWriter(path: string = newTempPath()): Promise<FileWriter> {
  return backend.open(path);
}

const COPY_CHUNK_BYTES = 4 * 1024 * 1024;

/** Write a complete file and return its path. Nothing remains if writing fails. */
export async function writeFile(data: FileData, suffix = ""): Promise<string> {
  const writer = await openFileWriter(newTempPath(suffix));
  try {
    if (data instanceof Blob) {
      for (let offset = 0; offset < data.size; offset += COPY_CHUNK_BYTES) {
        writer.write(await data.slice(offset, offset + COPY_CHUNK_BYTES).arrayBuffer());
      }
    } else {
      writer.write(typeof data === "string" ? new TextEncoder().encode(data) : data);
    }
  } catch (error) {
    await writer.abort();
    throw toStorageError(error);
  }
  await writer.close();
  return writer.path;
}

/** Paths of all files of all engines (`<engine id>/<name>`). Used by the cache cleanup. */
export function listFilePaths(): Promise<string[]> {
  return backend.list();
}

/** The file as a Blob that is read on demand, or null if it does not exist. */
export function readFile(path: string): Promise<File | null> {
  return backend.read(path);
}

export async function readFileBytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const file = await readFile(path);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", path);
  return new Uint8Array(await file.arrayBuffer());
}

export async function fileExists(path: string): Promise<boolean> {
  return (await readFile(path)) !== null;
}

/**
 * Delete a file. Returns false if it still exists, for example because a download is reading it.
 * A missing file counts as deleted.
 */
export function removeFile(path: string): Promise<boolean> {
  return navigator.locks.request(`lumina-file:${path}`, { ifAvailable: true }, async (lock) => {
    if (lock === null) return false;
    try {
      await backend.remove(path);
      return true;
    } catch {
      return !(await fileExists(path));
    }
  }) as Promise<boolean>;
}

/**
 * Like `removeFile`, but also returns the size of the file that this call deleted, or null if it deleted
 * nothing. If the size cannot be read, the file is kept.
 */
export function deleteFile(path: string): Promise<{ removed: boolean; bytes: number | null }> {
  return navigator.locks.request(`lumina-file:${path}`, { ifAvailable: true }, async (lock) => {
    if (lock === null) return { removed: false, bytes: null };
    let size: number | null = null;
    try {
      size = (await backend.read(path))?.size ?? null;
      return { removed: true, bytes: (await backend.remove(path)) ? size : null };
    } catch {
      const removed = !(await fileExists(path));
      return { removed, bytes: removed ? size : null };
    }
  }) as Promise<{ removed: boolean; bytes: number | null }>;
}

/** Keep a file from being deleted while it is read. Returns a function that ends the protection. */
export function holdFile(path: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(`lumina-file:${path}`, { mode: "shared" }, () => new Promise<void>((release) => resolve(release)))
      .catch(reject);
  });
}

/** Read a stored file, or a part of it, and hold it until it was read completely or cancelled. */
export async function streamHeldFile(body: Blob, path: string): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const release = await holdFile(path);
  const reader = body.stream().getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      release();
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}

const ENGINE_LOCK_PREFIX = "lumina-engine:";

export function engineLockName(id: string): string {
  return ENGINE_LOCK_PREFIX + id;
}

/** IDs of the engines that are running in any tab. */
export async function runningEngineIds(): Promise<Set<string>> {
  const { held = [] } = await navigator.locks.query();
  return new Set(
    held
      .filter((lock) => lock.name?.startsWith(ENGINE_LOCK_PREFIX))
      .map((lock) => lock.name!.slice(ENGINE_LOCK_PREFIX.length)),
  );
}

/**
 * Delete files of stopped engines that no record uses. Returns the number of deleted files.
 * Files of running engines are never touched, because they may still be written.
 */
export async function cleanupAbandonedFiles(): Promise<number> {
  // List the files before the engines: an engine that starts later cannot own a listed file.
  const paths = await backend.list();
  const running = await runningEngineIds();
  running.add(engineId);
  let deleted = 0;
  for (const path of paths) {
    if (running.has(splitPath(path)[0])) continue;
    const used = await transaction(["files", "large_files"], "readonly", async (tx) => {
      const range = IDBKeyRange.only(path);
      const [files, large] = await Promise.all([
        tx.getAllKeys("files", range, "path"),
        tx.getAllKeys("large_files", range, "path"),
      ]);
      return files.length + large.length > 0;
    });
    if (!used && (await removeFile(path))) deleted += 1;
  }
  return deleted;
}
