// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/editor_snapshot_archive.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Version 2 of the editor checkpoint: a ZIP with `manifest.json` (the metadata tree) and one member per numeric
// array, which is written and read in chunks. Differences:
// - The file system of the original can seek. Here a Blob is read by position, and a sink gets the chunks.
// - A browser does not tell how much memory is free. Arrays of more than 4 GiB, and allocations that fail, raise
//   the same MemoryError.
// - Big-endian and float16 arrays are refused. Neither application writes them.
// - JavaScript has no tuples and only one kind of number: see `encodeSnapshotValue`.
import { LUTMetadata } from "../config/lut_metadata";
import { isAllocationError } from "../core/errors";
import { type NdArray, isNdArray } from "../core/ndarray";
import { ZipBudgetError, preflightZipDirectory } from "../core/zip_budget";
import {
  BadZipFile, EOFError, KeyError, MemoryError, NotImplementedError, OverflowError, PyTypeError, RecursionError,
  UnicodeDecodeError, ValueError, ZlibError,
} from "../engine/errors";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { ZipTarget, newZipInfo } from "../lib/zip_copy";
import { type ZipFile, openZipFile } from "../lib/zip_file";

type Bytes = Uint8Array<ArrayBuffer>;
type Dict = Record<string, any>;
export type SnapshotSink = (chunk: Bytes) => void | Promise<void>;

const CHUNK_BYTES = 1024 * 1024;
const MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_MEMBERS = 16384;
const MAX_DEPTH = 64;
const MAX_ALLOCATION_BYTES = 4 * 1024 ** 3;
export const SNAPSHOT_FORMAT = "lumina-editor-checkpoint";
export const TYPE_KEY = "__lumina_session_type__";
export const DAMAGED = "Project edit asset is damaged or unsupported";

// ---------------------------------------------------------------- arrays

type ArrayData = ArrayBufferView & ArrayLike<number | bigint> & { set(values: ArrayLike<any>, offset?: number): void };
interface NumericType {
  name: string;
  /** `np.dtype(…).str` */
  code: string;
  size: number;
  type: { new (length: number): ArrayData; new (buffer: ArrayBufferLike, offset?: number, length?: number): ArrayData };
  /** Limits of an integer type. */
  bounds?: readonly [number | bigint, number | bigint];
}
const integer = (name: string, code: string, type: unknown, size: number, low: number | bigint, high: number | bigint) =>
  ({ name, code, size, type, bounds: [low, high] }) as NumericType;
const NUMERIC_TYPES: readonly NumericType[] = [
  { name: "bool", code: "|b1", size: 1, type: Uint8Array as never },
  integer("uint8", "|u1", Uint8Array, 1, 0, 0xff), integer("int8", "|i1", Int8Array, 1, -0x80, 0x7f),
  integer("uint16", "<u2", Uint16Array, 2, 0, 0xffff), integer("int16", "<i2", Int16Array, 2, -0x8000, 0x7fff),
  integer("uint32", "<u4", Uint32Array, 4, 0, 0xffffffff),
  integer("int32", "<i4", Int32Array, 4, -0x80000000, 0x7fffffff),
  integer("uint64", "<u8", BigUint64Array, 8, 0n, 2n ** 64n - 1n),
  integer("int64", "<i8", BigInt64Array, 8, -(2n ** 63n), 2n ** 63n - 1n),
  { name: "float32", code: "<f4", size: 4, type: Float32Array as never },
  { name: "float64", code: "<f8", size: 8, type: Float64Array as never },
];
const typeNamed = (name: string) => NUMERIC_TYPES.find((type) => type.name === name);
const STORAGE_TYPES = ["int8", "int16", "int32", "int64"].map((name) => typeNamed(name)!);

/** A numeric dtype by name or by `dtype.str`. */
export function numericType(value: unknown): NumericType {
  const text = String(value).replace(/^[|<=]/, "");
  const type = NUMERIC_TYPES.find(({ name, code }) => name === text || code.slice(1) === text);
  if (!type) throw new ValueError("Project edit assets require numeric arrays");
  return type;
}

