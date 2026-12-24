// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_registry.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Entries are stored in IndexedDB and file contents in OPFS, so the service worker can serve `/api/files/<id>`
// and kept downloads stay available after their tab closes. All methods are therefore asynchronous.
// Several entries can have the same path. The file is deleted with the last one. File names are random and never
// used again, so the identity checks (inodes, content hashes) and the private trash directory are not needed. Use
// `holdFile` of engine/storage instead of `read_lease`.
import { transaction } from "../engine/db";
import { type FileData, fileExists, getEngineId, removeFile, runningEngineIds, writeFile } from "../engine/storage";

export interface FileEntry {
  file_id: string;
  path: string;
  filename: string;
  session_id: string | null;
  created_at: number;
  expires_at: number | null;
  ttl_seconds: number | null;
  lifecycle: "ephemeral" | "session_bound";
  is_public: boolean;
  purpose: string | null;
  /** The engine whose session owns the file. */
  engine_id: string;
}

export interface RegisterOptions {
  /** Without a TTL, the file is bound to its session. */
  ttlSeconds?: number | null;
  isPublic?: boolean;
  purpose?: string | null;
}

/** Update one entry atomically. `update` can return null to leave it unchanged. */
async function updateEntry(
  fileId: string,
  update: (entry: FileEntry) => FileEntry | null,
  run: typeof transaction = transaction,
): Promise<boolean> {
  return run("files", "readwrite", async (tx) => {
    const entry = await tx.get<FileEntry>("files", fileId);
    const updated = entry && update(entry);
    if (!updated) return false;
    await tx.put("files", updated);
    return true;
  });
}

export class FileRegistry {
  /** The service worker passes its own `run`, because it must not create or upgrade the database. */
  constructor(private readonly run: typeof transaction = transaction) {}

  /** Register a finished file from `engine/storage` and return its ID. */
  async registerPath(
    sessionId: string | null,
    path: string,
    filename: string = path.split("/").at(-1)!,
    options: RegisterOptions = {},
  ): Promise<string> {
    const now = Date.now() / 1000;
    const ttl = options.ttlSeconds ?? null;
    const entry: FileEntry = {
      file_id: crypto.randomUUID(),
      path,
      filename,
      session_id: sessionId,
      created_at: now,
      expires_at: ttl === null ? null : now + ttl,
      ttl_seconds: ttl,
      lifecycle: ttl === null ? "session_bound" : "ephemeral",
      is_public: options.isPublic ?? true,
      purpose: options.purpose ?? null,
      engine_id: getEngineId(),
    };
    await this.run("files", "readwrite", (tx) => tx.put("files", entry));
    return entry.file_id;
  }

  /** Save data as a temporary file, register it and return its ID. */
  async registerBytes(
    sessionId: string | null,
    data: FileData,
    filename: string,
    options: RegisterOptions = {},
  ): Promise<string> {
    const path = await writeFile(data, /\.[^./]+$/.exec(filename)?.[0] ?? ".bin");
    try {
      return await this.registerPath(sessionId, path, filename, options);
    } catch (error) {
      await removeFile(path);
      throw error;
    }
  }

  /** Return `{ path, filename }` and renew a TTL, or null if the file is missing or expired. */
  async resolve(fileId: string): Promise<{ path: string; filename: string } | null> {
    const entry = await this.getEntry(fileId);
    if (entry === null) return null;
    const now = Date.now() / 1000;
    if (entry.expires_at !== null && now >= entry.expires_at) {
      await this.cleanupEntries([entry], { expiredOnly: true });
      return null;
    }
    if (!(await fileExists(entry.path))) {
      await this.releaseEntry(entry, { always: true });
      return null;
    }
    const renewed = await updateEntry(fileId, (current) => {
      if (current.path !== entry.path) return null;
      return current.ttl_seconds === null ? current : { ...current, expires_at: now + current.ttl_seconds };
    }, this.run);
    return renewed ? { path: entry.path, filename: entry.filename } : null;
  }

  async getEntry(fileId: string): Promise<FileEntry | null> {
    return (await this.run("files", "readonly", (tx) => tx.get<FileEntry>("files", fileId))) ?? null;
  }

  setPurpose(fileId: string, purpose: string | null): Promise<boolean> {
    return updateEntry(fileId, (entry) => ({ ...entry, purpose }), this.run);
  }

  /** Detach files from their session and give them an expiry. */
  detachFiles(fileIds: Iterable<string>, ttlSeconds: number): Promise<number> {
    const ids = new Set(fileIds);
    if (ids.size === 0) return Promise.resolve(0);
    return this.run("files", "readwrite", async (tx) => {
      let detached = 0;
      for (const id of ids) {
        const entry = await tx.get<FileEntry>("files", id);
        if (!entry) continue;
        await tx.put("files", {
          ...entry,
          session_id: null,
          lifecycle: "ephemeral",
          ttl_seconds: ttlSeconds,
          expires_at: Date.now() / 1000 + ttlSeconds,
        } satisfies FileEntry);
        detached += 1;
      }
      return detached;
    });
  }

