// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The `lumina-web` IndexedDB database.
 *
 * To add a store, add it to `STORES` and increase `DB_VERSION`; missing stores and indexes are created
 * automatically. If existing records must change, add a step to `MIGRATIONS`. Never delete or rename a
 * store without moving its data in the same upgrade.
 */
import { OSError, registerError } from "./errors";

export const DB_NAME = "lumina-web";
export const DB_VERSION = 1;

interface StoreDefinition {
  keyPath?: string | string[];
  autoIncrement?: boolean;
  indexes?: Record<string, string | string[]>;
}

const STORES = {
  /** `{ key, value }`: settings, resource sources and other small JSON values. */
  kv: { keyPath: "key" },
  /** Files of the user's library, such as materials, LUTs and templates. See `user_files.ts`. */
  user_files: { keyPath: "path" },
  /** `{ path, time }`: when the entries of a material directory last changed. See `user_files.ts`. */
  material_dir_times: { keyPath: "path" },
  /** Generated files that can be downloaded from `/api/files/<id>`. See `api/file_registry.ts`. */
  files: { keyPath: "file_id", indexes: { session_id: "session_id", path: "path" } },
  /** Large rebuildable files in OPFS, by key. See `large_files.ts`. */
  large_files: { keyPath: "key", indexes: { path: "path" } },
  /** Cached public catalogs: `{ key, … }`. */
  catalog_cache: { keyPath: "key" },
  /** Contribution queue and drafts: `{ key, … }`. */
  contributions: { keyPath: "key" },
  /** Feedback tickets: `{ key, … }`. */
  feedback_tickets: { keyPath: "key", indexes: { created_at: "created_at" } },
  /** Installed Workshop modules and their state: `{ key, … }`. */
  workshop: { keyPath: "key" },
  /** JSON log lines: `{ id, time, text }`. */
  logs: { keyPath: "id", autoIncrement: true, indexes: { time: "time" } },
} satisfies Record<string, StoreDefinition>;

export type StoreName = keyof typeof STORES;

/** `MIGRATIONS[n]` changes existing records when upgrading from version n to n + 1. */
const MIGRATIONS: Record<number, (transaction: IDBTransaction) => void> = {};

/** Another tab with an older version of the app is still open, so the database was not changed. */
export class DatabaseBlockedError extends OSError {}
registerError("DatabaseBlockedError", DatabaseBlockedError);

/** There is not enough browser storage. Existing data was kept. */
export class StorageQuotaError extends OSError {}
registerError("StorageQuotaError", StorageQuotaError);

export function toStorageError(error: unknown): Error {
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return new StorageQuotaError(28, "No space left on device", null, { cause: error });
  }
  return error instanceof Error ? error : new OSError(String(error));
}

export function upgradeSchema(
  database: IDBDatabase,
  transaction: IDBTransaction,
  oldVersion: number,
  newVersion: number,
  stores: Record<string, StoreDefinition> = STORES,
  migrations = MIGRATIONS,
): void {
  for (const [name, definition] of Object.entries(stores)) {
    const store = database.objectStoreNames.contains(name)
      ? transaction.objectStore(name)
      : database.createObjectStore(name, {
          keyPath: definition.keyPath,
          autoIncrement: definition.autoIncrement ?? false,
        });
    for (const [index, keyPath] of Object.entries(definition.indexes ?? {})) {
      if (!store.indexNames.contains(index)) store.createIndex(index, keyPath);
    }
  }
  if (oldVersion > 0) {
    for (let version = oldVersion; version < newVersion; version++) migrations[version]?.(transaction);
  }
}

let opened: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let abandoned = false;
    request.onupgradeneeded = (event) => {
      // The request stays pending after we report `blocked`. Keep the old version when it finally runs.
      if (abandoned) request.transaction!.abort();
      else upgradeSchema(request.result, request.transaction!, event.oldVersion, DB_VERSION);
    };
    request.onblocked = () => {
      // Do not close the other tab's connection: it may be saving data.
      abandoned = true;
      reject(new DatabaseBlockedError(
        "旧版本的 Lumina-Web 仍在另一个标签页中打开。请保存并关闭其他标签页，然后重新加载。 / " +
          "An older version of Lumina-Web is open in another tab. Save and close the other tabs, then reload.",
      ));
    };
    request.onsuccess = () => {
      const database = request.result;
      if (abandoned) return database.close();
      database.onclose = () => {
        opened = null;
      };
      resolve(database);
    };
    request.onerror = (event) => {
      event.preventDefault();
      reject(toStorageError(request.error));
    };
  });
  opened.catch(() => {
    opened = null;
  });
  return opened;
}

