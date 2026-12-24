// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_dynamic_catalog_cache.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Persistent cache of exact dynamic candidate catalogs. Storage as in core/material_cache.ts: upstream's
// `<cache dir>/dynamic-catalogs/catalog-<uuid>.npz` (and its `.meta.json` record) is the large file
// "solver_cache/dynamic-catalogs/catalog-<uuid>.npz" (or "R/_solver_cache/..." for a cache root R). File names,
// metadata and arrays are upstream's; the .npz bytes are not (deflate by lib/zip_file.ts), the arrays read back are.
//
// Differences: upstream's per-key thread and file locks (`<path>.lock` files) are Web Locks with the same names,
// without lock files; the registry lock keeps its 30 s timeout. A corrupt catalog is quarantined by renaming its
// record. report_worker_stage (worker diagnostics) is not ported. A big-endian .npy member is read as its value
// (NumPy would reject its dtype as a corrupt catalog).
import { getLogger } from "../api/structured_logging";
import { Sha256 } from "../api/feedback_sha256";
import { transaction, withLock } from "../engine/db";
import {
  BadZipFile, EOFError, FileNotFoundError, KeyError, OSError, PyTypeError, ValueError, ZlibError, registerError,
} from "../engine/errors";
import { type LargeFileRecord, deleteLargeFile, publishLargeFile, readLargeFile } from "../engine/large_files";
import { getEngineId, writeFile } from "../engine/storage";
import { type NpyArray, loadNpy, readNpyArrayHeader, readNpyMagic } from "../lib/npy";
import { pyCasefold, pyStr, pyStrip } from "../lib/py_builtins";
import { type JsonValue, PyFloat, compareCodePoints, pyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { decodeUtf8 } from "../lib/utf8";
import { type ZipFile, openZipFile } from "../lib/zip_file";
import type { OpenCV } from "../wasm/opencv";
import {
  cacheFileExists, cacheMetaPathFor, defaultCacheDirectory, describeMaterial, findCacheRecord,
  legacyMaterialEnumerationKey, newCacheId, pyEqual, readNpyMember, writeCacheNpz,
} from "./material_cache";
import { HYBRID_CANDIDATE_ALGORITHM_VERSION } from "./material_candidate_cache";
import { type MaterialParams, rgbToLab } from "./material_color_solver";
import { DynamicMaterialCandidateError } from "./material_dynamic_errors";
import { DynamicCandidateCatalog, isMaterialParams, isTaskFailure } from "./material_dynamic_solver";

export const DYNAMIC_CATALOG_SCHEMA_VERSION = 2;
export const DYNAMIC_CATALOG_ALGORITHM_VERSION = "dynamic-ciede2000-v2";
const DYNAMIC_CACHE_SUBDIRECTORY = "dynamic-catalogs";
const CACHE_LOCK_TIMEOUT_SECONDS = 30.0;
const CATALOG_BLOCK_ROWS = 65_536;
const PAYLOAD_FIELDS = [
  "score_srgb", "score_lab", "print_recipes_canonical", "minimum_actual_layer_counts", "max_layer_reachable",
  "source_indices", "metadata_json",
];
const log = getLogger("core.material_dynamic_catalog_cache");

/** One malformed dynamic catalog cache entry. */
export class DynamicCatalogCacheCorruptionError extends ValueError {}
registerError("DynamicCatalogCacheCorruptionError", DynamicCatalogCacheCorruptionError);

/** Every input that defines one candidate universe (`as_metadata()` is dynamicCatalogKeyMetadata()). */
export interface DynamicCatalogCacheKey {
  readonly algorithm_version: string;
  readonly candidate_source_version: string;
  readonly palette_descriptor: string;
  readonly backing_material_descriptor: string;
  readonly material_count: number;
  readonly layer_height_mm: number;
  readonly substrate: string;
  readonly min_layer_count: number;
  readonly max_layer_count: number;
  readonly candidate_budget: number;
}

/** `DynamicCatalogCacheKey.as_metadata()`, with the height as a Python float. */
export function dynamicCatalogKeyMetadata(key: DynamicCatalogCacheKey): Record<string, JsonValue> {
  return {
    algorithm_version: key.algorithm_version,
    candidate_source_version: key.candidate_source_version,
    palette_descriptor: key.palette_descriptor,
    backing_material_descriptor: key.backing_material_descriptor,
    material_count: key.material_count,
    layer_height_mm: pyFloat(key.layer_height_mm),
    substrate: key.substrate,
    min_layer_count: key.min_layer_count,
    max_layer_count: key.max_layer_count,
    candidate_budget: key.candidate_budget,
  };
}

/** Validated fields used by gamut analysis. */
export interface DynamicCatalogColors {
  readonly score_srgb: Uint8Array;
  readonly score_lab: Float64Array;
  readonly minimum_actual_layer_counts: Int16Array;
}

export interface CachedDynamicCandidateCatalog {
  readonly catalog: DynamicCandidateCatalog | DynamicCatalogColors;
  readonly candidate_count_before_dedup: number;
}

export interface DynamicCatalogCacheResult extends CachedDynamicCandidateCatalog {
  readonly cache_hit: boolean;
  /** One corrupt entry was quarantined before the build. */
  readonly rebuilt_corrupt: boolean;
}

/** Returns a user-order catalog and its pre-deduplication row count. */
export type DynamicCatalogBuilder = () => Promise<[DynamicCandidateCatalog, number]>;

function catalogColors(catalog: DynamicCandidateCatalog): DynamicCatalogColors {
  return {
    score_srgb: catalog.score_srgb, score_lab: catalog.score_lab,
    minimum_actual_layer_counts: catalog.minimum_actual_layer_counts,
  };
}

function validateMaterials(materials: readonly MaterialParams[]): void {
  if (!Array.isArray(materials) || materials.length === 0) throw new ValueError("materials must be a non-empty list");
  if (!materials.every(isMaterialParams)) throw new PyTypeError("materials must contain MaterialParams values");
}

const compactSorted = (value: unknown, ensureAscii = true) =>
  pyJsonDumps(value, { sortKeys: true, separators: [",", ":"], ensureAscii });

const sha256Text = (text: string) => new Sha256().update(new TextEncoder().encode(text)).hexdigest();

/** `_serialized_material()`. */
export function serializedMaterial(material: MaterialParams): string {
  return compactSorted(describeMaterial(material));
}

/** `_serialized_palette()`: descriptors in dynamic canonical order. */
export async function serializedPalette(materials: readonly MaterialParams[]): Promise<string> {
  const order = await dynamicMaterialCanonicalOrder(materials);
  return compactSorted(order.map((index) => describeMaterial(materials[index]!)));
}

/** `_legacy_dynamic_enumeration_key()`: the historical dynamic recipe order, never a cache identity. */
export async function legacyDynamicEnumerationKey(material: MaterialParams): Promise<string> {
  return sha256Text(compactSorted({
    directory_name: pyCasefold(pyStrip(pyStr(material.directory_name))),
    name: pyCasefold(pyStrip(pyStr(material.name))),
    optical_fingerprint: await legacyMaterialEnumerationKey(material),
  }));
}

/** `dynamic_material_canonical_order()`: palette indices sorted by stable identity and optical properties. */
export async function dynamicMaterialCanonicalOrder(materials: readonly MaterialParams[]): Promise<number[]> {
  validateMaterials(materials);
  const identities = materials.map(serializedMaterial);
  if (new Set(identities).size !== identities.length) {
    throw new ValueError("dynamic material catalog does not support duplicate material identities");
  }
  const keys = await Promise.all(materials.map(legacyDynamicEnumerationKey));
  return materials.map((_m, index) => index).sort((a, b) => compareCodePoints(keys[a]!, keys[b]!));
}

const isInteger = (value: unknown) =>
  typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));

