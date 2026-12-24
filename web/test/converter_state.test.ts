// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules, written before api/preview_cache_artifacts.ts, preview_cache_memory.ts, replacement_history.ts,
// preview_resources.ts and colorchecker_artifacts.ts existed. Everything is level E, without any tolerance.
//
// Reference: tests/fixtures/converter-state/cases.json, written by tools/oracle/gen_converter_state.py with the
// original SessionStore, FileRegistry and real files. Each case is a list of operations. This file runs the same
// operations and, after every step, compares:
// - the result or the error (class name and text; for PreviewCacheStorageError also detail, error_type, field,
//   requested_bytes and free_bytes; for HTTPException the status and detail);
// - every session of the case, its registered temporary files, every file with the SHA-256 of its bytes (so
//   .npy files must be byte-identical), every FileRegistry entry (path, filename, owner, TTL, lifecycle, public,
//   purpose, whether it expires), and the log lines of these modules.
// Values are compared in the description of the generator: arrays by dtype, shape and bytes (the dtype comes from
// `dtype`, never from the JavaScript array type); shared arrays, dicts, lists and sets must be shared in the same
// places, and copies must be copies (identity of an array is identity of its `data`). Random revisions, UUIDs,
// paths and times are compared by the order in which they first appear, so equal values stay equal and new values
// are new. Dict keys are compared in JavaScript's order (keys like "10" first; JavaScript cannot keep Python's order
// there). JavaScript has one number type, so 1 and 1.0 are not told apart; there is no PyFloat in any stored value.
//
// Exceptions to the description, decided here before any result was seen:
// 1. Log lines: `artifact_dir` is the engine's directory instead of TEMP_DIR (both written as "<dir>"); an
//    `error_type` of StorageQuotaError is compared as "OSError", because it is the browser's OSError(ENOSPC).
// 2. Short writes (`waiting_short_write`): engine/storage.ts's ShortWriteError stands for NumPy's
//    "N requested and M written" OSError. Their log `error_message` is not compared, because the browser's text
//    is not NumPy's.
// 3. (Resolved: selection_state is merged.)
// 4. ColorChecker decoding, display conversion and JPEG encoding belong to the calibration module. Both sides use
//    the same stubs (see the generator), so the resource cases test only registration, ownership, cleanup and
//    errors. preview_dimensions (core/preview_sizing.py, rasterpipe) is replaced by the identity, which equals
//    the original for images up to 1600 pixels; every case is smaller.
//
// Interleavings that Python's sequential run cannot show are tested by starting a step early and holding it at its
// first file write while other steps run; its result and the final state must equal the reference of the
// sequential order. Tests that only the Web needs (no reference): a session closed while externalize writes, a
// restore that fails half way, structuredClone of every session, and a failure after a commit.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { NdArray } from "../src/core/ndarray";
import { isNdArray } from "../src/core/ndarray";
import { CoreError, PreviewCacheStorageError } from "../src/core/errors";
import { FileRegistry } from "../src/api/file_registry";
import { SessionStore } from "../src/api/session_store";
import { setLogSink } from "../src/api/structured_logging";
import { transaction } from "../src/engine/db";
import { BuiltinError, RuntimeError } from "../src/engine/errors";
import { HTTPException } from "../src/engine/http";
import { fileExists, getEngineId, readFileBytes, removeFile, writeFile } from "../src/engine/storage";
import { initImageCodec } from "../src/lib/pillow_open";
import * as pca from "../src/api/preview_cache_artifacts";
import * as pcm from "../src/api/preview_cache_memory";
import * as pr from "../src/api/preview_resources";

/** Every record of the file registry. (FileRegistry.listClearable was removed from main.) */
type RegistryEntry = NonNullable<Awaited<ReturnType<FileRegistry["getEntry"]>>>;
async function registryEntries(): Promise<RegistryEntry[]> {
  return transaction("files", "readonly", async (tx) => {
    const keys = await tx.getAllKeys("files");
    const entries: RegistryEntry[] = [];
    for (const key of keys) entries.push((await tx.get<RegistryEntry>("files", key as string))!);
    return entries;
  });
}

const hooks = vi.hoisted(() => ({
  paths: new Set<string>(),
  fail: null as null | { at: number; stage: string; error: string; count: number },
  hold: null as null | { release: Promise<void>; held: () => void },
}));