/**
 * Open the database without creating or upgrading it. The service worker uses this, so that it never holds
 * up an upgrade. Returns null if the database does not exist yet. The caller must close it.
 */
export function openExistingDatabase(): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction!.abort();
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = (event) => {
      event.preventDefault();
      if (missing) resolve(null);
      else reject(toStorageError(request.error));
    };
  });
}

/** Typed promise helpers for one IndexedDB transaction. */
export class Transaction {
  constructor(private readonly transaction: IDBTransaction) {}

  private request<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(toStorageError(request.error));
    });
  }

  get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    return this.request(this.transaction.objectStore(store).get(key) as IDBRequest<T | undefined>);
  }

  getAll<T>(store: StoreName, range?: IDBKeyRange | null, index?: string, count?: number): Promise<T[]> {
    const source = this.transaction.objectStore(store);
    return this.request((index ? source.index(index) : source).getAll(range, count) as IDBRequest<T[]>);
  }

  getAllKeys(store: StoreName, range?: IDBKeyRange | null, index?: string): Promise<IDBValidKey[]> {
    const source = this.transaction.objectStore(store);
    return this.request((index ? source.index(index) : source).getAllKeys(range));
  }

  put(store: StoreName, value: unknown): Promise<IDBValidKey> {
    return this.request(this.transaction.objectStore(store).put(value));
  }

  delete(store: StoreName, key: IDBValidKey | IDBKeyRange): Promise<undefined> {
    return this.request(this.transaction.objectStore(store).delete(key));
  }
}

export async function runTransaction<T>(
  database: IDBDatabase,
  stores: StoreName | StoreName[],
  mode: IDBTransactionMode,
  fn: (transaction: Transaction) => T | Promise<T>,
): Promise<T> {
  const options: IDBTransactionOptions = mode === "readwrite" ? { durability: "strict" } : {};
  const transaction = database.transaction(stores, mode, options);
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(toStorageError(transaction.error ?? new OSError("Transaction aborted")));
  });
  let result: T;
  try {
    result = await fn(new Transaction(transaction));
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // It already aborted because a request failed.
    }
    await done.catch(() => undefined);
    throw error;
  }
  await done;
  return result;
}

/**
 * Run one atomic transaction. All writes are kept only if `fn` succeeds and the transaction completes.
 * Inside `fn`, only await `Transaction` methods. Anything else, including reading a Blob, ends the transaction.
 */
export async function transaction<T>(
  stores: StoreName | StoreName[],
  mode: IDBTransactionMode,
  fn: (transaction: Transaction) => T | Promise<T>,
): Promise<T> {
  return runTransaction(await openDatabase(), stores, mode, fn);
}

/** Open the database early, so that startup fails before the interface is shown. */
export async function initializeDatabase(): Promise<void> {
  await openDatabase();
}

/** Close this thread's connection. Used by tests. */
export async function closeDatabase(): Promise<void> {
  const current = opened;
  opened = null;
  (await current?.catch(() => null))?.close();
}

export async function getValue<T>(key: string): Promise<T | undefined> {
  const row = await transaction("kv", "readonly", (tx) => tx.get<{ value: T }>("kv", key));
  return row?.value;
}

export async function setValue(key: string, value: unknown): Promise<void> {
  await transaction("kv", "readwrite", (tx) => tx.put("kv", { key, value }));
}

/** All string keys that start with `prefix`. */
export function prefixRange(prefix: string): IDBKeyRange | null {
  return prefix === "" ? null : IDBKeyRange.bound(prefix, `${prefix}￿`, false, true);
}

/** Run `fn` while this browser tab holds a lock shared by all tabs. */
export function withLock<T>(name: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  return navigator.locks.request(`lumina-web:${name}`, options, fn) as Promise<T>;
}

/** Like `withLock`, but returns null without waiting if another holder has the lock. */
export function tryLock<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  return navigator.locks.request(`lumina-web:${name}`, { ifAvailable: true }, async (lock) =>
    lock === null ? null : fn(),
  ) as Promise<T | null>;
}