export interface DynamicCatalogKeyOptions {
  backingMaterialIndex: number;
  layerHeightMm: number;
  substrate: string;
  minLayerCount: number;
  maxLayerCount: number;
  candidateBudget: number;
  algorithmVersion?: string;
}

/** `build_dynamic_catalog_cache_key()`: the order-independent identity of one dynamic catalog. */
export async function buildDynamicCatalogCacheKey(
  materials: readonly MaterialParams[],
  { backingMaterialIndex, layerHeightMm, substrate, minLayerCount, maxLayerCount, candidateBudget,
    algorithmVersion = DYNAMIC_CATALOG_ALGORITHM_VERSION }: DynamicCatalogKeyOptions,
): Promise<DynamicCatalogCacheKey> {
  validateMaterials(materials);
  for (const [name, value] of [
    ["backing_material_index", backingMaterialIndex], ["min_layer_count", minLayerCount],
    ["max_layer_count", maxLayerCount], ["candidate_budget", candidateBudget],
  ] as const) {
    if (typeof value === "boolean" || !isInteger(value)) throw new PyTypeError(`${name} must be an integer`);
  }
  const backingIndex = Number(backingMaterialIndex);
  const minimum = Number(minLayerCount);
  const maximum = Number(maxLayerCount);
  const budget = Number(candidateBudget);
  if (!(backingIndex >= 0 && backingIndex < materials.length)) {
    throw new ValueError("backing_material_index is outside the material palette");
  }
  if (!(minimum >= 5 && minimum <= maximum && maximum <= 30)) {
    throw new ValueError("dynamic layer range must satisfy 5 <= min <= max <= 30");
  }
  if (budget <= 0) throw new ValueError("candidate_budget must be positive");
  const height = layerHeightMm as unknown;
  if (typeof height === "boolean" || !(typeof height === "number" || typeof height === "bigint" || height instanceof PyFloat)) {
    throw new PyTypeError("layer_height_mm must be a real number");
  }
  const normalizedHeight = height instanceof PyFloat ? height.value : Number(height);
  if (!Number.isFinite(normalizedHeight) || normalizedHeight <= 0.0) {
    throw new ValueError("layer_height_mm must be finite and positive");
  }
  const normalizedSubstrate = pyStr(substrate).toLowerCase();
  if (normalizedSubstrate !== "white" && normalizedSubstrate !== "black") {
    throw new ValueError("substrate must be 'white' or 'black'");
  }
  const normalizedVersion = pyStrip(pyStr(algorithmVersion));
  if (!normalizedVersion) throw new ValueError("algorithm_version must not be empty");
  return {
    algorithm_version: normalizedVersion + (materials[backingIndex]!.backing_only ? "/backing-only" : ""),
    candidate_source_version: HYBRID_CANDIDATE_ALGORITHM_VERSION,
    palette_descriptor: await serializedPalette(materials),
    backing_material_descriptor: serializedMaterial(materials[backingIndex]!),
    material_count: materials.length,
    layer_height_mm: normalizedHeight,
    substrate: normalizedSubstrate,
    min_layer_count: minimum,
    max_layer_count: maximum,
    candidate_budget: budget,
  };
}