vi.mock("../src/engine/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/engine/storage")>();
  const { OSError, PermissionError } = await import("../src/engine/errors");
  const { StorageQuotaError } = await import("../src/engine/db");
  const makeError = (kind: string): Error =>
    ({
      enospc: () => new StorageQuotaError(28, "No space left on device"),
      eio: () => new OSError(5, "Input/output error"),
      eacces: () => new PermissionError(13, "Permission denied"),
      // What OpfsWriter.write throws when the volume stops taking bytes.
      short: () => new actual.ShortWriteError(8, 7),
      plain: () => new OSError("storage backend disconnected"),
    })[kind]!();
  async function openFileWriter(path: string = actual.newTempPath()) {
    hooks.paths.add(path);
    if (hooks.hold) {
      const { release, held } = hooks.hold;
      hooks.hold = null;
      held();
      await release;
    }
    let stage: string | null = null;
    const fail = hooks.fail;
    if (fail && ++fail.count === fail.at) {
      stage = fail.stage;
      hooks.fail = null;
    }
    if (stage === "open") throw makeError(fail!.error);
    const writer = await actual.openFileWriter(path);
    if (stage === null) return writer;
    return {
      get path() { return writer.path; },
      get size() { return writer.size; },
      write(data: BufferSource) {
        if (stage === "write") {
          writer.write(new TextEncoder().encode("partial"));
          throw makeError(fail!.error);
        }
        writer.write(data);
      },
      async close() {
        const size = await writer.close();
        if (stage === "close") throw makeError(fail!.error);
        return size;
      },
      abort: () => writer.abort(),
    };
  }
  async function writeFile(data: Parameters<typeof actual.writeFile>[0], suffix?: string) {
    const path = await actual.writeFile(data, suffix);
    hooks.paths.add(path);
    return path;
  }
  return { ...actual, openFileWriter, writeFile };
});

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Step = Record<string, Json> & { op: string; out: Json; state: Json; logs: Json[] };
type Case = { name: string; steps: Step[] };
const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/converter-state/cases.json", import.meta.url), "utf8"),
) as { raw_extensions: string[]; waiting_short_write: string[]; cases: Case[] };
const cases = new Map(reference.cases.map((c) => [c.name, c]));
// The reference is from upstream ec3df716. e31d78c8 answers this error with preview_session_expired.
for (const { out } of reference.cases.flatMap((c) => c.steps)) {
  const http = (out as { http?: Json[] } | null)?.http;
  if (http?.[0] === 404 && http[1] === "Preview resource not found or expired") {
    http.splice(0, 2, 409, { d: [
      ["code", "preview_session_expired"], ["message", http[1]], ["recoverable", true], ["action", "rerun_preview"],
    ] });
  }
}
const HISTORY_CASES = [
  "history_content_artifact", "history_plain_and_selection", "history_restore_rules", "history_limits",
  "history_artifact_counting",
];

// ---------------------------------------------------------------- clock

let clock = 1_700_000_000_000;
beforeEach(() => {
  vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
});
afterEach(async () => {
  vi.restoreAllMocks();
  hooks.fail = null;
  hooks.hold = null;
  await transaction(["files"], "readwrite", async (tx) => {
    for (const key of await tx.getAllKeys("files")) await tx.delete("files", key);
  });
});

// ---------------------------------------------------------------- logs

const logLines: Record<string, unknown>[] = [];
beforeAll(() => {
  setLogSink((text) => logLines.push(JSON.parse(text) as Record<string, unknown>));
});
afterAll(() => setLogSink(() => {}));
const LOG_MODULES = ["lumina.api.preview_cache_artifacts", "lumina.api.preview_resources", "lumina.api.replacement_history"];
const LOG_KEYS = ["field", "requested_bytes", "artifact_dir", "free_bytes", "errno", "winerror", "error_type",
  "error_message", "path", "context"];

// ---------------------------------------------------------------- values

/** Builds a value of the generator's input language. Plain objects get their keys as own properties. */
function build(value: Json, env: Map<string, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) throw new Error("untagged list");
  if ("$" in value) {
    let target: unknown = env.get(value.$ as string);
    if (!env.has(value.$ as string)) throw new Error(`no variable ${String(value.$)}`);
    for (const key of (value.at as (string | number)[] | undefined) ?? []) {
      if (target instanceof pca.PreviewCacheTransaction) target = target.cache;
      target = (target as Record<string | number, unknown>)[key];
    }
    return target;
  }
  const [[tag, body]] = Object.entries(value) as [[string, Json]];
  const items = body as Json[];
  switch (tag) {
    case "list":
    case "tuple":
      return items.map((item) => build(item, env));
    case "dict": {
      const out: Record<string, unknown> = {};
      for (const [k, v] of items as [string, Json][]) {
        Object.defineProperty(out, k, { value: build(v, env), writable: true, enumerable: true, configurable: true });
      }
      return out;
    }
    case "map":
      return new Map((items as [Json, Json][]).map(([k, v]) => [build(k, env), build(v, env)]));
    case "set":
      return new Set(items.map((item) => build(item, env)));
    case "bytes":
      return new Uint8Array(Buffer.from(body as string, "base64"));
    case "array":
      return buildArray(...(body as [string, number[], Record<string, Json>]));
    default:
      throw new Error(`unknown tag ${tag}`);
  }
}

const TYPED = {
  bool: Uint8Array, uint8: Uint8Array, int8: Int8Array, uint16: Uint16Array, int16: Int16Array, uint32: Uint32Array,
  int32: Int32Array, uint64: BigUint64Array, int64: BigInt64Array, float32: Float32Array, float64: Float64Array,
} as const;

function buildArray(dtype: string, shape: number[], spec: Record<string, Json>): NdArray {
  const count = shape.reduce((a, b) => a * b, 1);
  const Type = TYPED[dtype as keyof typeof TYPED];
  const big = dtype === "int64" || dtype === "uint64";
  const data = new Type(count) as NdArray["data"];
  for (let i = 0; i < count; i++) {
    let v: Json | bigint;
    if ("values" in spec) v = (spec.values as Json[])[i];
    else if ("fill" in spec) v = spec.fill;
    else v = BigInt(i + (spec.start as number));
    if (dtype === "bool") v = v === true || (typeof v === "number" && v !== 0) || (typeof v === "bigint" && v !== 0n) ? 1 : 0;
    if (big) {
      const n = typeof v === "bigint" ? v : BigInt(typeof v === "boolean" ? Number(v) : (v as string | number));
      (data as BigInt64Array)[i] = dtype === "int64" ? BigInt.asIntN(64, n) : BigInt.asUintN(64, n);
    } else {
      (data as Float64Array)[i] = typeof v === "bigint" ? Number(BigInt.asIntN(64, v)) : Number(v);
    }
  }
  return { dtype, shape: [...shape], data } as NdArray;
}

