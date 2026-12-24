// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/dependencies.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Portable LUT sources, including the actual native model and selected DBs.
 *
 * The existing LUT loader remains the format owner. Only its path-bearing metadata is rebound when a snapshot
 * crosses machines.
 *
 * Differences:
 * - A directory is a {@link TempDirectory} (engine storage has no directories); rebound dependencies are its
 *   storage paths instead of resolved absolute paths.
 * - The three single path fields are visited in the order written in the original. The original iterates a
 *   Python set, whose order depends on the hash seed, so with several fields its dependency numbers vary.
 * - NPZ members are decompressed completely to read their NPY headers (the original streams only the header), so
 *   a member with a bad CRC is rejected here with BadZipFile.
 */
import { LUTMetadata, getSourceKind } from "../../config/lut_metadata";
import { BadZipFile, PyTypeError, UnicodeEncodeError, ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import { type NpyArray, NpzFile, npLoad, readNpyArrayHeader, readNpyMagic, saveNpy, saveNpz } from "../../lib/npy";
import { pyBool, pyIterate, pyStr, pyTypeName } from "../../lib/py_builtins";
import { pyJsonDumps } from "../../lib/python_json";
import { decodeUtf8 } from "../../lib/utf8";
import { ZipReader, writeZip } from "../../lib/zip";
import { ZipBudgetError, preflightZipDirectory } from "../zip_budget";
import { LUTManager } from "../../utils/lut_manager";
import { lutJsonLoads, lutMsgpackDumps, lutMsgpackLoads } from "../lut_payload";
import { nativeFileExists, nativeOpenCV, readNativeFile } from "../native_reference";
import { loadLut } from "../pipeline/processing_ops/lut_loader";
import { pyEq } from "./schema";
import { TempDirectory } from "./temp_directory";

export const MAX_DEPENDENCY_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 256;
const PATH_FIELDS = ["native_model_package_path", "native_stage_model_path", "native_recipe_path"] as const;
const DEPENDENCY_SUFFIXES = new Set([".json", ".msgpack", ".npz", ".npy"]);
const SOURCE_HEADER = '{"format":"lumina-lut-source","version":1}';

/** `PurePosixPath(name).suffix`. */
function suffixOf(name: string): string {
  const last = name.split("/").filter((part) => part !== "" && part !== ".").at(-1) ?? "";
  const index = last.lastIndexOf(".");
  return index > 0 && index < last.length - 1 ? last.slice(index) : "";
}

/** `PurePosixPath(name).parts`. */
function posixParts(name: string): string[] {
  const parts: string[] = [];
  if (name.startsWith("//") && !name.startsWith("///")) parts.push("//");
  else if (name.startsWith("/")) parts.push("/");
  for (const part of name.split("/")) if (part !== "" && part !== ".") parts.push(part);
  return parts;
}

/** `json.loads(data)` of bytes (a UTF-8 byte order mark is skipped, as json.detect_encoding does). */
function jsonLoadsBytes(data: Uint8Array): unknown {
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  return lutJsonLoads(decodeUtf8(bom ? data.subarray(3) : data));
}

/** `text.encode("utf-8")`, with Python's error for lone surrogates. */
function encodeUtf8(text: string): Uint8Array {
  let index = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) throw new UnicodeEncodeError("utf-8", text, index, index + 1, "surrogates not allowed");
    index++;
  }
  return new TextEncoder().encode(text);
}

/** `time.localtime()[:6]`, the time zipfile.writestr() stores. */
function localDateTime(): [number, number, number, number, number, number] {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()];
}

/** Account for the inner NPZ expansion before NumPy allocates arrays. */
export function validateNpzBudget(data: Uint8Array): void {
  const archive = new ZipReader(data);
  const items = archive.entries;
  if (
    items.length > 256 || new Set(items.map((item) => item.name)).size !== items.length ||
    items.reduce((total, item) => total + item.size, 0) > MAX_DEPENDENCY_BYTES
  ) {
    throw new ValueError("Expanded NPZ exceeds the project resource limit");
  }
  for (const item of items) {
    if (!item.name.endsWith(".npy")) throw new ValueError("Invalid NPZ array entry");
    validateNpyHeader(archive.read(item), item.size);
  }
}

/** `_validate_npy_header`: `bytes` is the member, `byteSize` its declared size. */
export function validateNpyHeader(bytes: Uint8Array, byteSize: number): void {
  const [major, minor] = readNpyMagic(bytes);
  if (!((major === 1 || major === 2) && minor === 0)) throw new ValueError("Unsupported project NPY version");
  const { shape, dtype, dataOffset } = readNpyArrayHeader(bytes, major as 1 | 2);
  const elements = shape.reduce((product, size) => product * BigInt(size), 1n);
  if (
    dtype.hasObject || shape.some((size) => size < 0) ||
    elements * BigInt(dtype.itemsize) > BigInt(byteSize - dataOffset)
  ) {
    throw new ValueError("Invalid project array dimensions or dtype");
  }
}

function arraySize(array: NpyArray): number {
  return array.shape.reduce((product, size) => product * size, 1);
}