const catalogDirectory = (cacheRoot: string | null) => `${defaultCacheDirectory(cacheRoot)}/${DYNAMIC_CACHE_SUBDIRECTORY}`;
const recordExpectation = (key: DynamicCatalogCacheKey) => ({
  schema_version: DYNAMIC_CATALOG_SCHEMA_VERSION, key: dynamicCatalogKeyMetadata(key),
});
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const stem = (path: string) => {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

/** `dynamic_catalog_cache_file_path()`: the registered .npz key of `key`, or a new opaque one. */
export async function dynamicCatalogCacheFilePath(
  key: DynamicCatalogCacheKey, { cacheRoot = null }: { cacheRoot?: string | null } = {},
): Promise<string> {
  const directory = catalogDirectory(cacheRoot);
  return (await findCacheRecord(directory, recordExpectation(key))) ?? `${directory}/catalog-${newCacheId()}.npz`;
}

async function findRegisteredCatalogRecord(key: DynamicCatalogCacheKey, cacheRoot: string | null): Promise<string | null> {
  return findCacheRecord(catalogDirectory(cacheRoot), recordExpectation(key));
}

/** `find_dynamic_candidate_catalog_file()`: the built catalog of `key`, without creating anything. */
export async function findDynamicCandidateCatalogFile(
  key: DynamicCatalogCacheKey, { cacheRoot = null }: { cacheRoot?: string | null } = {},
): Promise<string | null> {
  const path = await findRegisteredCatalogRecord(key, cacheRoot);
  return path !== null && (await cacheFileExists(path)) ? path : null;
}

/**
 * `_DynamicCatalogKeyLock`: run `fn` while holding the lock of `path` (upstream's `<path>.lock`), waiting at most
 * `timeoutSeconds` when given. A lock that cannot be acquired is a DynamicMaterialCandidateError.
 */
export async function withDynamicCatalogKeyLock<T>(
  path: string, layerCount: number, fn: () => Promise<T>, timeoutSeconds: number | null = null,
): Promise<T> {
  let acquired = false;
  try {
    return await withLock(`dynamic-catalog:${path}.lock`, () => {
      acquired = true;
      return fn();
    }, timeoutSeconds === null ? {} : { signal: AbortSignal.timeout(timeoutSeconds * 1000) });
  } catch (error) {
    if (acquired) throw error;
    const failure = new DynamicMaterialCandidateError("dynamic catalog cache lock could not be acquired", {
      layer_count: layerCount, phase: "dynamic_catalog_cache_lock",
    });
    failure.cause = error;
    throw failure;
  }
}

/** `delete_dynamic_candidate_catalog()`: remove the saved catalog of `key`, keeping its record and lock identity. */
export async function deleteDynamicCandidateCatalog(
  key: DynamicCatalogCacheKey, { cacheRoot = null }: { cacheRoot?: string | null } = {},
): Promise<boolean> {
  const path = await findRegisteredCatalogRecord(key, cacheRoot);
  if (path === null) return false;
  return withDynamicCatalogKeyLock(path, key.max_layer_count, async () => {
    const removed = await cacheFileExists(path);
    await deleteLargeFile(path);
    return removed;
  });
}

async function canonicalIndexMaps(materials: readonly MaterialParams[]): Promise<[Int32Array, Int32Array]> {
  const canonicalToUser = Int32Array.from(await dynamicMaterialCanonicalOrder(materials));
  if (canonicalToUser.length !== materials.length) throw new ValueError("canonical material order has an invalid shape");
  const userToCanonical = new Int32Array(materials.length);
  canonicalToUser.forEach((user, canonical) => { userToCanonical[user] = canonical; });
  return [canonicalToUser, userToCanonical];
}

function canonicalBackingIndex(
  materials: readonly MaterialParams[], key: DynamicCatalogCacheKey, userToCanonical: Int32Array,
): number {
  const index = materials.findIndex((material) => serializedMaterial(material) === key.backing_material_descriptor);
  if (index < 0) throw new ValueError("backing material descriptor is absent from the palette");
  return userToCanonical[index]!;
}

/** `_metadata_bytes()`: compact, sorted, non-ASCII JSON as a uint8 array. */
export function metadataBytes(metadata: Record<string, JsonValue>): NpyArray {
  const data = new TextEncoder().encode(compactSorted(metadata, false));
  return { dtype: "uint8", shape: [data.length], data };
}

function corruption(message: string, cause?: unknown): never {
  const error = new DynamicCatalogCacheCorruptionError(message);
  if (cause !== undefined) error.cause = cause;
  throw error;
}

const same = (shape: readonly number[], expected: readonly number[]) =>
  shape.length === expected.length && shape.every((n, i) => n === expected[i]);

/** `int(value)` of a parsed JSON value: TypeError or ValueError like Python. */
function pyInt(value: JsonValue | undefined, name: string): number {
  if (value === undefined) throw new KeyError(name);
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number" || typeof value === "bigint") return Number(value);
  if (value instanceof PyFloat) {
    if (!Number.isFinite(value.value)) throw new ValueError("cannot convert float NaN or infinity to integer");
    return Math.trunc(value.value);
  }
  if (typeof value === "string") {
    const text = pyStrip(value).replaceAll("_", "");
    if (/^[+-]?\d+$/.test(text) && !/__|^_|_$/.test(pyStrip(value))) return Number(text);
    throw new ValueError(`invalid literal for int() with base 10: '${value}'`);
  }
  throw new PyTypeError(`int() argument must be a string, a bytes-like object or a real number, not '${
    value === null ? "NoneType" : Array.isArray(value) ? "list" : "dict"}'`);
}

const isDict = (value: unknown): value is Record<string, JsonValue> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat);
const metaGet = (metadata: Record<string, JsonValue>, key: string): JsonValue | null =>
  Object.hasOwn(metadata, key) ? metadata[key]! : null;