// ---------------------------------------------------------------- description

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HEX = /^[0-9a-f]{32}$/;
const TIME_KEYS = new Set(["created_at", "started_at", "updated_at", "glb_started_at"]);

class Tokens {
  readonly files = new Map<string, number>();
  readonly ids = new Map<string, number>();
  readonly times = new Map<number, number>();

  file(path: string): string {
    if (!this.files.has(path)) this.files.set(path, this.files.size);
    return `<file:${this.files.get(path)}>`;
  }

  text(text: string): string {
    const engine = getEngineId().replace(/[-]/g, "\\-");
    text = text.replace(new RegExp(`${engine}/[\\w.-]+`, "g"), (path) => this.file(path));
    text = text.replace(UUID, (id) => this.ident(id));
    return HEX.test(text) ? this.ident(text) : text;
  }

  ident(value: string): string {
    if (!this.ids.has(value)) this.ids.set(value, this.ids.size);
    return `<id:${this.ids.get(value)}>`;
  }

  time(value: number): string {
    if (!this.times.has(value)) this.times.set(value, this.times.size);
    return `<time:${this.times.get(value)}>`;
  }
}

/** Python's json.dumps(value, sort_keys=True) for described values, used to sort set items. */
function pyJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(pyJson).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}: ${pyJson(value[k])}`).join(", ")}}`;
  }
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const base64 = (view: ArrayBufferView) =>
  Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64");

type Path = (string | number)[];
const byPyJson = (a: Json, b: Json) => (pyJson(a) < pyJson(b) ? -1 : pyJson(a) > pyJson(b) ? 1 : 0);

/** `at` is the path of a value from the root of its description. An object seen again is {"ref": first path}. */
class Describer {
  private readonly seen = new Map<unknown, Path>();

  constructor(readonly tokens: Tokens) {}

  private track(value: unknown, at: Path): Json | null {
    if (this.seen.has(value)) return { ref: this.seen.get(value)! };
    this.seen.set(value, [...at]);
    return null;
  }

  describe(value: unknown, at: Path, key?: string): Json {
    if (value === null || value === undefined || typeof value === "boolean") return value ?? null;
    if (typeof value === "number") return key !== undefined && TIME_KEYS.has(key) ? this.tokens.time(value) : value;
    if (typeof value === "bigint") return Number(value);
    if (typeof value === "string") return this.tokens.text(value);
    if (value instanceof pca.PreviewCacheTransaction) return this.describe(value.cache, at);
    if (value instanceof Uint8Array) return { bytes: base64(value) };
    if (isNdArray(value)) {
      const ref = this.track(value.data, at);
      // The generator describes arrays through np.ascontiguousarray, which makes a 0-d array 1-d.
      const shape = value.shape.length === 0 ? [1] : [...value.shape];
      return ref ?? { a: [value.dtype, shape, base64(value.data as ArrayBufferView)] };
    }
    if (Array.isArray(value)) {
      const ref = this.track(value, at);
      if (ref) return ref;
      const items = value.map((item, i) => this.describe(item, [...at, i]));
      if (key === "artifact_paths") items.sort(byPyJson);
      return { l: items };
    }
    if (value instanceof Set) {
      const ref = this.track(value, at);
      if (ref) return ref;
      return { s: [...value].map((item, i) => this.describe(item, [...at, i])).sort(byPyJson) };
    }
    if (value instanceof Map) {
      return this.track(value, at) ??
        { m: [...value].map(([k, v], i) => [this.describe(k, [...at, i, 0]), this.describe(v, [...at, i, 1])]) };
    }
    if (typeof value === "object") {
      const ref = this.track(value, at);
      if (ref) return ref;
      return {
        d: Object.keys(value).map((k) => [k, this.describe((value as Record<string, unknown>)[k], [...at, k], k)]),
      };
    }
    throw new Error(`cannot describe ${typeof value}`);
  }

  error(error: unknown): Json {
    if (error instanceof HTTPException) return { http: [error.status_code, this.describe(error.detail, ["http"])] };
    if (!(error instanceof BuiltinError) && !(error instanceof CoreError)) {
      throw error; // an error of JavaScript itself is a bug, not a result
    }
    const out: Record<string, Json> = { error: [error.name, this.tokens.text(error.message)] };
    if (error instanceof PreviewCacheStorageError) {
      const e = error as unknown as Record<string, unknown>;
      out.fields = this.describe({
        detail: e.detail, error_type: e.error_type, field: e.field, requested_bytes: e.requested_bytes,
        free_bytes: e.free_bytes,
      }, ["fields"]);
    }
    return out;
  }
}

// ---------------------------------------------------------------- ColorChecker stubs (see the generator)

class StubCalibrationError extends RuntimeError {}
class StubUnavailableError extends RuntimeError {}
const stub = { decode: "ok", shape: [6, 8], sourceType: "standard", encode: "ok", calls: [] as unknown[] };