const BOOL_FIELDS = new Set(["mask_solid", "editor_selection_mask"]);
/** Dicts that the session keeps as Maps, although their keys are text. */
const MAP_FIELDS = new Set(["selected_region_masks", "recipe_override_applied_masks", "selected_region_component_refs"]);

export function dtypeOfData(data: ArrayBufferView): string | null {
  const name = data instanceof Uint8ClampedArray ? "uint8" : data.constructor.name.replace("Big", "").replace("Array", "").toLowerCase();
  return typeNamed(name)?.name ?? null;
}

/** A NumPy-style array from an NdArray or an ImageArray of the pipeline; `bool` for mask fields. */
export function asArray(value: unknown, key: string | null): NdArray | null {
  if (isNdArray(value)) return BOOL_FIELDS.has(key ?? "") && value.dtype !== "bool" ? { ...value, dtype: "bool" } as NdArray : value;
  if (value !== null && typeof value === "object" && "height" in value && "width" in value && "data" in value
    && ArrayBuffer.isView((value as { data: unknown }).data)) {
    const { height, width, channels = 1, data } = value as { height: number; width: number; channels?: number; data: ArrayBufferView };
    const dtype = BOOL_FIELDS.has(key ?? "") ? "bool" : dtypeOfData(data);
    if (dtype === null) return null;
    const shape = channels === 1 && (data as unknown as ArrayLike<number>).length === height * width ? [height, width] : [height, width, channels];
    return { dtype, shape, data } as NdArray;
  }
  return null;
}

/** The dict of the original in the type that the session of the Web uses. */
export function sessionDict(pairs: readonly (readonly [unknown, unknown])[], key: string | null): unknown {
  if (MAP_FIELDS.has(key ?? "") || pairs.some(([name]) => typeof name !== "string")) return new Map(pairs);
  return Object.fromEntries(pairs as [string, unknown][]);
}

/** `_storage_dtype`: the smallest integer type that keeps all values, if it is smaller than the original. */
function storageType(data: ArrayData, type: NumericType): NumericType {
  if (!type.bounds || data.length === 0) return type;
  let low = data[0]!;
  let high = low;
  for (let i = 1; i < data.length; i++) {
    const value = data[i]!;
    if (value < low) low = value;
    else if (value > high) high = value;
  }
  const found = STORAGE_TYPES.find(({ bounds }) => bounds![0] <= low && high <= bounds![1]);
  return found && found.size < type.size ? found : type;
}

/** Copy numbers of the same type or between integer types, of which one can use BigInt. */
function copyValues(source: ArrayData, from: NumericType, target: ArrayData, to: NumericType, offset = 0): void {
  if ((from.size === 8) === (to.size === 8)) target.set(source, offset);
  else {
    const convert: (value: number | bigint) => unknown = to.size === 8 ? BigInt : Number;
    for (let i = 0; i < source.length; i++) (target as unknown as Record<number, unknown>)[offset + i] = convert(source[i]!);
  }
}

async function* arrayChunks(data: ArrayData, type: NumericType, storage: NumericType): AsyncGenerator<Bytes, void, undefined> {
  const step = CHUNK_BYTES / type.size;
  for (let start = 0; start < data.length; start += step) {
    const part = (data as unknown as Uint8Array).subarray(start, start + step) as unknown as ArrayData;
    const values = new storage.type(part.length);
    // Masks of the Web can use 255 for true; NumPy reads 1.
    if (type.name === "bool") for (let i = 0; i < part.length; i++) (values as unknown as Uint8Array)[i] = part[i] ? 1 : 0;
    else copyValues(part, type, values, storage);
    yield new Uint8Array(values.buffer as ArrayBuffer);
  }
}

// ---------------------------------------------------------------- writing

/**
 * Write a checkpoint. The caller holds the editor lock. JavaScript has no tuples: the colours of palette entries
 * are written with the "tuple" tag, because the original keeps them as tuples.
 */