  /** Every entry owned by a session, by file ID. */
  async getSessionEntries(sessionId: string): Promise<Map<string, FileEntry>> {
    const entries = await this.run("files", "readonly", (tx) =>
      tx.getAll<FileEntry>("files", IDBKeyRange.only(sessionId), "session_id"),
    );
    return new Map(entries.map((entry) => [entry.file_id, entry]));
  }

  /** Delete expired files, and session files whose engine is no longer running. */
  async cleanupExpired(): Promise<number> {
    const entries = await this.allEntries();
    const running = await runningEngineIds();
    running.add(getEngineId());
    const now = Date.now() / 1000;
    return this.cleanupEntries(entries.filter((entry) =>
      (entry.expires_at !== null && now >= entry.expires_at) ||
      (entry.lifecycle === "session_bound" && !running.has(entry.engine_id)),
    ), { expiredOnly: true });
  }

  async cleanupSession(sessionId: string): Promise<number> {
    return this.cleanupSessionExcept(sessionId);
  }

  /** Delete a session's files except those in `keepFileIds`. */
  async cleanupSessionExcept(sessionId: string, keepFileIds?: ReadonlySet<string> | null): Promise<number> {
    const entries = await this.getSessionEntries(sessionId);
    return this.cleanupEntries([...entries.values()].filter((entry) => !keepFileIds?.has(entry.file_id)), {
      expireFailedSessionBound: true,
    });
  }

  async cleanupFile(fileId: string): Promise<number> {
    const entry = await this.getEntry(fileId);
    return entry === null ? 0 : this.cleanupEntries([entry], { expireFailedSessionBound: true });
  }

  /**
   * Delete every registered file of this engine and of engines that are no longer running. Files used by
   * other tabs are kept. `remove` deletes one file and returns whether it is gone.
   */
  async clearAll(remove: typeof removeFile = removeFile): Promise<number> {
    // List the entries before the engines: an engine that starts later cannot own a listed entry.
    const entries = await this.allEntries();
    const running = await runningEngineIds();
    running.delete(getEngineId());
    return this.cleanupEntries(entries.filter((entry) => !running.has(entry.engine_id)), { remove });
  }

  private allEntries(): Promise<FileEntry[]> {
    return this.run("files", "readonly", (tx) => tx.getAll<FileEntry>("files"));
  }

  /**
   * Delete a session's file, unless an entry still has its path: then the last entry deletes it. Returns false
   * if the file is in use and still exists.
   */
  async unlinkIfUnreferenced(path: string, remove: typeof removeFile = removeFile): Promise<boolean> {
    const references = await this.run("files", "readonly", (tx) =>
      tx.getAllKeys("files", IDBKeyRange.only(path), "path"));
    return references.length > 0 || remove(path);
  }

  /**
   * Remove an entry if another one has the same path, or if `always` is set. "last" means that the entry is
   * still there and its file has to be deleted first. "changed" means that the entry is not the listed one any
   * more: it was removed, or with `expiredOnly` its expiry was renewed.
   */
  private releaseEntry(
    entry: FileEntry, { always = false, expiredOnly = false } = {},
  ): Promise<"removed" | "last" | "changed"> {
    return this.run("files", "readwrite", async (tx) => {
      const current = await tx.get<FileEntry>("files", entry.file_id);
      if (current?.path !== entry.path || (expiredOnly && current.expires_at !== entry.expires_at)) return "changed";
      if (!always && (await tx.getAllKeys("files", IDBKeyRange.only(entry.path), "path")).length <= 1) return "last";
      await tx.delete("files", entry.file_id);
      return "removed";
    });
  }

  private async cleanupEntries(
    entries: FileEntry[],
    { expireFailedSessionBound = false, expiredOnly = false, remove = removeFile }: {
      expireFailedSessionBound?: boolean; expiredOnly?: boolean; remove?: typeof removeFile;
    } = {},
  ): Promise<number> {
    let removed = 0;
    for (const entry of entries) {
      let state = await this.releaseEntry(entry, { expiredOnly });
      if (state === "last" && (await remove(entry.path))) state = await this.releaseEntry(entry, { always: true });
      if (state === "removed") removed += 1;
      else if (state === "last" && expireFailedSessionBound) {
        await updateEntry(entry.file_id, (current) =>
          current.path === entry.path && current.lifecycle === "session_bound"
            ? { ...current, expires_at: Date.now() / 1000 }
            : null,
        this.run);
      }
    }
    return removed;
  }
}

export const SESSION_CLOSE_KEEP_FILE_TTL_SECONDS = 3600;

/** Keep the requested files of a closing session for an hour. Returns the entries that were kept. */
export async function keepSessionFiles(
  registry: FileRegistry,
  sessionId: string,
  keepFileIds: Iterable<string>,
): Promise<FileEntry[]> {
  const entries = await registry.getSessionEntries(sessionId);
  const kept: FileEntry[] = [];
  for (const id of new Set(keepFileIds)) {
    const entry = entries.get(id);
    if (entry && (await fileExists(entry.path))) kept.push(entry);
  }
  await registry.detachFiles(kept.map((entry) => entry.file_id), SESSION_CLOSE_KEEP_FILE_TTL_SECONDS);
  return kept;
}