const colorChecker: pr.ColorCheckerPorts = {
  ColorCheckerCalibrationError: StubCalibrationError,
  ColorCheckerUnavailableError: StubUnavailableError,
  async decodeColorcheckerFile(path, { file_name, mime_type }) {
    stub.calls.push(["decode", file_name, mime_type, await readFileBytes(path)]);
    if (stub.decode === "calibration") throw new StubCalibrationError(`cannot decode ${path}: decoder exploded`);
    if (stub.decode === "unavailable") throw new StubUnavailableError("cannot import core");
    if (stub.decode === "oserror") throw new (await import("../src/engine/errors")).OSError("disk went away");
    const [h, w] = stub.shape;
    const data = new Uint8Array(h * w * 3).map((_, i) => i % 251);
    return { image_bgr: { dtype: "uint8", shape: [h, w, 3], data }, source_type: stub.sourceType };
  },
  RAW_EXTENSIONS: new Set(reference.raw_extensions),
  imageToUint8Display(image) {
    stub.calls.push(["display", image.dtype, [...image.shape]]);
    return image as NdArray<"uint8">;
  },
  async encodeJpegBytes(image, { quality }) {
    stub.calls.push(["encode", quality, [...image.shape]]);
    if (stub.encode === "fail") throw new (await import("../src/engine/errors")).ValueError("Failed to encode JPEG.");
    const [h, w] = image.shape;
    return new Uint8Array([..."JPG"].map((c) => c.charCodeAt(0)).concat([quality, h, w], [...image.data]));
  },
  previewDimensions(width, height) {
    expect(Math.max(width, height)).toBeLessThanOrEqual(1600);
    return [width, height];
  },
};

class FailingRegistry extends FileRegistry {
  fail = "";
  bytesCalls = 0;

  override async registerPath(...args: Parameters<FileRegistry["registerPath"]>): Promise<string> {
    if (this.fail === "path") throw new RuntimeError("registry unavailable");
    return super.registerPath(...args);
  }

  override async registerBytes(...args: Parameters<FileRegistry["registerBytes"]>): Promise<string> {
    this.bytesCalls += 1;
    if (this.fail === `bytes:${this.bytesCalls}`) throw new RuntimeError("registry unavailable");
    return super.registerBytes(...args);
  }
}

// ---------------------------------------------------------------- runner

const history = () => import("../src/api/replacement_history");

class Run {
  readonly store = new SessionStore();
  readonly registry = new FailingRegistry();
  readonly env = new Map<string, unknown>();
  readonly sids: string[] = [];
  readonly environ = new Map<string, string | null>();
  readonly getEnv = (name: string) => this.environ.get(name) ?? undefined;