/** Write `path` with the bytes (replacing it). */
async function writeAt(directory: TempDirectory, name: string, data: Uint8Array): Promise<string> {
  return directory.write(name, data);
}

/**
 * `_save_snapshot_npz(path, rgb, stacks, metadata)`: `directory / name` is written.
 */
export async function saveSnapshotNpz(
  directory: TempDirectory, name: string, rgb: NpyArray, stacks: NpyArray | null, metadata: LUTMetadata,
): Promise<string> {
  if (stacks === null && getSourceKind(metadata) === "legacy_lookup") {
    const size = arraySize(rgb);
    if (size % 3 !== 0) throw new ValueError(`cannot reshape array of size ${size} into shape (3)`);
    if ([32, 1024, 1296, 2468, 2738].includes(size / 3)) {
      // Freeze the existing preview loader's recipes, channel remapping and outlier filtering before converting an
      // implicit NPY lookup to NPZ. This also repairs earlier project snapshots with missing recipes.
      const temporary = TempDirectory.create("classic_lut");
      try {
        const source = await temporary.write("classic.npy", saveNpy(rgb));
        const runtime = await loadLut(await nativeOpenCV(), source, metadata.color_mode as string);
        rgb = runtime.lut_rgb as NpyArray;
        stacks = runtime.ref_stacks as NpyArray;
        metadata.layer_order = runtime.layer_order;
      } finally {
        await temporary.remove();
      }
    }
  }
  if (stacks !== null) {
    // LUTManager.save_npz_with_metadata
    const text = pyJsonDumps(metadata.toDict(), { ensureAscii: false });
    return writeAt(directory, name, saveNpz({ rgb, stacks, metadata_json: { dtype: "str", shape: [], data: [text] } }));
  }
  // None must remain absent, not an object array requiring pickle.
  const text = pyJsonDumps(metadata.toDict());
  return writeAt(directory, name, saveNpz({ rgb, metadata_json: { dtype: "str", shape: [], data: [text] } }, true));
}

export function scrubSourcePaths(value: unknown): unknown {
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [key, item] of value) {
      const text = pyStr(key);
      if (text.endsWith("_path") || text.endsWith("_paths")) continue;
      if (key === "source_references" || key === "path_hint") continue;
      out.set(key, scrubSourcePaths(item));
    }
    return out;
  }
  if (Array.isArray(value)) return value.map(scrubSourcePaths);
  return value;
}

function copyMetadata(metadata: LUTMetadata): LUTMetadata {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(metadata)) as LUTMetadata, metadata);
  copy.palette = metadata.palette.map((entry) => ({ ...entry }));
  copy.capabilities = [...metadata.capabilities];
  return copy;
}

/** Freeze loader output and every native dependency without machine paths. */
export async function packLutSource(path: string): Promise<Uint8Array> {
  const { rgb, stacks, metadata: originalMetadata } = await LUTManager.loadLutWithMetadata(path);
  const metadata = copyMetadata(originalMetadata);
  const originalExtensions = metadata.extensions;
  metadata.extensions = scrubSourcePaths(originalExtensions) as Map<string, unknown>;
  const dependencyFiles = new Map<string, Uint8Array>();

  const capture = async (source: unknown): Promise<string> => {
    if (typeof source !== "string") {
      throw new PyTypeError(
        `argument should be a str or an os.PathLike object where __fspath__ returns a str, not '${pyTypeName(source)}'`,
      );
    }
    const suffix = suffixOf(source).toLowerCase();
    if (!(await nativeFileExists(source)) || !DEPENDENCY_SUFFIXES.has(suffix)) {
      throw new ValueError("Native LUT dependency is missing or unsupported");
    }
    let data: Uint8Array = await readNativeFile(source);
    if (suffix === ".json") {
      data = encodeUtf8(pyJsonDumps(scrubSourcePaths(jsonLoadsBytes(data)), { ensureAscii: false }));
    } else if (suffix === ".msgpack") {
      data = lutMsgpackDumps(scrubSourcePaths(lutMsgpackLoads(data)));
    }
    const name = `dependencies/${dependencyFiles.size}${suffix}`;
    dependencyFiles.set(name, data);
    return name;
  };

  for (const field of PATH_FIELDS) {
    const source = originalExtensions.get(field);
    if (pyBool(source)) metadata.extensions.set(field, await capture(source));
  }
  if (pyBool(originalExtensions.get("native_db_paths"))) {
    const captured: string[] = [];
    for (const source of pyIterate(originalExtensions.get("native_db_paths"))) captured.push(await capture(source));
    metadata.extensions.set("native_db_paths", captured);
  }
  const directory = TempDirectory.create("lumina_lut_snapshot");
  try {
    const target = await saveSnapshotNpz(directory, "lut.npz", rgb, stacks, metadata);
    dependencyFiles.set("lut.npz", await readFileBytes(target));
  } finally {
    await directory.remove();
  }
  let total = 0;
  for (const data of dependencyFiles.values()) total += data.length;
  if (total > MAX_DEPENDENCY_BYTES) throw new ValueError("LUT source exceeds the project resource limit");
  const dateTime = localDateTime();
  return writeZip([
    { name: "source.json", data: new TextEncoder().encode(SOURCE_HEADER), dateTime },
    ...[...dependencyFiles].map(([name, data]) => ({ name, data, dateTime })),
  ]);
}

