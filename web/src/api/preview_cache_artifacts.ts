// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/preview_cache_artifacts.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Array fields are .npy files in this engine's storage (engine/storage.ts); their paths only come from
// `newTempPath`. Python checks and publishes without a pause. Here, writing a file is an `await`, so every
// function that writes checks the session again after its files are written, and publishes without another
// `await`. Whatever fails before that point deletes the files it wrote; nothing else is changed.
// Differences: NumPy's mmap is not available, so `mmapMode`/`mmap` load the whole array, which is writable;
// `free_bytes` is always unknown (browsers do not report the free space of a volume); files are written under a
// random name ending in .npy and are visible only once complete, instead of being renamed from .tmp.
import { PreviewCacheShortWriteError, PreviewCacheStorageError } from "../core/errors";
import { type NdArray, isNdArray } from "../core/ndarray";
import {
  AttributeError, KeyError, OSError, PyTypeError, RuntimeError, ValueError, registerError,
} from "../engine/errors";
import {
  ShortWriteError, getEngineId, newTempPath, openFileWriter, readFileBytes, removeFile,
} from "../engine/storage";
import { type NpyArray, loadNpy, readNpyArrayHeader, readNpyMagic, saveNpy } from "../lib/npy";
import { pyBool, pyGet, pyGetItem, pyInt, pyIntNumber, pyRepr, pyStr, pyStrip, pyTypeName } from "../lib/py_builtins";
import type { SessionData, SessionStore } from "./session_store";
import { getLogger } from "./structured_logging";

const log = getLogger("api.preview_cache_artifacts");

export const ARTIFACT_SCHEMA = "preview_cache_artifact_v1";
export const PREVIEW_CACHE_REVISION_KEY = "preview_cache_revision";
export const PREVIEW_CACHE_MAX_BYTES_ENV = "LUMINA_PREVIEW_CACHE_MAX_BYTES";
export const LARGE_ARRAY_FIELDS: ReadonlySet<string> = new Set([
  "matched_rgb", "height_identity_rgb", "material_matrix", "mask_solid", "preview_rgba", "quantized_image",
]);
export const ORIGINAL_ARRAY_FIELDS: ReadonlySet<string> = new Set(["original_matched_rgb", "original_material_matrix"]);
const MATERIAL_MATRIX_FIELDS: ReadonlySet<string> = new Set(["material_matrix", "original_material_matrix"]);

/** `os.environ.get`. Until api/environ.ts is in main, callers pass it; the default has no settings. */
export type GetEnv = (name: string) => string | undefined;
export const noEnv: GetEnv = () => undefined;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PreviewCache = Record<string, any>;
export interface FieldRef {
  path: string;
  shape: number[];
  dtype: string;
  nbytes: number;
  revision: number;
}
/** The manifest. Fields read from it are checked like Python reads them, so it is typed loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PreviewCacheRef = Record<string, any>;

/** Raised when a dirty artifact field changed during a transaction. */
export class PreviewCacheRevisionConflict extends RuntimeError {}
registerError("PreviewCacheRevisionConflict", PreviewCacheRevisionConflict);

const REPLACED = "Preview cache artifact was replaced during transaction";

// ---------------------------------------------------------------- Python values

