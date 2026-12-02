// SPDX-License-Identifier: AGPL-3.0-only
// Expected behaviour: upstream api/session_store.py, api/file_registry.py, api/editor_commit.py, api/routers/session.py.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import * as commit from "../src/api/editor_commit";
import { FileRegistry, type FileEntry } from "../src/api/file_registry";
import { SessionStore } from "../src/api/session_store";
import {
  closeDatabase, DB_NAME, DB_VERSION, getValue, setValue, transaction, upgradeSchema,
} from "../src/engine/db";
import { OSError, deserializeError, serializeError } from "../src/engine/errors";
import { deleteLargeFile, publishLargeFile, readLargeFile } from "../src/engine/large_files";
import { sessionLocks } from "../src/engine/session_lock";
import {
  ShortWriteError, cleanupAbandonedFiles, fileExists, getEngineId, holdFile, newTempPath, openFileWriter, readFileBytes, removeFile,
  setEngineId, writeFile,
} from "../src/engine/storage";
import { changeUserFiles, getUserFile, listUserFiles, readUserFileText } from "../src/engine/user_files";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
});

afterEach(async () => {
  vi.useRealTimers();
  await transaction(["files", "large_files", "user_files", "kv"], "readwrite", async (tx) => {
    for (const store of ["files", "large_files", "user_files", "kv"] as const) {
      for (const key of await tx.getAllKeys(store)) await tx.delete(store, key);
    }
  });
});

const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

describe("SessionStore", () => {
  it("renews leases, retires closed sessions and does not reuse their IDs", async () => {
    const store = new SessionStore(10);
    const id = store.create("a");
    advance(9);
    expect(store.touch(id)).toBe(Date.now() / 1000 + 10);
    advance(9);
    expect(await store.cleanupExpired()).toEqual([]);
    advance(1);
    expect(await store.cleanupExpired()).toEqual(["a"]);
    store.put("a", "late", 1);
    expect(store.get("a")).toBeNull();
    expect(store.create("a")).not.toBe("a");
    expect(store.getRegistryCleanupCandidateSessionIds()).toEqual(["a"]);
    advance(10);
    expect(store.create("a")).toBe("a");
  });

  it("creates a missing session on put and compares revisions before replacing a value", () => {
    const store = new SessionStore();
    store.put("s", "cache", { meta: { revision: 1 } });
    const options = { revisionPath: ["meta", "revision"], expectedRevision: 1 };
    expect(store.compareAndSet("s", "cache", { meta: { revision: 2 } }, options)).toBe(true);
    expect(store.compareAndSet("s", "cache", {}, options)).toBe(false);
    expect(store.compareAndSet("s", "cache", {}, { revisionPath: [], expectedRevision: 1 })).toBe(false);
    expect(store.compareAndSet("missing", "cache", {}, options)).toBe(false);
  });

  it("copies containers but not arrays in a snapshot", () => {
    const store = new SessionStore();
    const array = new Uint8Array([1]);
    const shared = { list: [1] };
    store.put("s", "data", { array, first: shared, second: shared });
    const snapshot = store.getSnapshot("s")!;
    expect(snapshot.data).not.toBe(store.get("s")!.data);
    expect(snapshot.data.array).toBe(array);
    expect(snapshot.data.first).toBe(snapshot.data.second);
    expect(snapshot.data.first.list).not.toBe(shared.list);
  });

  it("copies an own __proto__ key as a key and keeps the prototype", () => {
    const store = new SessionStore();
    const data = JSON.parse('{"__proto__": {"polluted": true}, "list": [{"__proto__": {"x": 1}}]}') as Record<string, unknown>;
    store.put("s", "project", data);
    const snapshot = store.getSnapshot("s")!.project as Record<string, unknown>;
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
    expect(Object.keys(snapshot)).toEqual(["__proto__", "list"]);
    expect(Object.getOwnPropertyDescriptor(snapshot, "__proto__")!.value).toEqual({ polluted: true });
    expect((snapshot as { polluted?: unknown }).polluted).toBeUndefined();
    const item = (snapshot.list as Record<string, unknown>[])[0];
    expect(Object.getPrototypeOf(item)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(item, "__proto__")!.value).toEqual({ x: 1 });
    expect(Object.getOwnPropertyDescriptor(snapshot, "__proto__")!.value).not.toBe(Object.getOwnPropertyDescriptor(data, "__proto__")!.value);
  });

  it("keeps a closing session until its busy temporary file can be deleted", async () => {
    const store = new SessionStore();
    const id = store.create();
    const [busy, kept, other] = [await writeFile("1"), await writeFile("2"), await writeFile("3")];
    for (const path of [busy, kept, other]) store.registerTempFile(id, path);
    const release = await holdFile(busy);
    expect(await store.closeExcept(id, new Set([kept]))).toBe(1);
    expect(store.exists(id)).toBe(false);
    expect(store.getInactiveSessionIds()).toEqual([id]);
    release();
    await vi.waitFor(async () => expect(await store.closeExcept(id, new Set([kept]))).toBe(1));
    expect(store.getInactiveSessionIds()).toEqual([]);
    expect([await fileExists(busy), await fileExists(kept), await fileExists(other)]).toEqual([false, true, false]);
  });
});

