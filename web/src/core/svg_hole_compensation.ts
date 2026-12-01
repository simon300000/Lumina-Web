// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/svg_hole_compensation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Optional hole compensation after SVG parsing and before material mapping. */

import { ImportError, ValueError } from "../engine/errors";
import {
  type Geometry, GeometryCollection, MultiPolygon, Polygon, withSTRtree,
} from "../wasm/geos";
import type { NativePolygon, NativeRing } from "../wasm/svg_core";
import type { PrintGridKernel, SvgCoordinateDomain } from "./svg_coordinate_domain";

/** A parsed paint region. Keys keep their Python names. */
export interface Region extends Record<string, unknown> {
  geometry: Geometry;
}

const COLOR_KEYS = ["color", "rgba", "rgba_f64"];
const SOURCE_KEYS = [
  "native_paint_id", "native_paint_index", "native_source_index",
  "native_draw_order", "native_paint_contributors",
  "native_component_index", "draw_order", "source_kind", "source", "source_id",
];

/** The part of `wasm/svg_core.ts` used here; pass the module itself after `initSvgCore()`. */
export interface HoleCompensationKernel extends Pick<PrintGridKernel, "projectRegionsToGrid"> {
  findHolesMm(
    rings: readonly NativeRing[], maxHoleAreaMm2: number, maxHoleWidthMm: number,
  ): [holes: NativePolygon[], filledCoverage: NativePolygon[]];
}

/** Original paint regions plus optional derived compensation patches. */
export interface SvgHoleCompensationResult {
  /** Polygon regions followed by compensation patches. */
  regions: Region[];
  /** Filled polygon coverage in the original coordinate space. */
  silhouette: Geometry;
  /** Derived polygons with exact source color and provenance. */
  patches: Region[];
  /** Number of selected enclosed empty components. */
  filledHoles: number;
  /** Filled empty area, excluding painted islands, in mm². */
  addedAreaMm2: number;
  /** Time spent computing compensation. */
  elapsedSeconds: number;
  /** Original non-polygon or empty geometry diagnostics. */
  unprintableFragments: Region[];
}

/** `Path(path).suffix.lower()` in Python 3.12: `.svg` has no suffix, but `..svg` does. */
function pathSuffix(path: string): string {
  const name = path.replace(/\/+$/, "").split("/").pop()!;
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot).toLowerCase() : "";
}

/** Require an SVG input in vector mode only when compensation is enabled. */
export function validateSvgCompensationScope(
  options: { enabled: boolean; imagePath: string; modelingMode: unknown },
): void {
  if (!options.enabled) return;
  if (pathSuffix(options.imagePath) !== ".svg" || options.modelingMode !== "vector") {
    throw new ValueError(
      "SVG hole compensation requires an SVG in vector mode / " +
      "SVG 孔洞补偿需要矢量模式的 SVG 输入",
    );
  }
}

function validateSettings(scaleFactor: number, area: number, width: number): void {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    throw new ValueError("scale_factor must be finite and positive");
  }
  for (const [name, value] of [["max_hole_area_mm2", area], ["max_hole_width_mm", width]] as const) {
    if (!Number.isFinite(value) || value < 0) throw new ValueError(`${name} must be finite and nonnegative`);
  }
}

function polygonSubset(geometry: Geometry, sourceIndex: number, fragments: Region[]): Polygon[] {
  if (geometry instanceof Polygon && !geometry.isEmpty && geometry.area > 0) return [geometry];
  if ((geometry instanceof MultiPolygon || geometry instanceof GeometryCollection) && !geometry.isEmpty) {
    return geometry.geoms.flatMap((part) => polygonSubset(part as Geometry, sourceIndex, fragments));
  }
  let reason = "non_polygon_geometry";
  if (geometry.isEmpty) reason = "empty_geometry";
  else if (geometry instanceof Polygon) reason = "collapsed_area";
  fragments.push({
    source_list_index: sourceIndex,
    geometry_type: geometry.geomType,
    reason,
    geometry,
  });
  return [];
}

function polygonRegions(regions: Region[]): [Region[], number[], Region[]] {
  let retained: Region[] = [];
  const sourceIndices: number[] = [];
  const fragments: Region[] = [];
  regions.forEach((region, sourceIndex) => {
    const { geometry } = region;
    if (
      (geometry instanceof Polygon || geometry instanceof MultiPolygon)
      && !geometry.isEmpty
      && geometry.area > 0
      && (!(geometry instanceof MultiPolygon) || geometry.geoms.every((part) => part.area > 0))
    ) {
      retained.push(region);
      sourceIndices.push(sourceIndex);
      return;
    }
    const polygons = polygonSubset(geometry, sourceIndex, fragments);
    if (polygons.length > 0) {
      retained.push({ ...region, geometry: polygons.length === 1 ? polygons[0]! : new MultiPolygon(polygons) });
      sourceIndices.push(sourceIndex);
    }
  });
  if (retained.length === regions.length && retained.every((region, i) => region === regions[i])) retained = regions;
  return [retained, sourceIndices, fragments];
}