export async function writeSnapshot(sink: SnapshotSink, binding: object, checkpoint: unknown): Promise<void> {
  const descriptors = new Map<string, unknown>();
  const archive = new ZipTarget(sink);

  const encodeArray = async (array: NdArray): Promise<Dict> => {
    // Logical fields stay independent after a restore, even if they share an array now.
    const name = `arrays/${descriptors.size}.bin`;
    const type = numericType(array.dtype);
    const data = array.data as unknown as ArrayData;
    const storage = storageType(data, type);
    descriptors.set(name, { dtype: type.code, storage_dtype: storage.code, shape: [...array.shape] });
    await archive.add(newZipInfo(name, data.length * storage.size), arrayChunks(data, type, storage));
    return { [TYPE_KEY]: "array", member: name };
  };
  const encodeItems = async (values: Iterable<unknown>, depth: number, key: string | null, parent: string | null) => {
    const items: unknown[] = [];
    for (const value of values) items.push(await encode(value, depth, key, parent));
    return items;
  };
  /** `key` and `parent` name the field, to keep upstream's tuples and dtypes. */
  const encode = async (value: unknown, depth: number, key: string | null, parent: string | null): Promise<unknown> => {
    if (depth > MAX_DEPTH) throw new ValueError("Project edit metadata is too deeply nested");
    if (value === null || value === undefined) return null;
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "bigint") return value;
    if (typeof value === "number") {
      if (Number.isFinite(value)) return value;
      return { [TYPE_KEY]: "float", value: Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf" };
    }
    if (value instanceof PyFloat) return value;
    const array = asArray(value, key);
    if (array !== null) return encodeArray(array);
    if (ArrayBuffer.isView(value)) {
      const dtype = dtypeOfData(value);
      if (dtype === null) throw new ValueError("Project edit assets require numeric arrays");
      return encodeArray({ dtype, shape: [(value as unknown as ArrayLike<number>).length], data: value } as unknown as NdArray);
    }
    if (Array.isArray(value)) {
      const items = await encodeItems(value, depth + 1, key, parent); // items of a list keep the field name
      return key === "color" && parent === "color_palette" ? { [TYPE_KEY]: "tuple", items } : items;
    }
    if (value instanceof Set) return { [TYPE_KEY]: "set", items: await encodeItems(value, depth + 1, null, null) };
    if (value instanceof LUTMetadata) return encode(value.toDict(), depth, key, parent);
    const isPlain = typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
    if (!(value instanceof Map) && !isPlain) throw new ValueError("Project edit assets cannot contain executable objects");
    const items: unknown[] = [];
    for (const [name, item] of value instanceof Map ? value : Object.entries(value)) {
      items.push([
        await encode(name, depth + 1, null, null),
        await encode(item, depth + 1, typeof name === "string" ? name : null, key),
      ]);
    }
    return { [TYPE_KEY]: "dict", items };
  };

  const encoded = await encode(checkpoint, 0, null, null);
  const raw = new TextEncoder().encode(pyJsonDumps(
    { format: SNAPSHOT_FORMAT, version: 2, binding, checkpoint: encoded, arrays: descriptors },
    { ensureAscii: false, separators: [",", ":"], allowNan: false },
  ));
  if (raw.length > MANIFEST_BYTES) throw new ValueError("Project edit metadata is too large");
  await archive.add(newZipInfo("manifest.json", raw.length), (async function* () { yield raw; })());
  await archive.finish(new Uint8Array(0));
}

// ---------------------------------------------------------------- reading

/** Dicts of a JSON document as Maps, because objects do not keep the order of names such as "1". */
export function parseDocument(raw: Uint8Array): Map<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch (error) {
    if (isAllocationError(error)) throw error;
    throw new ValueError(DAMAGED, { cause: error });
  }
  const document = pyJsonLoads(text, { objectPairsHook: (pairs) => new Map(pairs) as never }) as unknown;
  if (!(document instanceof Map)) throw new PyTypeError("document");
  return document as Map<string, unknown>;
}

/** The member of a dict that must exist. */
export function required(dict: unknown, key: string): unknown {
  if (!(dict instanceof Map)) throw new PyTypeError(key);
  if (!dict.has(key)) throw new KeyError(key);
  return dict.get(key);
}

