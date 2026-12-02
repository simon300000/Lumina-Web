// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Comparison rules for svg-core results. Fixed on 2026-12-02, before the first WebAssembly result
 * was compared. Do not loosen them to make a test pass.
 *
 * E (exact, in order):
 *   - status, reason code, schema, image-vectorizer flag, paint count, Python error type + message;
 *   - paint order: rgba bytes, draw/source indices, source kinds, contributor offsets and ids;
 *   - every unprintable fragment (reason, color bytes, indices);
 *   - per paint: number of polygons, and holes per polygon;
 *   - print-grid output of project/canonicalize: every coordinate, and which region owns it;
 *   - number of holes and coverage polygons found by compensation, and their rings.
 *
 * N (floating point; `mm` values are physical millimetres):
 *   - colors and contributor weights: 1e-12 absolute (the tolerance of native_svg_adapter.py);
 *   - bbox, viewport, scale and grid size: 1e-12 relative to the largest bbox/viewport extent or value;
 *   - reported error bounds: 1e-6 relative + 1e-9 mm;
 *   - SVG coordinates: rings have the same points, each within 1e-6 mm (1/20 of the
 *     default 0.02 mm tolerance is 1e-3 mm; float32 output of a 100 mm model resolves 7.6e-6 mm);
 *   - compensation coordinates: 1e-9 mm (input grid is 1e-5 mm).
 *
 * Order that carries no meaning, and that depends on the standard library of each native platform
 * (iteration order of std::unordered_map): the first point of a ring, the order of holes in a
 * polygon, and the order of polygons in one paint or region. These are normalized before the
 * comparison. Differences in this order are still counted and reported, because the order of
 * polygons decides the order of some later lists. Ring direction and all collinear points are kept.
 *
 * The reference platform is macOS arm64. Every case must pass against it, without exceptions. (The
 * first version allowed documented exceptions. They are no longer needed, so that rule was
 * removed; the limits are unchanged.) The x86-64 wheels are supplementary: WebAssembly must differ
 * from each of them in exactly the cases where the arm64 wheel also differs from it.
 */
export const TOLERANCE = {
  color: 1e-12,
  scaleRelative: 1e-12,
  errorRelative: 1e-6,
  errorMm: 1e-9,
  coordinateMm: 1e-6,
  compensationMm: 1e-9,
} as const;

import type { NativeGeometryCollection, NativePolygon, NativeResult } from "../../src/wasm/svg_core.ts";

// ------------------------------------------------- format of svg_core_reference.py

type Num = number | string; // "inf", "-inf" and "nan" are strings

export interface ReferenceCollection {
  coordinates: number[];
  ring_offsets: number[];
  polygon_offsets: number[];
  geometry_offsets: number[];
  hole_parent: number[];
  rgba: number[];
  rgba_f64: number[];
  draw_indices: number[];
  source_indices: number[];
  source_kinds: number[];
  contributor_offsets: number[];
  contributor_draw_indices: number[];
  contributor_source_indices: number[];
  contributor_source_kinds: number[];
  contributor_weights: number[];
  counts: number[];
}

export interface ReferenceAnalysis {
  status: string;
  reason_code: string;
  schema_version: number;
  image_vectorizer_origin: boolean;
  input_paint_count: number;
  scale_factor: Num;
  grid_to_source_unit: Num;
  max_flattening_error_mm: Num;
  max_quantization_error_mm: Num;
  bbox: Num[];
  viewport_bounds: Num[];
  raw: ReferenceCollection;
  visible: ReferenceCollection;
  silhouette: ReferenceCollection;
  fragments: {
    count: number;
    reason_codes: string[];
    reason_ids: number[];
    rgba: number[];
    rgba_f64: number[];
    draw_indices: number[];
    source_indices: number[];
    source_kinds: number[];
    subpath_indices: number[];
  };
}

/** Regions -> polygons -> rings (shell first) -> interleaved coordinates. */
export type ReferenceRegions = number[][][][];

