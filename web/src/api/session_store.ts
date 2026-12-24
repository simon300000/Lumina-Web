// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/session_store.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the default "memory" backend is ported. Each tab has its own engine and sessions. JavaScript runs one
// piece of code at a time, so the Python lock is not needed around code without `await`.
import { sessionLocks } from "../engine/session_lock";
import { removeFile } from "../engine/storage";
import type { FileRegistry } from "./file_registry";

/**
 * Serialize changes of a session's files that contain `await`: publishing a wire map, cleaning up and closing.
 * Sessions belong to one engine, so this lock does not have to work across tabs.
 */
export const sessionAssetLock = sessionLocks();

// Upstream keeps untyped data in each session.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SessionData = Record<string, any>;

function snapshotContainers<T>(value: T, memo: Map<unknown, unknown>): T {
  if (value === null || typeof value !== "object") return value;
  if (memo.has(value)) return memo.get(value) as T;
  if (Array.isArray(value)) {
    const snapshot: unknown[] = [];
    memo.set(value, snapshot);
    for (const item of value as unknown[]) snapshot.push(snapshotContainers(item, memo));
    return snapshot as T;
  }
  if (value instanceof Map) {
    const snapshot = new Map<unknown, unknown>();
    memo.set(value, snapshot);
    for (const [key, item] of value) snapshot.set(key, snapshotContainers(item, memo));
    return snapshot as T;
  }
  if (value instanceof Set) {
    const snapshot = new Set(value);
    memo.set(value, snapshot);
    return snapshot as T;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    const snapshot = Object.create(prototype as object | null) as Record<string, unknown>;
    memo.set(value, snapshot);
    for (const [key, item] of Object.entries(value)) {
      // Define the key, so that an own `__proto__` key (project files can have one) is copied as a key and does
      // not change the prototype of the snapshot.
      Object.defineProperty(snapshot, key, {
        value: snapshotContainers(item, memo), enumerable: true, writable: true, configurable: true,
      });
    }
    return snapshot as T;
  }
  // Typed arrays and class instances keep their original references.
  return value;
}

/** In-memory sessions with leases, and deletion of their temporary files. */
export class SessionStore {
  static readonly DEFAULT_TTL = 1800; // 30 minutes

  private readonly store = new Map<string, SessionData>();
  private readonly timestamps = new Map<string, number>();
  private readonly tempFiles = new Map<string, string[]>();
  private readonly closingSessions = new Set<string>();
  private readonly retiredSessions = new Map<string, number>();
  /** Set in `dependencies.ts`: files that it still has registered are not deleted with their session. */
  fileRegistry: FileRegistry | null = null;

  constructor(private readonly leaseSeconds = SessionStore.DEFAULT_TTL) {}

  /** Create a session and return its ID. An ID that is in use or was retired is replaced by a new one. */
  create(sessionId: string = crypto.randomUUID()): string {
    this.pruneRetired();
    while (
      this.store.has(sessionId) || this.closingSessions.has(sessionId) || this.retiredSessions.has(sessionId)
    ) {
      sessionId = crypto.randomUUID();
    }
    this.store.set(sessionId, {});
    this.renewLease(sessionId);
    this.tempFiles.set(sessionId, []);
    return sessionId;
  }

  /** Return the live session data and renew its lease, or null if the session does not exist. */
  get(sessionId: string): SessionData | null {
    if (!this.isActive(sessionId)) return null;
    this.renewLease(sessionId);
    return this.store.get(sessionId)!;
  }

  /** Set one field. A session that does not exist is created. */
  put(sessionId: string, key: string, value: unknown): void {
    this.pruneRetired();
    if (this.retiredSessions.has(sessionId) || this.closingSessions.has(sessionId)) return;
    if (!this.store.has(sessionId)) {
      this.store.set(sessionId, {});
      this.tempFiles.set(sessionId, []);
    }
    this.renewLease(sessionId);
    this.store.get(sessionId)![key] = value;
  }

  /** Return the session with copied containers. Arrays of numbers and domain objects are not copied. */
  getSnapshot(sessionId: string): SessionData | null {
    if (!this.isActive(sessionId)) return null;
    this.renewLease(sessionId);
    return snapshotContainers(this.store.get(sessionId)!, new Map());
  }

  /**
   * Replace a value only if its revision still matches. Returns false if the session is missing, closing
   * or retired, or if the value was replaced.
   */
  compareAndSet(
    sessionId: string,
    key: string,
    value: unknown,
    options: { revisionPath: readonly string[]; expectedRevision: unknown },
  ): boolean {
    if (!this.isActive(sessionId)) return false;
    const session = this.store.get(sessionId)!;
    let revision: unknown = session[key];
    for (const field of options.revisionPath) {
      if (revision === null || typeof revision !== "object" || !Object.hasOwn(revision, field)) return false;
      revision = (revision as Record<string, unknown>)[field];
    }
    if (options.revisionPath.length === 0 || revision !== options.expectedRevision) return false;
    this.renewLease(sessionId);
    session[key] = value;
    return true;
  }

  /** Delete this file when the session is cleaned up. */
  registerTempFile(sessionId: string, path: string): void {
    this.pruneRetired();
    if (this.retiredSessions.has(sessionId) || this.closingSessions.has(sessionId)) return;
    this.tempFiles.get(sessionId)?.push(path);
  }

