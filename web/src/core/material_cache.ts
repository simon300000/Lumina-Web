// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material-solver disk cache: per-palette recipe tables (exact M ** N tables, or one recipe per Lab bucket) and their
// lookups. Arrays are flat and row-major like NumPy's C order: colours (K, 3), recipes (K, N) with column 0 the bottom
// layer. Functions that need OpenCV (rgb_to_lab) take it as their first argument.
//
// Storage: upstream's cache directory `<MATERIALS_DIR>/_solver_cache/` maps to large files (engine/large_files) whose
// keys start with "solver_cache/": `<dir>/solver-<uuid>.npz` is "solver_cache/solver-<uuid>.npz", its
// `.meta.json` sidecar is "solver_cache/solver-<uuid>.meta.json", and subdirectories keep their relative path. An
// explicit `cacheRoot` R maps to the prefix "R/_solver_cache". File names and the metadata format are upstream's.
// A file whose stored size does not match its record counts as missing. The .npz files are written with
// deflate like np.savez_compressed, but not byte for byte the same; the arrays read back are the same.
//
// Difference: upstream computes the Top-K rows of the neighbour-coherence pass in parallel blocks when
// `parallelism > 1`; here every row is computed when it is first needed, which gives the same rows.
import { getLogger } from "../api/structured_logging";
import {
  AttributeError, FileNotFoundError, IndexError, JSONDecodeError, KeyError, OSError, ValueError,
} from "../engine/errors";
import { deleteLargeFile, listLargeFiles, publishLargeFile, readLargeFile } from "../engine/large_files";
import { openFileWriter, writeFile } from "../engine/storage";
import { atan2 } from "../lib/atan2";
import { cdist } from "../lib/cdist";
import { fma } from "../lib/fma";
import { CKDTree } from "../lib/kdtree";
import { dot, mean } from "../lib/np_reduce";
import { argpartitionRows, argsortRows, argsortStable, lexsort } from "../lib/np_sort";
import { type NpyArray, loadNpyChunks, saveNpyParts } from "../lib/npy";
import { pyBool, pyRepr, pyRound, pyTypeName } from "../lib/py_builtins";
import { degrees, floatMod, numpySin, radians } from "../lib/py_math";
import {
  type JsonValue, PyFloat, compareCodePoints, floatRepr, pyFloat, pyJsonDumps, pyJsonLoads,
} from "../lib/python_json";
import { decodeUtf8 } from "../lib/utf8";
import { type ZipFile, ZipFileWriter, openZipFile } from "../lib/zip_file";
import { COLOR_RGB2Lab, type OpenCV } from "../wasm/opencv";
import {
  type ColorSuggestion, DEFAULT_SUGGEST_MIN_SPACING, DEFAULT_SUGGEST_TOP_K, MIN_LAYER_COUNT,
  MITM_MAX_LAYER_COUNT as MAX_LAYER_COUNT, type MaterialParams, ALLOWED_LAYER_HEIGHTS_MM, computeMaterialAffines,
  enumerateCumulativeAffines, forwardModel, greedyLabSpacingDedup, linearToSrgbFloat, linearToSrgbUint8, rgbToLab,
} from "./material_color_solver";

const log = getLogger("core.material_cache");

/** Largest CIE76 ΔE penalty accepted when the hue-aware pick replaces the CIE76-best candidate. */
export const HUE_RERANK_MAX_DE_PENALTY = 5.0;

export const EXACT_MODE_MAX_MATERIALS = 10;
export const EXACT_MODE_MAX_LAYERS = 5;
export const EXACT_MODE_MAX_COMBINATIONS = 100_000;
/** These limits apply only to optional exhaustive caches, never to the candidate runtime. */
export const EXHAUSTIVE_CACHE_MAX_COMBINATIONS = 16_777_216;
export const EXHAUSTIVE_CACHE_BUILD_MAX_BYTES = 4 * 1024 ** 3;

export const DEFAULT_GRID_RESOLUTION = 64;
export const ALLOWED_GRID_RESOLUTIONS: readonly number[] = [64, 128, 256, 512, 1024, 2048];
export const CACHE_SCHEMA_VERSION = "2.0";
export const CACHE_SOLVER_VERSION = "continuous-lab-v2";
export const CACHE_SUBDIR = "_solver_cache";
/** The large-file key prefix of upstream's default cache directory `<MATERIALS_DIR>/_solver_cache`. */
export const DEFAULT_CACHE_KEY_PREFIX = "solver_cache";

const PARAMETER_DECIMALS = 6;

/** A Python int as a number, or a bigint above 2 ** 53. */
function pyIntValue(value: bigint): number | bigint {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** `exhaustive_cache_build_policy()`. */
export function exhaustiveCacheBuildPolicy(materialCount: number, layerCount: number): Record<string, number | bigint | boolean> {
  const combinations = BigInt(materialCount) ** BigInt(layerCount);
  // Input runs, merged columns, sort indices and the fixed prediction workspace.
  const estimated = combinations * BigInt(3 * (53 + layerCount) + 64) + 128n * 1024n ** 2n;
  return {
    supported: MIN_LAYER_COUNT <= layerCount && layerCount <= MAX_LAYER_COUNT && materialCount > 0
      && combinations <= BigInt(EXHAUSTIVE_CACHE_MAX_COMBINATIONS)
      && estimated <= BigInt(EXHAUSTIVE_CACHE_BUILD_MAX_BYTES),
    max_layers: MAX_LAYER_COUNT,
    max_combinations: EXHAUSTIVE_CACHE_MAX_COMBINATIONS,
    total_combinations: pyIntValue(combinations),
    estimated_peak_bytes: pyIntValue(estimated),
    max_build_bytes: EXHAUSTIVE_CACHE_BUILD_MAX_BYTES,
  };
}

/** `validate_exhaustive_cache_build()`. */
export function validateExhaustiveCacheBuild(materialCount: number, layerCount: number): void {
  if (!exhaustiveCacheBuildPolicy(materialCount, layerCount).supported) {
    throw new ValueError(
      "此组合超出穷举缓存的组合数或内存预算；请构建候选运行时，正常配色不受影响。" +
        " / This combination exceeds the exhaustive cache budget; build the " +
        "candidate runtime (/material-solver-runtime/build) instead.",
    );
  }
}

/** `_is_exact_mode_eligible()`. */
export function isExactModeEligible(numMaterials: number, layerCount: number): boolean {
  if (numMaterials > EXACT_MODE_MAX_MATERIALS) return false;
  if (layerCount > EXACT_MODE_MAX_LAYERS) return false;
  return !(BigInt(numMaterials) ** BigInt(Math.max(0, layerCount)) > BigInt(EXACT_MODE_MAX_COMBINATIONS));
}

// ---------------------------------------------------------------------------- descriptors

/** `describe_material()`: identity and the effective parameters rounded to six decimals (Python floats). */
export function describeMaterial(mat: MaterialParams): Record<string, JsonValue> {
  const rounded = (values: Float64Array) => [...values].map((v) => pyFloat(pyRound(v, PARAMETER_DECIMALS)));
  return {
    directory_name: String(mat.directory_name),
    name: String(mat.name),
    E: rounded(mat.E),
    k: rounded(mat.k),
    C0_white: rounded(mat.C0_white),
  };
}

/** `describe_palette()`: descriptors in the canonical recipe-column order. */
export async function describePalette(materials: readonly MaterialParams[]): Promise<Record<string, JsonValue>[]> {
  if (materials.length === 0) throw new ValueError("Cannot describe an empty palette");
  return (await canonicalPaletteOrder(materials)).map((i) => describeMaterial(materials[i]!));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `_legacy_material_enumeration_key()`: the historical ordering key (never a cache identity). */
export async function legacyMaterialEnumerationKey(mat: MaterialParams): Promise<string> {
  const descriptor = describeMaterial(mat);
  const optical = { E: descriptor.E!, k: descriptor.k!, C0_white: descriptor.C0_white! };
  return sha256Hex(pyJsonDumps(optical, { sortKeys: true, separators: [",", ":"] }));
}

/** `canonical_palette_order()`: material indices sorted by the legacy key; ties keep the input order. */
export async function canonicalPaletteOrder(materials: readonly MaterialParams[]): Promise<number[]> {
  const keys = await Promise.all(materials.map((m) => legacyMaterialEnumerationKey(m)));
  return materials.map((_m, i) => i).sort((a, b) => compareCodePoints(keys[a]!, keys[b]!));
}

// ---------------------------------------------------------------------------- Python values

/** `==` of JSON values as Python compares them (1 == 1.0 == True; dict key order does not matter). */
export function pyEqual(left: unknown, right: unknown): boolean {
  const numeric = (v: unknown) =>
    typeof v === "number" || typeof v === "bigint" || typeof v === "boolean" || v instanceof PyFloat;
  if (numeric(left) && numeric(right)) {
    const value = (v: unknown) => (v instanceof PyFloat ? v.value : typeof v === "boolean" ? Number(v) : v);
    const a = value(left);
    const b = value(right);
    // eslint-disable-next-line eqeqeq
    return typeof a === typeof b ? a === b : a == b;
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return left === right;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!(Array.isArray(left) && Array.isArray(right)) || left.length !== right.length) return false;
    return left.every((item, index) => pyEqual(item, right[index]));
  }
  if (left instanceof PyFloat || right instanceof PyFloat) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && pyEqual(a[key], b[key]));
}

type Metadata = Record<string, JsonValue>;

function isDict(value: unknown): value is Metadata {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat);
}

/** `metadata.get(key)` on a parsed JSON value: a non-dict has no `.get`. */
function metaGet(metadata: JsonValue, key: string): JsonValue | undefined {
  if (!isDict(metadata)) throw new AttributeError(`'${pyTypeName(metadata)}' object has no attribute 'get'`);
  return Object.hasOwn(metadata, key) ? metadata[key] : undefined;
}

/** `metadata.get(key) == value`, where a missing key is None. */
function metaEquals(metadata: JsonValue, key: string, value: JsonValue): boolean {
  return pyEqual(metaGet(metadata, key) ?? null, value);
}

function metaNumber(value: JsonValue | undefined, key: string): number {
  if (value === undefined) throw new KeyError(key);
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "boolean") return Number(value);
  if (value instanceof PyFloat) return value.value;
  throw new ValueError(`invalid literal for int() with base 10: ${JSON.stringify(value)}`);
}

// ---------------------------------------------------------------------------- cache files