/**
 * `np.sum` of a contiguous float64 array (pairwise summation). The order matters here because the
 * sign of an almost zero area decides the ring direction.
 */
function pairwiseSum(values: Float64Array, start = 0, n = values.length): number {
  if (n < 8) {
    let sum = -0;
    for (let i = 0; i < n; i += 1) sum += values[start + i]!;
    return sum;
  }
  if (n <= 128) {
    const r = Array.from(values.subarray(start, start + 8));
    let i = 8;
    for (; i < n - (n % 8); i += 8) {
      for (let k = 0; k < 8; k += 1) r[k]! += values[start + i + k]!;
    }
    let sum = ((r[0]! + r[1]!) + (r[2]! + r[3]!)) + ((r[4]! + r[5]!) + (r[6]! + r[7]!));
    for (; i < n; i += 1) sum += values[start + i]!;
    return sum;
  }
  let half = Math.floor(n / 2);
  half -= half % 8;
  return pairwiseSum(values, start, half) + pairwiseSum(values, start + half, n - half);
}

/** `sum()` of floats as done by CPython 3.12 (Neumaier compensation). */
function floatSum(values: readonly number[]): number {
  let sum = 0;
  let compensation = 0;
  for (const x of values) {
    const t = sum + x;
    compensation += Math.abs(sum) >= Math.abs(x) ? (sum - t) + x : (x - t) + sum;
    sum = t;
  }
  return compensation !== 0 && Number.isFinite(compensation) ? sum + compensation : sum;
}

function ringMm(coordinates: Float64Array, scaleFactor: number, options: { positive: boolean }): Float64Array {
  const ring = coordinates.map((value) => value * scaleFactor);
  const points = ring.length / 2;
  const edge = (i: number, axis: number): number => ring[2 * i + axis]! - ring[axis]!;
  const products = new Float64Array(Math.max(0, points - 2));
  for (let i = 0; i < products.length; i += 1) {
    products[i] = edge(i + 1, 0) * edge(i + 2, 1) - edge(i + 1, 1) * edge(i + 2, 0);
  }
  if ((pairwiseSum(products) > 0) === options.positive) return ring;
  const reversed = new Float64Array(ring.length);
  for (let i = 0; i < points; i += 1) {
    reversed[2 * i] = ring[2 * (points - 1 - i)]!;
    reversed[2 * i + 1] = ring[2 * (points - 1 - i) + 1]!;
  }
  return reversed;
}

function ringsMm(regions: readonly Region[], scaleFactor: number): Float64Array[] {
  return regions.flatMap(({ geometry }) => {
    const polygons = geometry instanceof MultiPolygon ? geometry.geoms : [geometry as Polygon];
    return polygons.flatMap((polygon) =>
      polygon.rings.map((ring, index) => ringMm(ring, scaleFactor, { positive: index === 0 })));
  });
}

function polygonsInSourceSpace(parts: readonly NativePolygon[], scaleFactor: number): Polygon[] {
  const unscale = (ring: Float64Array): Float64Array => ring.map((value) => value / scaleFactor);
  return parts.map(([shell, holes]) => new Polygon(unscale(shell), holes.map(unscale)));
}

function polygonsInWorkingSpace(
  parts: readonly NativePolygon[], domain: SvgCoordinateDomain, native: HoleCompensationKernel,
): Polygon[] {
  const regions = parts.map(([shell, holes]) => [shell, ...holes]);
  const projected = native.projectRegionsToGrid(regions, 1.0 / (domain.mmPerUnit * domain.gridSize));
  const scaled = (ring: Float64Array): Float64Array => ring.map((value) => value * domain.gridSize);
  return projected.flatMap((region) =>
    region.map(([shell, holes]) =>
      domain.restorePrecision(new Polygon(scaled(shell), holes.map(scaled))) as Polygon));
}