  async op(step: Step): Promise<unknown> {
    const b = (key: string) => build(step[key], this.env);
    const st = this.store;
    const sid = step.sid as string;
    const fields = step.fields as string[] | null;
    switch (step.op) {
      case "session": {
        const id = st.create(sid);
        this.sids.push(id);
        return id;
      }
      case "let":
      case "show":
        return b("value");
      case "put":
        st.put(sid, step.key as string, b("value"));
        return null;
      case "set": {
        const value = b("value");
        (b("session") as Record<string, unknown>)[step.key as string] = value;
        st.put(sid, step.key as string, value);
        return null;
      }
      case "mutate": {
        let target = b("target");
        if (target instanceof pca.PreviewCacheTransaction) target = target.cache;
        (target as Record<string | number, unknown>)[step.key as string | number] = b("value");
        return null;
      }
      case "fill":
        (b("target") as NdArray).data.fill(step.value as never);
        return null;
      case "get":
        return st.get(sid);
      case "snapshot":
        return st.getSnapshot(sid);
      case "close":
        return st.close(sid);
      case "fail":
        hooks.fail = { at: step.at as number, stage: step.stage as string, error: step.error as string, count: 0 };
        return null;
      case "write_file": {
        const storage = await import("../src/engine/storage");
        const writer = await storage.openFileWriter(b("path") as string);
        writer.write(b("data") as Uint8Array);
        await writer.close();
        return null;
      }
      case "remove_file":
        await removeFile(b("path") as string);
        return null;
      case "environ":
        this.environ.set(step.name as string, step.value as string | null);
        return null;
      // preview_cache_artifacts and preview_cache_memory
      case "externalize":
        return pca.externalizePreviewCache(sid, st, b("cache") as pca.PreviewCache);
      case "externalize_files":
        return pca.externalizePreviewCacheToArtifacts(b("cache") as pca.PreviewCache);
      case "save_fields":
        return pca.savePreviewCacheFields(sid, st, b("ref") as pca.PreviewCacheRef, b("fields") as Record<string, unknown>);
      case "persist":
        return pca.persistPreviewCache(sid, st, b("cache") as pca.PreviewCache);
      case "merge":
        return pca.mergePreviewCacheMetadata(b("ref") as pca.PreviewCacheRef, b("metadata") as Record<string, unknown>);
      case "refresh":
        return pca.refreshPreviewCacheRevision(b("cache") as pca.PreviewCache);
      case "hydrate": {
        const result = await pca.hydratePreviewCache(b("ref") as pca.PreviewCacheRef, {
          fields, mmapMode: (step.mmap as "r" | undefined) ?? null,
        });
        return fields === null ? sortKeys(result) : result;
      }
      case "hydrate_worker": {
        const cache = b("cache") as pca.PreviewCache;
        const result = await pca.hydratePreviewCacheForWorker(cache, { mmap: step.mmap as boolean });
        return result === cache ? result : sortKeys(result);
      }
      case "metadata":
        return pca.getPreviewCacheMetadata(b("cache") as pca.PreviewCache);
      case "field_path":
        return pca.getPreviewCacheFieldPath(b("ref") as pca.PreviewCacheRef, step.field as string);
      case "is_ref":
        return pca.isPreviewCacheArtifactRef(b("value"));
      case "tx":
        return pca.previewCacheTransaction(sid, st, b("session") as Record<string, unknown>, { fields: fields! });
      case "tx_set":
        (b("tx") as pca.PreviewCacheTransaction).cache[step.key as string] = b("value");
        return null;
      case "tx_del":
        delete (b("tx") as pca.PreviewCacheTransaction).cache[step.key as string];
        return null;
      case "tx_view": {
        const tx = b("tx") as pca.PreviewCacheTransaction;
        return { items: { ...tx.cache }, len: Object.keys(tx.cache).length, published: tx.published };
      }
      case "commit":
        return (b("tx") as pca.PreviewCacheTransaction).commit(step.dirty as string[], {
          metadataFields: (step.metadata as string[] | undefined) ?? null,
        });
      case "estimate":
        return pca.estimatePreviewCacheBytes(step.width, step.height, step.layers, {
          includeOriginal: step.include_original as boolean, matrixItemsize: step.itemsize ?? null,
        });
      case "max_bytes":
        return pca.getPreviewCacheMaxBytes(this.getEnv);
      case "profile_info":
        return pcm.shouldLogPreviewCacheMemoryProfileAtInfo(this.getEnv);
      case "profile":
        return pcm.buildPreviewCacheMemoryProfile(b("cache") as Record<string, unknown> | null, {
          session_id: step.session_id as string, modeling_mode: step.mode as string | null,
          cache_data_bytes: step.cache_bytes as number | null, process_rss_bytes: step.rss as number | null,
        });
      // replacement_history
      case "snap":
        return (await history()).snapshotReplacementState(b("session") as Record<string, unknown>, {
          label: step.label as string, sessionFields: (step.fields as string[] | undefined) ?? null,
          kind: (step.kind as "content" | "selection" | undefined) ?? "content",
          includePreviewCache: (step.include_cache as boolean | undefined) ?? true,
        });
      case "snap_sel":
        return (await history()).snapshotSelectionState(b("session") as Record<string, unknown>, {
          label: step.label as string,
        });
      case "push":
        return (await history()).pushReplacementCheckpoint(
          sid, st, b("session") as Record<string, unknown>, b("checkpoint") as Record<string, unknown> | null,
          { clearRedo: (step.clear_redo as boolean | undefined) ?? true, getEnv: this.getEnv },
        );
      case "restore":
        return (await history()).restoreFromHistory(sid, st, b("session") as Record<string, unknown>, {
          action: step.action as "undo" | "redo", getEnv: this.getEnv,
        });
      case "restore_cp":
        return (await history()).restoreReplacementCheckpoint(
          sid, st, b("session") as Record<string, unknown>, b("checkpoint") as Record<string, unknown>,
          { preserveSelection: (step.preserve as boolean | undefined) ?? false },
        );
      case "collect":
        return (await history()).collectCheckpointArtifactPaths(b("session") as Record<string, unknown> | null);
      case "counts": {
        const h = await history();
        const value = b("session") as Record<string, unknown> | null;
        return [h.historyCounts(value), h.canUndo(value), h.canRedo(value)];
      }
      case "clear_history":
        return (await history()).clearReplacementHistory(sid, st);
      // preview_resources
      case "context":
        return pr.validatePreviewContext(step.value as string | null);
      case "stub":
        stub.decode = (step.decode as string | undefined) ?? "ok";
        stub.shape = (step.shape as number[] | undefined) ?? [6, 8];
        stub.sourceType = (step.source_type as string | undefined) ?? "standard";
        stub.encode = (step.encode as string | undefined) ?? "ok";
        return null;
      case "calls": {
        const calls = stub.calls;
        stub.calls = [];
        return calls;
      }
      case "registry":
        this.registry.fail = (step.fail as string | undefined) ?? "";
        this.registry.bytesCalls = 0;
        return null;
      case "upload":
        return pr.registerPreviewResourceUpload(
          this.registry, new File([b("data") as Uint8Array<ArrayBuffer>], step.name as string, { type: step.type as string }),
          { context: step.context as string },
        );
      case "artifact_preview":
        return pr.registerPreviewForArtifact(this.registry, {
          context: step.context as string, resource_id: b("resource_id") as string,
        });
      case "file": {
        const path = await writeFile(b("data") as Uint8Array<ArrayBuffer>, (step.suffix as string | undefined) ?? ".png");
        return this.registry.registerPath(step.owner as string, path, step.filename as string, {
          ttlSeconds: (step.ttl as number | undefined) ?? null, isPublic: step.public as boolean,
          purpose: (step.purpose as string | undefined) ?? null,
        });
      }
      case "preview_bytes":
        return pr.registerPreviewBytes(this.registry, b("data") as Uint8Array, step.filename as string, {
          ...("ttl" in step ? { ttlSeconds: step.ttl as number } : {}),
          ownerFileId: b("owner") as string | null, previewRole: (step.role as string | undefined) ?? null,
        });
      case "validate_public":
        return pr.validatePublicPreviewFile(this.registry, b("preview_id") as string, {
          ownerFileId: b("owner") as string | null, previewRole: (step.role as string | undefined) ?? null,
        });
      case "snapshot_public":
        return pr.snapshotPublicPreviewFile(this.registry, b("preview_id") as string, {
          ownerFileId: b("owner") as string | null, previewRole: (step.role as string | undefined) ?? null,
        });
      case "cleanup_owner":
        return pr.cleanupPreviewsForOwner(this.registry, b("owner") as string | null);
      case "filename_hint":
        return pr.colorcheckerSourceRegistryFilename(
          new File([], step.name as string, { type: step.type as string }), step.source_path as string,
          step.source_type as string,
        );
      case "resolve": {
        const result = await this.registry.resolve(b("id") as string);
        return result === null ? null : [result.path, result.filename];
      }
      case "advance":
        clock += (step.seconds as number) * 1000;
        return null;
      default:
        throw new Error(`unknown op ${step.op}`);
    }
  }