  /**
   * Set and remove fields at once. `tempPath` is deleted with the session from now on, and the session does not
   * own `retirePath` any more (the caller deletes it). Returns false, without any change, if the session is
   * missing, closing or retired; the caller then still owns `tempPath`.
   */
  updateActiveFields(
    sessionId: string,
    values: Readonly<Record<string, unknown>>,
    { tempPath = null, retirePath = null, remove = [] }: {
      tempPath?: string | null; retirePath?: string | null; remove?: readonly string[];
    } = {},
  ): boolean {
    if (!this.isActive(sessionId)) return false;
    const session = this.store.get(sessionId)!;
    for (const key of remove) delete session[key];
    Object.assign(session, values);
    const paths = this.tempFiles.get(sessionId)!;
    const retired = retirePath === null ? -1 : paths.indexOf(retirePath);
    if (retired !== -1) paths.splice(retired, 1);
    if (tempPath !== null) paths.push(tempPath);
    this.renewLease(sessionId);
    return true;
  }

  /** Renew the lease and return its new end (seconds since the epoch), or null. */
  touch(sessionId: string): number | null {
    return this.isActive(sessionId) ? this.renewLease(sessionId) : null;
  }

  /** Close a session and delete its temporary files. */
  close(sessionId: string): Promise<number> {
    return this.closeExcept(sessionId);
  }

  /** Delete temporary files but keep the session. */
  async cleanupTempFilesExcept(sessionId: string, keepPaths?: ReadonlySet<string> | null): Promise<number> {
    return (await this.cleanupSession(sessionId, keepPaths, false))[0];
  }

  /** Close a session but keep the given temporary files. */
  async closeExcept(sessionId: string, keepPaths?: ReadonlySet<string> | null): Promise<number> {
    return (await this.cleanupSession(sessionId, keepPaths, true))[0];
  }

  /** Close expired sessions and return their IDs. */
  async cleanupExpired(): Promise<string[]> {
    const now = Date.now() / 1000;
    this.pruneRetired(now);
    const expired = [...this.timestamps].filter(([, expiresAt]) => now >= expiresAt).map(([id]) => id);
    const cleaned: string[] = [];
    for (const id of expired) {
      if ((await this.cleanupSession(id, null, true))[1]) cleaned.push(id);
    }
    return cleaned;
  }

  /**
   * Close every session and return how many were closed. `remove` deletes one file and returns whether it
   * is gone.
   */
  async clearAll(remove: typeof removeFile = removeFile): Promise<number> {
    this.pruneRetired();
    let cleaned = 0;
    for (const id of [...this.store.keys()]) {
      if ((await this.cleanupSession(id, null, true, remove))[1]) cleaned += 1;
    }
    return cleaned;
  }

  exists(sessionId: string): boolean {
    return this.isActive(sessionId);
  }

  getTempFilePaths(sessionId: string): string[] {
    return [...(this.tempFiles.get(sessionId) ?? [])];
  }

  /** The registered temporary files of every session. Used by the cache cleanup. */
  getAllTempFilePaths(): string[] {
    return [...this.tempFiles.values()].flat();
  }

  /** IDs of closing sessions that still need cleanup. */
  getInactiveSessionIds(): string[] {
    this.pruneRetired();
    return [...this.closingSessions].filter((id) => this.store.has(id)).sort();
  }

  /** IDs of sessions whose registered files still need cleanup attempts. */
  getRegistryCleanupCandidateSessionIds(): string[] {
    return [...new Set([...this.getInactiveSessionIds(), ...this.retiredSessions.keys()])].sort();
  }

  private isActive(sessionId: string): boolean {
    this.pruneRetired();
    return (
      !this.retiredSessions.has(sessionId) && this.store.has(sessionId) && !this.closingSessions.has(sessionId)
    );
  }

  private renewLease(sessionId: string): number {
    const expiresAt = Date.now() / 1000 + this.leaseSeconds;
    this.timestamps.set(sessionId, expiresAt);
    return expiresAt;
  }

  private pruneRetired(now = Date.now() / 1000): void {
    for (const [id, expiresAt] of this.retiredSessions) {
      if (now >= expiresAt) this.retiredSessions.delete(id);
    }
  }

  private async cleanupSession(
    sessionId: string,
    keepPaths: ReadonlySet<string> | null | undefined,
    removeSession: boolean,
    remove: typeof removeFile = removeFile,
  ): Promise<[cleaned: number, closed: boolean]> {
    const keep = keepPaths ?? new Set<string>();
    this.pruneRetired();
    if (!this.store.has(sessionId)) return [0, true];
    if (removeSession) this.closingSessions.add(sessionId);

    const attempted = new Set<string>();
    const failed = new Set<string>();
    let cleaned = 0;
    for (const path of this.getTempFilePaths(sessionId)) {
      if (keep.has(path)) continue;
      attempted.add(path);
      const released = await (this.fileRegistry?.unlinkIfUnreferenced(path, remove) ?? remove(path));
      if (released) cleaned += 1;
      else failed.add(path);
    }

    // Other code can run while files are deleted, so check the current state again.
    this.pruneRetired();
    if (!this.store.has(sessionId)) {
      this.closingSessions.delete(sessionId);
      return [cleaned, true];
    }
    const updated: string[] = [];
    let canClose = true;
    for (const path of this.getTempFilePaths(sessionId)) {
      if (keep.has(path) || failed.has(path)) {
        updated.push(path);
        if (failed.has(path)) canClose = false;
        continue;
      }
      if (attempted.has(path)) continue;
      updated.push(path);
      if (removeSession) canClose = false;
    }
    this.tempFiles.set(sessionId, updated);
    if (!removeSession || !canClose) return [cleaned, false];

    this.store.delete(sessionId);
    this.timestamps.delete(sessionId);
    this.tempFiles.delete(sessionId);
    this.closingSessions.delete(sessionId);
    this.retiredSessions.set(sessionId, Date.now() / 1000 + this.leaseSeconds);
    return [cleaned, true];
  }
}
