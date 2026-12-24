// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_dynamic_match_cache.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Persistent exact RGB frontiers, separate from candidate catalogs and UI state: upstream's
// `<cache dir>/dynamic-matches/matches-<signature sha256>.npz` is the large file
// "solver_cache/dynamic-matches/matches-<sha256>.npz" (or "R/_solver_cache/..." for a cache root R). Signatures,
// fingerprints and metadata are upstream's, so either side reads the other's files.
//
// Differences: the slot and namespace locks are Web Locks (no lock files), which cannot fail with an OSError, so
// upstream's "search without the cache" branch for a failed lock does not occur. Abandoned temporary files cannot
// exist here (a write becomes visible at once), but the budget still removes keys of that pattern.
import { Sha256 } from "../api/feedback_sha256";
import { getLogger } from "../api/structured_logging";
import {
  BadZipFile, EOFError, KeyError, NotImplementedError, OSError, PyTypeError, RuntimeError, ValueError, ZlibError,
} from "../engine/errors";
import { deleteLargeFile, listLargeFiles, readLargeFile } from "../engine/large_files";
import { type NpyArray, loadNpy } from "../lib/npy";
import { type JsonValue, PyFloat, compareCodePoints, pyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { decodeUtf8 } from "../lib/utf8";
import { openZipFile } from "../lib/zip_file";
import { defaultCacheDirectory, pyEqual, readNpyMember } from "./material_cache";
import type { MaterialParams } from "./material_color_solver";
import {
  buildDynamicCatalogCacheKey, metadataBytes, withDynamicCatalogKeyLock, writeCatalogPayloadUnlocked,
} from "./material_dynamic_catalog_cache";
import { DynamicMaterialCandidateError } from "./material_dynamic_errors";
import {
  type DynamicCandidateCatalog, type DynamicMaterialSolveConfig, type DynamicMaterialSolveSignature,
  ExactDynamicSearchResult,
} from "./material_dynamic_solver";

export const DYNAMIC_MATCH_ALGORITHM_VERSION = "dynamic-exact-ciede2000-v2";
const SCHEMA_VERSION = 2;
/** The engine that a policy such as "native-then-numpy" prefers. */
const engineOf = (policy: string): string => policy.replace(/-then-numpy$/, "");
export const MAX_TARGET_ROWS = 65_536;
export const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const LOCK_SLOT_COUNT = 32;
const log = getLogger("core.material_dynamic_match_cache");
const ARRAY_FIELDS = ["target_srgb", "candidate_indices", "delta_e00", "fixed_max_delta_e00"] as const;

/** `_json_bytes()` (as text): sorted, compact, ASCII JSON. */
const jsonText = (value: unknown) => pyJsonDumps(value, { sortKeys: true, separators: [",", ":"] });

function warnCacheIo(operation: string, path: string, error: OSError): void {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  log.warning("Exact dynamic match cache I/O failed; continuing with exact computed results", {
    event: "dynamic_material_match_cache_io_failed", operation, cache_key: dot > 0 ? name.slice(0, dot) : name,
    error_type: error.name.replace(/^Py/, ""), error_errno: (error as OSError & { errno?: number | null }).errno ?? null,
  });
}

/** One array of a fingerprint: NumPy's dtype.str, the shape and the C-order data. */
interface FingerprintArray {
  readonly dtype: string;
  readonly shape: readonly number[];
  readonly data: ArrayBufferView;
}

const NUMPY_DTYPES: Record<string, string> = {
  bool: "|b1", uint8: "|u1", int8: "|i1", uint16: "<u2", int16: "<i2", uint32: "<u4", int32: "<i4", uint64: "<u8",
  int64: "<i8", float32: "<f4", float64: "<f8",
};

/** `_arrays_fingerprint()`: SHA-256 of each array's (dtype.str, shape) JSON and its bytes. */
export function arraysFingerprint(arrays: readonly FingerprintArray[]): string {
  const digest = new Sha256();
  for (const { dtype, shape, data } of arrays) {
    digest.update(new TextEncoder().encode(jsonText([dtype, shape])));
    digest.update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return digest.hexdigest();
}

/** `dataclasses.asdict(signature)` with Python floats. */
function signatureDict(signature: DynamicMaterialSolveSignature): Record<string, JsonValue> {
  return {
    material_fingerprints: [...signature.material_fingerprints],
    backing_material_index: signature.backing_material_index,
    substrate: signature.substrate,
    layer_height_mm: pyFloat(signature.layer_height_mm),
    min_layer_count: signature.min_layer_count,
    max_layer_count: signature.max_layer_count,
    candidate_budget: signature.candidate_budget,
    delta_e00_tolerance: pyFloat(signature.delta_e00_tolerance),
    algorithm_version: signature.algorithm_version,
    catalog_algorithm_version: signature.catalog_algorithm_version,
    candidate_source_version: signature.candidate_source_version,
    catalog_fingerprint: signature.catalog_fingerprint,
    search_engine_policy: signature.search_engine_policy,
  };
}

/** `_json_bytes(asdict(signature))` as text. */
export function signatureJson(signature: DynamicMaterialSolveSignature): string {
  return jsonText(signatureDict(signature));
}

function materialFingerprint(material: MaterialParams): string {
  const floats = (values: Float64Array) => [...values].map(pyFloat);
  const text = jsonText({
    name: material.name, directory_name: material.directory_name, material_type: material.material_type,
    E: floats(material.E), k: floats(material.k), C0_white: floats(material.C0_white),
    estimated_rgb: [...material.estimated_rgb],
  });
  return new Sha256().update(new TextEncoder().encode(text)).hexdigest();
}

/**
 * `_solve_signature()`: complete material values (not the candidate cache's six-decimal descriptors), the range,
 * budget and tolerance, versions, the catalog's fingerprint and the engine policy.
 */
export async function solveSignature(
  materials: readonly MaterialParams[], catalog: DynamicCandidateCatalog, backingMaterialIndex: number,
  layerHeightMm: number, substrate: string, config: DynamicMaterialSolveConfig, candidateBudget: number,
  searchEnginePolicy: string,
): Promise<DynamicMaterialSolveSignature> {
  const catalogKey = await buildDynamicCatalogCacheKey(materials, {
    backingMaterialIndex, layerHeightMm, substrate, minLayerCount: config.min_layer_count,
    maxLayerCount: config.max_layer_count, candidateBudget,
  });
  const u = catalog.row_count;
  return {
    material_fingerprints: materials.map(materialFingerprint),
    backing_material_index: backingMaterialIndex,
    substrate,
    layer_height_mm: layerHeightMm,
    min_layer_count: config.min_layer_count,
    max_layer_count: config.max_layer_count,
    candidate_budget: candidateBudget,
    delta_e00_tolerance: config.delta_e00_tolerance,
    algorithm_version: DYNAMIC_MATCH_ALGORITHM_VERSION,
    catalog_algorithm_version: catalogKey.algorithm_version,
    candidate_source_version: catalogKey.candidate_source_version,
    catalog_fingerprint: arraysFingerprint([
      { dtype: "|u1", shape: [u, 3], data: catalog.score_srgb },
      { dtype: "<f8", shape: [u, 3], data: catalog.score_lab },
      { dtype: "<i4", shape: [u, catalog.recipe_width], data: catalog.print_recipes },
      { dtype: "<i2", shape: [u], data: catalog.minimum_actual_layer_counts },
      { dtype: "|b1", shape: [u], data: catalog.max_layer_reachable },
      { dtype: "<i8", shape: [u], data: catalog.source_indices },
    ]),
    search_engine_policy: searchEnginePolicy,
  };
}

/** `_ExactMatchArtifact`: (T, 3) targets sorted by packed RGB and their frontiers. */
interface ExactMatchArtifact {
  readonly signature: DynamicMaterialSolveSignature;
  readonly targets: Uint8Array;
  readonly search: ExactDynamicSearchResult;
}

const packTargets = (targets: Uint8Array) => {
  const keys = new Int32Array(targets.length / 3);
  for (let i = 0; i < keys.length; i++) keys[i] = (targets[3 * i]! << 16) | (targets[3 * i + 1]! << 8) | targets[3 * i + 2]!;
  return keys;
};

/** `_validate_search()`: reject partial or invalid results before they become reusable evidence. */
function validateSearch(
  search: ExactDynamicSearchResult, targets: Uint8Array, catalog: DynamicCandidateCatalog,
  signature: DynamicMaterialSolveSignature,
): void {
  const indices = search.cumulative_best_candidate_indices;
  const values = search.cumulative_best_delta_e00;
  const capCount = signature.max_layer_count - signature.min_layer_count + 1;
  const rows = targets.length / 3;
  if (search.target_count !== rows || search.cap_count !== capCount) {
    throw new DynamicMaterialCandidateError("exact search shape does not match its targets and layer range", {
      layer_count: signature.max_layer_count, phase: "exact_search",
    });
  }
  const u = BigInt(catalog.row_count);
  const invalidAt = (i: number) => indices[i]! < 0n || indices[i]! >= u || !Number.isFinite(values[i]) || values[i]! < 0;
  let first = -1;
  for (let i = 0; i < indices.length && first < 0; i++) if (invalidAt(i)) first = i;
  if (first < 0) {
    for (let i = 0; i < indices.length && first < 0; i++) {
      if (catalog.minimum_actual_layer_counts[Number(indices[i])]! > signature.min_layer_count + (i % capCount)) first = i;
    }
  }
  if (first >= 0) {
    const row = Math.floor(first / capCount);
    throw new DynamicMaterialCandidateError("exact search contains an invalid layer-cap candidate or color error", {
      layer_count: signature.min_layer_count + (first % capCount), phase: "exact_search",
      target_srgb: [...targets.subarray(3 * row, 3 * row + 3)],
    });
  }
  const fixed = search.fixed_max_delta_e00;
  if (fixed.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new DynamicMaterialCandidateError("fixed maximum-layer baseline is unavailable", {
      layer_count: signature.max_layer_count, phase: "fixed_max_baseline",
    });
  }
  let inconsistent = false;
  for (let r = 0; r < rows && !inconsistent; r++) {
    for (let k = 1; k < capCount; k++) if (values[r * capCount + k]! - values[r * capCount + k - 1]! > 0) inconsistent = true;
    if (values[r * capCount + capCount - 1]! > fixed[r]!) inconsistent = true;
  }
  if (inconsistent) {
    throw new DynamicMaterialCandidateError(
      "exact search frontier or fixed maximum-layer baseline is inconsistent",
      { layer_count: signature.max_layer_count, phase: "exact_search" },
    );
  }
}

const isDict = (value: unknown): value is Record<string, JsonValue> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat);

/** `_load_artifact()`: the saved frontiers of this signature, or null when missing, stale or unreadable. */
async function loadArtifact(
  path: string, signature: DynamicMaterialSolveSignature, catalog: DynamicCandidateCatalog,
): Promise<ExactMatchArtifact | null> {
  const stored = await readLargeFile(path);
  if (stored === null) return null;
  try {
    const zip = await openZipFile(stored.file);
    const members = new Map<string, string>();
    for (const name of zip.names) members.set(name.endsWith(".npy") ? name.slice(0, -4) : name, name);
    const fields = [...ARRAY_FIELDS, "metadata_json"];
    if (members.size !== fields.length || !fields.every((field) => members.has(field))) return null;
    let raw: NpyArray;
    let arrays: NpyArray[];
    try {
      raw = await readNpyMember(zip, members.get("metadata_json")!);
      arrays = [];
      for (const field of ARRAY_FIELDS) arrays.push(await readNpyMember(zip, members.get(field)!));
    } catch (error) {
      // Member flags and methods can be corrupt despite a readable central directory.
      if (error instanceof NotImplementedError || error instanceof RuntimeError) return null;
      throw error;
    }
    const [targets, indices, values, fixed] = arrays as [NpyArray, NpyArray, NpyArray, NpyArray];
    if (raw.dtype !== "uint8" || raw.shape.length !== 1) return null;
    const metadata = pyJsonLoads(decodeUtf8(raw.data as Uint8Array));
    if (!isDict(metadata)) return null;
    for (const name of ["schema_version", "signature", "engine"]) if (!Object.hasOwn(metadata, name)) return null;
    if (
      !pyEqual(metadata.schema_version, SCHEMA_VERSION)
      || jsonText(metadata.signature) !== signatureJson(signature)
      || !pyEqual(metadata.engine, engineOf(signature.search_engine_policy))
    ) return null;
    if (
      targets.dtype !== "uint8" || targets.shape.length !== 2 || targets.shape[1] !== 3
      || targets.shape[0]! > MAX_TARGET_ROWS
      || indices.dtype !== "int64" || values.dtype !== "float64" || fixed.dtype !== "float64"
    ) return null;
    const targetData = targets.data as Uint8Array;
    const keys = packTargets(targetData);
    if (keys.some((key, i) => i > 0 && key - keys[i - 1]! <= 0)) return null;
    if (!Object.hasOwn(metadata, "payload_fingerprint")) return null;
    const fingerprint = arraysFingerprint(arrays.map((a) => ({
      dtype: NUMPY_DTYPES[a.dtype]!, shape: a.shape, data: a.data as ArrayBufferView,
    })));
    if (!pyEqual(metadata.payload_fingerprint, fingerprint)) return null;
    // ExactDynamicSearchResult(...): (T, caps) frontiers and (T,) baselines.
    if (indices.shape.length !== 2) return null;
    if (values.shape.length !== 2 || values.shape[0] !== indices.shape[0] || values.shape[1] !== indices.shape[1]) return null;
    if (fixed.shape.length !== 1 || fixed.shape[0] !== indices.shape[0]) return null;
    const search = new ExactDynamicSearchResult({
      cumulative_best_candidate_indices: indices.data as BigInt64Array,
      cumulative_best_delta_e00: values.data as Float64Array, fixed_max_delta_e00: fixed.data as Float64Array,
      target_count: indices.shape[0]!, cap_count: indices.shape[1]!, engine: String(metadata.engine),
    });
    validateSearch(search, targetData, catalog, signature);
    return { signature, targets: targetData, search };
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError
      || error instanceof EOFError || error instanceof BadZipFile || error instanceof ZlibError
      || error instanceof DynamicMaterialCandidateError) return null;
    throw error;
  }
}