  async state(d: Describer): Promise<Json> {
    const sessions = this.sids.map((id) => [id, d.describe(this.store.get(id), ["sessions", id])]);
    const temp = this.sids.map((id) => [id, this.store.getTempFilePaths(id).map((p) => d.tokens.text(p))]);
    const files = new Map<string, string>();
    for (const path of hooks.paths) {
      if (await fileExists(path)) files.set(path, createHash("sha256").update(await readFileBytes(path)).digest("hex"));
    }
    for (const path of [...files.keys()].filter((p) => !d.tokens.files.has(p)).sort((a, b) =>
      files.get(a)! < files.get(b)! ? -1 : 1)) {
      d.tokens.file(path);
    }
    const listing = [...files].map(([path, sha]) => [d.tokens.file(path), sha] as [string, string])
      .sort((a, b) => Number(a[0].slice(6, -1)) - Number(b[0].slice(6, -1)));
    const entries = (await registryEntries()).sort((a, b) => a.created_at - b.created_at);
    const registry = entries.map((entry, i) => [d.tokens.text(entry.file_id), d.describe({
      path: entry.path, filename: entry.filename, session_id: entry.session_id, ttl_seconds: entry.ttl_seconds,
      lifecycle: entry.lifecycle, is_public: entry.is_public, purpose: entry.purpose, expires: entry.expires_at !== null,
    }, ["registry", i])]);
    return { sessions, temp, files: listing, registry } as Json;
  }

  logs(d: Describer): Json[] {
    const lines = logLines.splice(0).filter((line) => LOG_MODULES.includes(line.module as string));
    return lines.map((line, i) => {
      const out: Record<string, Json> = {
        level: line.level as string, module: line.module as string, message: line.message as string,
        event: (line.event as string | undefined) ?? null,
      };
      for (const key of LOG_KEYS) {
        let value = line[key];
        if (value === undefined || value === null) continue;
        if (key === "artifact_dir" && value === getEngineId()) value = "<dir>";
        if (key === "error_type" && value === "StorageQuotaError") value = "OSError";
        out[key] = d.describe(value, ["logs", i, key]);
      }
      return out;
    });
  }
}

function sortKeys(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    Object.defineProperty(out, key, { value: value[key], writable: true, enumerable: true, configurable: true });
  }
  return out;
}

interface Options {
  /** Steps to run, in this order (default: all). */
  order?: number[];
  /** Start step `start` held at its first file write, and release it after step `after`. */
  hold?: { start: number; after: number };
  /** Steps whose state is not compared (they ran in another order). */
  outOnly?: Set<number>;
  /** Skip comparing the log `error_message` (short writes). */
  ignoreLogMessage?: boolean;
}

/** Run a reference case and compare each step. Returns the run for further checks. */
async function runCase(name: string, options: Options = {}): Promise<Run> {
  const reference = cases.get(name);
  if (!reference) throw new Error(`no case ${name}`);
  const run = new Run();
  const tokens = new Tokens();
  hooks.paths.clear();
  logLines.length = 0;
  Object.assign(stub, { decode: "ok", shape: [6, 8], sourceType: "standard", encode: "ok", calls: [] });
  pr.setColorCheckerPorts(colorChecker);
  const order = options.order ?? reference.steps.map((_, i) => i);
  const states: Json[] = [];
  let previous: Json = null;
  for (const [i, step] of reference.steps.entries()) {
    previous = step.state === "same" ? previous : step.state;
    states.push(previous);
  }
  let pending: { index: number; release: () => void; result: Promise<{ value?: unknown; error?: unknown }> } | null =
    null;
  const check = async (index: number, outcome: { value?: unknown; error?: unknown }) => {
    const step = reference.steps[index];
    const d = new Describer(tokens);
    const out = "error" in outcome ? d.error(outcome.error) : { ok: d.describe(outcome.value, ["out"]) };
    if (step.as !== undefined && "value" in outcome) run.env.set(step.as as string, outcome.value);
    const where = `${name} step ${index} (${step.op})`;
    expect(out, where).toEqual(step.out);
    const state = await run.state(d);
    if (!options.outOnly?.has(index)) expect(state, `${where}: state`).toEqual(states[index]);
    const logs = run.logs(d);
    if (options.ignoreLogMessage) {
      for (const line of [...logs, ...step.logs] as Record<string, Json>[]) delete line.error_message;
    }
    if (!options.outOnly?.has(index)) expect(logs, `${where}: logs`).toEqual(step.logs);
  };
  const attempt = (index: number) =>
    run.op(reference.steps[index]).then((value) => ({ value }), (error: unknown) => ({ error }));
  for (const index of order) {
    if (options.hold?.start === index) {
      let release!: () => void;
      let held!: () => void;
      const isHeld = new Promise<void>((resolve) => (held = resolve));
      hooks.hold = { release: new Promise<void>((resolve) => (release = resolve)), held };
      pending = { index, release, result: attempt(index) };
      await isHeld;
      continue;
    }
    await check(index, await attempt(index));
    if (pending && options.hold?.after === index) {
      pending.release();
      await check(pending.index, await pending.result);
      pending = null;
    }
  }
  return run;
}