/**
 * `default_cache_directory()`: the key prefix (without the trailing "/") of the cache directory. Without a root this
 * is upstream's `<MATERIALS_DIR>/_solver_cache` ("solver_cache"); a root R gives "R/_solver_cache".
 */
export function defaultCacheDirectory(cacheRoot: string | null = null): string {
  return cacheRoot === null ? DEFAULT_CACHE_KEY_PREFIX : `${cacheRoot}/${CACHE_SUBDIR}`;
}

/** The files directly in a cache directory (like `directory.glob("*")`), sorted by key. */
async function listDirectory(directory: string): Promise<{ key: string; name: string; size: number }[]> {
  const prefix = `${directory}/`;
  return (await listLargeFiles(prefix))
    .map((record) => ({ key: record.key, name: record.key.slice(prefix.length), size: record.size }))
    .filter(({ name }) => name !== "" && !name.includes("/"))
    .sort((a, b) => compareCodePoints(a.key, b.key));
}

/** Whether a cache directory has any file (directly or below it). */
async function directoryExists(directory: string): Promise<boolean> {
  return (await listLargeFiles(`${directory}/`)).length > 0;
}

/** `path.exists()` for a cache file (a record whose file is missing or has another size does not exist). */
export async function cacheFileExists(key: string): Promise<boolean> {
  return (await readLargeFile(key)) !== null;
}

/** `json.loads(path.read_text(encoding="utf-8"))`: FileNotFoundError, UnicodeDecodeError or JSONDecodeError. */
export async function readCacheJson(key: string): Promise<JsonValue> {
  const stored = await readLargeFile(key);
  if (stored === null) throw new FileNotFoundError(2, "No such file or directory", key);
  return pyJsonLoads(decodeUtf8(new Uint8Array(await stored.file.arrayBuffer())));
}

/** `path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")`, replacing the file at once. */
export async function writeCacheJson(key: string, value: JsonValue): Promise<void> {
  await publishLargeFile(key, await writeFile(pyJsonDumps(value, { ensureAscii: false, indent: 2 })));
}

/**
 * Write an .npz (deflate members like np.savez_compressed) in parts and make it available under `key` at once,
 * like writing a temporary file and `replace()`. Members and the archive must stay below 4 GiB.
 */
export async function writeCacheNpz(key: string, arrays: Record<string, NpyArray>): Promise<void> {
  const writer = await openFileWriter();
  try {
    const zip = new ZipFileWriter((chunk) => writer.write(chunk));
    for (const [name, array] of Object.entries(arrays)) {
      // Header and a view of the data: no whole copy of the array (it can be over 1 GB).
      await zip.add(`${name}.npy`, saveNpyParts(array), "deflate");
    }
    zip.finish();
  } catch (error) {
    await writer.abort();
    throw error;
  }
  await writer.close();
  await publishLargeFile(key, writer.path);
}

/** The members of an .npz in a large file, read one at a time (`np.load(path)`). */
export class CacheNpz {
  readonly #names = new Map<string, string>();

  private constructor(private readonly zip: ZipFile) {
    for (const name of zip.names) {
      this.#names.set(name.endsWith(".npy") ? name.slice(0, -4) : name, name);
      this.#names.set(name, name);
    }
  }

  /** Null when the file is missing (or has another size than its record). */
  static async open(key: string): Promise<CacheNpz | null> {
    const stored = await readLargeFile(key);
    return stored === null ? null : new CacheNpz(await openZipFile(stored.file));
  }

  has(name: string): boolean {
    return this.#names.has(name);
  }

  /** `loaded[name]`: KeyError when missing. */
  async get(name: string): Promise<NpyArray> {
    const member = this.#names.get(name);
    if (member === undefined) throw new KeyError(`${name} is not a file in the archive`);
    return readNpyMember(this.zip, member);
  }
}

/**
 * `np.load` of one .npy member of a ZIP, decompressed straight into its typed array where possible
 * (instead of joining the member, then copying its data out of it).
 */
export function readNpyMember(zip: ZipFile, member: string): Promise<NpyArray> {
  let size = 0;
  for (const entry of zip.entries) if (entry.name === member) size = entry.size;
  return loadNpyChunks(zip.stream(member), size);
}