/** Maps and Python floats of a JSON document as plain values. */
export function toPlain(value: unknown): any {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [String(key), toPlain(item)]));
  if (Array.isArray(value)) return value.map(toPlain);
  return value instanceof PyFloat ? value.value : value;
}

/** The errors that mean a damaged file. A failed allocation says nothing about the file. */
export function snapshotError(error: unknown): unknown {
  if (isAllocationError(error)) {
    return error instanceof MemoryError ? error
      : new MemoryError("Project edit arrays exceed currently available memory", { cause: error });
  }
  if (error instanceof BadZipFile || error instanceof EOFError || error instanceof ZlibError || error instanceof KeyError
    || error instanceof UnicodeDecodeError || error instanceof PyTypeError || error instanceof TypeError
    || error instanceof OverflowError || error instanceof RangeError || error instanceof RecursionError
    || error instanceof NotImplementedError) {
    return new ValueError(DAMAGED, { cause: error });
  }
  return error;
}

interface Descriptor { type: NumericType; storage: NumericType; shape: number[]; count: number }

function readDescriptor(value: unknown): Descriptor {
  const type = numericType(required(value, "dtype"));
  const storage = numericType(required(value, "storage_dtype"));
  if (type !== storage && !(type.bounds && storage.bounds && storage.size <= type.size)) {
    throw new ValueError("Project edit array storage type is invalid");
  }
  const shape = required(value, "shape");
  if (!Array.isArray(shape) || shape.length > 32 || !shape.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)) {
    throw new ValueError("Project edit array shape is invalid");
  }
  const count = (shape as number[]).reduce((product, n) => product * n, 1);
  if (!Number.isSafeInteger(count * type.size)) throw new ValueError("Project edit array shape is invalid");
  return { type, storage, shape: shape as number[], count };
}

/** Read a member. The ZIP reader checks that its size is the declared size, and stops as soon as it is larger. */
async function readArray(archive: ZipFile, name: string, { type, storage, count }: Descriptor): Promise<ArrayData> {
  const output = new type.type(count);
  if (type === storage) {
    const bytes = new Uint8Array(output.buffer);
    let offset = 0;
    for await (const chunk of archive.stream(name)) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  }
  const buffer = new Uint8Array(CHUNK_BYTES);
  let filled = 0;
  let position = 0;
  const flush = () => {
    const values = new storage.type(buffer.buffer, 0, filled / storage.size);
    const [low, high] = type.bounds!;
    for (let i = 0; i < values.length; i++) {
      if (values[i]! < low || values[i]! > high) throw new ValueError("Project edit array values exceed the original dtype");
    }
    copyValues(values, storage, output, type, position);
    position += values.length;
    filled = 0;
  };
  for await (const chunk of archive.stream(name)) {
    for (let offset = 0; offset < chunk.length;) {
      const part = chunk.subarray(offset, offset + buffer.length - filled);
      buffer.set(part, filled);
      filled += part.length;
      offset += part.length;
      if (filled === buffer.length) flush();
    }
  }
  flush();
  return output;
}

export interface SnapshotDocument {
  version: 2;
  /** The dicts of the binding are Maps. */
  binding: unknown;
  /** Null without `loadArrays`. */
  checkpoint: unknown;
}

/**
 * Check all sizes before allocating, then restore the arrays with their original dtypes. No member is extracted
 * to a path, and no codec that runs code is accepted.
 */