/** Validate and materialize a snapshot exclusively inside its owned root. Returns the storage path of lut.npz. */
export async function unpackLutSource(data: Uint8Array, directory: TempDirectory): Promise<string> {
  if (data.length > MAX_DEPENDENCY_BYTES) throw new ValueError("LUT source exceeds the project resource limit");
  // PR606 used direct NPZ snapshots. Convert those through the same loader, dropping machine paths before exposing
  // the resource to a new session.
  try {
    await preflightZipDirectory(data as Uint8Array<ArrayBuffer>, MAX_ENTRIES);
  } catch (exc) {
    if (exc instanceof ZipBudgetError) throw new ValueError("Invalid LUT resource entries", { cause: exc });
    if (!(exc instanceof BadZipFile)) throw exc; // ZipReader reports it like the original
  }
  const archive = new ZipReader(data);
  const namelist = archive.entries.map((entry) => entry.name);
  const isLegacy = !namelist.includes("source.json") && namelist.includes("rgb.npy");
  if (isLegacy) {
    validateNpzBudget(data);
    const target = await directory.write("lut.npz", data);
    const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(target);
    if ([...PATH_FIELDS, "native_db_paths"].some((field) => pyBool(metadata.extensions.get(field)))) {
      throw new ValueError("Legacy project did not embed its native LUT dependencies");
    }
    metadata.extensions = scrubSourcePaths(metadata.extensions) as Map<string, unknown>;
    return saveSnapshotNpz(directory, "lut.npz", rgb, stacks, metadata);
  }
  const infos = archive.entries;
  if (infos.length > MAX_ENTRIES || new Set(infos.map((info) => info.name)).size !== infos.length) {
    throw new ValueError("Invalid LUT resource entries");
  }
  if (infos.reduce((total, info) => total + info.size, 0) > MAX_DEPENDENCY_BYTES) {
    throw new ValueError("Expanded LUT source exceeds the project resource limit");
  }
  for (const info of infos) {
    const parts = posixParts(info.name);
    if (info.name.startsWith("/") || parts.includes("..") || info.name.includes("\\") || info.isDir) {
      throw new ValueError("Invalid LUT resource path");
    }
    if (
      info.name !== "source.json" && info.name !== "lut.npz" &&
      (parts.length !== 2 || parts[0] !== "dependencies" || !DEPENDENCY_SUFFIXES.has(suffixOf(info.name)))
    ) {
      throw new ValueError("Unexpected LUT resource");
    }
  }
  if (!pyEq(jsonLoadsBytes(archive.read("source.json")), new Map<string, unknown>([["format", "lumina-lut-source"], ["version", 1]]))) {
    throw new ValueError("Unsupported LUT source version");
  }
  for (const info of infos) {
    let content = archive.read(info);
    const suffix = suffixOf(info.name);
    if (suffix === ".npz") validateNpzBudget(content);
    else if (suffix === ".npy") validateNpyHeader(content, content.length);
    if (info.name.startsWith("dependencies/")) {
      if (suffix === ".json") {
        content = encodeUtf8(pyJsonDumps(scrubSourcePaths(jsonLoadsBytes(content)), { allowNan: false }));
      } else if (suffix === ".msgpack") {
        content = lutMsgpackDumps(scrubSourcePaths(lutMsgpackLoads(content)));
      }
    }
    await directory.write(info.name, content);
  }

  const target = directory.path("lut.npz");
  // Inspect NPZ metadata before the loader has a chance to follow references.
  const source = npLoad(await readFileBytes(target));
  if (!(source instanceof NpzFile)) throw new PyTypeError("'numpy.ndarray' object does not support the context manager protocol");
  const raw = source.get("metadata_json");
  if (arraySize(raw) !== 1) throw new ValueError("can only convert an array of size 1 to a Python scalar");
  const metadata = LUTMetadata.fromDict(lutJsonLoads(pyStr((raw.data as ArrayLike<unknown>)[0])));
  const original = metadata.extensions;
  const safeExtensions = scrubSourcePaths(original) as Map<string, unknown>;
  const names = new Set(infos.map((info) => info.name));

  const rebind = (name: unknown): string => {
    if (typeof name !== "string" || !names.has(name) || !name.startsWith("dependencies/")) {
      throw new ValueError("Missing or external LUT dependency");
    }
    return directory.path(name);
  };

  for (const field of PATH_FIELDS) {
    if (pyBool(original.get(field))) safeExtensions.set(field, rebind(original.get(field)));
  }
  if (pyBool(original.get("native_db_paths"))) {
    safeExtensions.set("native_db_paths", pyIterate(original.get("native_db_paths")).map(rebind));
  }
  metadata.extensions = safeExtensions;
  const { rgb, stacks } = await LUTManager.loadLutWithMetadata(target);
  return saveSnapshotNpz(directory, "lut.npz", rgb, stacks, metadata);
}