function checkRecipeLayout(shape: readonly number[], descr: string, rowCount: number, key: DynamicCatalogCacheKey): void {
  if (!same(shape, [rowCount, key.max_layer_count])) corruption("dynamic catalog recipe shape is invalid");
  if (descr !== "int32") corruption("dynamic catalog field print_recipes_canonical has an invalid dtype");
}

/** `_validate_recipe_block()` of a (rows, columns) block whose first column is layer `firstLayer`. */
function validateRecipeBlock(
  recipes: ArrayLike<number>, columns: number, counts: ArrayLike<number>, backing: number,
  key: DynamicCatalogCacheKey, firstLayer = 0,
): void {
  if (recipes.length === 0) throw new ValueError("zero-size array to reduction operation minimum which has no identity");
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < recipes.length; i++) {
    low = Math.min(low, recipes[i]!);
    high = Math.max(high, recipes[i]!);
  }
  if (low < 0 || high >= key.material_count) corruption("dynamic catalog recipe contains invalid canonical indices");
  for (let row = 0; row < counts.length; row++) {
    const padding = key.max_layer_count - counts[row]!;
    for (let column = 0; column < columns; column++) {
      if (firstLayer + column < padding && recipes[row * columns + column] !== backing) {
        corruption("dynamic catalog backing padding is inconsistent");
      }
    }
  }
}

/**
 * `_validate_catalog_payload()`: every structural and scoring check of a catalog payload. `payload` may lack
 * print_recipes_canonical (colors only). Returns the canonical-to-user map, the canonical backing index and the
 * pre-deduplication count.
 */