export async function readSnapshot(
  source: Uint8Array | Blob, { loadArrays = true }: { loadArrays?: boolean } = {},
): Promise<SnapshotDocument> {
  try {
    const blob = source instanceof Blob ? source : new Blob([source as Bytes]);
    try {
      await preflightZipDirectory(blob, MAX_MEMBERS);
    } catch (error) {
      if (error instanceof ZipBudgetError) throw new ValueError("Project edit archive has duplicate or excessive members", { cause: error });
      throw error;
    }
    const archive = await openZipFile(blob);
    const members = new Map(archive.entries.map((entry) => [entry.name, entry]));
    if (members.size !== archive.entries.length) throw new ValueError("Project edit archive has duplicate or excessive members");
    if (archive.entries.some(({ flags, method }) => (flags & 1) !== 0 || (method !== 0 && method !== 8))) {
      throw new ValueError("Unsupported project edit archive compression");
    }
    if ((members.get("manifest.json")?.size ?? 0) > MANIFEST_BYTES) throw new ValueError("Project edit metadata is too large");
    const document = parseDocument(await archive.read("manifest.json"));
    if (required(document, "format") !== SNAPSHOT_FORMAT || toPlain(required(document, "version")) !== 2) {
      throw new ValueError("Unsupported project edit asset");
    }
    const arrays = required(document, "arrays");
    if (!(arrays instanceof Map) || members.size !== arrays.size + 1 || ![...arrays.keys()].every((name) => members.has(name))
      || arrays.has("manifest.json")) {
      throw new ValueError("Project edit archive contains unexpected members");
    }
    let allocation = 0;
    const descriptors = new Map<unknown, Descriptor>();
    for (const [name, value] of arrays as Map<string, unknown>) {
      if (!/^arrays\/[0-9]+\.bin$/.test(name)) throw new ValueError("Project edit archive member path is invalid");
      const descriptor = readDescriptor(value);
      if (members.get(name)!.size !== descriptor.count * descriptor.storage.size) {
        throw new ValueError("Project edit array byte count does not match its shape");
      }
      descriptors.set(name, descriptor);
      allocation += descriptor.count * descriptor.type.size;
    }
    if (loadArrays && allocation > MAX_ALLOCATION_BYTES) {
      throw new MemoryError("Project edit arrays exceed currently available memory");
    }

    const referenced = new Set<unknown>();
    const decodeItems = async (values: unknown, depth: number) => {
      if (!Array.isArray(values)) throw new PyTypeError("items");
      const items: unknown[] = [];
      for (const value of values) items.push(await decode(value, depth, null));
      return items;
    };
    const decode = async (value: unknown, depth: number, key: string | null): Promise<unknown> => {
      if (depth > MAX_DEPTH) throw new ValueError("Project edit metadata is too deeply nested");
      if (Array.isArray(value)) return decodeItems(value, depth + 1);
      if (!(value instanceof Map)) return toPlain(value);
      const kind = value.get(TYPE_KEY);
      if (kind === "array" || kind === "binary") {
        const name = required(value, "member");
        const descriptor = descriptors.get(name);
        if (!descriptor) throw new KeyError(String(name));
        if (referenced.has(name)) throw new ValueError("Project edit arrays must have independent members");
        referenced.add(name);
        if (kind === "binary" && (descriptor.type.name !== "uint8" || descriptor.shape.length !== 1)) {
          throw new ValueError("Project edit byte member is invalid");
        }
        if (!loadArrays) return null;
        const data = await readArray(archive, String(name), descriptor);
        return kind === "binary" ? data : { dtype: descriptor.type.name, shape: descriptor.shape, data };
      }
      if (kind === "dict") {
        const pairs: [unknown, unknown][] = [];
        const items = required(value, "items");
        if (!Array.isArray(items)) throw new PyTypeError("items");
        for (const item of items) {
          if (!Array.isArray(item) || item.length !== 2) throw new ValueError("Project edit metadata is invalid");
          const name = await decode(item[0], depth + 1, null);
          pairs.push([name, await decode(item[1], depth + 1, typeof name === "string" ? name : null)]);
        }
        return sessionDict(pairs, key);
      }
      if (kind === "tuple" || kind === "set") {
        const items = await decodeItems(required(value, "items"), depth + 1);
        return kind === "tuple" ? items : new Set(items);
      }
      if (kind === "float") {
        const number = ({ nan: NaN, inf: Infinity, "-inf": -Infinity } as Record<string, number>)[String(required(value, "value"))];
        if (number !== undefined) return number;
      }
      throw new ValueError("Project edit assets contain an unsupported codec");
    };
    const checkpoint = await decode(required(document, "checkpoint"), 0, null);
    if (referenced.size !== descriptors.size) throw new ValueError("Project edit archive contains unreferenced arrays");
    return { version: 2, binding: required(document, "binding"), checkpoint: loadArrays ? checkpoint : null };
  } catch (error) {
    throw snapshotError(error);
  }
}