/** `isinstance(value, dict)` for the plain objects that hold Python dicts with string keys. */
export function isDict(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || isNdArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Set a key as an own property, also for keys such as `__proto__`. */
export function setItem(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

/**
 * `copy.deepcopy`: shared objects stay shared in the copy (an array by its `data`, like NumPy's memo), and arrays,
 * Maps, Sets and class instances keep their types. Functions are returned as they are, as Python does. Other
 * built-in objects (Date, Blob, ...) are never stored in sessions; copying one throws.
 */
export function deepCopy<T>(value: T, memo: Map<unknown, unknown> = new Map()): T {
  if (value === null || typeof value !== "object") return value;
  if (memo.has(value)) return memo.get(value) as T;
  let copy: unknown;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    copy = (value as unknown as { slice(): unknown }).slice();
    memo.set(value, copy);
  } else if (Array.isArray(value)) {
    const items: unknown[] = [];
    memo.set(value, items);
    for (const item of value) items.push(deepCopy(item, memo));
    copy = items;
  } else if (value instanceof Map) {
    const map = new Map();
    memo.set(value, map);
    for (const [k, v] of value) map.set(deepCopy(k, memo), deepCopy(v, memo));
    copy = map;
  } else if (value instanceof Set) {
    const set = new Set();
    memo.set(value, set);
    for (const item of value) set.add(deepCopy(item, memo));
    copy = set;
  } else {
    const tag = Object.prototype.toString.call(value);
    if (tag !== "[object Object]") throw new Error(`deepCopy cannot copy ${tag}`);
    const object = Object.create(Object.getPrototypeOf(value) as object | null) as Record<string, unknown>;
    memo.set(value, object);
    for (const key of Object.keys(value)) setItem(object, key, deepCopy((value as Record<string, unknown>)[key], memo));
    copy = object;
  }
  return copy as T;
}

const newRevision = () => crypto.randomUUID().replaceAll("-", "");

/** `dict(value)` for a field reference. */
function copyDict(value: unknown): Record<string, unknown> {
  if (!isDict(value)) throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
  return { ...value };
}

function items(value: unknown): [string, unknown][] {
  if (!isDict(value)) throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'items'`);
  return Object.entries(value);
}

// ---------------------------------------------------------------- manifest

export function isPreviewCacheArtifactRef(value: unknown): value is PreviewCacheRef {
  return isDict(value) && pyGet(value, "schema") === ARTIFACT_SCHEMA;
}

function requireArtifactRef(ref: unknown): asserts ref is PreviewCacheRef {
  if (!isPreviewCacheArtifactRef(ref)) throw new ValueError("Invalid preview-cache artifact manifest");
}

/** `_copy_ref`: the field references are shallow copies, the metadata a deep copy. */
export function copyPreviewCacheRef(ref: PreviewCacheRef): PreviewCacheRef {
  const fields: Record<string, unknown> = {};
  for (const [name, fieldRef] of items(pyGet(ref, "fields", {}))) setItem(fields, name, copyDict(fieldRef));
  return {
    schema: pyGetItem(ref, "schema"),
    manifest_revision: pyIntNumber(pyGet(ref, "manifest_revision", 0)),
    fields,
    metadata: deepCopy(pyGet(ref, "metadata", {})),
  };
}

/** Return a copy with a fresh cache-state revision. */
export function refreshPreviewCacheRevision(cache: PreviewCache): PreviewCache {
  if (isPreviewCacheArtifactRef(cache)) return mergePreviewCacheMetadata(cache, {});
  const updated: PreviewCache = { ...(cache as PreviewCache) };
  updated[PREVIEW_CACHE_REVISION_KEY] = newRevision();
  return updated;
}

/** Merge small metadata into a manifest. */
export function mergePreviewCacheMetadata(ref: PreviewCacheRef, metadata: Record<string, unknown>): PreviewCacheRef {
  requireArtifactRef(ref);
  const updated = copyPreviewCacheRef(ref);
  updated.manifest_revision = updated.manifest_revision + 1;
  const target = updated.metadata as Record<string, unknown>;
  for (const [key, value] of Object.entries(deepCopy(metadata))) setItem(target, key, value);
  target[PREVIEW_CACHE_REVISION_KEY] = newRevision();
  return updated;
}

/** Return metadata without loading arrays: a deep copy for a manifest, the cache itself otherwise. */
export function getPreviewCacheMetadata(cacheOrRef: PreviewCache): PreviewCache {
  if (isPreviewCacheArtifactRef(cacheOrRef)) return deepCopy(pyGet(cacheOrRef, "metadata", {}) as PreviewCache);
  return cacheOrRef;
}

/** Return a field's path without loading the array. */
export function getPreviewCacheFieldPath(ref: PreviewCacheRef, fieldName: string): string | null {
  if (!isPreviewCacheArtifactRef(ref)) return null;
  const fieldRef: unknown = pyGet(pyGet(ref, "fields", {}), fieldName);
  if (!isDict(fieldRef)) return null;
  const path: unknown = pyGet(fieldRef, "path");
  return pyBool(path) ? pyStr(path) : null;
}

function fieldRevision(ref: PreviewCacheRef | null, fieldName: string): number | null {
  if (ref === null) return null;
  const fieldRef: unknown = pyGet(pyGet(ref, "fields", {}), fieldName);
  if (!isDict(fieldRef)) return null;
  const revision: unknown = pyGet(fieldRef, "revision");
  return revision === null ? null : pyIntNumber(revision);
}

/** The revision a newly written field gets on top of `ref`. */
function nextRevision(ref: PreviewCacheRef, fieldName: string): number {
  const existing: unknown = pyGet(ref.fields, fieldName);
  return pyBool(existing) ? pyIntNumber(pyGet(existing, "revision", 0)) + 1 : 1;
}

// ---------------------------------------------------------------- material matrices

const INTEGER_DTYPES = new Set(["int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64"]);
const SIGNED: [NdArray["dtype"], bigint, bigint][] = [
  ["int8", -(2n ** 7n), 2n ** 7n - 1n],
  ["int16", -(2n ** 15n), 2n ** 15n - 1n],
  ["int32", -(2n ** 31n), 2n ** 31n - 1n],
  ["int64", -(2n ** 63n), 2n ** 63n - 1n],
];
const ARRAY_TYPES = {
  int8: Int8Array, int16: Int16Array, int32: Int32Array, int64: BigInt64Array,
} as const;

function selectedMaterialCountFromMetadata(metadata: PreviewCache): bigint | null {
  const raw: unknown = pyGet(metadata, "selected_material_count");
  if (raw !== null) {
    let count: bigint;
    try {
      count = pyInt(raw);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      count = 0n;
    }
    if (count > 0n) return count;
  }
  const selected: unknown = pyGet(metadata, "selected_materials");
  return Array.isArray(selected) ? BigInt(selected.length) : null;
}

/** `array.astype(dtype, copy=False)` to a signed integer type; values wrap as in C. */
function astypeSigned(array: NdArray, dtype: keyof typeof ARRAY_TYPES): NdArray {
  if (array.dtype === dtype) return array;
  const source = array.data;
  const length = source.length;
  let data: Int8Array | Int16Array | Int32Array | BigInt64Array;
  if (dtype === "int64") {
    data = new BigInt64Array(length);
    for (let i = 0; i < length; i++) data[i] = BigInt.asIntN(64, BigInt(source[i]));
  } else if (source instanceof BigInt64Array || source instanceof BigUint64Array) {
    const bits = dtype === "int8" ? 8 : dtype === "int16" ? 16 : 32;
    data = new ARRAY_TYPES[dtype](length);
    for (let i = 0; i < length; i++) data[i] = Number(BigInt.asIntN(bits, source[i]));
  } else {
    data = new ARRAY_TYPES[dtype](source as ArrayLike<number>); // typed array conversion wraps like C
  }
  return { dtype, shape: [...array.shape], data } as NdArray;
}

function integerRange(data: NdArray["data"]): [bigint, bigint] {
  if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
    let [low, high] = [data[0], data[0]];
    for (const value of data) {
      if (value < low) low = value;
      if (value > high) high = value;
    }
    return [low, high];
  }
  let [low, high] = [data[0], data[0]];
  for (let i = 1; i < data.length; i++) {
    const value = data[i];
    if (value < low) low = value;
    else if (value > high) high = value;
  }
  return [BigInt(low), BigInt(high)];
}

/** A compact fixed matrix, or an int32 matrix for dynamic materials (P03 reuses it and needs int32). */
function compactMaterialMatrixArray(array: NdArray, metadata: PreviewCache): NdArray {
  if (!INTEGER_DTYPES.has(array.dtype)) return array;
  const dynamicInfo: unknown = pyGet(metadata, "material_dynamic_layer_info");
  if (isDict(dynamicInfo) && pyBool(pyGet(dynamicInfo, "enabled"))) return astypeSigned(array, "int32");
  let [low, high] = array.data.length ? integerRange(array.data) : [-1n, 0n];
  if (pyGet(metadata, "material_source") === "material_archive") {
    const count = selectedMaterialCountFromMetadata(metadata);
    const capacity = count === null ? 2n ** 15n - 1n : count - 1n;
    if (capacity > high) high = capacity;
  }
  const target = SIGNED.find(([, min, max]) => low >= min && high <= max)?.[0] ?? "int64";
  return astypeSigned(array, target as keyof typeof ARRAY_TYPES);
}

function prepareArrayForArtifact(fieldName: string, value: NdArray, metadata: PreviewCache): NdArray {
  return MATERIAL_MATRIX_FIELDS.has(fieldName) ? compactMaterialMatrixArray(value, metadata) : value;
}

// ---------------------------------------------------------------- files

const nbytes = (array: NdArray) => array.data.byteLength;
const WRITE_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * `_storage_error_type`. Browsers report a full volume or quota as `StorageQuotaError` (errno 28). NumPy's
 * "N requested and M written" text is engine/storage.ts's `ShortWriteError`, which counts bytes (item size 1).
 * The browser does not report free space, so a short write is never reclassified as a full volume.
 */
function storageErrorType(error: OSError, array: NdArray | null): typeof PreviewCacheStorageError | null {
  if (error.errno === 28) return PreviewCacheStorageError;
  if ((error.errno !== undefined && error.errno !== null) || array === null) return null;
  if (!(error instanceof ShortWriteError) || error.written >= error.requested) return null;
  return PreviewCacheShortWriteError;
}

/** `preview_cache_write`: classify a failed write. */
export async function previewCacheWrite<T>(
  fieldName: string,
  write: () => Promise<T>,
  { array = null }: { array?: NdArray | null } = {},
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    const requestedBytes = array === null ? null : nbytes(array);
    log.error("Could not write preview cache artifact", {
      event: "preview_cache_artifact_write_failed",
      field: fieldName,
      requested_bytes: requestedBytes ?? "unknown",
      artifact_dir: getEngineId(),
      free_bytes: "unknown",
      errno: error.errno ?? "unreported",
      winerror: null,
      // NumPy's short write is a plain OSError.
      error_type: error instanceof ShortWriteError ? "OSError" : error.name,
      error_message: error.message,
    });
    const storageError = storageErrorType(error, array);
    if (storageError !== null) throw new storageError(fieldName, requestedBytes, null);
    throw error;
  }
}

async function deleteIfExists(path: string): Promise<void> {
  let failure: unknown = null;
  let removed: boolean;
  try {
    removed = await removeFile(path);
  } catch (error) {
    failure = error;
    removed = false;
  }
  if (!removed) {
    log.warning("Could not remove failed preview cache artifact", {
      event: "preview_cache_artifact_cleanup_failed",
      path,
      error_type: failure instanceof Error ? failure.name : null,
      error_message: failure instanceof Error ? failure.message : null,
    });
  }
}

function buildFieldRef(path: string, array: NdArray, revision: number): FieldRef {
  return { path, shape: [...array.shape], dtype: array.dtype, nbytes: nbytes(array), revision };
}

/**
 * Write one array as a new .npy file. The file is complete and its size checked before this returns; on any
 * error it is deleted.
 * Waiting for numerics: saveNpy copies the whole array. Once lib/npy.ts exports the header, write it and then
 * `array.data` in chunks, without the copy.
 */
async function writeNewArrayField(fieldName: string, array: NdArray, revision: number): Promise<[string, FieldRef]> {
  const path = newTempPath(".npy");
  try {
    return await previewCacheWrite(fieldName, async () => {
      const writer = await openFileWriter(path);
      try {
        const bytes = saveNpy(array as NpyArray);
        for (let offset = 0; offset < bytes.byteLength; offset += WRITE_CHUNK_BYTES) {
          writer.write(bytes.subarray(offset, offset + WRITE_CHUNK_BYTES));
        }
      } catch (error) {
        await writer.abort().catch(() => undefined); // deleteIfExists below reports a file that remains
        throw error;
      }
      await writer.close();
      return [path, buildFieldRef(path, array, revision)];
    }, { array });
  } catch (error) {
    await deleteIfExists(path);
    throw error;
  }
}

/**
 * `np.load(path, mmap_mode=..., allow_pickle=False)`. Object and pickled data are rejected. With `mmapMode`, NumPy's
 * `open_memmap` checks the header first and reports object dtypes and short files with its own texts; the data is
 * then read like without it (the browser has no memory map).
 */
async function loadArrayFile(path: unknown, mmapMode: string | null): Promise<NdArray> {
  const bytes = await readFileBytes(path as string);
  if (mmapMode !== null && bytes.length >= NPY_MAGIC.length && NPY_MAGIC.every((b, i) => bytes[i] === b)) {
    const [major, minor] = readNpyMagic(bytes);
    if (minor === 0 && major >= 1 && major <= 3) {
      const header = readNpyArrayHeader(bytes, major as 1 | 2 | 3);
      if (header.dtype.hasObject) throw new ValueError("Array can't be memory-mapped: Python objects in dtype.");
      const size = header.shape.reduce((n, d) => n * d, 1);
      if (header.dataOffset + size * header.dtype.itemsize > bytes.length) {
        throw new ValueError("mmap length is greater than file size");
      }
    }
  }
  return loadNpy(bytes) as NdArray;
}
const NPY_MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];

interface Written {
  name: string;
  path: string;
  array: NdArray;
}

/**
 * Write each array to a new file (after the checks Python makes before each write), then call `publish` without
 * an `await`. If anything fails, including `publish`, the new files are deleted.
 */
async function writeFields<T>(
  arrays: [string, unknown][],
  metadata: PreviewCache,
  revisionOf: (name: string) => number,
  publish: (written: Written[]) => T,
): Promise<T> {
  const written: Written[] = [];
  try {
    for (const [name, value] of arrays) {
      if (!isNdArray(value)) throw new PyTypeError(`Preview cache field ${pyRepr(name)} must be a NumPy array`);
      const revision = revisionOf(name);
      const array = prepareArrayForArtifact(name, value, metadata);
      const [path] = await writeNewArrayField(name, array, revision);
      written.push({ name, path, array });
    }
    return publish(written);
  } catch (error) {
    for (const { path } of written) await deleteIfExists(path);
    throw error;
  }
}

/** `save_preview_cache_fields` on top of `base`, without registering the files. */
function withSavedFields(base: PreviewCacheRef, written: Written[]): PreviewCacheRef {
  const updated = copyPreviewCacheRef(base);
  updated.manifest_revision = updated.manifest_revision + 1;
  (updated.metadata as PreviewCache)[PREVIEW_CACHE_REVISION_KEY] = newRevision();
  for (const { name, path, array } of written) {
    setItem(updated.fields, name, buildFieldRef(path, array, nextRevision(base, name)));
  }
  return updated;
}

function sessionCache(session: SessionData | null): unknown {
  return pyGet(pyBool(session) ? session : {}, "preview_cache");
}

/** Register new files, unless the session was closed or replaced while they were written. */
function registerWritten(
  sessionId: string,
  store: SessionStore,
  session: SessionData | null,
  paths: string[],
): void {
  if (session !== null && store.get(sessionId) !== session) throw new PreviewCacheRevisionConflict(REPLACED);
  for (const path of paths) store.registerTempFile(sessionId, path);
}

const pathsOf = (written: Written[]) => written.map(({ path }) => path);

// ---------------------------------------------------------------- public functions

/** Write the array fields of a cache to new files. Returns the manifest and the paths, which are not registered. */
export async function externalizePreviewCacheToArtifacts(cache: PreviewCache): Promise<[PreviewCacheRef, string[]]> {
  const entries = Object.entries(cache);
  const metadata: PreviewCache = {};
  for (const [key, value] of entries) if (!isNdArray(value)) setItem(metadata, key, deepCopy(value));
  metadata[PREVIEW_CACHE_REVISION_KEY] = newRevision();
  const fields: Record<string, FieldRef> = {};
  const paths: string[] = [];
  // Python reuses a file for the same array object (`id()`); the same array here is the same `data`.
  const written = new Map<unknown, { material: boolean; array: NdArray; ref: FieldRef }[]>();
  try {
    for (const [key, value] of entries) {
      if (!isNdArray(value)) continue;
      const material = MATERIAL_MATRIX_FIELDS.has(key);
      const existing = written.get(value.data)?.find((item) => item.material === material &&
        item.array.dtype === value.dtype && item.array.shape.join() === value.shape.join());
      if (existing) {
        setItem(fields, key, { ...existing.ref });
        continue;
      }
      const [path, fieldRef] = await writeNewArrayField(key, prepareArrayForArtifact(key, value, metadata), 1);
      paths.push(path);
      setItem(fields, key, fieldRef);
      written.set(value.data, [...(written.get(value.data) ?? []), { material, array: value, ref: { ...fieldRef } }]);
    }
  } catch (error) {
    for (const path of new Set(paths)) await deleteIfExists(path);
    throw error;
  }
  return [{ schema: ARTIFACT_SCHEMA, manifest_revision: 1, fields, metadata }, paths];
}

/** Write the array fields of a cache to files that the session deletes. */
export async function externalizePreviewCache(
  sessionId: string,
  store: SessionStore,
  cache: PreviewCache,
): Promise<PreviewCacheRef> {
  const session = store.get(sessionId);
  const [ref, paths] = await externalizePreviewCacheToArtifacts(cache);
  try {
    registerWritten(sessionId, store, session, paths);
  } catch (error) {
    for (const path of paths) await deleteIfExists(path);
    throw error;
  }
  return ref;
}

/** Load the given array fields (all when `fields` is null) together with the metadata. */
export async function hydratePreviewCache(
  ref: PreviewCacheRef,
  { fields = null, mmapMode = null }: { fields?: Iterable<string> | null; mmapMode?: string | null } = {},
): Promise<PreviewCache> {
  requireArtifactRef(ref);
  const hydrated = deepCopy(pyGet(ref, "metadata", {})) as PreviewCache;
  const selected = fields ?? items(pyGet(ref, "fields", {})).map(([name]) => name);
  for (const fieldName of selected) {
    const fieldRef: unknown = pyGet(pyGet(ref, "fields", {}), fieldName);
    if (fieldRef === null) continue;
    setItem(hydrated, fieldName, await loadArrayFile(pyGetItem(fieldRef, "path"), mmapMode));
  }
  return hydrated;
}

/** Load a manifest for a task; another cache is returned as it is. */
export async function hydratePreviewCacheForWorker(
  cacheOrRef: PreviewCache,
  { mmap = true }: { mmap?: boolean } = {},
): Promise<PreviewCache> {
  if (isPreviewCacheArtifactRef(cacheOrRef)) return hydratePreviewCache(cacheOrRef, { mmapMode: mmap ? "r" : null });
  return cacheOrRef;
}

/** Estimate the bytes of the large cache arrays from the image size. */
export function estimatePreviewCacheBytes(
  width: unknown,
  height: unknown,
  layers: unknown,
  { includeOriginal, matrixItemsize = null }: { includeOriginal: boolean; matrixItemsize?: unknown },
): number {
  const atLeastOne = (value: unknown) => (pyInt(value) > 1n ? pyInt(value) : 1n);
  const pixelCount = atLeastOne(width) * atLeastOne(height);
  const matched = pixelCount * 3n;
  const rgba = pixelCount * 4n;
  const mask = pixelCount;
  const cellBytes = matrixItemsize !== null && pyInt(matrixItemsize) > 0n ? pyInt(matrixItemsize) : 4n;
  const matrix = pixelCount * atLeastOne(layers) * cellBytes;
  const original = includeOriginal ? matched + matrix : 0n;
  return Number(matched + rgba + mask + matrix + original);
}

/** The configured byte limit for preview caches, or null when the check is off. */
export function getPreviewCacheMaxBytes(getEnv: GetEnv = noEnv): number | null {
  const raw = getEnv(PREVIEW_CACHE_MAX_BYTES_ENV);
  if (raw === undefined || pyStrip(raw) === "") return null;
  let parsed: bigint;
  try {
    parsed = pyInt(raw);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
  return parsed > 0n ? Number(parsed) : null;
}

/**
 * Save changed array fields into new files and return the new manifest. The files are registered with the
 * session. The session's own manifest is not changed.
 */
export async function savePreviewCacheFields(
  sessionId: string,
  store: SessionStore,
  ref: PreviewCacheRef,
  dirtyFields: Record<string, unknown>,
): Promise<PreviewCacheRef> {
  requireArtifactRef(ref);
  const base = copyPreviewCacheRef(ref);
  const session = store.get(sessionId);
  return writeFields(Object.entries(dirtyFields), base.metadata as PreviewCache, (name) => nextRevision(base, name),
    (written) => {
      const updated = withSavedFields(base, written);
      registerWritten(sessionId, store, session, pathsOf(written));
      return updated;
    });
}

/** Save a cache without turning a session with a manifest back into a plain cache. */
export async function persistPreviewCache(
  sessionId: string,
  store: SessionStore,
  cache: PreviewCache,
): Promise<PreviewCache> {
  if (isPreviewCacheArtifactRef(cache)) {
    const updated = refreshPreviewCacheRevision(cache);
    store.put(sessionId, "preview_cache", updated);
    return updated;
  }
  const session = store.get(sessionId);
  const current = sessionCache(session);
  if (!isPreviewCacheArtifactRef(current)) {
    const updated = refreshPreviewCacheRevision(cache);
    store.put(sessionId, "preview_cache", updated);
    return updated;
  }
  const arrays = Object.entries(cache).filter(([, value]) => isNdArray(value));
  const metadata: PreviewCache = {};
  for (const [key, value] of Object.entries(cache)) if (!isNdArray(value)) setItem(metadata, key, value);
  if (arrays.length === 0) {
    const updated = mergePreviewCacheMetadata(current, metadata);
    store.put(sessionId, "preview_cache", updated);
    return updated;
  }
  const start = copyPreviewCacheRef(current);
  start.metadata[PREVIEW_CACHE_REVISION_KEY] = newRevision();
  return writeFields(arrays, start.metadata as PreviewCache, (name) => nextRevision(start, name), (written) => {
    // Publish on top of the manifest that is current now, as Python would if it ran here without a pause.
    const latestSession = store.get(sessionId);
    const latest = sessionCache(latestSession);
    if (latestSession !== session || !isPreviewCacheArtifactRef(latest)) throw new PreviewCacheRevisionConflict(REPLACED);
    const updated = mergePreviewCacheMetadata(withSavedFields(latest, written), metadata);
    registerWritten(sessionId, store, session, pathsOf(written));
    store.put(sessionId, "preview_cache", updated);
    return updated;
  });
}

/** A cache view with `commit`. Read and change `cache`; it is the working copy of this transaction. */
export class PreviewCacheTransaction {
  private startRef: PreviewCacheRef | null;
  private fieldRevisions = new Map<string, number | null>();
  private publishedFlag = false;

  constructor(
    private readonly sessionId: string,
    private readonly store: SessionStore,
    readonly cache: PreviewCache,
    startRef: PreviewCacheRef | null,
    private startCache: PreviewCache | null,
    private readonly requestedFields: ReadonlySet<string>,
  ) {
    this.startRef = startRef;
    this.trackRevisions(startRef);
  }

  /** Whether this transaction has published its cache. After that, a later error must not restore anything. */
  get published(): boolean {
    return this.publishedFlag;
  }

  private trackRevisions(ref: PreviewCacheRef | null): void {
    const tracked = new Set(this.requestedFields);
    if (ref !== null) for (const name of Object.keys(pyGet(ref, "fields", {}))) tracked.add(name);
    this.fieldRevisions = new Map([...tracked].map((name) => [name, fieldRevision(ref, name)]));
  }

  /** The current manifest, if no dirty field changed since this transaction started. */
  private checkLatest(session: SessionData | null, dirty: Iterable<string>): PreviewCacheRef {
    const latest = sessionCache(session);
    if (!isPreviewCacheArtifactRef(latest)) throw new PreviewCacheRevisionConflict(REPLACED);
    for (const name of dirty) {
      const expected = this.fieldRevisions.get(name) ?? null;
      const actual = fieldRevision(latest, name);
      if (actual !== expected) {
        throw new PreviewCacheRevisionConflict(
          `Preview cache field ${pyRepr(name)} revision changed from ${pyRepr(expected)} to ${pyRepr(actual)}`,
        );
      }
    }
    return latest;
  }

  /** Write the dirty array fields and publish them, with the given metadata fields. */
  async commit(
    dirtyFields: Iterable<string>,
    { metadataFields = null }: { metadataFields?: Iterable<string> | null } = {},
  ): Promise<PreviewCache> {
    if (this.startRef === null) {
      if (sessionCache(this.store.get(this.sessionId)) !== this.startCache) {
        throw new PreviewCacheRevisionConflict("In-memory preview cache was replaced during transaction");
      }
      this.cache[PREVIEW_CACHE_REVISION_KEY] = newRevision();
      this.store.put(this.sessionId, "preview_cache", this.cache);
      this.startCache = this.cache;
      this.publishedFlag = true;
      return this.cache;
    }

    const dirty = new Map<string, NdArray>();
    for (const name of dirtyFields) {
      if (!Object.hasOwn(this.cache, name)) throw new KeyError(name);
      const value: unknown = this.cache[name];
      if (!isNdArray(value)) throw new PyTypeError(`Preview cache field ${pyRepr(name)} must be a NumPy array`);
      dirty.set(name, value);
    }
    const session = this.store.get(this.sessionId);
    const latest = this.checkLatest(session, dirty.keys());
    const metadataNames = metadataFields === null ? [] : [...metadataFields];

    const publish = (written: Written[]) => {
      // Files were written with an `await`: check again, and publish on top of the manifest that is current now.
      const now = written.length ? this.store.get(this.sessionId) : session;
      if (now !== session) throw new PreviewCacheRevisionConflict(REPLACED);
      const base = this.checkLatest(now, dirty.keys());
      let updated = written.length ? withSavedFields(base, written) : base;
      if (metadataNames.length) {
        const dirtyMetadata: PreviewCache = {};
        for (const name of metadataNames) {
          if (Object.hasOwn(this.cache, name) && !isNdArray(this.cache[name])) setItem(dirtyMetadata, name, this.cache[name]);
        }
        if (Object.keys(dirtyMetadata).length) updated = mergePreviewCacheMetadata(updated, dirtyMetadata);
      }
      const nextStart = copyPreviewCacheRef(updated);
      registerWritten(this.sessionId, this.store, session, pathsOf(written));
      this.store.put(this.sessionId, "preview_cache", updated);
      this.publishedFlag = true;
      this.startRef = nextStart;
      this.trackRevisions(updated);
      return updated;
    };
    if (dirty.size === 0) return publish([]);
    return writeFields([...dirty], latest.metadata as PreviewCache, (name) => nextRevision(latest, name), publish);
  }
}

/** Open a transaction that loads the given array fields. */
export async function previewCacheTransaction(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  { fields }: { fields: Iterable<string> },
): Promise<PreviewCacheTransaction> {
  const requested = [...fields];
  const cacheOrRef: unknown = pyGet(sessionData, "preview_cache");
  if (cacheOrRef === null) throw new ValueError("No preview cache available for transaction");
  if (isPreviewCacheArtifactRef(cacheOrRef)) {
    const startRef = copyPreviewCacheRef(cacheOrRef);
    const cache = await hydratePreviewCache(cacheOrRef, { fields: requested });
    return new PreviewCacheTransaction(sessionId, store, cache, startRef, null, new Set(requested));
  }
  if (!isDict(cacheOrRef)) throw new ValueError("Invalid preview cache for transaction");
  return new PreviewCacheTransaction(sessionId, store, deepCopy(cacheOrRef), null, cacheOrRef, new Set(requested));
}