export type Outcome<T> = { result: T } | { error: string; message: string } | { crash: number };

/** Converts a WebAssembly result to the reference format. */
export function toReference(r: NativeResult): ReferenceAnalysis {
  const numbers = (a: ArrayLike<number> | ArrayLike<bigint>): number[] => Array.from(a as ArrayLike<number>, Number);
  const text = (v: number): Num => (Number.isFinite(v) ? v : Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf");
  const collection = (c: NativeGeometryCollection): ReferenceCollection => ({
    coordinates: numbers(c.coordinates),
    ring_offsets: numbers(c.ringOffsets),
    polygon_offsets: numbers(c.polygonOffsets),
    geometry_offsets: numbers(c.geometryOffsets),
    hole_parent: numbers(c.holeParent),
    rgba: numbers(c.rgba),
    rgba_f64: numbers(c.rgbaF64),
    draw_indices: numbers(c.drawIndices),
    source_indices: numbers(c.sourceIndices),
    source_kinds: numbers(c.sourceKinds),
    contributor_offsets: numbers(c.contributorOffsets),
    contributor_draw_indices: numbers(c.contributorDrawIndices),
    contributor_source_indices: numbers(c.contributorSourceIndices),
    contributor_source_kinds: numbers(c.contributorSourceKinds),
    contributor_weights: numbers(c.contributorWeights),
    counts: [c.geometryCount, c.componentCount, c.holeCount],
  });
  const f = r.unprintableFragments;
  return {
    status: r.status,
    reason_code: r.reasonCode,
    schema_version: r.schemaVersion,
    image_vectorizer_origin: r.imageVectorizerOrigin,
    input_paint_count: r.inputPaintCount,
    scale_factor: text(r.scaleFactor),
    grid_to_source_unit: text(r.gridToSourceUnit),
    max_flattening_error_mm: text(r.maxFlatteningErrorMm),
    max_quantization_error_mm: text(r.maxQuantizationErrorMm),
    bbox: r.bbox.map(text),
    viewport_bounds: r.viewportBounds.map(text),
    raw: collection(r.raw),
    visible: collection(r.visible),
    silhouette: collection(r.silhouette),
    fragments: {
      count: f.count,
      reason_codes: f.reasonCodes,
      reason_ids: numbers(f.reasonIds),
      rgba: numbers(f.rgba),
      rgba_f64: numbers(f.rgbaF64),
      draw_indices: numbers(f.drawIndices),
      source_indices: numbers(f.sourceIndices),
      source_kinds: numbers(f.sourceKinds),
      subpath_indices: numbers(f.subpathIndices),
    },
  };
}

export function polygonsToReference(polygons: readonly NativePolygon[]): number[][][] {
  return polygons.map(([shell, holes]) => [shell, ...holes].map((ring) => Array.from(ring)));
}

// ---------------------------------------------------------------- comparison

export interface Comparison {
  /** Violations of the rules above. Empty means the case passes. */
  problems: string[];
  /** Differences in order that carries no meaning. */
  order: { ringStart: number; holes: number; polygons: number };
  /** Largest coordinate difference between matching points, in mm (or grid units). */
  deviation: number;
  /** Every value and its order is the same. */
  identical: boolean;
}

/** JSON text that does not depend on the order of object keys. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v);
}

function newComparison(expected: unknown, actual: unknown): Comparison {
  return {
    problems: [],
    order: { ringStart: 0, holes: 0, polygons: 0 },
    deviation: 0,
    identical: canonicalJson(expected) === canonicalJson(actual),
  };
}

/** Rotation of `b` that matches `a` best within the tolerance: [shift, largest difference]. */
function matchRing(a: ArrayLike<number>, b: ArrayLike<number>, closed: boolean, tolerance: number): [number, number] | null {
  if (a.length !== b.length) return null;
  const n = a.length / 2 - (closed ? 1 : 0);
  if (n <= 0) return [0, 0];
  for (let shift = 0; shift < n; shift += 1) {
    let worst = 0;
    for (let i = 0; i < n && worst <= tolerance; i += 1) {
      const j = i + shift < n ? i + shift : i + shift - n;
      worst = Math.max(worst, Math.abs(a[2 * i]! - b[2 * j]!), Math.abs(a[2 * i + 1]! - b[2 * j + 1]!));
    }
    if (worst <= tolerance) return [shift, worst];
  }
  return null;
}

interface PolygonMatch {
  ringStart: number;
  holes: number;
  deviation: number;
}

/** Pairs every item of `a` with an unused item of `b`. Returns null if one has no partner. */
function pair<T, M>(a: readonly T[], b: readonly T[], match: (x: T, y: T) => M | null): { moved: number; matches: M[] } | null {
  if (a.length !== b.length) return null;
  const used = new Uint8Array(b.length);
  const matches: M[] = [];
  let moved = 0;
  let firstFree = 0;
  for (let i = 0; i < a.length; i += 1) {
    while (used[firstFree]) firstFree += 1;
    let found: M | null = null;
    let index = -1;
    if (!used[i]) {
      found = match(a[i]!, b[i]!);
      index = i;
    }
    for (let j = firstFree; found === null && j < b.length; j += 1) {
      if (used[j] || j === i) continue;
      found = match(a[i]!, b[j]!);
      index = j;
    }
    if (found === null) return null;
    used[index] = 1;
    if (index !== i) moved += 1;
    matches.push(found);
  }
  return { moved, matches };
}

function matchPolygon(a: ArrayLike<number>[], b: ArrayLike<number>[], closed: boolean, tolerance: number): PolygonMatch | null {
  if (a.length !== b.length) return null;
  const shell = matchRing(a[0]!, b[0]!, closed, tolerance);
  if (!shell) return null;
  const holes = pair(a.slice(1), b.slice(1), (x, y) => matchRing(x, y, closed, tolerance));
  if (!holes) return null;
  const rings = [shell, ...holes.matches];
  return {
    ringStart: rings.filter(([shift]) => shift !== 0).length,
    holes: holes.moved,
    deviation: Math.max(...rings.map(([, d]) => d)),
  };
}

/** Compares the polygons of one paint or region. */
function comparePolygons(
  out: Comparison, label: string, a: ArrayLike<number>[][], b: ArrayLike<number>[][], closed: boolean, tolerance: number,
): void {
  const shape = (p: ArrayLike<number>[][]) => p.map((rings) => rings.length).sort((x, y) => x - y).join();
  if (shape(a) !== shape(b)) {
    out.problems.push(`${label}: rings per polygon [${shape(a).slice(0, 60)}] != [${shape(b).slice(0, 60)}]`);
    return;
  }
  const result = pair(a, b, (x, y) => matchPolygon(x, y, closed, tolerance));
  if (!result) {
    const points = (p: ArrayLike<number>[][]) => p.flat().reduce((sum, ring) => sum + ring.length / 2, 0);
    out.problems.push(`${label}: coordinates differ (${points(a)} and ${points(b)} points)`);
    return;
  }
  out.order.polygons += result.moved;
  for (const m of result.matches) {
    out.order.ringStart += m.ringStart;
    out.order.holes += m.holes;
    out.deviation = Math.max(out.deviation, m.deviation);
  }
}

export function compareRegions(
  expected: ReferenceRegions, actual: ReferenceRegions, options: { closed: boolean; tolerance: number },
): Comparison {
  const out = newComparison(expected, actual);
  if (expected.length !== actual.length) out.problems.push("number of regions");
  else expected.forEach((polygons, i) => {
    comparePolygons(out, `region ${i}`, polygons, actual[i]!, options.closed, options.tolerance);
  });
  return out;
}

const EXACT_COLLECTION = [
  "rgba", "draw_indices", "source_indices", "source_kinds", "contributor_offsets",
  "contributor_draw_indices", "contributor_source_indices", "contributor_source_kinds", "counts",
] as const;

/** Polygons of every geometry in mm. */
function geometries(c: ReferenceCollection, scale: number): Float64Array[][][] {
  const rings: Float64Array[] = [];
  for (let i = 0; i + 1 < c.ring_offsets.length; i += 1) {
    rings.push(Float64Array.from(c.coordinates.slice(2 * c.ring_offsets[i]!, 2 * c.ring_offsets[i + 1]!), (v) => v * scale));
  }
  const slices = <T>(items: T[], offsets: number[]): T[][] =>
    offsets.slice(1).map((end, i) => items.slice(offsets[i]!, end));
  return slices(slices(rings, c.polygon_offsets), c.geometry_offsets);
}

export function compareAnalysis(expected: ReferenceAnalysis, actual: ReferenceAnalysis): Comparison {
  const out = newComparison(expected, actual);
  const exact = (label: string, a: unknown, b: unknown) => {
    if (canonicalJson(a) !== canonicalJson(b)) {
      out.problems.push(`${label}: ${JSON.stringify(a)?.slice(0, 80)} != ${JSON.stringify(b)?.slice(0, 80)}`);
    }
  };
  const near = (label: string, a: Num[], b: Num[], tolerance: number) => {
    const same = a.length === b.length
      && a.every((x, i) => x === b[i] || (typeof x === "number" && Math.abs(x - Number(b[i])) <= tolerance));
    if (!same) out.problems.push(`${label}: ${a.slice(0, 4)} != ${b.slice(0, 4)}`);
  };
  for (const key of ["status", "reason_code", "schema_version", "image_vectorizer_origin", "input_paint_count"] as const) {
    exact(key, expected[key], actual[key]);
  }
  const extent = Math.max(...[...expected.bbox, ...expected.viewport_bounds].map((v) => Math.abs(Number(v))));
  near("bbox", expected.bbox, actual.bbox, extent * TOLERANCE.scaleRelative);
  near("viewport_bounds", expected.viewport_bounds, actual.viewport_bounds, extent * TOLERANCE.scaleRelative);
  for (const key of ["scale_factor", "grid_to_source_unit"] as const) {
    near(key, [expected[key]], [actual[key]], Math.abs(Number(expected[key])) * TOLERANCE.scaleRelative);
  }
  for (const key of ["max_flattening_error_mm", "max_quantization_error_mm"] as const) {
    near(key, [expected[key]], [actual[key]],
      Math.abs(Number(expected[key])) * TOLERANCE.errorRelative + TOLERANCE.errorMm);
  }
  const { rgba_f64: colorsA, ...fragmentsA } = expected.fragments;
  const { rgba_f64: colorsB, ...fragmentsB } = actual.fragments;
  exact("fragments", fragmentsA, fragmentsB);
  near("fragment colors", colorsA, colorsB, TOLERANCE.color);
  if (out.problems.length > 0) return out;
  const scaleA = Number(expected.grid_to_source_unit) * Number(expected.scale_factor);
  const scaleB = Number(actual.grid_to_source_unit) * Number(actual.scale_factor);
  for (const name of ["raw", "visible", "silhouette"] as const) {
    const a = expected[name];
    const b = actual[name];
    for (const key of EXACT_COLLECTION) exact(`${name}.${key}`, a[key], b[key]);
    near(`${name}.rgba_f64`, a.rgba_f64, b.rgba_f64, TOLERANCE.color);
    near(`${name}.contributor_weights`, a.contributor_weights, b.contributor_weights, TOLERANCE.color);
    const geometriesA = geometries(a, scaleA);
    const geometriesB = geometries(b, scaleB);
    if (geometriesA.length === geometriesB.length) {
      geometriesA.forEach((polygons, i) => {
        comparePolygons(out, `${name}[${i}]`, polygons, geometriesB[i]!, true, TOLERANCE.coordinateMm);
      });
    }
  }
  return out;
}
