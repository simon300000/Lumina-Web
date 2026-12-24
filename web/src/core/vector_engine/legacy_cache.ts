// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The rules of the parse and clip cache of `analyze_svg`, which keeps native and legacy results (lines
 * 2529-2719 and 5328-5576). Files with pickled entries are not ported, nor are the caches of hole compensation and
 * structure bodies in the entries, which only save time.
 */

import type { Geometry, MaybeGeometry } from "../../wasm/geos.ts";
import { PyTypeError, ValueError } from "../../engine/errors.ts";
import { pyInt, pyRound } from "../../lib/py_builtins.ts";
import { SVG_COORDINATE_CONTRACT_VERSION, type SvgCoordinateDomain } from "../svg_coordinate_domain.ts";
import { bytesToText } from "./legacy_filter.ts";

/** `_VECTOR_PARSE_CLIP_CACHE_MAX`. */
export const PARSE_CLIP_CACHE_MAX = 8;

export interface ParseClipCacheOptions {
  targetWidthMm: number;
  samplingPrecision: number;
  expandStrokeToFill: boolean;
  gradientColorBands?: unknown;
  /** `nativeBuildIdentity(native)` and `nativeRuntimeIdentity(native)`. */
  nativeBuildIdentity: string;
  nativeRuntimeIdentity: readonly (string | number)[];
}

/**
 * `_vector_parse_clip_cache_key`, without the path of the file: the same bytes give the same result. Settings of
 * colors, layers and hole compensation are not part of the key.
 */
export function parseClipCacheKey(svg: Uint8Array, options: ParseClipCacheOptions): string {
  const bands = options.gradientColorBands ?? null;
  let gradientKey: string | null = null;
  if (bands !== null) {
    try {
      gradientKey = pyInt(bands).toString();
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      gradientKey = `'${String(bands)}'`;
    }
  }
  return JSON.stringify([
    pyRound(options.targetWidthMm, 4),
    pyRound(options.samplingPrecision, 4),
    options.expandStrokeToFill,
    gradientKey,
    bytesToText(svg),
    options.nativeBuildIdentity,
    SVG_COORDINATE_CONTRACT_VERSION,
    ...options.nativeRuntimeIdentity,
  ]);
}

export interface ParseClipCacheEntry {
  shape_data: Record<string, unknown>[];
  clipped_shapes: Record<string, unknown>[];
  silhouette: Geometry | null;
  image_vectorizer_bounds: Geometry | null;
  scale_factor: number;
  bbox: readonly number[];
  parse_warnings: string[];
  geometry_stage_timings: Record<string, unknown>;
  svg_coordinate_domain: SvgCoordinateDomain | null;
}

/**
 * `_copy_vector_parse_clip_cache_entry`: copies the lists and the records, but not the geometries, which never
 * change. Upstream copies an entry when it stores it and again when it uses it.
 */
export function copyParseClipCacheEntry(entry: ParseClipCacheEntry): ParseClipCacheEntry {
  const domain = entry.svg_coordinate_domain;
  const copy = {
    ...entry,
    shape_data: entry.shape_data.map((item) => ({ ...item })),
    clipped_shapes: entry.clipped_shapes.map((item) => ({ ...item })),
    parse_warnings: [...entry.parse_warnings],
    geometry_stage_timings: { ...entry.geometry_stage_timings },
  };
  if (domain === null) return copy;
  return {
    ...copy,
    shape_data: domain.restoreRecords(copy.shape_data, "poly"),
    clipped_shapes: domain.restoreRecords(copy.clipped_shapes),
    silhouette: domain.restorePrecision(copy.silhouette as MaybeGeometry),
  };
}

/** Finds an entry and makes it the newest one. */
export function getParseClipCacheEntry<T>(cache: Map<string, T>, key: string): T | null {
  const entry = cache.get(key);
  if (entry === undefined) return null;
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

/** Stores an entry and removes the oldest ones. A key that exists keeps its age. */
export function storeParseClipCacheEntry<T>(cache: Map<string, T>, key: string, entry: T): void {
  cache.set(key, entry);
  for (const oldest of cache.keys()) {
    if (cache.size <= PARSE_CLIP_CACHE_MAX) break;
    cache.delete(oldest);
  }
}