async function validateCatalogPayload(
  cv: OpenCV, payload: Record<string, NpyArray>, metadata: Record<string, JsonValue>,
  materials: readonly MaterialParams[], key: DynamicCatalogCacheKey,
): Promise<[Int32Array, number, number]> {
  if (!pyEqual(metaGet(metadata, "schema_version"), DYNAMIC_CATALOG_SCHEMA_VERSION)) {
    corruption("dynamic catalog schema version mismatch");
  }
  if (!pyEqual(metaGet(metadata, "key"), dynamicCatalogKeyMetadata(key))) corruption("dynamic catalog key mismatch");
  if (!pyEqual(metaGet(metadata, "recipe_index_space"), "canonical")) {
    corruption("dynamic catalog recipes are not canonical indices");
  }
  const [canonicalToUser] = await canonicalIndexMaps(materials);
  const canonicalIdentities = [...canonicalToUser].map((user) => serializedMaterial(materials[user]!));
  if (!pyEqual(metaGet(metadata, "canonical_material_descriptors"), canonicalIdentities)) {
    corruption("dynamic catalog canonical material identities are invalid");
  }
  for (const [field, dtype] of [
    ["score_srgb", "uint8"], ["score_lab", "float64"], ["minimum_actual_layer_counts", "int16"],
    ["max_layer_reachable", "bool"], ["source_indices", "int64"],
  ]) {
    if (!(field! in payload) || payload[field!]!.dtype !== dtype) corruption(`dynamic catalog field ${field} has an invalid dtype`);
  }
  const scoreSrgb = payload.score_srgb!;
  const scoreLab = payload.score_lab!;
  const recipes = payload.print_recipes_canonical;
  const minimumCounts = payload.minimum_actual_layer_counts!;
  const maxReachable = payload.max_layer_reachable!;
  const sourceIndices = payload.source_indices!;
  const rowCount = scoreSrgb.shape.length === 2 ? scoreSrgb.shape[0]! : -1;
  if (rowCount <= 0 || !same(scoreSrgb.shape, [rowCount, 3])) corruption("dynamic catalog score_srgb shape is invalid");
  if (!same(scoreLab.shape, [rowCount, 3])) corruption("dynamic catalog score_lab shape is invalid");
  if (recipes !== undefined) checkRecipeLayout(recipes.shape, recipes.dtype, rowCount, key);
  if ([minimumCounts, maxReachable, sourceIndices].some((value) => !same(value.shape, [rowCount]))) {
    corruption("dynamic catalog vector field shape is invalid");
  }
  let beforeCount: number;
  let afterCount: number;
  let canonicalBacking: number;
  try {
    beforeCount = pyInt(metaGet(metadata, "candidate_count_before_dedup") ?? undefined, "candidate_count_before_dedup");
    afterCount = pyInt(metaGet(metadata, "candidate_count_after_dedup") ?? undefined, "candidate_count_after_dedup");
    canonicalBacking = pyInt(
      metaGet(metadata, "canonical_backing_material_index") ?? undefined, "canonical_backing_material_index");
  } catch (error) {
    if (error instanceof KeyError || error instanceof PyTypeError || error instanceof ValueError) {
      corruption("dynamic catalog count metadata is invalid", error);
    }
    throw error;
  }
  if (beforeCount < rowCount || afterCount !== rowCount) corruption("dynamic catalog candidate counts are inconsistent");
  const sources = sourceIndices.data as BigInt64Array;
  const sorted = sources.slice().sort();
  const before = BigInt(beforeCount);
  if (sorted.length && (sorted[0]! < 0n || sorted[sorted.length - 1]! >= before || sorted.some((v, i) => i > 0 && v === sorted[i - 1]))) {
    corruption("dynamic catalog source indices are invalid");
  }
  if (!(canonicalBacking >= 0 && canonicalBacking < materials.length)) {
    corruption("dynamic catalog canonical backing index is invalid");
  }
  if (!pyEqual(metaGet(metadata, "canonical_backing_material_descriptor"), key.backing_material_descriptor)
    || canonicalIdentities[canonicalBacking] !== key.backing_material_descriptor) {
    corruption("dynamic catalog canonical backing identity is invalid");
  }
  const reachable = maxReachable.data as Uint8Array;
  if (!reachable.some((v) => v !== 0)) corruption("dynamic catalog has no fixed-maximum reachable candidate");
  const seenColors = new Uint8Array(1 << 24);
  const rgbAll = scoreSrgb.data as Uint8Array;
  const labAll = scoreLab.data as Float64Array;
  const countsAll = minimumCounts.data as Int16Array;
  for (let start = 0; start < rowCount; start += CATALOG_BLOCK_ROWS) {
    const end = Math.min(rowCount, start + CATALOG_BLOCK_ROWS);
    const rgb = rgbAll.subarray(3 * start, 3 * end);
    const lab = labAll.subarray(3 * start, 3 * end);
    const counts = countsAll.subarray(start, end);
    for (let row = 0; row < end - start; row++) {
      const packed = (rgb[3 * row]! << 16) | (rgb[3 * row + 1]! << 8) | rgb[3 * row + 2]!;
      if (seenColors[packed]) corruption("dynamic catalog score_srgb rows are not unique");
      seenColors[packed] = 1;
    }
    if (!lab.every(Number.isFinite)) corruption("dynamic catalog score_lab contains non-finite values");
    const expectedLab = rgbToLab(cv, rgb);
    if (!lab.every((value, i) => value === expectedLab[i])) {
      corruption("dynamic catalog score_lab violates the scoring contract");
    }
    let low = Infinity;
    let high = -Infinity;
    for (const count of counts) {
      low = Math.min(low, count);
      high = Math.max(high, count);
    }
    if (low < key.min_layer_count || high > key.max_layer_count) {
      corruption("dynamic catalog actual layer counts are outside the key range");
    }
    if (counts.some((count, row) => count === key.max_layer_count && !reachable[start + row])) {
      corruption("dynamic catalog maximum-layer candidates are not reachable");
    }
    if (recipes !== undefined) {
      const width = key.max_layer_count;
      validateRecipeBlock((recipes.data as Int32Array).subarray(start * width, end * width), width, counts,
        canonicalBacking, key);
    }
  }
  return [canonicalToUser, canonicalBacking, beforeCount];
}

/** Reads a ZIP member in order, like ZipExtFile.read(size). */
class MemberReader {
  #pending = new Uint8Array(0);
  #done = false;

  constructor(private readonly chunks: AsyncGenerator<Uint8Array>) {}