async function saveArtifact(path: string, artifact: ExactMatchArtifact): Promise<void> {
  const { search, targets } = artifact;
  const t = search.target_count;
  const caps = search.cap_count;
  const arrays: NpyArray[] = [
    { dtype: "uint8", shape: [t, 3], data: targets },
    { dtype: "int64", shape: [t, caps], data: search.cumulative_best_candidate_indices },
    { dtype: "float64", shape: [t, caps], data: search.cumulative_best_delta_e00 },
    { dtype: "float64", shape: [t], data: search.fixed_max_delta_e00 },
  ];
  const payload: Record<string, NpyArray> = {};
  ARRAY_FIELDS.forEach((field, i) => { payload[field] = arrays[i]!; });
  payload.metadata_json = metadataBytes({
    schema_version: SCHEMA_VERSION,
    signature: signatureDict(artifact.signature),
    engine: search.engine,
    payload_fingerprint: arraysFingerprint(arrays.map((a) => ({
      dtype: NUMPY_DTYPES[a.dtype]!, shape: a.shape, data: a.data as ArrayBufferView,
    }))),
  });
  await writeCatalogPayloadUnlocked(path, payload);
}

function takeSearch(search: ExactDynamicSearchResult, positions: ArrayLike<number>): ExactDynamicSearchResult {
  const caps = search.cap_count;
  const count = positions.length;
  const indices = new BigInt64Array(count * caps);
  const values = new Float64Array(count * caps);
  const fixed = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const p = positions[i]!;
    indices.set(search.cumulative_best_candidate_indices.subarray(p * caps, (p + 1) * caps), i * caps);
    values.set(search.cumulative_best_delta_e00.subarray(p * caps, (p + 1) * caps), i * caps);
    fixed[i] = search.fixed_max_delta_e00[p]!;
  }
  return new ExactDynamicSearchResult({
    cumulative_best_candidate_indices: indices, cumulative_best_delta_e00: values, fixed_max_delta_e00: fixed,
    target_count: count, cap_count: caps, engine: search.engine,
  });
}