describe("FileRegistry", () => {
  const registry = new FileRegistry();

  it("renews a TTL on use and deletes expired files", async () => {
    const id = await registry.registerBytes("s", "data", "preview.png", { ttlSeconds: 10, purpose: "preview" });
    const entry = (await registry.getEntry(id))!;
    expect(entry).toMatchObject({ lifecycle: "ephemeral", is_public: true, purpose: "preview", session_id: "s" });
    expect(entry.path.endsWith(".png")).toBe(true);
    advance(9);
    expect(await registry.resolve(id)).toEqual({ path: entry.path, filename: "preview.png" });
    advance(9);
    expect(await registry.cleanupExpired()).toBe(0);
    advance(1);
    expect(await registry.resolve(id)).toBeNull();
    expect(await registry.getEntry(id)).toBeNull();
    expect(await fileExists(entry.path)).toBe(false);
  });

  it("forgets an entry whose file is missing", async () => {
    const id = await registry.registerBytes("s", "data", "a.bin");
    await removeFile((await registry.getEntry(id))!.path);
    expect(await registry.resolve(id)).toBeNull();
    expect(await registry.getEntry(id)).toBeNull();
  });

  it("keeps detached files when their session is cleaned", async () => {
    const [kept, removed, other] = await Promise.all([
      registry.registerBytes("s", "1", "kept.3mf"),
      registry.registerBytes("s", "2", "removed.png"),
      registry.registerBytes("other", "3", "other.png"),
    ]);
    expect(await registry.detachFiles([kept, "missing"], 60)).toBe(1);
    expect(await registry.cleanupSession("s")).toBe(1);
    expect(await registry.getEntry(removed)).toBeNull();
    expect(await registry.getEntry(other)).not.toBeNull();
    expect(await registry.getEntry(kept)).toMatchObject({ session_id: null, lifecycle: "ephemeral", ttl_seconds: 60 });
  });

  it("expires a session file that could not be deleted, then retries", async () => {
    const id = await registry.registerBytes("s", "1", "a.3mf");
    const release = await holdFile((await registry.getEntry(id))!.path);
    expect(await registry.cleanupSession("s")).toBe(0);
    expect((await registry.getEntry(id))!.expires_at).toBe(Date.now() / 1000);
    release();
    await vi.waitFor(async () => expect(await registry.cleanupExpired()).toBe(1));
  });

  it("deletes session files of stopped engines but keeps their downloads", async () => {
    const own = await registry.registerBytes("s", "1", "own.png");
    const current = getEngineId();
    setEngineId("stopped-engine");
    const bound = await registry.registerBytes("old", "2", "bound.png");
    const download = await registry.registerBytes("old", "3", "download.3mf", { ttlSeconds: 60 });
    const abandoned = await writeFile("4");
    await publishLargeFile("cache/a", await writeFile("5"));
    setEngineId(current);
    const unregistered = await writeFile("6");

    expect(await registry.cleanupExpired()).toBe(1);
    await cleanupAbandonedFiles();
    expect(await registry.getEntry(bound)).toBeNull();
    expect(await registry.resolve(own)).not.toBeNull();
    expect(await registry.resolve(download)).not.toBeNull();
    expect(await (await readLargeFile("cache/a"))!.file.text()).toBe("5");
    expect(await fileExists(abandoned)).toBe(false);
    expect(await fileExists(unregistered)).toBe(true);
  });
});