  /** Up to `size` bytes; fewer only at the end, which also checks the member's CRC. */
  async read(size: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let total = 0;
    while (total < size) {
      if (this.#pending.length === 0) {
        if (this.#done) break;
        const next = await this.chunks.next();
        if (next.done) {
          this.#done = true;
          break;
        }
        this.#pending = next.value;
        continue;
      }
      const take = Math.min(size - total, this.#pending.length);
      parts.push(this.#pending.subarray(0, take));
      this.#pending = this.#pending.subarray(take);
      total += take;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

/** `_validate_recipe_member()`: check the NPY recipe member block by block without loading the whole table. */
async function validateRecipeMember(
  stream: AsyncGenerator<Uint8Array>, counts: Int16Array, backing: number, key: DynamicCatalogCacheKey,
): Promise<void> {
  const reader = new MemberReader(stream);
  const magic = await reader.read(8);
  const [major, minor] = readNpyMagic(magic);
  let version: 1 | 2;
  if (major === 1 && minor === 0) version = 1;
  else if ((major === 2 || major === 3) && minor === 0) version = 2; // read_array_header_2_0 for v3 too
  else corruption("dynamic catalog recipe header version is invalid");
  const lengthBytes = await reader.read(version === 1 ? 2 : 4);
  const view = new DataView(lengthBytes.buffer, lengthBytes.byteOffset, lengthBytes.byteLength);
  const headerLength = lengthBytes.length < (version === 1 ? 2 : 4)
    ? 0 : version === 1 ? view.getUint16(0, true) : view.getUint32(0, true);
  const header = await reader.read(headerLength);
  const bytes = new Uint8Array(magic.length + lengthBytes.length + header.length);
  bytes.set(magic);
  bytes.set(lengthBytes, magic.length);
  bytes.set(header, magic.length + lengthBytes.length);
  const { shape, fortranOrder, dtype } = readNpyArrayHeader(bytes, version);
  checkRecipeLayout(shape, dtype.descr === "<i4" ? "int32" : String(dtype.descr), counts.length, key);
  const columns = fortranOrder ? 1 : key.max_layer_count;
  for (let firstLayer = 0; firstLayer < key.max_layer_count; firstLayer += columns) {
    for (let start = 0; start < counts.length; start += CATALOG_BLOCK_ROWS) {
      const blockCounts = counts.subarray(start, start + CATALOG_BLOCK_ROWS);
      const size = blockCounts.length * columns * 4;
      const data = await reader.read(size);
      if (data.length !== size) corruption("dynamic catalog recipe table is truncated");
      const recipes = new Int32Array(data.slice().buffer);
      validateRecipeBlock(recipes, columns, blockCounts, backing, key, firstLayer);
    }
  }
  // Read to the end so the member's CRC is checked.
  if ((await reader.read(1)).length) corruption("dynamic catalog recipe table has unexpected trailing data");
}

/** The members of an .npz by their np.load name (".npy" removed). */
function npzMembers(zip: ZipFile): Map<string, string> {
  const members = new Map<string, string>();
  for (const name of zip.names) members.set(name.endsWith(".npy") ? name.slice(0, -4) : name, name);
  return members;
}

async function loadCatalogUnlocked(
  cv: OpenCV, materials: readonly MaterialParams[], key: DynamicCatalogCacheKey, path: string, colorsOnly = false,
): Promise<CachedDynamicCandidateCatalog | null> {
  const stored = await readLargeFile(path);
  if (stored === null) return null;
  try {
    const zip = await openZipFile(stored.file);
    const members = npzMembers(zip);
    if (members.size !== PAYLOAD_FIELDS.length || !PAYLOAD_FIELDS.every((field) => members.has(field))) {
      corruption("dynamic catalog payload fields are invalid");
    }
    const load = (field: string) => readNpyMember(zip, members.get(field)!);
    const metadataRaw = await load("metadata_json");
    if (metadataRaw.dtype !== "uint8" || metadataRaw.shape.length !== 1) {
      corruption("dynamic catalog metadata_json encoding is invalid");
    }
    const metadata = pyJsonLoads(decodeUtf8(metadataRaw.data as Uint8Array));
    if (!isDict(metadata)) corruption("dynamic catalog metadata must be an object");
    // int(metadata["candidate_count_after_dedup"]) of upstream's report_worker_stage call.
    pyInt(Object.hasOwn(metadata, "candidate_count_after_dedup") ? metadata.candidate_count_after_dedup : undefined,
      "candidate_count_after_dedup");
    const payload: Record<string, NpyArray> = {};
    for (const field of PAYLOAD_FIELDS) {
      if (field === "metadata_json" || (colorsOnly && field === "print_recipes_canonical")) continue;
      payload[field] = await load(field);
    }
    const [canonicalToUser, backing, beforeCount] = await validateCatalogPayload(cv, payload, metadata, materials, key);
    const srgb = payload.score_srgb!.data as Uint8Array;
    const lab = payload.score_lab!.data as Float64Array;
    const counts = payload.minimum_actual_layer_counts!.data as Int16Array;
    let catalog: DynamicCandidateCatalog | DynamicCatalogColors;
    if (colorsOnly) {
      await validateRecipeMember(zip.stream(members.get("print_recipes_canonical")!), counts, backing, key);
      catalog = { score_srgb: srgb, score_lab: lab, minimum_actual_layer_counts: counts };
    } else {
      const recipes = payload.print_recipes_canonical!;
      catalog = new DynamicCandidateCatalog({
        score_srgb: srgb, score_lab: lab,
        print_recipes: (recipes.data as Int32Array).map((index) => canonicalToUser[index]!),
        recipe_width: recipes.shape[1]!, minimum_actual_layer_counts: counts,
        max_layer_reachable: payload.max_layer_reachable!.data as Uint8Array,
        source_indices: payload.source_indices!.data as BigInt64Array,
      });
    }
    return { catalog, candidate_count_before_dedup: beforeCount };
  } catch (error) {
    if (error instanceof DynamicCatalogCacheCorruptionError) throw error;
    if (error instanceof OSError || error instanceof PyTypeError || error instanceof ValueError
      || error instanceof KeyError || error instanceof EOFError || error instanceof BadZipFile
      || error instanceof ZlibError) {
      corruption("dynamic catalog NPZ cannot be loaded", error);
    }
    throw error;
  }
}

/** `_prepare_catalog_payload()`: the validated arrays of a user-order catalog, with canonical recipe indices. */
async function prepareCatalogPayload(
  cv: OpenCV, catalog: DynamicCandidateCatalog,
  { materials, key, candidateCountBeforeDedup }: {
    materials: readonly MaterialParams[]; key: DynamicCatalogCacheKey; candidateCountBeforeDedup: number;
  },
): Promise<Record<string, NpyArray>> {
  validateMaterials(materials);
  if (!(catalog instanceof DynamicCandidateCatalog)) throw new PyTypeError("catalog must be a DynamicCandidateCatalog");
  if (key.palette_descriptor !== (await serializedPalette(materials))) {
    throw new ValueError("cache key does not match the material palette");
  }
  const beforeCount = Math.trunc(candidateCountBeforeDedup);
  const afterCount = catalog.row_count;
  if (beforeCount < afterCount) throw new ValueError("candidate_count_before_dedup cannot be smaller than catalog");
  if (catalog.recipe_width !== key.max_layer_count) throw new ValueError("catalog recipe width does not match the cache key");
  if (catalog.print_recipes.some((index) => index < 0 || index >= materials.length)) {
    throw new ValueError("catalog recipes contain invalid user material indices");
  }
  const [canonicalToUser, userToCanonical] = await canonicalIndexMaps(materials);
  const identity = userToCanonical.every((value, index) => value === index);
  const canonicalRecipes = identity ? catalog.print_recipes : catalog.print_recipes.map((index) => userToCanonical[index]!);
  const canonicalBacking = canonicalBackingIndex(materials, key, userToCanonical);
  const canonicalIdentities = [...canonicalToUser].map((user) => serializedMaterial(materials[user]!));
  const metadata: Record<string, JsonValue> = {
    schema_version: DYNAMIC_CATALOG_SCHEMA_VERSION,
    key: dynamicCatalogKeyMetadata(key),
    recipe_index_space: "canonical",
    canonical_material_descriptors: canonicalIdentities,
    canonical_backing_material_index: canonicalBacking,
    canonical_backing_material_descriptor: canonicalIdentities[canonicalBacking]!,
    candidate_count_before_dedup: beforeCount,
    candidate_count_after_dedup: afterCount,
  };
  const u = afterCount;
  const payload: Record<string, NpyArray> = {
    score_srgb: { dtype: "uint8", shape: [u, 3], data: catalog.score_srgb },
    score_lab: { dtype: "float64", shape: [u, 3], data: catalog.score_lab },
    print_recipes_canonical: { dtype: "int32", shape: [u, catalog.recipe_width], data: canonicalRecipes },
    minimum_actual_layer_counts: { dtype: "int16", shape: [u], data: catalog.minimum_actual_layer_counts },
    max_layer_reachable: { dtype: "bool", shape: [u], data: catalog.max_layer_reachable },
    source_indices: { dtype: "int64", shape: [u], data: catalog.source_indices },
  };
  await validateCatalogPayload(cv, payload, metadata, materials, key);
  payload.metadata_json = metadataBytes(metadata);
  return payload;
}

/**
 * `_resolve_catalog_record()`: under the registry lock, the .npz key of `key`; with `register`, a new record's
 * `.meta.json` is written first (compact JSON like upstream's json.dumps).
 */
async function resolveCatalogRecord(key: DynamicCatalogCacheKey, cacheRoot: string | null, register: boolean): Promise<string> {
  const directory = catalogDirectory(cacheRoot);
  return withDynamicCatalogKeyLock(`${directory}/catalog`, key.max_layer_count, async () => {
    const path = await dynamicCatalogCacheFilePath(key, { cacheRoot });
    const metaPath = cacheMetaPathFor(path);
    if (register && !(await cacheFileExists(metaPath))) {
      try {
        const text = pyJsonDumps({ ...recordExpectation(key), cache_id: stem(path) }, { ensureAscii: false });
        await publishLargeFile(metaPath, await writeFile(text));
      } catch (error) {
        if (!(error instanceof OSError)) throw error;
        const failure = new DynamicMaterialCandidateError("dynamic catalog record could not be registered", {
          layer_count: key.max_layer_count, phase: "dynamic_catalog_cache_register",
        });
        failure.cause = error;
        throw failure;
      }
    }
    return path;
  }, CACHE_LOCK_TIMEOUT_SECONDS);
}

/** `_write_catalog_payload_unlocked()`: write the .npz and make it available at once. */
export function writeCatalogPayloadUnlocked(path: string, payload: Record<string, NpyArray>): Promise<void> {
  return writeCacheNpz(path, payload);
}

/** `save_dynamic_candidate_catalog()`: persist a catalog with canonical material indices. */
export async function saveDynamicCandidateCatalog(
  cv: OpenCV, catalog: DynamicCandidateCatalog,
  { materials, key, candidateCountBeforeDedup, cacheRoot = null }: {
    materials: readonly MaterialParams[]; key: DynamicCatalogCacheKey; candidateCountBeforeDedup: number;
    cacheRoot?: string | null;
  },
): Promise<string> {
  const payload = await prepareCatalogPayload(cv, catalog, { materials, key, candidateCountBeforeDedup });
  const path = await resolveCatalogRecord(key, cacheRoot, true);
  await withDynamicCatalogKeyLock(path, key.max_layer_count, () => writeCatalogPayloadUnlocked(path, payload));
  return path;
}

/** `load_dynamic_candidate_catalog()`: the validated catalog, null only for a miss. */
export async function loadDynamicCandidateCatalog(
  cv: OpenCV, { materials, key, cacheRoot = null }: {
    materials: readonly MaterialParams[]; key: DynamicCatalogCacheKey; cacheRoot?: string | null;
  },
): Promise<CachedDynamicCandidateCatalog | null> {
  validateMaterials(materials);
  if (key.palette_descriptor !== (await serializedPalette(materials))) {
    throw new ValueError("cache key does not match the material palette");
  }
  const path = await resolveCatalogRecord(key, cacheRoot, false);
  if (!(await cacheFileExists(path))) return null;
  return withDynamicCatalogKeyLock(path, key.max_layer_count, () => loadCatalogUnlocked(cv, materials, key, path));
}

/** `os.replace(path, target)` of a large file's record: false when it is missing. */
async function renameLargeFile(path: string, target: string): Promise<boolean> {
  return transaction("large_files", "readwrite", async (tx) => {
    const record = await tx.get<LargeFileRecord>("large_files", path);
    if (!record) return false;
    await tx.delete("large_files", path);
    await tx.put("large_files", { ...record, key: target });
    return true;
  });
}

/**
 * `load_or_build_dynamic_candidate_catalog()`: the saved catalog, or (after quarantining one corrupt entry) one
 * built by `builder` and saved. Builder and write failures are DynamicMaterialCandidateErrors.
 */
export async function loadOrBuildDynamicCandidateCatalog(
  cv: OpenCV, { materials, key, builder, cacheRoot = null, colorsOnly = false }: {
    materials: readonly MaterialParams[]; key: DynamicCatalogCacheKey; builder: DynamicCatalogBuilder;
    cacheRoot?: string | null; colorsOnly?: boolean;
  },
): Promise<DynamicCatalogCacheResult> {
  validateMaterials(materials);
  if (key.palette_descriptor !== (await serializedPalette(materials))) {
    throw new ValueError("cache key does not match the material palette");
  }
  const path = await resolveCatalogRecord(key, cacheRoot, true);
  const keyId = stem(path);
  return withDynamicCatalogKeyLock(path, key.max_layer_count, async () => {
    let rebuiltCorrupt = false;
    let loaded: CachedDynamicCandidateCatalog | null;
    try {
      loaded = await loadCatalogUnlocked(cv, materials, key, path, colorsOnly);
    } catch (error) {
      if (!(error instanceof DynamicCatalogCacheCorruptionError)) throw error;
      rebuiltCorrupt = true;
      let quarantine: string | null = `${path}.corrupt-${getEngineId()}-${newCacheId()}`;
      try {
        if (!(await renameLargeFile(path, quarantine))) quarantine = null;
      } catch (renameError) {
        if (renameError instanceof FileNotFoundError) quarantine = null;
        else {
          const failure = new DynamicMaterialCandidateError("corrupt dynamic catalog could not be quarantined", {
            layer_count: key.max_layer_count, phase: "dynamic_catalog_cache_load",
          });
          failure.cause = renameError;
          throw failure;
        }
      }
      const cause = error.cause instanceof Error ? error.cause : error;
      log.warning("Corrupt dynamic material catalog quarantined for rebuild", {
        event: "dynamic_material_catalog_cache_corrupt_rebuild", error_type: cause.name.replace(/^Py/, ""),
        error_message: error.message, cache_key: keyId, quarantine_name: quarantine ? fileName(quarantine) : null,
        layer_count: key.max_layer_count,
      });
      loaded = null;
    }
    if (loaded !== null) {
      log.debug("Dynamic material catalog cache hit", {
        event: "dynamic_material_catalog_cache_hit", cache_key: keyId,
        candidate_count: loaded.catalog.score_srgb.length / 3, layer_count: key.max_layer_count,
      });
      return { ...loaded, cache_hit: true, rebuilt_corrupt: false };
    }
    log.debug("Dynamic material catalog cache miss", {
      event: "dynamic_material_catalog_cache_miss", cache_key: keyId, rebuilt_corrupt: rebuiltCorrupt,
      layer_count: key.max_layer_count,
    });
    log.debug("Dynamic material catalog build started", {
      event: "dynamic_material_catalog_cache_build_init", cache_key: keyId, candidate_budget: key.candidate_budget,
      min_layer_count: key.min_layer_count, max_layer_count: key.max_layer_count,
    });
    let catalog: DynamicCandidateCatalog;
    let beforeCount: number;
    try {
      [catalog, beforeCount] = await builder();
      const payload = await prepareCatalogPayload(cv, catalog, { materials, key, candidateCountBeforeDedup: beforeCount });
      await writeCatalogPayloadUnlocked(path, payload);
    } catch (error) {
      if (isTaskFailure(error)) throw error;
      const diagnostic = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      log.warning("Dynamic material catalog build failed", {
        event: "dynamic_material_catalog_cache_build_failed",
        error_type: diagnostic instanceof Error ? diagnostic.name.replace(/^Py/, "") : typeof diagnostic,
        error_message: diagnostic instanceof Error ? diagnostic.message : pyStr(diagnostic), cache_key: keyId,
        layer_count: key.max_layer_count,
        phase: error instanceof DynamicMaterialCandidateError ? error.phase : "dynamic_catalog_cache_build",
        rebuilt_corrupt: rebuiltCorrupt,
      });
      if (error instanceof DynamicMaterialCandidateError) throw error;
      const failure = new DynamicMaterialCandidateError("dynamic candidate catalog build or write failed", {
        layer_count: key.max_layer_count, phase: "dynamic_catalog_cache_build",
      });
      failure.cause = error;
      throw failure;
    }
    log.debug("Dynamic material catalog build completed", {
      event: "dynamic_material_catalog_cache_build_done", cache_key: keyId,
      candidate_count_before_dedup: beforeCount, candidate_count_after_dedup: catalog.row_count,
      layer_count: key.max_layer_count,
    });
    return {
      catalog: colorsOnly ? catalogColors(catalog) : catalog, candidate_count_before_dedup: beforeCount,
      cache_hit: false, rebuilt_corrupt: rebuiltCorrupt,
    };
  });
}