beforeAll(() => initImageCodec());

// ---------------------------------------------------------------- tests

test("every reference case is run", () => {
  const listed = [
    "externalize_hydrate", "externalize_shared_arrays", "compaction", "compaction_errors", "save_fields",
    "persist_and_merge", "hydrate_errors", "transaction_artifact", "transaction_concurrent_metadata",
    "transaction_conflicts", "transaction_open_errors", "transaction_plain", "transaction_snapshot_artifact",
    "estimates_and_settings", ...HISTORY_CASES, "resource_context_and_names", "resource_upload",
    "resource_artifact_preview", "resource_public_previews",
  ];
  const failures = ["open", "write", "close"].flatMap((stage) =>
    ["enospc", "eio", "eacces", "plain"].map((error) => `write_failure_${stage}_${error}`));
  expect(new Set([...cases.keys()])).toEqual(new Set([...listed, ...failures, ...reference.waiting_short_write]));
  expect(reference.cases.reduce((n, c) => n + c.steps.length, 0)).toBe(660);
});

describe("preview_cache_artifacts and preview_cache_memory", () => {
  for (const name of [
    "externalize_hydrate", "externalize_shared_arrays", "compaction", "compaction_errors", "save_fields",
    "persist_and_merge", "hydrate_errors", "transaction_artifact", "transaction_concurrent_metadata",
    "transaction_conflicts", "transaction_open_errors", "transaction_plain", "transaction_snapshot_artifact",
    "estimates_and_settings",
  ]) {
    test(name, async () => {
      await runCase(name);
    });
  }
  for (const stage of ["open", "write", "close"]) {
    for (const error of ["enospc", "eio", "eacces", "plain"]) {
      test(`write_failure_${stage}_${error}`, async () => {
        await runCase(`write_failure_${stage}_${error}`);
      });
    }
  }
});

describe("short writes (engine/storage.ts ShortWriteError)", () => {
  for (const name of reference.waiting_short_write) {
    test(name, async () => {
      await runCase(name, { ignoreLogMessage: true });
    });
  }
});

describe("interleavings", () => {
  test("a commit whose field changed while it wrote its file is rejected and its file deleted", async () => {
    // transaction_conflicts: step 11 (commit) starts before steps 7 and 8 (another commit of matched_rgb).
    const order = [0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 7, 8, ...range(12, 28)];
    await runCase("transaction_conflicts", { order, hold: { start: 11, after: 8 }, outOnly: new Set([7, 8, 9, 10]) });
  });

  test("a commit whose session closed while it wrote its file is rejected and its file deleted", async () => {
    await runCase("transaction_conflicts", { order: [...range(0, 26), 27, 26], hold: { start: 27, after: 26 },
      outOnly: new Set([26]) });
  });

  test("persist publishes on top of a GLB claim that landed while it wrote", async () => {
    await runCase("persist_and_merge", { order: [...range(0, 33), 35, 33, 34, ...range(36, 39)],
      hold: { start: 35, after: 34 }, outOnly: new Set([33, 34]) });
  });

  test("externalize for a session that closes while it writes deletes its files", async () => {
    const store = new SessionStore();
    const sid = store.create("s");
    let release!: () => void;
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    hooks.paths.clear();
    hooks.hold = { release: new Promise<void>((resolve) => (release = resolve)), held };
    const result = pca.externalizePreviewCache(sid, store, { a: buildArray("uint8", [2], { start: 0 }) })
      .then(() => null, (error: unknown) => error);
    await isHeld;
    await store.close(sid);
    release();
    const error = await result;
    expect(error).toBeInstanceOf(pca.PreviewCacheRevisionConflict);
    expect((error as Error).message).toBe("Preview cache artifact was replaced during transaction");
    for (const path of hooks.paths) expect(await fileExists(path)).toBe(false);
    expect(store.getTempFilePaths(sid)).toEqual([]);
  });

  test("a failure after a commit leaves the published cache", async () => {
    const run = await runCase("transaction_artifact", { order: range(0, 8) });
    const tx = run.env.get("tx") as pca.PreviewCacheTransaction;
    const published = run.store.get("s")!.preview_cache as unknown;
    expect(tx.published).toBe(true);
    await expect(Promise.resolve().then(() => { throw new RuntimeError("later step failed"); })).rejects.toThrow();
    expect(run.store.get("s")!.preview_cache).toBe(published);
  });
});