describe("files and library", () => {
  it("makes files available only after they are closed", async () => {
    const writer = await openFileWriter(newTempPath(".3mf"));
    writer.write(new Uint8Array([1, 2]));
    expect(await fileExists(writer.path)).toBe(false);
    writer.write(new Uint8Array([3]).buffer);
    expect(await writer.close()).toBe(3);
    expect([...await readFileBytes(writer.path)]).toEqual([1, 2, 3]);
    await expect(writeFile("x", "/../../a")).resolves.toMatch(/^[\w-]+\/[\w-]+$/);
    await expect(fileExists("../secret")).rejects.toBeInstanceOf(OSError);
  });

  it("switches a large file before deleting the previous one", async () => {
    const first = await publishLargeFile("cache/a", await writeFile("old"), { version: 1 });
    await publishLargeFile("cache/a", await writeFile("new"), { version: 2 });
    const current = (await readLargeFile("cache/a"))!;
    expect([current.record.meta, await current.file.text()]).toEqual([{ version: 2 }, "new"]);
    expect(await fileExists(first.path)).toBe(false);
    await expect(publishLargeFile("cache/a", newTempPath())).rejects.toBeInstanceOf(OSError);
    expect(await readLargeFile("cache/a")).not.toBeNull();
    expect(await deleteLargeFile("cache/a")).toBe(true);
    expect(await deleteLargeFile("cache/a")).toBe(false);
  });

  it("changes library files in one transaction", async () => {
    await changeUserFiles(async (files) => {
      await files.write("materials/a/material.json", "一");
      await files.write("materials/ab/material.json", "other");
    });
    await expect(changeUserFiles(async (files, tx) => {
      await files.moveDirectory("materials/a", "materials/_old/a");
      await files.write("materials/a/material.json", "changed");
      await tx.put("kv", { key: "state", value: 1 });
      throw new Error("stop");
    }, "kv")).rejects.toThrow("stop");
    expect(await readUserFileText("materials/a/material.json")).toBe("一");
    expect(await getValue("state")).toBeUndefined();

    await changeUserFiles((files) => files.moveDirectory("materials/a", "materials/_old/a"));
    expect((await listUserFiles("materials")).map((file) => file.path)).toEqual([
      "materials/_old/a/material.json", "materials/ab/material.json",
    ]);
    expect(await getUserFile("materials/a/material.json")).toBeUndefined();
    await expect(changeUserFiles((files) => files.moveDirectory("materials/ab", "materials/_old/a")))
      .rejects.toThrow("Directory not empty");
    await expect(changeUserFiles((files) => files.write("materials/../x", "1"))).rejects.toThrow("Invalid user file path");
  });

  it("keeps existing records when a newer version adds stores", async () => {
    await setValue("settings", { theme: "dark" });
    await closeDatabase();
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION + 1);
      request.onupgradeneeded = (event) => upgradeSchema(
        request.result, request.transaction!, event.oldVersion, DB_VERSION + 1,
        { kv: { keyPath: "key" }, added: { keyPath: "id", indexes: { name: "name" } } },
        { [DB_VERSION]: (tx) => tx.objectStore("kv").put({ key: "migrated", value: true }) },
      );
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error as Error);
    });
    const rows = await new Promise((resolve) => {
      const request = database.transaction("kv").objectStore("kv").getAll();
      request.onsuccess = () => resolve(request.result);
    });
    expect(rows).toEqual([{ key: "migrated", value: true }, { key: "settings", value: { theme: "dark" } }]);
    expect(database.objectStoreNames.contains("added")).toBe(true);
    database.close();

    // An older app must not change a newer database. Remove it so later tests start from this version.
    await expect(getValue("settings")).rejects.toMatchObject({ name: "VersionError" });
    await new Promise((resolve) => {
      indexedDB.deleteDatabase(DB_NAME).onsuccess = resolve;
    });
  });
});

describe("session locks", () => {
  it("runs waiting code in order and supports nested use", async () => {
    const lock = sessionLocks();
    const events: string[] = [];
    const first = lock("s").run(async (held) => {
      events.push("first");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await lock("s").run(() => events.push("nested"), held);
      throw new Error("failed");
    });
    const second = lock("s").run(() => events.push("second"));
    await lock("other").run(() => events.push("other"));
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(events).toEqual(["first", "other", "nested", "second"]);
  });
});