/** `npz_path.with_name(npz_path.stem + ".meta.json")`. */
export function cacheMetaPathFor(npzKey: string): string {
  const slash = npzKey.lastIndexOf("/");
  const name = npzKey.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${npzKey.slice(0, slash + 1)}${stem}.meta.json`;
}

/** `_find_cache_record()`: the first (by name) .npz whose sidecar has a cache_id and all the expected values. */
export async function findCacheRecord(directory: string, expected: Metadata): Promise<string | null> {
  for (const { key, name } of await listDirectory(directory)) {
    if (!name.endsWith(".meta.json")) continue;
    let metadata: JsonValue;
    try {
      metadata = await readCacheJson(key);
    } catch (error) {
      // OSError, UnicodeDecodeError (a ValueError) and JSONDecodeError.
      if (error instanceof OSError || error instanceof ValueError) continue;
      throw error;
    }
    if (isDict(metadata) && pyBool(metadata.cache_id ?? null)
      && Object.entries(expected).every(([k, v]) => metaEquals(metadata, k, v))) {
      return `${key.slice(0, -".meta.json".length)}.npz`;
    }
  }
  return null;
}

/** A new opaque record name: `uuid.uuid4().hex`. */
export function newCacheId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

async function solverCacheParameters(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  gridResolution: number | null = null,
): Promise<Metadata> {
  const expected: Metadata = {
    schema_version: CACHE_SCHEMA_VERSION,
    solver_version: CACHE_SOLVER_VERSION,
    canonical_materials: await describePalette(materials),
    layer_count: Math.trunc(layerCount),
    layer_height_mm: pyFloat(layerHeightMm),
    substrate: String(substrate),
  };
  if (gridResolution !== null) expected.grid_resolution = Math.trunc(gridResolution);
  return expected;
}

export interface CacheLocationOptions {
  /** Lab cells per axis; zero selects exact mode. */
  gridResolution?: number;
  /** Upstream's `cache_root` (see defaultCacheDirectory). */
  cacheRoot?: string | null;
}

/** `cache_file_path()`: the key of a matching record, or a new opaque key. */
export async function cacheFilePath(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
  { gridResolution = DEFAULT_GRID_RESOLUTION, cacheRoot = null }: CacheLocationOptions = {},
): Promise<string> {
  const directory = defaultCacheDirectory(cacheRoot);
  const existing = await findCacheRecord(
    directory, await solverCacheParameters(materials, layerCount, layerHeightMm, substrate, gridResolution),
  );
  return existing ?? `${directory}/solver-${newCacheId()}.npz`;
}

// ---------------------------------------------------------------------------- lookup helpers

/** An (…, 3) or (3,) array of target colours with its NumPy shape. */
export interface ShapedArray {
  readonly data: ArrayLike<number>;
  readonly shape: readonly number[];
}

function shapeRepr(shape: readonly number[]): string {
  return shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
}

/** `x ** 3` rounded once (as in core/color_matching_hue_aware.ts). */
function cube(x: number): number {
  const square = x * x;
  const squareError = fma(x, x, -square);
  const product = square * x;
  return product + (fma(square, x, -product) + squareError * x);
}

/** `_lab_to_lch()` of one Lab colour: [L, C, H in degrees within [0, 360)]. */
function labToLch(L: number, a: number, b: number): [number, number, number] {
  return [L, Math.sqrt(a * a + b * b), floatMod(degrees(atan2(b, a)), 360)];
}

/**
 * `_hue_aware_rerank()`: for each of `count` targets the best of its `k` candidates by the LCH hue-aware distance,
 * or the CIE76-best when the hue pick costs more than HUE_RERANK_MAX_DE_PENALTY. Candidates are (count, k, 3).
 */
export function hueAwareRerank(
  targetLab: ArrayLike<number>, candidateLab: ArrayLike<number>, candidateDeltaE: ArrayLike<number>,
  count: number, k: number, hueWeight: number,
): Int32Array {
  const hw = Math.min(Math.max(hueWeight, 0.0), 1.0);
  const wH = 0.15 + 0.85 * cube(1.0 - hw);
  const result = new Int32Array(count);
  for (let c = 0; c < count; c++) {
    const [tL, tC, tH] = labToLch(targetLab[c * 3]!, targetLab[c * 3 + 1]!, targetLab[c * 3 + 2]!);
    let huePos = 0;
    let hueBest = Infinity;
    let ciePos = 0;
    let cieBest = Infinity;
    for (let j = 0; j < k; j++) {
      const o = (c * k + j) * 3;
      const [cL, cC, cH] = labToLch(candidateLab[o]!, candidateLab[o + 1]!, candidateLab[o + 2]!);
      const dL = cL - tL;
      const dC = cC - tC;
      const dh = floatMod(cH - tH + 180.0, 360.0) - 180.0;
      const deltaH = 2.0 * Math.min(tC, cC) * numpySin(radians(dh) / 2.0);
      const scaled = deltaH / wH;
      const distance = Math.sqrt(dL * dL + dC * dC + scaled * scaled);
      // np.argmin: the first minimum; NaN wins as in NumPy.
      if (j === 0 || distance < hueBest || (Number.isNaN(distance) && !Number.isNaN(hueBest))) {
        hueBest = distance;
        huePos = j;
      }
      const de = candidateDeltaE[c * k + j]!;
      if (j === 0 || de < cieBest || (Number.isNaN(de) && !Number.isNaN(cieBest))) {
        cieBest = de;
        ciePos = j;
      }
    }
    const penalty = candidateDeltaE[c * k + huePos]! - candidateDeltaE[c * k + ciePos]!;
    result[c] = penalty > HUE_RERANK_MAX_DE_PENALTY ? ciePos : huePos;
  }
  return result;
}

/** np.argmin of one row: the first minimum (NaN counts as the minimum). */
function argminRow(values: ArrayLike<number>, start: number, length: number): number {
  let best = 0;
  let bestValue = values[start]!;
  for (let j = 1; j < length; j++) {
    const v = values[start + j]!;
    if (Number.isNaN(bestValue)) break;
    if (v < bestValue || Number.isNaN(v)) {
      best = j;
      bestValue = v;
    }
  }
  return best;
}

/** CIE76 distances of each target to each colour: (targets, colours), like `np.linalg.norm(c - t, axis=-1)`. */
function labDistances(targetLab: ArrayLike<number>, colours: ArrayLike<number>, reversed = false): Float64Array {
  const T = targetLab.length / 3;
  const K = colours.length / 3;
  const out = new Float64Array(T * K);
  for (let t = 0; t < T; t++) {
    for (let j = 0; j < K; j++) {
      let s = 0;
      for (let c = 0; c < 3; c++) {
        const d = reversed ? targetLab[t * 3 + c]! - colours[j * 3 + c]! : colours[j * 3 + c]! - targetLab[t * 3 + c]!;
        s += d * d;
      }
      out[t * K + j] = Math.sqrt(s);
    }
  }
  return out;
}

const NEIGHBOR_COHERENCE_MAX_DE_PENALTY = 8.0;
const NEIGHBOR_COHERENCE_PROXIMITY_THRESHOLD = 20.0;
const NEIGHBOR_COHERENCE_TOP_K = 8;

function nextUp(x: number): number {
  if (Number.isNaN(x) || x === Infinity) return x;
  if (x === 0) return Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const bits = view.getBigUint64(0);
  view.setBigUint64(0, x > 0 ? bits + 1n : bits - 1n);
  return view.getFloat64(0);
}

function vectorNorm(v: Float64Array): number {
  return Math.sqrt(dot(v, v));
}

/** `_iter_neighbor_pairs_with_distances()`: (i, j > i, distance) of targets closer than `threshold`, in order. */
export function* iterNeighborPairsWithDistances(
  targetLab: Float64Array, threshold: number,
): Generator<[number, number, number]> {
  const count = targetLab.length / 3;
  if (count < 2 || threshold <= 0.0) return;
  const tree = new CKDTree(targetLab);
  const radius = nextUp(threshold);
  const difference = new Float64Array(3);
  for (let row = 0; row < count; row++) {
    const point = targetLab.subarray(row * 3, row * 3 + 3);
    const neighbors = tree.queryBallPoint(point, radius).filter((index) => index > row).sort((a, b) => a - b);
    for (const column of neighbors) {
      let s = 0;
      for (let c = 0; c < 3; c++) {
        const d = point[c]! - targetLab[column * 3 + c]!;
        s += d * d;
      }
      if (!(Math.sqrt(s) < threshold)) continue;
      for (let c = 0; c < 3; c++) difference[c] = targetLab[column * 3 + c]! - point[c]!;
      yield [row, column, vectorNorm(difference)];
    }
  }
}

/** `_top_k_candidate_block()` for one target: candidate indices and distances (argpartition order). */
function topKCandidateRow(target: Float64Array, candidateLab: Float64Array, topK: number): [Int32Array, Float64Array] {
  const distances = cdist(target, candidateLab);
  const count = candidateLab.length / 3;
  if (topK >= count) return [Int32Array.from({ length: count }, (_v, i) => i), distances];
  const indices = argpartitionRows(distances, 1, count, topK);
  return [indices, Float64Array.from(indices, (i) => distances[i]!)];
}

export interface NeighborCoherenceInput {
  /** (C, 3) target Lab. */
  targetLab: Float64Array;
  /** (C, 3) current picks. */
  matchedRgb: Uint8Array;
  /** (C, N) recipes in the user's material order. */
  recipesUserOrder: Int32Array;
  deltaE: Float64Array;
  /** (K, 3) candidate Lab, sRGB and canonical recipes (K, N). */
  allLab: Float64Array;
  allSrgb: Uint8Array;
  allRecipes: ArrayLike<number>;
  userMapping: Int32Array;
  coherenceWeight: number;
  layerCount: number;
}

/**
 * `_neighbor_coherence_refine()`: adjust picks so that close target colours keep their direction and spacing in
 * Lab. Returns new arrays (the inputs are not changed).
 */
export function neighborCoherenceRefine(
  cv: OpenCV, input: NeighborCoherenceInput,
): [Uint8Array, Int32Array, Float64Array] {
  const { targetLab, matchedRgb, recipesUserOrder, deltaE, allLab, allSrgb, allRecipes, userMapping } = input;
  const count = targetLab.length / 3;
  if (count < 2) return [matchedRgb, recipesUserOrder, deltaE];
  const pairs = iterNeighborPairsWithDistances(targetLab, NEIGHBOR_COHERENCE_PROXIMITY_THRESHOLD);
  const first = pairs.next();
  if (first.done) return [matchedRgb, recipesUserOrder, deltaE];

  const N = input.layerCount;
  const totalCandidates = allLab.length / 3;
  const topK = Math.min(NEIGHBOR_COHERENCE_TOP_K, totalCandidates);
  const rows = new Map<number, [Int32Array, Float64Array]>();
  const topKRow = (index: number): [Int32Array, Float64Array] => {
    let row = rows.get(index);
    if (row === undefined) {
      row = topKCandidateRow(targetLab.subarray(index * 3, index * 3 + 3), allLab, topK);
      rows.set(index, row);
    }
    return row;
  };

  const matchedLab = rgbToLab(cv, matchedRgb);
  const refined = new Uint8Array(count);
  const newRgb = matchedRgb.slice();
  const newRecipes = recipesUserOrder.slice();
  const newDe = deltaE.slice();
  let refinementCount = 0;
  let pairCount = 0;
  const dSrc = new Float64Array(3);
  const dMatched = new Float64Array(3);
  const unit = new Float64Array(3);
  const dCand = new Float64Array(3);
  const scaled = new Float64Array(3);
  const spacingPenalty = (ratio: number) => {
    const half = Math.abs(Math.log(0.01 > ratio ? 0.01 : ratio)) / 2.0;
    return 1.0 - (half < 1.0 ? half : 1.0);
  };
  const positive = (x: number) => (x > 0.0 ? x : 0.0);

  const process = (i: number, j: number, dSrcNorm: number) => {
    pairCount += 1;
    for (let c = 0; c < 3; c++) dSrc[c] = targetLab[j * 3 + c]! - targetLab[i * 3 + c]!;
    if (dSrcNorm < 1e-6) return;
    for (let c = 0; c < 3; c++) dMatched[c] = matchedLab[j * 3 + c]! - matchedLab[i * 3 + c]!;
    const dMatchedNorm = vectorNorm(dMatched);
    const cosSim = dMatchedNorm < 1e-6 ? 0.0 : dot(dSrc, dMatched) / (dSrcNorm * dMatchedNorm);
    const spacingRatio = dSrcNorm > 0 ? dMatchedNorm / dSrcNorm : 1.0;
    const coherenceScore = positive(cosSim) * spacingPenalty(spacingRatio);
    if (coherenceScore >= 1.0 - input.coherenceWeight) return;
    if (refined[i] && refined[j]) return;
    let adjust = newDe[j]! >= newDe[i]! ? j : i;
    let anchor = adjust === j ? i : j;
    if (refined[adjust]) {
      [adjust, anchor] = [anchor, adjust];
      if (refined[adjust]) return;
    }
    const sign = adjust === j ? 1 : -1;
    for (let c = 0; c < 3; c++) unit[c] = (sign * dSrc[c]!) / dSrcNorm;
    const [candIndices, candDes] = topKRow(adjust);
    let bestCombined = -Infinity;
    let bestPos = -1;
    const originalDe = newDe[adjust]!;
    for (let k = 0; k < topK; k++) {
      const candDe = candDes[k]!;
      if (candDe - originalDe > NEIGHBOR_COHERENCE_MAX_DE_PENALTY) continue;
      const row = candIndices[k]!;
      for (let c = 0; c < 3; c++) dCand[c] = allLab[row * 3 + c]! - matchedLab[anchor * 3 + c]!;
      const dCandNorm = vectorNorm(dCand);
      let candCos = 0.0;
      if (!(dCandNorm < 1e-6)) {
        for (let c = 0; c < 3; c++) scaled[c] = dCand[c]! / dCandNorm;
        candCos = dot(unit, scaled);
      }
      const candCoherence = positive(candCos) * spacingPenalty(dCandNorm / dSrcNorm);
      const fraction = (candDe - originalDe) / Math.max(NEIGHBOR_COHERENCE_MAX_DE_PENALTY, 1e-6);
      const combined = candCoherence - fraction * 0.5;
      if (combined > bestCombined) {
        bestCombined = combined;
        bestPos = k;
      }
    }
    if (bestPos >= 0 && bestCombined > coherenceScore) {
      const row = candIndices[bestPos]!;
      newRgb.set(allSrgb.subarray(row * 3, row * 3 + 3), adjust * 3);
      for (let n = 0; n < N; n++) newRecipes[adjust * N + n] = userMapping[allRecipes[row * N + n]!]!;
      newDe[adjust] = candDes[bestPos]!;
      for (let c = 0; c < 3; c++) matchedLab[adjust * 3 + c] = allLab[row * 3 + c]!;
      refined[adjust] = 1;
      refinementCount += 1;
    }
  };

  process(...first.value);
  for (const pair of pairs) process(...pair);
  if (refinementCount > 0) {
    log.info(
      `Neighbor coherence refined ${refinementCount}/${count} targets (pairs=${pairCount}, weight=${input.coherenceWeight.toFixed(2)})`,
      {
        event: "neighbor_coherence_refined", refined_count: refinementCount, total_targets: count,
        pair_count: pairCount, coherence_weight: input.coherenceWeight,
      },
    );
  }
  return [newRgb, newRecipes, newDe];
}

/** `mapping[recipes]` as int32. */
function mapRecipes(mapping: Int32Array, recipes: ArrayLike<number>): Int32Array {
  return Int32Array.from({ length: recipes.length }, (_v, i) => mapping[recipes[i]!]!);
}

function checkTargets(target: ShapedArray, message: string): number {
  if (target.shape.length !== 2 || target.shape[1] !== 3) throw new ValueError(message);
  return target.shape[0]!;
}

// ---------------------------------------------------------------------------- the cache

export interface LookupOptions {
  hueWeight?: number;
  neighborCoherence?: number;
}

export interface CandidateLookup {
  /** (C, k, 3) uint8. */
  rgb: Uint8Array;
  /** (C, k, 3) float64. */
  lab: Float64Array;
  /** (C, k, N) int32 in the user's order. */
  recipes: Int32Array;
  /** (C, k). */
  deltaE: Float64Array;
  /** k = min(requested k, available candidates). */
  k: number;
}

/** A numeric NumPy array of a cache (uniform_* keep the dtype of the file). */
export interface NumericArray {
  dtype: string;
  shape: number[];
  data: Uint8Array | Int8Array | Uint16Array | Int16Array | Int32Array | Uint32Array | Float32Array | Float64Array;
}

/** `MaterialSolverCache`: a loaded or built cache. */
export class MaterialSolverCache {
  constructor(
    /** (K, 3) float32 bucket centres (achieved Lab in exact mode). */
    readonly labCenters: Float32Array,
    /** (K, N) recipes in canonical order; `recipesDtype` is the dtype they are saved with (int8 after a build). */
    readonly recipes: Uint8Array | Int8Array,
    readonly achievedSrgb: Uint8Array,
    readonly achievedLab: Float32Array,
    readonly centerDeltaE: Float32Array,
    /** (M, N) pure-colour recipes. */
    readonly uniformRecipes: NumericArray,
    /** (M, 3). */
    readonly uniformAchievedSrgb: NumericArray,
    readonly metadata: Metadata,
  ) {}

  get layerCount(): number {
    return Math.trunc(metaNumber(this.metadata.layer_count, "layer_count"));
  }

  get layerHeightMm(): number {
    return metaNumber(this.metadata.layer_height_mm, "layer_height_mm");
  }

  get substrate(): string {
    if (!Object.hasOwn(this.metadata, "substrate")) throw new KeyError("substrate");
    return String(this.metadata.substrate);
  }

  get cacheId(): string {
    if (!Object.hasOwn(this.metadata, "cache_id")) throw new KeyError("cache_id");
    return String(this.metadata.cache_id);
  }

  get paletteHash(): string {
    return this.cacheId;
  }

  get gridResolution(): number {
    const value = this.metadata.grid_resolution;
    return value === undefined ? DEFAULT_GRID_RESOLUTION : Math.trunc(metaNumber(value, "grid_resolution"));
  }

  get mode(): string {
    return String(this.metadata.mode ?? "bucketed");
  }

  get isExact(): boolean {
    return this.mode === "exact";
  }

  get validCellCount(): number {
    return this.labCenters.length / 3;
  }

  /** Rows of the uniform recipe table. */
  get uniformCount(): number {
    return this.uniformRecipes.shape[0] ?? 0;
  }

  reindexToUserOrder(userOrder: readonly number[]): Int32Array {
    return mapRecipes(Int32Array.from(userOrder), this.recipes);
  }

  async #checkPalette(userMaterials: readonly MaterialParams[], message: string): Promise<void> {
    if (!pyEqual(await describePalette(userMaterials), this.metadata.canonical_materials)) {
      throw new ValueError(message);
    }
  }

  /** Recipe row `row` of the canonical recipes as uint8 (NumPy assigns int8 rows into a uint8 array). */
  #recipeRow(out: Uint8Array, offset: number, source: ArrayLike<number>, row: number): void {
    const N = this.layerCount;
    for (let n = 0; n < N; n++) out[offset + n] = source[row * N + n]! & 0xff;
  }

  /** `lookup()`: (matched sRGB (C, 3), recipes in the user's order (C, N) int32, CIE76 ΔE (C,)). */
  async lookup(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[],
    { hueWeight = 0.0, neighborCoherence = 0.5 }: LookupOptions = {},
  ): Promise<[Uint8Array, Int32Array, Float64Array]> {
    const count = checkTargets(targetSrgb, "target_srgb must be shaped (C, 3)");
    if (count === 0) return [new Uint8Array(0), new Int32Array(0), new Float64Array(0)];
    if (this.validCellCount === 0) {
      throw new ValueError(
        "MaterialSolverCache has no populated cells; rebuild the cache before lookup. (缓存不含任何有效分桶，请先重建缓存)",
      );
    }
    await this.#checkPalette(userMaterials, "User material descriptors do not match the cached palette");
    if (this.isExact) return this.#lookupExact(cv, targetSrgb, userMaterials, hueWeight, neighborCoherence);

    log.debug(`BUCKETED lookup: ${count} targets, grid=${this.gridResolution}, cells=${this.validCellCount}`);
    const N = this.layerCount;
    const targetLab = rgbToLab(cv, targetSrgb.data);
    const queryK = Math.min(64, this.validCellCount);
    const nearest = new CKDTree(Float64Array.from(this.achievedLab)).query(targetLab, queryK).indices;
    const uniformCount = this.uniformCount;
    const pool = queryK + uniformCount;
    const candidateLab = new Float64Array(count * pool * 3);
    const uniformLab = uniformCount > 0 ? rgbToLab(cv, this.uniformAchievedSrgb.data) : new Float64Array(0);
    for (let c = 0; c < count; c++) {
      for (let j = 0; j < queryK; j++) {
        const row = nearest[c * queryK + j]!;
        for (let d = 0; d < 3; d++) candidateLab[(c * pool + j) * 3 + d] = this.achievedLab[row * 3 + d]!;
      }
      candidateLab.set(uniformLab, (c * pool + queryK) * 3);
    }
    const candidateDe = new Float64Array(count * pool);
    for (let c = 0; c < count; c++) {
      const distances = labDistances(targetLab.subarray(c * 3, c * 3 + 3), candidateLab.subarray(c * pool * 3, (c + 1) * pool * 3));
      candidateDe.set(distances, c * pool);
    }
    const bestPos = hueWeight > 0.0
      ? hueAwareRerank(targetLab, candidateLab, candidateDe, count, pool, hueWeight)
      : Int32Array.from({ length: count }, (_v, c) => argminRow(candidateDe, c * pool, pool));

    const matchedRgb = new Uint8Array(count * 3);
    const recipesCanonical = new Uint8Array(count * N);
    const bestDe = new Float64Array(count);
    const mapping = Int32Array.from(await canonicalPaletteOrder(userMaterials));
    for (let c = 0; c < count; c++) {
      const pos = bestPos[c]!;
      bestDe[c] = candidateDe[c * pool + pos]!;
      if (pos >= queryK) {
        const u = pos - queryK;
        for (let d = 0; d < 3; d++) matchedRgb[c * 3 + d] = this.uniformAchievedSrgb.data[u * 3 + d]!;
        this.#recipeRow(recipesCanonical, c * N, this.uniformRecipes.data, u);
      } else {
        const row = nearest[c * queryK + pos]!;
        matchedRgb.set(this.achievedSrgb.subarray(row * 3, row * 3 + 3), c * 3);
        this.#recipeRow(recipesCanonical, c * N, this.recipes, row);
      }
    }
    return [matchedRgb, mapRecipes(mapping, recipesCanonical), bestDe];
  }

  /** `_lookup_exact()`: brute force over the whole formula table, then the uniform recipes and coherence. */
  async #lookupExact(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[], hueWeight: number,
    neighborCoherence: number,
  ): Promise<[Uint8Array, Int32Array, Float64Array]> {
    const count = targetSrgb.shape[0]!;
    const N = this.layerCount;
    const targetLab = rgbToLab(cv, targetSrgb.data);
    const allLab = Float64Array.from(this.achievedLab);
    const K = allLab.length / 3;
    log.info(`EXACT lookup: ${count} targets × ${K} recipes (brute-force ΔE, zero loss)`, {
      event: "material_solver_exact_lookup", target_count: count, recipe_count: K,
    });
    const CHUNK = 2048;
    const bestIdx = new Float64Array(count);
    const bestDe = new Float64Array(count);
    for (let start = 0; start < count; start += CHUNK) {
      const end = Math.min(start + CHUNK, count);
      const distances = cdist(targetLab.subarray(start * 3, end * 3), allLab);
      for (let r = 0; r < end - start; r++) {
        const best = argminRow(distances, r * K, K);
        bestIdx[start + r] = best;
        bestDe[start + r] = distances[r * K + best]!;
      }
    }
    if (hueWeight > 0.0) {
      const topK = Math.min(64, K);
      for (let start = 0; start < count; start += CHUNK) {
        const end = Math.min(start + CHUNK, count);
        const rows = end - start;
        const distances = cdist(targetLab.subarray(start * 3, end * 3), allLab);
        const topIdx = topK >= K
          ? Int32Array.from({ length: rows * K }, (_v, i) => i % K)
          : argpartitionRows(distances, rows, K, topK);
        const topLab = new Float64Array(rows * topK * 3);
        const topDe = new Float64Array(rows * topK);
        for (let r = 0; r < rows; r++) {
          for (let j = 0; j < topK; j++) {
            const idx = topIdx[r * topK + j]!;
            topDe[r * topK + j] = distances[r * K + idx]!;
            for (let d = 0; d < 3; d++) topLab[(r * topK + j) * 3 + d] = allLab[idx * 3 + d]!;
          }
        }
        const positions = hueAwareRerank(targetLab.subarray(start * 3, end * 3), topLab, topDe, rows, topK, hueWeight);
        for (let r = 0; r < rows; r++) {
          bestIdx[start + r] = topIdx[r * topK + positions[r]!]!;
          bestDe[start + r] = topDe[r * topK + positions[r]!]!;
        }
      }
    }
    const uniformCount = this.uniformCount;
    if (uniformCount > 0) {
      const uniformLab = rgbToLab(cv, this.uniformAchievedSrgb.data);
      const uniformDe = labDistances(targetLab, uniformLab, true);
      for (let c = 0; c < count; c++) {
        const u = argminRow(uniformDe, c * uniformCount, uniformCount);
        // np.min propagates NaN like argmin picks it.
        const value = uniformDe[c * uniformCount + u]!;
        if (value < bestDe[c]!) {
          bestDe[c] = value;
          bestIdx[c] = -(u + 1);
        }
      }
    }
    const mapping = Int32Array.from(await canonicalPaletteOrder(userMaterials));
    let matchedRgb = new Uint8Array(count * 3);
    const recipesCanonical = new Uint8Array(count * N);
    for (let c = 0; c < count; c++) {
      const index = bestIdx[c]!;
      if (index < 0) {
        const u = -(index + 1);
        for (let d = 0; d < 3; d++) matchedRgb[c * 3 + d] = this.uniformAchievedSrgb.data[u * 3 + d]!;
        this.#recipeRow(recipesCanonical, c * N, this.uniformRecipes.data, u);
      } else {
        matchedRgb.set(this.achievedSrgb.subarray(index * 3, index * 3 + 3), c * 3);
        this.#recipeRow(recipesCanonical, c * N, this.recipes, index);
      }
    }
    let recipesUser = mapRecipes(mapping, recipesCanonical);
    let deltaE = bestDe;
    if (neighborCoherence > 0.0 && count >= 2) {
      [matchedRgb, recipesUser, deltaE] = neighborCoherenceRefine(cv, {
        targetLab, matchedRgb, recipesUserOrder: recipesUser, deltaE: bestDe, allLab, allSrgb: this.achievedSrgb,
        allRecipes: Uint8Array.from(this.recipes), userMapping: mapping, coherenceWeight: neighborCoherence,
        layerCount: N,
      });
    }
    return [matchedRgb, recipesUser, deltaE];
  }

  /** `lookup_top_k()`: up to `topK` cached recipes nearest to one (3,) target, at least `minSpacing` apart. */
  async lookupTopK(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[],
    { topK = DEFAULT_SUGGEST_TOP_K, minSpacing = DEFAULT_SUGGEST_MIN_SPACING }: { topK?: number; minSpacing?: number } = {},
  ): Promise<ColorSuggestion[]> {
    if (targetSrgb.shape.length !== 1 || targetSrgb.shape[0] !== 3) {
      throw new ValueError(`target_srgb must be shaped (3,), got ${shapeRepr(targetSrgb.shape)}`);
    }
    if (topK <= 0) throw new ValueError(`top_k must be positive, got ${topK}`);
    if (minSpacing < 0.0) throw new ValueError(`min_spacing must be non-negative, got ${floatRepr(minSpacing)}`);
    await this.#checkPalette(userMaterials, "User material descriptors do not match the cached palette");
    const uniformCount = this.uniformCount;
    if (this.validCellCount === 0 && uniformCount === 0) return [];

    const target = Uint8Array.from(targetSrgb.data, (v) => v & 0xff);
    const targetLab = rgbToLab(cv, target);
    const rows = this.achievedLab.length / 3;
    const queryK = Math.min(Math.max(1, Math.trunc(topK) * 4), rows);
    let nearest = new Int32Array(0);
    if (queryK > 0 && rows > 0) nearest = new CKDTree(Float64Array.from(this.achievedLab)).query(targetLab, queryK).indices;
    const total = nearest.length + uniformCount;
    const allLab = new Float64Array(total * 3);
    const allSrgb = new Uint8Array(total * 3);
    nearest.forEach((row, i) => {
      for (let d = 0; d < 3; d++) {
        allLab[i * 3 + d] = this.achievedLab[row * 3 + d]!;
        allSrgb[i * 3 + d] = this.achievedSrgb[row * 3 + d]!;
      }
    });
    if (uniformCount > 0) {
      allLab.set(rgbToLab(cv, this.uniformAchievedSrgb.data), nearest.length * 3);
      for (let i = 0; i < uniformCount * 3; i++) allSrgb[nearest.length * 3 + i] = this.uniformAchievedSrgb.data[i]!;
    }
    const allDe = labDistances(targetLab, allLab);
    const order = argsortStable(allDe);
    const sortedLab = new Float64Array(total * 3);
    order.forEach((source, i) => sortedLab.set(allLab.subarray(source * 3, source * 3 + 3), i * 3));
    const kept = greedyLabSpacingDedup(sortedLab, minSpacing, Math.trunc(topK));
    if (kept.length === 0) return [];
    const mapping = Int32Array.from(await canonicalPaletteOrder(userMaterials));
    const N = this.layerCount;
    return [...kept].map((i) => {
      const source = order[i]!;
      const recipe = new Uint8Array(N);
      // As upstream: its bucket flags are `np.ones`, so every row counts as "uniform" and bucket rows take
      // uniform_recipes[0] (their uniform row index is 0). Kept as is (a port does not fix suspected bugs).
      const uniformRow = source >= nearest.length ? source - nearest.length : 0;
      if (uniformRow >= uniformCount) {
        throw new IndexError(`index ${uniformRow} is out of bounds for axis 0 with size ${uniformCount}`);
      }
      this.#recipeRow(recipe, 0, this.uniformRecipes.data, uniformRow);
      return {
        matched_rgb: allSrgb.slice(source * 3, source * 3 + 3),
        recipe: mapRecipes(mapping, recipe),
        delta_e: allDe[source]!,
      };
    });
  }

  /** `lookup_candidates()`: the k best candidates per target (bucket and uniform pools, by ΔE). */
  async lookupCandidates(
    cv: OpenCV, targetSrgb: ShapedArray, userMaterials: readonly MaterialParams[], { k = 16 }: { k?: number } = {},
  ): Promise<CandidateLookup> {
    const count = checkTargets(targetSrgb, "target_srgb must be shaped (C, 3)");
    const N = this.layerCount;
    if (count === 0) {
      return { rgb: new Uint8Array(0), lab: new Float64Array(0), recipes: new Int32Array(0), deltaE: new Float64Array(0), k: 0 };
    }
    if (this.validCellCount === 0) {
      throw new ValueError(
        "MaterialSolverCache has no populated cells; rebuild the cache before lookup_candidates. (缓存不含任何有效分桶)",
      );
    }
    await this.#checkPalette(userMaterials, "User material descriptors do not match the cached palette");
    const targetLab = rgbToLab(cv, targetSrgb.data);
    const queryK = Math.min(Math.max(k, 64), this.validCellCount);
    const nearest = new CKDTree(Float64Array.from(this.achievedLab)).query(targetLab, queryK).indices;
    const uniformCount = this.uniformCount;
    const uniformLab = uniformCount > 0 ? rgbToLab(cv, this.uniformAchievedSrgb.data) : new Float64Array(0);
    const pool = queryK + uniformCount;
    const lab = new Float64Array(count * pool * 3);
    const srgb = new Uint8Array(count * pool * 3);
    for (let c = 0; c < count; c++) {
      for (let j = 0; j < queryK; j++) {
        const row = nearest[c * queryK + j]!;
        for (let d = 0; d < 3; d++) {
          lab[(c * pool + j) * 3 + d] = this.achievedLab[row * 3 + d]!;
          srgb[(c * pool + j) * 3 + d] = this.achievedSrgb[row * 3 + d]!;
        }
      }
      lab.set(uniformLab, (c * pool + queryK) * 3);
      for (let i = 0; i < uniformCount * 3; i++) srgb[(c * pool + queryK) * 3 + i] = this.uniformAchievedSrgb.data[i]!;
    }
    const de = new Float64Array(count * pool);
    for (let c = 0; c < count; c++) {
      de.set(labDistances(targetLab.subarray(c * 3, c * 3 + 3), lab.subarray(c * pool * 3, (c + 1) * pool * 3)), c * pool);
    }
    const actualK = Math.min(k, pool);
    const order = argsortRows(de, count, pool);
    const mapping = Int32Array.from(await canonicalPaletteOrder(userMaterials));
    const out: CandidateLookup = {
      rgb: new Uint8Array(count * actualK * 3), lab: new Float64Array(count * actualK * 3),
      recipes: new Int32Array(count * actualK * N), deltaE: new Float64Array(count * actualK), k: actualK,
    };
    const recipe = new Uint8Array(N);
    for (let c = 0; c < count; c++) {
      for (let i = 0; i < actualK; i++) {
        const col = order[c * pool + i]!;
        const o = c * actualK + i;
        out.deltaE[o] = de[c * pool + col]!;
        for (let d = 0; d < 3; d++) {
          out.lab[o * 3 + d] = lab[(c * pool + col) * 3 + d]!;
          out.rgb[o * 3 + d] = srgb[(c * pool + col) * 3 + d]!;
        }
        if (col < queryK) this.#recipeRow(recipe, 0, this.recipes, nearest[c * queryK + col]!);
        else this.#recipeRow(recipe, 0, this.uniformRecipes.data, col - queryK);
        for (let n = 0; n < N; n++) out.recipes[o * N + n] = mapping[recipe[n]!]!;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------- build

/** Target size of one temporary chunk array (`_CHUNK_TARGET_BYTES`). */
const CHUNK_TARGET_BYTES = 64 * 1024 * 1024;

/**
 * `_lab_to_bucket_index()` of one Lab colour: the flat bucket index with upstream's int32 arithmetic (it wraps
 * around at grid 2048), and the bucket centre.
 */
function labToBucket(L0: number, a0: number, b0: number, grid: number, center: Float64Array): number {
  const clip = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
  const L = clip(L0, 0.0, 100.0);
  const a = clip(a0, -128.0, 127.0);
  const b = clip(b0, -128.0, 127.0);
  const LStep = 100.0 / grid;
  const abStep = 256.0 / grid;
  // astype(int32) truncates towards zero; NaN and overflow are not reachable after clipping finite values.
  const index = (v: number) => clip(Math.trunc(v), 0, grid - 1);
  const LIdx = index(L / LStep);
  const aIdx = index((a + 128.0) / abStep);
  const bIdx = index((b + 128.0) / abStep);
  center[0] = LIdx * LStep + LStep * 0.5;
  center[1] = aIdx * abStep + abStep * 0.5 - 128.0;
  center[2] = bIdx * abStep + abStep * 0.5 - 128.0;
  return (Math.imul(LIdx, (grid * grid) | 0) + Math.imul(aIdx, grid) + bIdx) | 0;
}

/** `_linear_to_lab()`: linear RGB rows to OpenCV float32 Lab (via float32 sRGB), as float64. */
function linearToLab(cv: OpenCV, linear: Float64Array): Float64Array {
  if (linear.length === 0) return new Float64Array(0);
  const srgb = Float32Array.from(linearToSrgbFloat(linear));
  const lab = cv.cvtColor({ data: srgb, height: linear.length / 3, width: 1, channels: 3 }, COLOR_RGB2Lab).data;
  return Float64Array.from(lab);
}

/**
 * Columns of a `_CacheRun`, sorted by key with unique keys. Upstream's uint64 key is
 * `(bucket + 2 ** 31) << 24 | packed sRGB`; it is kept as its two parts, which sort the same way.
 */
interface CacheRun {
  bucket: Uint32Array;
  packed: Uint32Array;
  delta: Float64Array;
  recipes: Int8Array;
  srgb: Uint8Array;
  lab: Float64Array;
}

const runRows = (run: CacheRun) => run.delta.length;
/** `_CacheRun.nbytes` with upstream's dtypes (uint64 key, float64 delta, int8 recipes, uint8 sRGB, float64 Lab). */
const runBytes = (run: CacheRun, N: number) => runRows(run) * (8 + 8 + N + 3 + 24);

/** `_groupby_argmin()` on (bucket, packed) keys: rows of the smallest delta per key, by key; ties keep row order. */
function groupbyArgmin(bucket: Uint32Array, packed: Uint32Array, delta: Float64Array): Int32Array {
  const order = lexsort([delta, packed, bucket]);
  const rows: number[] = [];
  for (let i = 0; i < order.length; i++) {
    const row = order[i]!;
    const previous = i > 0 ? order[i - 1]! : -1;
    if (i === 0 || bucket[row] !== bucket[previous] || packed[row] !== packed[previous]) rows.push(row);
  }
  return Int32Array.from(rows);
}

function takeRun(source: CacheRun, rows: Int32Array, N: number): CacheRun {
  const out: CacheRun = {
    bucket: new Uint32Array(rows.length), packed: new Uint32Array(rows.length), delta: new Float64Array(rows.length),
    recipes: new Int8Array(rows.length * N), srgb: new Uint8Array(rows.length * 3), lab: new Float64Array(rows.length * 3),
  };
  rows.forEach((row, i) => {
    out.bucket[i] = source.bucket[row]!;
    out.packed[i] = source.packed[row]!;
    out.delta[i] = source.delta[row]!;
    out.recipes.set(source.recipes.subarray(row * N, (row + 1) * N), i * N);
    out.srgb.set(source.srgb.subarray(row * 3, row * 3 + 3), i * 3);
    out.lab.set(source.lab.subarray(row * 3, row * 3 + 3), i * 3);
  });
  return out;
}

function concatRuns(left: CacheRun, right: CacheRun): CacheRun {
  const join = <T extends Uint32Array | Float64Array | Int8Array | Uint8Array>(a: T, b: T): T => {
    const out = new (a.constructor as new (n: number) => T)(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  return {
    bucket: join(left.bucket, right.bucket), packed: join(left.packed, right.packed), delta: join(left.delta, right.delta),
    recipes: join(left.recipes, right.recipes), srgb: join(left.srgb, right.srgb), lab: join(left.lab, right.lab),
  };
}

/** `_merge_cache_runs()`: the stable sort lets the older (left) run win equal keys and deltas. */
function mergeCacheRuns(left: CacheRun, right: CacheRun, N: number): CacheRun {
  const joined = concatRuns(left, right);
  return takeRun(joined, groupbyArgmin(joined.bucket, joined.packed, joined.delta), N);
}

/** `_CacheRuns`: binary compaction of the sorted runs. */
class CacheRuns {
  readonly levels: (CacheRun | null)[] = [];

  constructor(private readonly N: number) {}

  add(run: CacheRun): void {
    let level = 0;
    while (level < this.levels.length && this.levels[level] !== null) {
      const previous = this.levels[level]!;
      this.checkMerge(previous, run);
      run = mergeCacheRuns(previous, run, this.N);
      this.levels[level] = null;
      level += 1;
    }
    if (level === this.levels.length) this.levels.push(run);
    else this.levels[level] = run;
  }

  checkMerge(left: CacheRun, right: CacheRun): void {
    const resident = this.levels.reduce((total, run) => total + (run === null ? 0 : runBytes(run, this.N)), 0);
    const working = 2 * (runBytes(left, this.N) + runBytes(right, this.N)) + 64 * (runRows(left) + runRows(right));
    if (resident + working > EXHAUSTIVE_CACHE_BUILD_MAX_BYTES) {
      throw new ValueError("穷举缓存内存预算不足，请构建候选运行时。 / Exhaustive cache memory budget exceeded; use the candidate runtime.");
    }
  }

  get rowCount(): number {
    return this.levels.reduce((total, run) => total + (run === null ? 0 : runRows(run)), 0);
  }

  finish(): CacheRun {
    let result: CacheRun | null = null;
    // Larger levels contain earlier chunks, so merge in chronological order.
    for (let level = this.levels.length - 1; level >= 0; level--) {
      const run = this.levels[level];
      if (run === null || run === undefined) continue;
      this.levels[level] = null;
      if (result === null) {
        result = run;
      } else {
        this.checkMerge(result, run);
        result = mergeCacheRuns(result, run, this.N);
      }
    }
    if (result === null) throw new Error("AssertionError");
    return result;
  }
}

/** `_compute_uniform_recipes()`: the pure recipe of each material (canonical order) and its sRGB. */
function computeUniformRecipes(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string,
): [NumericArray, NumericArray] {
  const M = materials.length;
  const recipes = new Uint8Array(M * layerCount);
  const srgb = new Uint8Array(M * 3);
  const substrateLinear = substrate === "black" ? new Float64Array(3) : Float64Array.of(1, 1, 1);
  for (let i = 0; i < M; i++) {
    recipes.fill(i, i * layerCount, (i + 1) * layerCount);
    const linear = forwardModel(new Int32Array(layerCount).fill(i), materials, layerHeightMm, substrateLinear);
    srgb.set(linearToSrgbUint8(linear), i * 3);
  }
  return [
    { dtype: "uint8", shape: [M, layerCount], data: recipes },
    { dtype: "uint8", shape: [M, 3], data: srgb },
  ];
}

export type BuildProgressCallback = (fraction: number, info: Record<string, number | boolean>) => void;

export interface BuildOptions {
  gridResolution?: number;
  progressCallback?: BuildProgressCallback | null;
  /** "auto" (exact when eligible), "exact" or "bucketed". */
  mode?: string;
  /** Called between chunks (for example TaskContext.checkCancelled). */
  checkCancelled?: () => void;
}

const nowSeconds = () => Date.now() / 1000;
const builtAt = () => `${new Date().toISOString().slice(0, 19)}Z`;

/** The two MITM halves: bottom colours on the substrate, top affines, and both recipe tables. */
function enumerateHalves(materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate: string) {
  const affines = computeMaterialAffines(materials, layerHeightMm);
  const substrateLinear = substrate === "black" ? [0, 0, 0] : [1, 1, 1];
  const topDepth = Math.floor((layerCount + 1) / 2);
  const bottomDepth = layerCount - topDepth;
  const [botAlpha, botBeta, botRecipes] = enumerateCumulativeAffines(affines, bottomDepth);
  const botColors = botAlpha.map((v, i) => v * substrateLinear[i % 3]! + botBeta[i]!);
  const [topAlpha, topBeta, topRecipes] = enumerateCumulativeAffines(affines, topDepth);
  return { topDepth, bottomDepth, botColors, botRecipes, topAlpha, topBeta, topRecipes, kBot: botColors.length / 3, kTop: topAlpha.length / 3 };
}

/** Final linear colours of tops [start, end) over every bottom: (sub * K_bot, 3), and their recipes (bottom first). */
function combineChunk(h: ReturnType<typeof enumerateHalves>, start: number, end: number, N: number): [Float64Array, Int8Array] {
  const rows = (end - start) * h.kBot;
  const linear = new Float64Array(rows * 3);
  const recipes = new Int8Array(rows * N);
  let r = 0;
  for (let t = start; t < end; t++) {
    for (let k = 0; k < h.kBot; k++, r++) {
      for (let c = 0; c < 3; c++) {
        linear[r * 3 + c] = h.topAlpha[t * 3 + c]! * h.botColors[k * 3 + c]! + h.topBeta[t * 3 + c]!;
      }
      recipes.set(h.botRecipes.subarray(k * h.bottomDepth, (k + 1) * h.bottomDepth), r * N);
      recipes.set(h.topRecipes.subarray(t * h.topDepth, (t + 1) * h.topDepth), r * N + h.bottomDepth);
    }
  }
  return [linear, recipes];
}

/** `_build_exact_cache()`: the whole M ** N table. */
async function buildExactCache(
  cv: OpenCV, materials: readonly MaterialParams[], cacheId: string, layerCount: number, layerHeightMm: number,
  substrate: string, options: BuildOptions, startTime: number,
): Promise<MaterialSolverCache> {
  const h = enumerateHalves(materials, layerCount, layerHeightMm, substrate);
  const total = h.kTop * h.kBot;
  const recipes = new Int8Array(total * layerCount);
  const srgb = new Uint8Array(total * 3);
  const lab = new Float32Array(total * 3);
  const chunkSize = Math.max(1, Math.min(h.kTop, Math.floor(CHUNK_TARGET_BYTES / Math.max(h.kBot * 24, 1))));
  const chunks = Math.ceil(h.kTop / chunkSize);
  let offset = 0;
  for (let chunk = 0, start = 0; start < h.kTop; chunk++, start += chunkSize) {
    options.checkCancelled?.();
    const end = Math.min(start + chunkSize, h.kTop);
    const [linear, chunkRecipes] = combineChunk(h, start, end, layerCount);
    const rows = linear.length / 3;
    srgb.set(linearToSrgbUint8(linear), offset * 3);
    lab.set(linearToLab(cv, linear), offset * 3);
    recipes.set(chunkRecipes, offset * layerCount);
    offset += rows;
    options.progressCallback?.((chunk + 1) / Math.max(chunks, 1), {
      chunk_index: chunk + 1, total_chunks: chunks, valid_bucket_count: offset, elapsed_seconds: nowSeconds() - startTime,
    });
  }
  const buildTime = nowSeconds() - startTime;
  const metadata: Metadata = {
    schema_version: CACHE_SCHEMA_VERSION,
    color_precision: "continuous_lab",
    mode: "exact",
    cache_id: cacheId,
    solver_version: CACHE_SOLVER_VERSION,
    canonical_materials: await describePalette(materials),
    layer_count: Math.trunc(layerCount),
    layer_height_mm: pyFloat(layerHeightMm),
    substrate,
    grid_resolution: 0,
    total_combinations: total,
    valid_cell_count: offset,
    total_cell_count: total,
    mean_delta_e: pyFloat(0.0),
    max_delta_e: pyFloat(0.0),
    build_time_seconds: pyFloat(buildTime),
    built_at: builtAt(),
  };
  log.info(
    `Built EXACT material solver cache: palette=${cacheId} M=${materials.length} N=${layerCount} combinations=${total} build=${buildTime.toFixed(1)}s`,
    {
      event: "material_solver_cache_built", cache_id: cacheId, layer_count: layerCount, layer_height_mm: layerHeightMm,
      substrate, mode: "exact", total_combinations: total, valid_cell_count: offset, build_time_seconds: buildTime,
    },
  );
  const [uniformRecipes, uniformSrgb] = computeUniformRecipes(materials, layerCount, layerHeightMm, substrate);
  metadata.uniform_recipe_count = uniformRecipes.shape[0]!;
  return new MaterialSolverCache(lab, recipes, srgb, lab, new Float32Array(offset), uniformRecipes, uniformSrgb, metadata);
}

/**
 * `build_material_solver_cache()`: enumerate every recipe (MITM halves combined chunk by chunk) and keep the exact
 * table (auto mode when M <= 10, N <= 5, M ** N <= 100,000, or mode "exact") or one recipe per (Lab bucket, sRGB).
 */
export async function buildMaterialSolverCache(
  cv: OpenCV, materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  options: BuildOptions = {},
): Promise<MaterialSolverCache> {
  const { gridResolution = DEFAULT_GRID_RESOLUTION, mode = "auto" } = options;
  if (layerCount < MIN_LAYER_COUNT || layerCount > MAX_LAYER_COUNT) {
    throw new ValueError(`layer_count must be ${MIN_LAYER_COUNT}-${MAX_LAYER_COUNT}, got ${layerCount}`);
  }
  if (materials.length === 0) throw new ValueError("At least one material must be provided");
  if (!ALLOWED_LAYER_HEIGHTS_MM.includes(layerHeightMm)) {
    throw new ValueError(
      `layer_height_mm must be one of (${ALLOWED_LAYER_HEIGHTS_MM.map(floatRepr).join(", ")}), got ${floatRepr(layerHeightMm)}`,
    );
  }
  if (substrate !== "white" && substrate !== "black") {
    throw new ValueError(`substrate must be 'white' or 'black', got ${pyRepr(substrate)}`);
  }
  if (gridResolution < 8 || gridResolution > 2048) {
    throw new ValueError(`grid_resolution must be in [8, 2048], got ${gridResolution}`);
  }
  validateExhaustiveCacheBuild(materials.length, layerCount);
  const startTime = nowSeconds();
  const canonical = (await canonicalPaletteOrder(materials)).map((i) => materials[i]!);
  const cacheId = newCacheId();
  if (mode === "exact" || (mode === "auto" && isExactModeEligible(materials.length, layerCount))) {
    return buildExactCache(cv, canonical, cacheId, layerCount, layerHeightMm, substrate, options, startTime);
  }

  const N = layerCount;
  const h = enumerateHalves(canonical, layerCount, layerHeightMm, substrate);
  const total = h.kTop * h.kBot;
  const totalBuckets = gridResolution ** 3;
  const runs = new CacheRuns(N);
  const chunkSize = Math.max(1, Math.min(h.kTop, Math.floor(CHUNK_TARGET_BYTES / Math.max(h.kBot * 256, 1))));
  const chunks = Math.ceil(h.kTop / chunkSize);
  const center = new Float64Array(3);
  for (let chunk = 0, start = 0; start < h.kTop; chunk++, start += chunkSize) {
    options.checkCancelled?.();
    const end = Math.min(start + chunkSize, h.kTop);
    const [linear, recipes] = combineChunk(h, start, end, N);
    const rows = linear.length / 3;
    const srgb = linearToSrgbUint8(linear);
    const lab = linearToLab(cv, linear);
    const bucket = new Uint32Array(rows);
    const packed = new Uint32Array(rows);
    const delta = new Float64Array(rows);
    for (let r = 0; r < rows; r++) {
      const index = labToBucket(lab[r * 3]!, lab[r * 3 + 1]!, lab[r * 3 + 2]!, gridResolution, center);
      bucket[r] = (index + 2 ** 31) >>> 0;
      packed[r] = (srgb[r * 3]! << 16) | (srgb[r * 3 + 1]! << 8) | srgb[r * 3 + 2]!;
      let s = 0;
      for (let c = 0; c < 3; c++) {
        const d = lab[r * 3 + c]! - center[c]!;
        s += d * d;
      }
      delta[r] = Math.sqrt(s);
    }
    const best = groupbyArgmin(bucket, packed, delta);
    if (best.length === 0) continue;
    runs.add(takeRun({ bucket, packed, delta, recipes, srgb, lab }, best, N));
    options.progressCallback?.((chunk + 1) / Math.max(chunks, 1), {
      chunk_index: chunk + 1, total_chunks: chunks, valid_bucket_count: runs.rowCount,
      valid_bucket_count_is_upper_bound: true, elapsed_seconds: nowSeconds() - startTime,
    });
  }
  const best = runs.finish();
  const validCount = runRows(best);
  const achievedLab = Float32Array.from(best.lab);
  const centerDeltaE = Float32Array.from(best.delta);
  const labCenters = new Float32Array(validCount * 3);
  for (let r = 0; r < validCount; r++) {
    labToBucket(best.lab[r * 3]!, best.lab[r * 3 + 1]!, best.lab[r * 3 + 2]!, gridResolution, center);
    labCenters.set(center, r * 3);
  }
  options.progressCallback?.(1.0, {
    chunk_index: chunks, total_chunks: chunks, valid_bucket_count: validCount, elapsed_seconds: nowSeconds() - startTime,
  });
  const buildTime = nowSeconds() - startTime;
  let maxDe = -Infinity;
  for (const v of centerDeltaE) if (v > maxDe || Number.isNaN(v)) maxDe = v;
  const meanDe = validCount > 0 ? (mean(centerDeltaE) as number) : 0.0;
  const metadata: Metadata = {
    schema_version: CACHE_SCHEMA_VERSION,
    color_precision: "continuous_lab",
    cache_id: cacheId,
    solver_version: CACHE_SOLVER_VERSION,
    canonical_materials: await describePalette(canonical),
    layer_count: Math.trunc(layerCount),
    layer_height_mm: pyFloat(layerHeightMm),
    substrate,
    grid_resolution: Math.trunc(gridResolution),
    total_combinations: total,
    valid_cell_count: validCount,
    total_cell_count: totalBuckets,
    mean_delta_e: pyFloat(meanDe),
    max_delta_e: pyFloat(validCount > 0 ? maxDe : 0.0),
    build_time_seconds: pyFloat(buildTime),
    built_at: builtAt(),
  };
  log.info(
    `Built material solver cache: palette=${cacheId} N=${layerCount} t=${layerHeightMm.toFixed(2)} substrate=${substrate} ` +
      `valid_cells=${validCount}/${totalBuckets} mean_ΔE=${meanDe.toFixed(2)} build=${buildTime.toFixed(1)}s`,
    {
      event: "material_solver_cache_built", cache_id: cacheId, layer_count: layerCount, layer_height_mm: layerHeightMm,
      substrate, valid_cell_count: validCount, total_cell_count: totalBuckets, mean_delta_e: meanDe,
      build_time_seconds: buildTime,
    },
  );
  const [uniformRecipes, uniformSrgb] = computeUniformRecipes(canonical, layerCount, layerHeightMm, substrate);
  metadata.uniform_recipe_count = uniformRecipes.shape[0]!;
  return new MaterialSolverCache(
    labCenters, best.recipes, best.srgb, achievedLab, centerDeltaE, uniformRecipes, uniformSrgb, metadata,
  );
}

// ---------------------------------------------------------------------------- persistence

function npyArray(dtype: string, shape: number[], data: NumericArray["data"]): NpyArray {
  return { dtype, shape, data } as NpyArray;
}

/** `save_material_solver_cache()`: write the cache under its record (an existing matching one keeps its id). */
export async function saveMaterialSolverCache(
  cache: MaterialSolverCache, { cacheRoot = null }: { cacheRoot?: string | null } = {},
): Promise<string> {
  const directory = defaultCacheDirectory(cacheRoot);
  const expected: Metadata = {};
  for (const key of [
    "schema_version", "solver_version", "canonical_materials", "layer_count", "layer_height_mm", "substrate",
    "grid_resolution",
  ]) {
    if (!Object.hasOwn(cache.metadata, key)) throw new KeyError(key);
    expected[key] = cache.metadata[key]!;
  }
  let npzKey = await findCacheRecord(directory, expected);
  if (npzKey === null) {
    npzKey = `${directory}/solver-${cache.cacheId}.npz`;
  } else {
    const stored = await readCacheJson(cacheMetaPathFor(npzKey));
    const storedId = metaGet(stored, "cache_id");
    if (storedId === undefined) throw new KeyError("cache_id");
    cache.metadata.cache_id = storedId;
  }
  const K = cache.validCellCount;
  const N = cache.layerCount;
  await writeCacheNpz(npzKey, {
    lab_centers: npyArray("float32", [K, 3], cache.labCenters),
    recipes: npyArray(cache.recipes instanceof Int8Array ? "int8" : "uint8", [K, N], cache.recipes),
    achieved_srgb: npyArray("uint8", [K, 3], cache.achievedSrgb),
    achieved_lab: npyArray("float32", [K, 3], cache.achievedLab),
    center_delta_e: npyArray("float32", [K], cache.centerDeltaE),
    uniform_recipes: npyArray(cache.uniformRecipes.dtype, cache.uniformRecipes.shape, cache.uniformRecipes.data),
    uniform_achieved_srgb: npyArray(
      cache.uniformAchievedSrgb.dtype, cache.uniformAchievedSrgb.shape, cache.uniformAchievedSrgb.data,
    ),
  });
  await writeCacheJson(cacheMetaPathFor(npzKey), cache.metadata);
  const size = (await readLargeFile(npzKey))?.record.size ?? 0;
  const name = npzKey.slice(npzKey.lastIndexOf("/") + 1);
  log.info(`Saved material solver cache ${name} (${(size / (1024 * 1024)).toFixed(2)} MB)`, {
    event: "material_solver_cache_saved", cache_file: name, cache_size_mb: pyRound(size / (1024 * 1024), 3),
  });
  return npzKey;
}

/** `ndarray.astype(dtype)` for the numeric dtypes of a cache file (C casts: wrap for integers). */
function astype(array: NpyArray, dtype: "float32" | "uint8"): NumericArray {
  const source = array.data;
  if (typeof source[0] === "string" || Array.isArray(source)) throw new ValueError(`could not convert ${array.dtype} to ${dtype}`);
  const values = source as ArrayLike<number | bigint>;
  const data = dtype === "float32" ? new Float32Array(values.length) : new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (dtype === "float32") data[i] = Number(v);
    else data[i] = typeof v === "bigint" ? Number(BigInt.asUintN(8, v)) : Number(BigInt.asUintN(8, BigInt(Math.trunc(Number.isFinite(v) ? v : 0))));
  }
  return { dtype, shape: [...array.shape], data };
}

function asNumeric(array: NpyArray): NumericArray {
  const data = array.data;
  if (data instanceof BigInt64Array || data instanceof BigUint64Array || Array.isArray(data)) {
    return astype(array, "uint8");
  }
  return { dtype: array.dtype, shape: [...array.shape], data: data as NumericArray["data"] };
}

/** `load_material_solver_cache()`: the cache of these parameters, or null when it is missing, stale or broken. */
export async function loadMaterialSolverCache(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { gridResolution = DEFAULT_GRID_RESOLUTION, cacheRoot = null }: CacheLocationOptions = {},
): Promise<MaterialSolverCache | null> {
  const npzKey = await cacheFilePath(materials, layerCount, layerHeightMm, substrate, { gridResolution, cacheRoot });
  const metaKey = cacheMetaPathFor(npzKey);
  if (!(await cacheFileExists(npzKey)) || !(await cacheFileExists(metaKey))) return null;
  const name = npzKey.slice(npzKey.lastIndexOf("/") + 1);

  let labCenters: NumericArray;
  let recipes: NumericArray;
  let achievedSrgb: NumericArray;
  let achievedLab: NumericArray;
  let hasAchievedLab: boolean;
  let centerDeltaE: NumericArray;
  let uniformRecipes: NumericArray;
  let uniformAchievedSrgb: NumericArray;
  let metadata: JsonValue;
  try {
    const loaded = await CacheNpz.open(npzKey);
    if (loaded === null) throw new FileNotFoundError(2, "No such file or directory", npzKey);
    labCenters = astype(await loaded.get("lab_centers"), "float32");
    recipes = astype(await loaded.get("recipes"), "uint8");
    achievedSrgb = astype(await loaded.get("achieved_srgb"), "uint8");
    hasAchievedLab = loaded.has("achieved_lab");
    achievedLab = hasAchievedLab
      ? astype(await loaded.get("achieved_lab"), "float32")
      : { dtype: "float32", shape: [...labCenters.shape], data: new Float32Array(labCenters.data.length) };
    centerDeltaE = astype(await loaded.get("center_delta_e"), "float32");
    uniformRecipes = loaded.has("uniform_recipes")
      ? asNumeric(await loaded.get("uniform_recipes"))
      : { dtype: "uint8", shape: [0, 0], data: new Uint8Array(0) };
    uniformAchievedSrgb = loaded.has("uniform_achieved_srgb")
      ? asNumeric(await loaded.get("uniform_achieved_srgb"))
      : { dtype: "uint8", shape: [0, 3], data: new Uint8Array(0) };
    metadata = await readCacheJson(metaKey);
  } catch (error) {
    if (!(error instanceof OSError || error instanceof ValueError || error instanceof KeyError || error instanceof JSONDecodeError)) {
      throw error;
    }
    log.warning(`Failed to load material solver cache ${name}: ${(error as Error).message}`, {
      event: "material_solver_cache_load_failed", cache_file: name, error_type: (error as Error).name,
    });
    return null;
  }
  if (!hasAchievedLab || !metaEquals(metadata, "color_precision", "continuous_lab")) return null;

  const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  const layerValue = metaGet(metadata, "layer_count");
  if (
    recipes.shape.length !== 2 || labCenters.shape.length !== 2 || centerDeltaE.shape.length !== 1
    || recipes.shape[0] !== labCenters.shape[0]
    || recipes.shape[1] !== Math.trunc(metaNumber(layerValue ?? -1, "layer_count"))
    || !same(achievedSrgb.shape, labCenters.shape) || !same(achievedLab.shape, labCenters.shape)
    || centerDeltaE.shape[0] !== labCenters.shape[0]
  ) {
    log.warning("Material solver cache has inconsistent shapes", {
      event: "material_solver_cache_shape_mismatch", cache_file: name,
    });
    return null;
  }
  const expected = await solverCacheParameters(materials, layerCount, layerHeightMm, substrate, gridResolution);
  if (Object.entries(expected).some(([key, value]) => !metaEquals(metadata, key, value))) return null;
  // __post_init__: a 0-d empty uniform array becomes (0, 0) / (0, 3).
  if (uniformRecipes.shape.length === 0 && uniformRecipes.data.length === 0) uniformRecipes.shape = [0, 0];
  if (uniformAchievedSrgb.shape.length === 0 && uniformAchievedSrgb.data.length === 0) uniformAchievedSrgb.shape = [0, 3];
  return new MaterialSolverCache(
    labCenters.data as Float32Array, recipes.data as Uint8Array, achievedSrgb.data as Uint8Array,
    achievedLab.data as Float32Array, centerDeltaE.data as Float32Array, uniformRecipes, uniformAchievedSrgb,
    metadata as Metadata,
  );
}

/** `find_any_cached_grid()`: (grid, npz key) of every record of these parameters, finest grid first. */
export async function findAnyCachedGrid(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { cacheRoot = null }: { cacheRoot?: string | null } = {},
): Promise<[number, string][]> {
  const directory = defaultCacheDirectory(cacheRoot);
  if (!(await directoryExists(directory))) return [];
  const expected = await solverCacheParameters(materials, layerCount, layerHeightMm, substrate);
  const byGrid = new Map<number, string>();
  for (const { key, name } of await listDirectory(directory)) {
    if (!name.endsWith(".meta.json")) continue;
    let grid: number;
    try {
      const metadata = await readCacheJson(key);
      if (Object.entries(expected).some(([k, v]) => !metaEquals(metadata, k, v))) continue;
      const value = metaGet(metadata, "grid_resolution");
      if (value === undefined) throw new KeyError("grid_resolution");
      if (typeof value === "string" || value === null || typeof value === "object" && !(value instanceof PyFloat)) {
        throw new ValueError("invalid grid_resolution");
      }
      grid = Math.trunc(metaNumber(value, "grid_resolution"));
    } catch (error) {
      if (error instanceof OSError || error instanceof ValueError || error instanceof KeyError) continue;
      throw error;
    }
    const npzKey = `${key.slice(0, -".meta.json".length)}.npz`;
    if (await cacheFileExists(npzKey) && !byGrid.has(grid)) byGrid.set(grid, npzKey);
  }
  return [...byGrid.entries()].sort((a, b) => b[0] - a[0]);
}

/** `load_material_solver_cache_with_fallback()`: the exact cache first (when eligible), then the grid, then others. */
export async function loadMaterialSolverCacheWithFallback(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { gridResolution = DEFAULT_GRID_RESOLUTION, cacheRoot = null }: CacheLocationOptions = {},
): Promise<[MaterialSolverCache | null, number | null]> {
  if (isExactModeEligible(materials.length, layerCount)) {
    const exact = await loadMaterialSolverCache(materials, layerCount, layerHeightMm, substrate, {
      gridResolution: 0, cacheRoot,
    });
    if (exact !== null) return [exact, 0];
  }
  const cache = await loadMaterialSolverCache(materials, layerCount, layerHeightMm, substrate, { gridResolution, cacheRoot });
  if (cache !== null) return [cache, Math.trunc(gridResolution)];
  for (const [grid] of await findAnyCachedGrid(materials, layerCount, layerHeightMm, substrate, { cacheRoot })) {
    if (grid === Math.trunc(gridResolution)) continue;
    const fallback = await loadMaterialSolverCache(materials, layerCount, layerHeightMm, substrate, {
      gridResolution: grid, cacheRoot,
    });
    if (fallback !== null) {
      log.info(
        `Requested grid=${Math.trunc(gridResolution)} has no usable material solver cache; falling back to grid=${grid} found on disk.`,
        {
          event: "material_solver_cache_fallback_used", requested_grid_resolution: Math.trunc(gridResolution),
          fallback_grid_resolution: grid,
        },
      );
      return [fallback, grid];
    }
  }
  return [null, null];
}

/** `list_cached_entries()`: metadata of every record with its npz/meta keys and npz size, by npz name. */
export async function listCachedEntries(cacheRoot: string | null = null): Promise<Metadata[]> {
  const directory = defaultCacheDirectory(cacheRoot);
  const entries: Metadata[] = [];
  for (const { key, name, size } of await listDirectory(directory)) {
    if (!name.endsWith(".npz")) continue;
    const metaKey = cacheMetaPathFor(key);
    if (!(await cacheFileExists(metaKey))) continue;
    let metadata: JsonValue;
    try {
      metadata = await readCacheJson(metaKey);
    } catch (error) {
      if (error instanceof OSError || error instanceof JSONDecodeError) continue;
      throw error;
    }
    if (!pyBool(metaGet(metadata, "cache_id") ?? null)) continue;
    entries.push({
      ...(metadata as Metadata), cache_file_path: key, cache_meta_path: metaKey, cache_file_size_bytes: size,
    });
  }
  return entries;
}

/** Remove one cache file; true when it existed. A failure is logged, as upstream. */
export async function removeCacheFile(key: string): Promise<boolean> {
  if (!(await cacheFileExists(key))) return false;
  try {
    return await deleteLargeFile(key);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    log.warning(`Failed to remove material solver cache file ${key}: ${error.message}`, {
      event: "material_solver_cache_remove_failed", path: key, error_type: error.name,
    });
    return false;
  }
}

/** `delete_cached_entry()`: remove the matching record (and the exact record when eligible). */
export async function deleteCachedEntry(
  materials: readonly MaterialParams[], layerCount: number, layerHeightMm: number, substrate = "white",
  { gridResolution = DEFAULT_GRID_RESOLUTION, cacheRoot = null }: CacheLocationOptions = {},
): Promise<boolean> {
  const npzKey = await cacheFilePath(materials, layerCount, layerHeightMm, substrate, { gridResolution, cacheRoot });
  const targets = [npzKey, cacheMetaPathFor(npzKey)];
  if (isExactModeEligible(materials.length, layerCount) && gridResolution !== 0) {
    const exact = await cacheFilePath(materials, layerCount, layerHeightMm, substrate, { gridResolution: 0, cacheRoot });
    targets.push(exact, cacheMetaPathFor(exact));
  }
  let removed = false;
  for (const key of targets) if (await removeCacheFile(key)) removed = true;
  return removed;
}

/**
 * Remove every file of a cache directory, including subdirectories such as the dynamic layer runtimes (deleting
 * the `_solver_cache` folder upstream). Returns the number of files removed.
 */
export async function clearMaterialSolverCaches(cacheRoot: string | null = null): Promise<number> {
  let removed = 0;
  for (const record of await listLargeFiles(`${defaultCacheDirectory(cacheRoot)}/`)) {
    if (await deleteLargeFile(record.key)) removed += 1;
  }
  return removed;
}