function takeRows(targets: Uint8Array, positions: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(positions.length * 3);
  for (let i = 0; i < positions.length; i++) out.set(targets.subarray(3 * positions[i]!, 3 * positions[i]! + 3), 3 * i);
  return out;
}

/** `_retain_requested_rows()`: at most 65536 rows, the requested ones first, in sorted order. */
function retainRequestedRows(artifact: ExactMatchArtifact, requestedKeys: Int32Array): ExactMatchArtifact {
  const rows = artifact.targets.length / 3;
  if (rows <= MAX_TARGET_ROWS) return artifact;
  const requested = new Set(requestedKeys);
  const keys = packTargets(artifact.targets);
  const positions: number[] = [];
  for (let i = 0; i < rows; i++) if (requested.has(keys[i]!)) positions.push(i);
  for (let i = 0; i < rows; i++) if (!requested.has(keys[i]!)) positions.push(i);
  const retained = positions.slice(0, MAX_TARGET_ROWS).sort((a, b) => a - b);
  return {
    signature: artifact.signature, targets: takeRows(artifact.targets, retained),
    search: takeSearch(artifact.search, retained),
  };
}

/** `_enforce_namespace_budget()`: evict the oldest match payloads until they fit (and abandoned temporary files). */
export async function enforceNamespaceBudget(directory: string, maxBytes = MAX_CACHE_BYTES): Promise<void> {
  const prefix = `${directory}/`;
  const direct = async () => (await listLargeFiles(prefix))
    .map((record) => ({ record, name: record.key.slice(prefix.length) }))
    .filter(({ name }) => name !== "" && !name.includes("/"));
  for (const { record, name } of await direct()) {
    if (/^matches-.*\.npz\.tmp-/.test(name)) await deleteLargeFile(record.key);
  }
  const records = (await direct()).filter(({ name }) => /^matches-.*\.npz$/.test(name)).map(({ record }) => record);
  let total = records.reduce((sum, record) => sum + record.size, 0);
  records.sort((a, b) => a.updated_at - b.updated_at || a.size - b.size || compareCodePoints(a.key, b.key));
  for (const record of records) {
    if (total <= maxBytes) break;
    await deleteLargeFile(record.key);
    total -= record.size;
  }
}