describe("editor commits", () => {
  it("records receipts, rejects replays and keeps the latest 64", () => {
    const store = new SessionStore();
    const id = store.create();
    const data = store.get(id)!;
    const begin = (operationId: string) =>
      commit.beginEditorCommit(id, store, data, { operationId, operation: "replace" });
    expect(begin(" op ")).toBe("op");
    expect(() => begin("op")).toThrow("Editor operation 'op' already has status 'pending'");
    expect(commit.advanceEditorContentRevision(id, store, data)).toBe(1);
    const receipt = commit.publishEditorCommit(id, store, data, {
      operationId: "op",
      result: { preview_url: "/x", color_layers: [1], free_color_set: ["a"], mask: new Uint8Array(1), can_undo: null },
    });
    expect(receipt).toMatchObject({
      operation: "replace", status: "committed", editor_content_revision: 1, selection_revision: null,
      result: { preview_url: "/x", free_color_set: ["a"], can_undo: null },
    });
    expect(Object.keys(receipt.result!)).not.toContain("color_layers");
    expect(commit.failEditorCommit(id, store, data, { operationId: "new", errorType: "ValueError" }))
      .toMatchObject({ operation: "unknown", status: "failed", error_type: "ValueError" });
    for (let index = 0; index < 64; index++) {
      advance(1);
      begin(`later-${index}`);
    }
    expect(Object.keys(data[commit.EDITOR_COMMIT_RECEIPTS_KEY] as object)).toHaveLength(64);
    expect(commit.getEditorCommitReceipt(data, "op")).toBeNull();
    expect(() => begin("x".repeat(129))).toThrow("editor operation id is too long");
  });
});

describe("app", () => {
  async function call(method: string, url: string, json?: unknown, headers: Record<string, string> = {}) {
    const { pathname, searchParams } = new URL(url, "http://localhost");
    const response = await handleRequest({
      method, path: pathname, query: searchParams,
      headers: new Headers({ "content-type": "application/json", ...headers }),
      body: json === undefined ? null : { kind: "text", text: JSON.stringify(json) },
      signal: new AbortController().signal,
    });
    const text = await new Blob(response.body === null ? [] : [response.body]).text();
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) as unknown };
  }

  it("answers health, heartbeat and errors like upstream", async () => {
    const health = await call("GET", "/api/health", undefined, { "x-request-id": "abc" });
    expect(health.headers.get("x-request-id")).toBe("abc");
    expect(health.json()).toMatchObject({
      status: "ok", service: "lumina-studio", desktop_instance_id: null, version: "2.0",
      worker_pool: { healthy: false },
    });
    const missing = await call("POST", "/api/session/heartbeat", { session_id: "none" });
    expect([missing.status, missing.json()]).toEqual([404, { detail: "Session not found" }]);
    const invalid = await call("POST", "/api/session/close", {});
    expect([invalid.status, invalid.json()]).toEqual([
      422, { detail: [{ loc: ["body", "session_id"], msg: "Field required", type: "missing" }] },
    ]);
    expect((await call("GET", "/api/nothing")).status).toBe(501);
    const log = await call("POST", "/api/client-log", { label: "x", details: { a: [1] } });
    expect(log.json()).toEqual({ ok: true });
  });

  it("closes a session but keeps its download for one hour", async () => {
    const session = sessionStore.create();
    const keep = await fileRegistry.registerBytes(session, "3mf", "模型.3mf");
    const preview = await fileRegistry.registerBytes(session, "png", "preview.png");
    const hidden = await fileRegistry.registerBytes(session, "x", "hidden.bin", { isPublic: false });
    expect((await call("GET", `/api/files/${preview}`)).text).toBe("png");
    expect((await call("GET", `/api/files/${hidden}`)).status).toBe(404);
    const closed = await call("POST", "/api/session/close", { session_id: session, keep_file_ids: [keep, "none"] });
    expect(closed.json()).toEqual({ status: "ok", cleaned_files: 2 });
    expect((await call("GET", `/api/files/${preview}`)).json()).toEqual({ detail: "File not found or expired" });
    const download = await call("GET", `/api/files/${keep}`);
    expect([download.status, download.text]).toEqual([200, "3mf"]);
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=utf-8''%E6%A8%A1%E5%9E%8B.3mf");
    advance(3600);
    expect((await call("GET", `/api/files/${keep}`)).status).toBe(404);
  });

  it("does not serve a session file after its lease ended", async () => {
    const entry: Partial<FileEntry> = { lifecycle: "session_bound" };
    const id = await fileRegistry.registerBytes("never-created", "x", "a.png");
    expect(await fileRegistry.getEntry(id)).toMatchObject(entry);
    expect((await call("GET", `/api/files/${id}`)).status).toBe(404);
  });
});

describe("ShortWriteError", () => {
  it("is an OSError without errno, with the text of NumPy and its counts, also after a Worker", () => {
    const error = deserializeError(structuredClone(serializeError(new ShortWriteError(16, 3))));
    expect(error).toBeInstanceOf(ShortWriteError);
    expect(error).toBeInstanceOf(OSError);
    expect(error).toMatchObject({ message: "16 requested and 3 written", errno: null, requested: 16, written: 3 });
  });
});