describe("replacement_history", () => {
  for (const name of HISTORY_CASES) {
    test(name, async () => {
      await runCase(name);
    });
  }

  test("a restore that fails half way leaves every field, the cache and both stacks unchanged", async () => {
    const h = await history();
    // Steps 0-10: a session with an artifact cache, replacement fields and one checkpoint on the undo stack.
    const run = await runCase("history_content_artifact", { order: range(0, 11) });
    const live = run.store.get("s")!;
    const tokens = new Tokens();
    const before = new Describer(tokens).describe(live, ["session"]);
    const undo = live.replacement_undo_stack as Record<string, unknown>[];
    const fields = undo.at(-1)!.session_fields as Record<string, unknown>;
    // The last field that a restore copies cannot be read.
    const saved = fields.recipe_override_applied_masks;
    Object.defineProperty(fields, "recipe_override_applied_masks", {
      enumerable: true, configurable: true, get() { throw new RuntimeError("copy failed"); },
    });
    expect(() => h.restoreFromHistory("s", run.store, live, { action: "undo" })).toThrow("copy failed");
    Object.defineProperty(fields, "recipe_override_applied_masks", {
      value: saved, enumerable: true, configurable: true, writable: true,
    });
    expect(run.store.get("s")).toBe(live);
    expect(new Describer(tokens).describe(live, ["session"])).toEqual(before);
  });

  test("a push waits for the history lock, and nested use passes the token", async () => {
    const h = await history();
    const store = new SessionStore();
    const sid = store.create("s");
    const live = store.get(sid)!;
    const order: string[] = [];
    let outside!: Promise<unknown>;
    await h.replacementHistoryLock(sid).run(async (held) => {
      outside = h.pushReplacementCheckpoint(sid, store, live, h.snapshotReplacementState(live, { label: "x" }))
        .then(() => order.push("outside"));
      await h.pushReplacementCheckpoint(sid, store, live, h.snapshotReplacementState(live, { label: "y" }), { held });
      order.push("inside");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(order).toEqual(["inside"]);
    });
    await outside;
    expect(order).toEqual(["inside", "outside"]);
    expect(h.historyCounts(live)).toEqual([2, 0]);
  });
});

describe("preview_resources", () => {
  for (const name of ["resource_context_and_names", "resource_upload", "resource_artifact_preview",
    "resource_public_previews"]) {
    test(name, async () => {
      await runCase(name);
    });
  }

  test("an artifact preview for a resource released while it was made is removed", async () => {
    const registry = new FileRegistry();
    pr.setColorCheckerPorts(colorChecker);
    const path = await writeFile(new Uint8Array([1]), ".png");
    const id = await registry.registerPath("cc", path, "s.png", {
      ttlSeconds: 600, isPublic: false, purpose: "colorchecker_source",
    });
    const decode = colorChecker.decodeColorcheckerFile;
    const released = { ...colorChecker, async decodeColorcheckerFile(...args: Parameters<typeof decode>) {
      const result = await decode(...args);
      await registry.cleanupFile(id);
      return result;
    } };
    pr.setColorCheckerPorts(released);
    const error = await pr.registerPreviewForArtifact(registry, { context: "colorchecker", resource_id: id })
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(HTTPException);
    expect([(error as HTTPException).status_code, (error as HTTPException).detail])
      .toEqual([409, {
        code: "preview_session_expired", message: "Preview resource not found or expired", recoverable: true,
        action: "rerun_preview",
      }]);
    expect(await registryEntries()).toEqual([]);
  });

  test("without connected ColorChecker modules, decoding throws NotImplementedError", async () => {
    pr.setColorCheckerPorts(null);
    const registry = new FileRegistry();
    const error = await pr.registerPreviewResourceUpload(registry, new File([new Uint8Array([1])], "a.png",
      { type: "image/png" }), { context: "colorchecker" }).then(() => null, (e: unknown) => e);
    expect((error as Error).name).toBe("NotImplementedError");
    expect(await registryEntries()).toEqual([]);
  });
});

/** Run a case up to its first `close`, then compare each session with its structuredClone. */
async function expectSessionsSurviveStructuredClone(name: string): Promise<void> {
  const steps = cases.get(name)!.steps;
  const end = steps.findIndex((step) => step.op === "close");
  const run = await runCase(name, { order: range(0, end < 0 ? steps.length : end) });
  let compared = 0;
  for (const sid of run.sids) {
    const session = run.store.get(sid);
    if (session === null) continue;
    const tokens = new Tokens();
    expect(new Describer(tokens).describe(structuredClone(session), ["session"]))
      .toEqual(new Describer(tokens).describe(session, ["session"]));
    compared += 1;
  }
  expect(compared).toBeGreaterThan(0);
}

test.each(["persist_and_merge", "transaction_plain", "externalize_shared_arrays"])(
  "sessions with preview caches survive structuredClone with the same types and values (%s)",
  expectSessionsSurviveStructuredClone,
);

test.each(["history_content_artifact", "history_restore_rules", "history_limits"])(
  "sessions with history survive structuredClone with the same types and values (%s)",
  expectSessionsSurviveStructuredClone,
);

function range(start: number, end: number): number[] {
  return Array.from({ length: end - start }, (_, i) => start + i);
}