export interface DynamicMatchRequest {
  /** (T, 3) target sRGB rows. */
  targets: Uint8Array;
  catalog: DynamicCandidateCatalog;
  materials: readonly MaterialParams[];
  backingMaterialIndex: number;
  layerHeightMm: number;
  substrate: string;
  config: DynamicMaterialSolveConfig;
  candidateBudget: number;
  /** Exact search of (M, 3) missing targets. */
  searcher: (missing: Uint8Array) => Promise<ExactDynamicSearchResult>;
  searchEnginePolicy: string;
  cacheRoot?: string | null;
}

/**
 * `load_or_search_dynamic_matches()`: reuse complete exact frontiers and search only new unique RGB rows. A signature
 * keeps at most 65536 rows and all match files together at most 128 MiB; these limits never limit a request.
 */
export async function loadOrSearchDynamicMatches({
  targets, catalog, materials, backingMaterialIndex, layerHeightMm, substrate, config, candidateBudget, searcher,
  searchEnginePolicy, cacheRoot = null,
}: DynamicMatchRequest): Promise<ExactDynamicSearchResult> {
  if (targets.length === 0) return searcher(targets);
  const signature = await solveSignature(
    materials, catalog, backingMaterialIndex, layerHeightMm, substrate, config, candidateBudget, searchEnginePolicy);
  const signatureId = new Sha256().update(new TextEncoder().encode(signatureJson(signature))).hexdigest();
  const directory = `${defaultCacheDirectory(cacheRoot)}/dynamic-matches`;
  const path = `${directory}/matches-${signatureId}.npz`;
  // np.unique(targets, axis=0, return_inverse=True): rows sorted by packed RGB.
  const allKeys = packTargets(targets);
  const requestedKeys = Int32Array.from(new Set(allKeys)).sort();
  const uniqueTargets = new Uint8Array(requestedKeys.length * 3);
  requestedKeys.forEach((key, i) => uniqueTargets.set([key >> 16, (key >> 8) & 0xff, key & 0xff], 3 * i));
  const inverse = Int32Array.from(allKeys, (key) => binarySearch(requestedKeys, key));
  // Fixed lock slots: the search holds only its slot; reads, writes and eviction hold the short namespace lock.
  const slot = Number.parseInt(signatureId.slice(0, 8), 16) % LOCK_SLOT_COUNT;
  const slotPath = `${directory}/slot-${slot}`;
  const ioPath = `${directory}/namespace`;
  const maximum = config.max_layer_count;
  return withDynamicCatalogKeyLock(slotPath, maximum, async () => {
    let cached: ExactMatchArtifact | null = null;
    await withDynamicCatalogKeyLock(ioPath, maximum, async () => {
      try {
        cached = await loadArtifact(path, signature, catalog);
      } catch (error) {
        if (!(error instanceof OSError)) throw error;
        warnCacheIo("read", path, error);
      }
    });
    let artifact = cached as ExactMatchArtifact | null;
    const previousTargets = artifact?.targets ?? new Uint8Array(0);
    const previousKeys = new Set(packTargets(previousTargets));
    const missingPositions: number[] = [];
    requestedKeys.forEach((key, i) => { if (!previousKeys.has(key)) missingPositions.push(i); });
    if (missingPositions.length > 0 || artifact === null) {
      const newTargets = takeRows(uniqueTargets, missingPositions);
      const fresh = await searcher(newTargets);
      validateSearch(fresh, newTargets, catalog, signature);
      if (fresh.engine !== engineOf(searchEnginePolicy)) {
        // A transient fallback must not become persistent NumPy rows under a compiled signature, and one returned
        // batch never mixes engines.
        if (missingPositions.length === requestedKeys.length) return takeSearch(fresh, inverse);
        const complete = await searcher(targets);
        validateSearch(complete, targets, catalog, signature);
        return complete;
      }
      const previousCount = previousTargets.length / 3;
      const mergedTargets = new Uint8Array(previousTargets.length + newTargets.length);
      mergedTargets.set(previousTargets);
      mergedTargets.set(newTargets, previousTargets.length);
      const merged = artifact === null ? fresh : concatSearch(artifact.search, fresh, previousCount);
      const mergedKeys = packTargets(mergedTargets);
      const order = Array.from(mergedKeys, (_k, i) => i).sort((a, b) => mergedKeys[a]! - mergedKeys[b]!);
      artifact = { signature, targets: takeRows(mergedTargets, order), search: takeSearch(merged, order) };
      const retained = retainRequestedRows(artifact, requestedKeys);
      await withDynamicCatalogKeyLock(ioPath, maximum, async () => {
        for (const step of ["trim", "write", "trim"] as const) {
          try {
            if (step === "trim") await enforceNamespaceBudget(directory);
            else await saveArtifact(path, retained);
          } catch (error) {
            if (!(error instanceof OSError)) throw error;
            warnCacheIo(step, step === "trim" ? directory : path, error);
          }
        }
      });
    }
    const cachedKeys = packTargets(artifact!.targets);
    const positions = Int32Array.from(inverse, (u) => binarySearch(cachedKeys, requestedKeys[u]!));
    return takeSearch(artifact!.search, positions);
  });
}

function concatSearch(first: ExactDynamicSearchResult, second: ExactDynamicSearchResult, firstCount: number): ExactDynamicSearchResult {
  const caps = first.cap_count;
  const count = firstCount + second.target_count;
  const indices = new BigInt64Array(count * caps);
  indices.set(first.cumulative_best_candidate_indices);
  indices.set(second.cumulative_best_candidate_indices, firstCount * caps);
  const values = new Float64Array(count * caps);
  values.set(first.cumulative_best_delta_e00);
  values.set(second.cumulative_best_delta_e00, firstCount * caps);
  const fixed = new Float64Array(count);
  fixed.set(first.fixed_max_delta_e00);
  fixed.set(second.fixed_max_delta_e00, firstCount);
  return new ExactDynamicSearchResult({
    cumulative_best_candidate_indices: indices, cumulative_best_delta_e00: values, fixed_max_delta_e00: fixed,
    target_count: count, cap_count: caps, engine: second.engine,
  });
}

/** np.searchsorted (left) of a key that is present in sorted `keys`. */
function binarySearch(keys: Int32Array, key: number): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (keys[mid]! < key) low = mid + 1;
    else high = mid;
  }
  return low;
}
