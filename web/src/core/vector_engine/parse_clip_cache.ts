// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (_serialize_vector_parse_clip_cache,
// _vector_parse_clip_cache_provenance, _read_vector_parse_clip_cache_artifact,
// _load_vector_parse_clip_cache_artifact, _load_vector_parse_clip_cache_artifact_by_provenance) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The session's parse/clip cache file. Known difference (main's decision): it is UTF-8 JSON that only the Web reads
// back, not upstream's pickle, so the files are not interchangeable. The key is legacysvg's parseClipCacheKey,
// which has no file path (10 items, upstream 11); the runtime check of its last five items applies from 10 items.
// Storing the file, its session ownership and reading its bytes belong to the caller (converter API).

import { type BaseGeometry, type Geometry, LineString, LinearRing, fromWkb, toWkbHex } from "../../wasm/geos.ts";
import { type NativeSvgModule, nativeBuildIdentity, nativeRuntimeIdentity } from "../native_svg_adapter.ts";
import { SVG_COORDINATE_CONTRACT_VERSION, SvgCoordinateDomain } from "../svg_coordinate_domain.ts";
import { type ParseClipCacheEntry, copyParseClipCacheEntry } from "./legacy_cache.ts";

/** `_VECTOR_PARSE_CLIP_ARTIFACT_SCHEMA`, marked as the Web's own format. */
export const PARSE_CLIP_ARTIFACT_SCHEMA = "lumina_vector_parse_clip_cache_v6-web";

const REQUIRED = ["shape_data", "clipped_shapes", "silhouette", "scale_factor", "bbox"];
const TYPED_ARRAYS: Record<string, new (values: ArrayLike<number> & Iterable<number>) => ArrayLike<number>> = {
  Float64Array, Float32Array, Int32Array, Uint32Array, Int16Array, Uint16Array, Int8Array, Uint8Array,
};

// Each value becomes JSON. Objects are tagged so that nothing else can be mistaken for them:
// {"o": [[key, value], ...]} plain object, {"m": [[key, value], ...]} Map (keys keep their type),
// {"f": "nan" | "inf" | "-inf" | "-0"}, {"i": "<decimal>"} bigint, {"t": "<TypedArray>", "v": [...]},
// {"g": "<WKB hex>"} geometry, {"r": "<WKB hex>"} LinearRing, {"d": {...}} SvgCoordinateDomain. Arrays stay arrays.
function encode(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { f: "nan" };
    if (value === Infinity) return { f: "inf" };
    if (value === -Infinity) return { f: "-inf" };
    if (Object.is(value, -0)) return { f: "-0" };
    return value;
  }
  if (typeof value === "bigint") return { i: value.toString() };
  if (Array.isArray(value)) return value.map(encode);
  if (value instanceof SvgCoordinateDomain) {
    return { d: encode({
      sourceGridSize: value.sourceGridSize, sourceMmPerUnit: value.sourceMmPerUnit, sourceBbox: [...value.sourceBbox],
      version: value.version, frameOriginMm: [...value.frameOriginMm],
      frameExtentMm: value.frameExtentMm === null ? null : [...value.frameExtentMm],
      sourceViewportBounds: value.sourceViewportBounds === null ? null : [...value.sourceViewportBounds],
    }) };
  }
  if (isGeometry(value)) {
    // WKB has no LinearRing: it reads back as a LineString. Keep the type of a top-level ring; refuse one in a
    // collection, which could not be read back.
    if (value.geomType === "LinearRing") return { r: toWkbHex(value as Geometry) };
    if (containsLinearRing(value)) throw new TypeError("cannot store a LinearRing inside a collection");
    return { g: toWkbHex(value as Geometry) };
  }
  if (value instanceof Map) return { m: [...value].map(([k, v]) => [encode(k), encode(v)]) };
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const name = value.constructor.name;
    if (!(name in TYPED_ARRAYS)) throw new TypeError(`cannot store a ${name} in the parse/clip cache file`);
    return { t: name, v: Array.from(value as unknown as ArrayLike<number>, encode) };
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return { o: Object.entries(value as object).map(([k, v]) => [k, encode(v)]) };
  }
  throw new TypeError(`cannot store a ${typeof value === "object" ? value?.constructor?.name : typeof value} in the parse/clip cache file`);
}

function isGeometry(value: unknown): value is BaseGeometry {
  return typeof value === "object" && value !== null && "geomType" in value && "isEmpty" in value;
}

function containsLinearRing(geometry: BaseGeometry): boolean {
  const parts = (geometry as unknown as { geoms?: readonly BaseGeometry[] }).geoms;
  return parts !== undefined && parts.some((part) => part.geomType === "LinearRing" || containsLinearRing(part));
}