function nearestSources(
  holes: readonly Polygon[], regions: readonly Region[], sourceIndices: readonly number[],
): number[] {
  const matches = withSTRtree(regions.map((region) => region.geometry), (tree) =>
    tree.queryNearest(holes.map((hole) => hole.representativePoint()), { allMatches: true }));
  const drawOrders = regions.map((region, i) =>
    ("draw_order" in region
      ? region.draw_order
      : "native_paint_index" in region ? region.native_paint_index : sourceIndices[i]) as number);
  // np.lexsort((source_index, draw_order, hole)): the last key is the primary one; stable.
  const ordering = Array.from(matches.source.keys()).sort((a, b) =>
    matches.source[a]! - matches.source[b]!
    || drawOrders[matches.tree[a]!]! - drawOrders[matches.tree[b]!]!
    || sourceIndices[matches.tree[a]!]! - sourceIndices[matches.tree[b]!]!);
  return ordering
    .filter((match, i) => i === 0 || matches.source[match] !== matches.source[ordering[i - 1]!])
    .map((match) => matches.tree[match]!);
}

function pick(source: Region, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

function patch(polygon: Polygon, source: Region, sourceIndex: number): Region {
  return {
    geometry: polygon,
    ...pick(source, COLOR_KEYS),
    source_kind: "compensation",
    geometry_normalized: true,
    compensation_source: { ...pick(source, SOURCE_KEYS), source_list_index: sourceIndex },
  };
}

interface CompensationOptions {
  /** The loaded svg-core module, or null when it is unavailable. Not used if both limits are 0. */
  native: HoleCompensationKernel | null;
  silhouette: Geometry;
  /** Fill voids at or below this area; zero disables it. */
  maxHoleAreaMm2?: number;
  /** Fill voids whose 2*area/perimeter meets this threshold; zero disables it. */
  maxHoleWidthMm?: number;
}

/**
 * Fill globally enclosed SVG voids without changing original paint objects.
 *
 * `scaleFactor` is the positive number of millimetres per source coordinate unit. Equal-distance
 * colors use ascending draw order, then source list index. Non-polygon fragments are reported
 * separately; the input records are never changed.
 *
 * Throws `ImportError` when enabled compensation has no svg-core module, and
 * `ValueError` for an invalid physical setting or coordinate.
 */
export function compensateSvgRegions(
  regions: Region[], options: CompensationOptions & { scaleFactor: number },
): SvgHoleCompensationResult {
  return compensateRegions(regions, options, options.scaleFactor, null);
}

/** Keep optional source edits in the explicit SVG topology domain. */
export function compensateSvgRegionsInDomain(
  regions: Region[], options: CompensationOptions & { domain: SvgCoordinateDomain },
): SvgHoleCompensationResult {
  return compensateRegions(regions, options, options.domain.mmPerUnit, options.domain);
}

function compensateRegions(
  regions: Region[], options: CompensationOptions, scaleFactor: number, domain: SvgCoordinateDomain | null,
): SvgHoleCompensationResult {
  const started = performance.now();
  const { native, silhouette, maxHoleAreaMm2 = 0.5, maxHoleWidthMm = 0.1 } = options;
  validateSettings(scaleFactor, maxHoleAreaMm2, maxHoleWidthMm);
  const [retained, sourceIndices, unprintableFragments] = polygonRegions(regions);
  const elapsed = (): number => (performance.now() - started) / 1000;
  const unchanged = (): SvgHoleCompensationResult => ({
    regions: retained, silhouette, patches: [], filledHoles: 0, addedAreaMm2: 0,
    elapsedSeconds: elapsed(), unprintableFragments,
  });
  if (maxHoleAreaMm2 === 0 && maxHoleWidthMm === 0) return unchanged();
  if (native === null) {
    throw new ImportError(
      "Install or rebuild lumina-svg-core with its SVG compensation extension " +
      "(_lumina_svg_compensation) before enabling source-SVG hole compensation.",
    );
  }
  const [holesMm, coverageMm] = native.findHolesMm(ringsMm(retained, scaleFactor), maxHoleAreaMm2, maxHoleWidthMm);
  if (holesMm.length === 0) return unchanged();
  const toPolygons = (parts: NativePolygon[]): Polygon[] =>
    domain !== null ? polygonsInWorkingSpace(parts, domain, native) : polygonsInSourceSpace(parts, scaleFactor);
  const holes = toPolygons(holesMm);
  const owners = nearestSources(holes, retained, sourceIndices);
  const patches = holes.slice(0, owners.length).map((hole, i) =>
    patch(hole, retained[owners[i]!]!, sourceIndices[owners[i]!]!));
  const coverage = toPolygons(coverageMm);
  let filled: Geometry = coverage.length === 1 ? coverage[0]! : new MultiPolygon(coverage);
  if (domain !== null) filled = domain.restorePrecision(filled);
  return {
    regions: [...retained, ...patches],
    silhouette: filled,
    patches,
    filledHoles: holes.length,
    addedAreaMm2: floatSum(holes.map((hole) => hole.area)) * scaleFactor ** 2,
    elapsedSeconds: elapsed(),
    unprintableFragments,
  };
}