/** The inverse of encode(). Raises on anything it did not write; the caller turns that into None. */
function decode(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object") throw new TypeError("bad value");
  const tagged = value as Record<string, unknown>;
  const [tag, ...rest] = Object.keys(tagged);
  if (tag === "f" && rest.length === 0) {
    const map: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity, "-0": -0 };
    if (!(String(tagged.f) in map)) throw new TypeError("bad float");
    return map[String(tagged.f)];
  }
  if (tag === "i" && rest.length === 0) return BigInt(String(tagged.i));
  if (tag === "g" && rest.length === 0) return fromWkb(String(tagged.g));
  if (tag === "r" && rest.length === 0) {
    const line = fromWkb(String(tagged.r));
    if (!(line instanceof LineString)) throw new TypeError("bad ring");
    return new LinearRing(line);
  }
  if (tag === "o" && rest.length === 0) return Object.fromEntries(pairs(tagged.o).map(([k, v]) => [String(k), decode(v)]));
  if (tag === "m" && rest.length === 0) return new Map(pairs(tagged.m).map(([k, v]) => [decode(k), decode(v)]));
  if (tag === "t" && rest.length === 1 && rest[0] === "v") {
    const type = TYPED_ARRAYS[String(tagged.t)];
    if (!type || !Array.isArray(tagged.v)) throw new TypeError("bad typed array");
    return new type(tagged.v.map(decode) as number[]);
  }
  if (tag === "d" && rest.length === 0) {
    return new SvgCoordinateDomain(decode(tagged.d) as ConstructorParameters<typeof SvgCoordinateDomain>[0]);
  }
  throw new TypeError("bad tag");
}

function pairs(value: unknown): [unknown, unknown][] {
  if (!Array.isArray(value) || !value.every((item) => Array.isArray(item) && item.length === 2)) throw new TypeError("bad pairs");
  return value as [unknown, unknown][];
}

/** `_vector_parse_clip_cache_provenance`: the exact serialized identity of a key (compact JSON). */
export function parseClipCacheProvenance(cacheKey: string): string {
  return JSON.stringify(JSON.parse(cacheKey));
}

/** `_serialize_vector_parse_clip_cache`: the file for a key and its entry. */
export function serializeParseClipCache(cacheKey: string, entry: ParseClipCacheEntry): Uint8Array {
  const payload = {
    schema: PARSE_CLIP_ARTIFACT_SCHEMA,
    cache_key: JSON.parse(cacheKey),
    provenance: parseClipCacheProvenance(cacheKey),
    entry: encode({ ...copyParseClipCacheEntry(entry) }),
  };
  return new TextEncoder().encode(JSON.stringify(payload));
}

export interface ParseClipCacheArtifact {
  cache_key: unknown[];
  provenance: string;
  entry: ParseClipCacheEntry;
}

/** `_read_vector_parse_clip_cache_artifact`: the checked contents of a file, or null. Never raises. */
export function readParseClipCacheArtifact(
  bytes: Uint8Array | null | undefined, native: NativeSvgModule | null,
): ParseClipCacheArtifact | null {
  if (!bytes) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { schema, cache_key: cacheKey, provenance } = payload as Record<string, unknown>;
  if (schema !== PARSE_CLIP_ARTIFACT_SCHEMA) return null;
  if (!Array.isArray(cacheKey) || cacheKey.length === 0) return null;
  if (provenance !== JSON.stringify(cacheKey)) return null;
  // Upstream: len(cache_key) >= 11 with the backend name third from the end. The Web key has no path: 10 items.
  if (cacheKey.length >= 10 && (cacheKey.at(-3) === "native" || cacheKey.at(-3) === "legacy")) {
    const runtime = [nativeBuildIdentity(native), SVG_COORDINATE_CONTRACT_VERSION, ...nativeRuntimeIdentity(native)];
    if (JSON.stringify(cacheKey.slice(-5)) !== JSON.stringify(runtime)) return null;
  }
  let entry: unknown;
  try {
    entry = decode((payload as Record<string, unknown>).entry);
  } catch {
    return null;
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) || entry instanceof Map) return null;
  if (!REQUIRED.every((key) => key in entry)) return null;
  return { cache_key: cacheKey, provenance, entry: entry as ParseClipCacheEntry };
}

/** `_load_vector_parse_clip_cache_artifact`: the entry, only when the key of the file is exactly this one. */
export function loadParseClipCacheArtifact(
  bytes: Uint8Array | null | undefined, expectedKey: string, native: NativeSvgModule | null,
): ParseClipCacheEntry | null {
  const payload = readParseClipCacheArtifact(bytes, native);
  if (payload === null) return null;
  if (JSON.stringify(payload.cache_key) !== JSON.stringify(JSON.parse(expectedKey))) return null;
  return copyParseClipCacheEntry(payload.entry);
}

/**
 * `_load_vector_parse_clip_cache_artifact_by_provenance`: the entry, when the file matches a provenance that the
 * session holds. Without shape data (display only), shape_data is empty.
 */
export function loadParseClipCacheArtifactByProvenance(
  bytes: Uint8Array | null | undefined, expectedProvenance: string, native: NativeSvgModule | null,
  { includeShapeData = true }: { includeShapeData?: boolean } = {},
): ParseClipCacheEntry | null {
  if (typeof expectedProvenance !== "string" || !expectedProvenance) return null;
  const payload = readParseClipCacheArtifact(bytes, native);
  if (payload === null || payload.provenance !== expectedProvenance) return null;
  const entry = includeShapeData ? payload.entry : { ...payload.entry, shape_data: [] };
  return copyParseClipCacheEntry(entry);
}
