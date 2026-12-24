// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/svg_coordinate_domain.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors.ts";
import { sum } from "../lib/np_reduce.ts";
import {
  type Bounds,
  type Geometry,
  GeometryCollection,
  type MaybeGeometry,
  MultiPolygon,
  type Point,
  Polygon,
  STRtree,
  area,
  boundary,
  getCoordinates,
  getParts,
  getPrecision,
  intersection,
  orientPolygons,
  pointOnSurface,
  points,
  polygonize,
  setPrecision,
  unionAll,
  withSTRtree,
} from "../wasm/geos.ts";
import { resolvePrintStructure } from "./print_layers.ts";

export const PRINT_GRID_KEY = "svg_print_grid_mm";

/** The lumina-svg-core functions used here; pass the `wasm/svg_core.ts` module. */
export interface PrintGridKernel {
  projectRegionsToGrid(
    regions: readonly (readonly Float64Array[])[], unitsPerCoordinate: number,
  ): [shell: Float64Array, holes: Float64Array[]][][];
  canonicalizeGridRegions(
    regions: readonly (readonly Float64Array[])[],
  ): [shell: Float64Array, holes: Float64Array[]][][];
}

const isPositive = (value: number): boolean => Number.isFinite(value) && value > 0;

/** Mirror only face-down artwork, consistently for body and auxiliaries. */
export function shouldMirrorVectorExport(
  structureMode: string,
  colorMode: string,
  options: { faceOrientation?: unknown; enableRelief?: boolean; materialSource?: unknown } = {},
): boolean {
  const isSingleSided = structureMode.includes("单面") || structureMode.includes("Single");
  return isSingleSided && resolvePrintStructure(structureMode, colorMode, options.materialSource ?? "lut", {
    relief: options.enableRelief ?? false,
    faceOrientation: options.faceOrientation,
  }).face === "down";
}

/** `_area_geometry`: the polygons of a geometry. */
export function areaGeometry(geometry: Geometry): Geometry {
  if (geometry instanceof Polygon || geometry instanceof MultiPolygon) return geometry;
  const polygons: Polygon[] = [];
  if (geometry instanceof GeometryCollection) {
    for (const part of geometry.geoms) {
      const partArea = areaGeometry(part);
      if (partArea instanceof Polygon && !partArea.isEmpty) polygons.push(partArea);
      else if (partArea instanceof MultiPolygon) polygons.push(...partArea.geoms);
    }
  }
  return polygons.length > 0 ? new MultiPolygon(polygons) : new GeometryCollection();
}

export const SVG_COORDINATE_CONTRACT_VERSION = 1;

export interface SvgCoordinateDomainFields {
  sourceGridSize: number;
  sourceMmPerUnit: number;
  sourceBbox: Bounds;
  version?: number;
  frameOriginMm?: readonly [number, number];
  frameExtentMm?: readonly [number, number] | null;
  sourceViewportBounds?: Bounds | null;
}

/** Largest power of two that is not greater than a positive finite number. */
function floorPowerOfTwo(value: number): number {
  let exponent = Math.floor(Math.log2(value));
  while (2 ** exponent > value) exponent -= 1;
  while (2 ** (exponent + 1) <= value) exponent += 1;
  return 2 ** exponent;
}

const isInteger = (values: Float64Array): boolean => values.every(Number.isInteger);

/** Carry the native grid and source-unit mapping through serialization. */
export class SvgCoordinateDomain {
  readonly sourceGridSize: number;
  readonly sourceMmPerUnit: number;
  readonly sourceBbox: Bounds;
  readonly version: number;
  readonly frameOriginMm: readonly [number, number];
  readonly frameExtentMm: readonly [number, number] | null;
  readonly sourceViewportBounds: Bounds | null;

  constructor(fields: SvgCoordinateDomainFields) {
    this.sourceGridSize = fields.sourceGridSize;
    this.sourceMmPerUnit = fields.sourceMmPerUnit;
    this.sourceBbox = fields.sourceBbox;
    this.version = fields.version ?? SVG_COORDINATE_CONTRACT_VERSION;
    this.frameOriginMm = fields.frameOriginMm ?? [0, 0];
    this.frameExtentMm = fields.frameExtentMm ?? null;
    this.sourceViewportBounds = fields.sourceViewportBounds ?? null;

    if (this.version !== SVG_COORDINATE_CONTRACT_VERSION) throw new ValueError("Unsupported SVG coordinate contract");
    if (!isPositive(this.sourceGridSize) || !isPositive(this.sourceMmPerUnit)) {
      throw new ValueError("SVG coordinate scales must be positive and finite");
    }
    if (this.sourceBbox.length !== 4 || !this.sourceBbox.every(Number.isFinite)) {
      throw new ValueError("SVG source bounds must be finite");
    }
    if (this.frameOriginMm.length !== 2 || !this.frameOriginMm.every(Number.isFinite)) {
      throw new ValueError("SVG frame origin must be finite");
    }
    if (this.frameExtentMm !== null && (this.frameExtentMm.length !== 2 || !this.frameExtentMm.every(isPositive))) {
      throw new ValueError("SVG frame extent must be positive and finite");
    }
  }

  /** A binary-power grid encoding native integer coordinates. */
  get gridSize(): number {
    return floorPowerOfTwo(this.sourceGridSize);
  }

  /** Source SVG units per working unit. */
  get sourceUnitsPerUnit(): number {
    return this.sourceGridSize / this.gridSize;
  }

  /** Physical millimetres per working unit. */
  get mmPerUnit(): number {
    return this.sourceMmPerUnit * this.sourceUnitsPerUnit;
  }

  /** Viewport bounds in working units. */
  get bbox(): Bounds {
    if (this.frameExtentMm !== null) {
      return [0, 0, this.frameExtentMm[0] / this.mmPerUnit, this.frameExtentMm[1] / this.mmPerUnit];
    }
    return this.sourceBbox.map((value) => value / this.sourceUnitsPerUnit) as unknown as Bounds;
  }

  /** Restore a known grid after WKB, without repairing geometry. */
  restorePrecision(geometry: Geometry): Geometry;
  restorePrecision(geometry: MaybeGeometry): MaybeGeometry;
  restorePrecision(geometry: MaybeGeometry): MaybeGeometry {
    if (geometry === null || getPrecision(geometry) === this.gridSize) return geometry;
    const units = getCoordinates(geometry).map((value) => value / this.gridSize);
    if (!isInteger(units)) throw new ValueError("SVG topology is not on its declared coordinate grid");
    return setPrecision(geometry, this.gridSize, "pointwise");
  }

  /** Restore precision on detached records. */
  restoreRecords<T extends Record<string, unknown>>(records: readonly T[], key = "geometry"): T[] {
    return records.map((record) => {
      const copy: Record<string, unknown> = {
        ...record, [key]: this.restorePrecision((record[key] ?? null) as MaybeGeometry),
      };
      if (PRINT_GRID_KEY in copy && "print_geometry" in copy) {
        const printGeometry = copy.print_geometry as Geometry;
        if (!isInteger(getCoordinates(printGeometry))) {
          throw new ValueError("Cached print geometry is not on its integer grid");
        }
        copy.print_geometry = setPrecision(printGeometry, 1, "pointwise");
      }
      return copy as T;
    });
  }
}

function polygonsOf(geometry: Geometry): readonly Polygon[] {
  if (geometry instanceof Polygon) return [geometry];
  return (geometry as GeometryCollection).geoms.filter((part) => part instanceof Polygon);
}

/** Rings of every polygon; an empty polygon has one empty ring, as `exterior.coords` has in Python. */
function pushRings(rings: Float64Array[], geometry: Geometry): void {
  for (const part of polygonsOf(geometry)) {
    if (part.isEmpty) rings.push(new Float64Array(0));
    else rings.push(...part.rings);
  }
}

function fromNativeRegions(
  regions: readonly (readonly [Float64Array, Float64Array[]])[][], message: string,
): Geometry[] {
  return regions.map((region) => {
    const parts = region.map(([shell, holes]) => new Polygon(shell, holes));
    const geometry = parts.length === 0
      ? new GeometryCollection()
      : parts.length === 1 ? parts[0]! : new MultiPolygon(parts);
    if (!geometry.isValid) throw new ValueError(message);
    return setPrecision(geometry as Geometry, 1, "pointwise");
  });
}

function nativeGridRegions(
  kernel: PrintGridKernel, geometries: readonly MaybeGeometry[], unitsPerCoordinate: number,
): Geometry[] {
  const ringsByRegion = geometries.map((geometry) => {
    const rings: Float64Array[] = [];
    if (geometry !== null && !geometry.isEmpty) pushRings(rings, areaGeometry(orientPolygons(geometry)));
    return rings;
  });
  return fromNativeRegions(
    kernel.projectRegionsToGrid(ringsByRegion, unitsPerCoordinate),
    "Native print-grid projection returned invalid topology",
  );
}

/** Re-express owned integer-grid cells without a second boolean cleanup. */
function nativeCanonicalGridRegions(kernel: PrintGridKernel, regions: readonly (readonly Geometry[])[]): Geometry[] {
  const ringsByRegion = regions.map((cells) => {
    const rings: Float64Array[] = [];
    for (const cell of cells) {
      const cellArea = areaGeometry(cell);
      if (!cellArea.isValid) throw new ValueError("Owned print-grid cells must be valid polygons");
      const oriented = orientPolygons(cellArea);
      const coordinates = getCoordinates(oriented);
      if (!isInteger(coordinates)) throw new ValueError("Owned print-grid cells must use integer coordinates");
      if (coordinates.some((value) => Math.abs(value) > 2 ** 52)) {
        throw new ValueError("Owned print-grid coordinates exceed the exact integer range");
      }
      pushRings(rings, oriented);
    }
    return rings;
  });
  return fromNativeRegions(
    kernel.canonicalizeGridRegions(ringsByRegion),
    "Native integer-grid canonicalization returned invalid topology",
  );
}

export interface PrintProjectionOptions {
  kernel: PrintGridKernel;
  /** Millimetres per working unit. */
  mmPerUnit: number;
  /** Shared writer-grid spacing. */
  gridMm: number;
  /** Optional timing-record statistics. */
  metrics?: Record<string, unknown> | null;
  /** Assign optical overlaps by paint order; auxiliary slabs retain intentional overlap. */
  resolveOwnership?: boolean;
}

/** Project labelled regions (in draw order) through one shared native target grid. */
export function projectPrintRegions(
  geometries: readonly MaybeGeometry[], options: PrintProjectionOptions,
): Geometry[] {
  const { kernel, mmPerUnit, gridMm, metrics = null, resolveOwnership = true } = options;
  if (!isPositive(mmPerUnit) || !isPositive(gridMm)) {
    throw new ValueError("Print coordinate scales must be positive and finite");
  }
  const unitsPerCoordinate = mmPerUnit / gridMm;
  const projected = nativeGridRegions(kernel, geometries, unitsPerCoordinate);
  if (!resolveOwnership) return projected;

  // Quantization can create a narrow overlap between previously disjoint
  // paints. Resolve it in the declared integer domain, retaining draw order.
  return withSTRtree(projected, (ownershipTree) => {
    let overlapPairCount = 0;
    let overlapAreaMm2 = 0;
    if (metrics !== null) ({ overlapPairCount, overlapAreaMm2 } = overlapMetrics(ownershipTree, projected, gridMm));

    // Build the planar cells once. Sequential rounded differences can move an
    // intersection again and reintroduce overlap with an earlier neighbour.
    const linework = unionAll(boundary(projected), 1);
    const cells = getParts(polygonize(getParts(linework)));
    // Keep the ownership probe off the integer print grid. Fixed-precision
    // pointOnSurface can snap a valid interior point onto a cell boundary.
    const centres = pointOnSurface(ownershipQueryView(cells)) as Point[];
    const owners = new Int32Array(cells.length).fill(-1);
    const keepLast = (sources: Int32Array, regions: Int32Array, cellOf: (source: number) => number): void => {
      sources.forEach((source, match) => {
        const cell = cellOf(source);
        owners[cell] = Math.max(owners[cell]!, regions[match]!);
      });
    };
    const [sources, regions] = ownershipTree.query(centres, "within");
    keepLast(sources, regions, (source) => source);

    // A cell between independently quantized boundaries may have no projected
    // owner. Classify it against the authoritative source, leaving real holes
    // empty. This is a point query; source float polygon views are never built.
    const missing: number[] = [];
    owners.forEach((owner, cell) => {
      if (owner < 0) missing.push(cell);
    });
    if (missing.length > 0) {
      const coordinates = getCoordinates(missing.map((cell) => centres[cell]!));
      const sourcePoints = points(coordinates.map((value) => value / unitsPerCoordinate));
      const [missingSources, missingRegions] = withSTRtree(geometries, (tree) => tree.query(sourcePoints, "within"));
      keepLast(missingSources, missingRegions, (source) => missing[source]!);
    }

    // Rebuild each owner's coverage directly from its non-overlapping cells.
    // This avoids making a pinched GEOS union, then re-running projection-time
    // boolean cleanup on boundaries that already represent adopted coverage.
    const ownedCells: Geometry[][] = geometries.map(() => []);
    owners.forEach((owner, cell) => {
      if (owner >= 0) ownedCells[owner]!.push(cells[cell]!);
    });
    const output = nativeCanonicalGridRegions(kernel, ownedCells);
    if (metrics !== null) {
      Object.assign(metrics, {
        print_projection_region_count: output.length,
        print_projection_overlap_pairs: overlapPairCount,
        print_projection_overlap_area_mm2: overlapAreaMm2,
        print_projection_collapsed_regions: output.filter((geometry) => geometry.isEmpty).length,
        print_projection_cell_count: cells.length,
      });
    }
    return output;
  });
}

function overlapMetrics(
  tree: STRtree, values: readonly Geometry[], gridMm: number,
): { overlapPairCount: number; overlapAreaMm2: number } {
  const [first, second] = tree.query(values, "intersects");
  const left: Geometry[] = [];
  const right: Geometry[] = [];
  first.forEach((source, match) => {
    if (source >= second[match]!) return;
    left.push(values[source]!);
    right.push(values[second[match]!]!);
  });
  const overlaps = area(intersection(left, right, 1));
  return {
    overlapPairCount: overlaps.filter((value) => value > 0).length,
    overlapAreaMm2: sum(overlaps) * gridMm ** 2,
  };
}

/** Remove inherited precision from a read-only view without moving vertices. */
export function ownershipQueryView(cells: readonly Geometry[]): MaybeGeometry[] {
  return setPrecision(cells, 0, "pointwise");
}

export interface PrintSlab {
  geometry: Geometry;
  [PRINT_GRID_KEY]?: number;
  [key: string]: unknown;
}

/** Prepare auxiliary slabs once without removing intentional Z overlaps. */
export function preparePrintSlabs(
  slabs: readonly PrintSlab[], options: Omit<PrintProjectionOptions, "metrics" | "resolveOwnership">,
): void {
  const pending = slabs.filter((slab) => !(PRINT_GRID_KEY in slab));
  const unique = [...new Set(pending.map((slab) => slab.geometry))];
  if (unique.length === 0) return;
  const projected = projectPrintRegions(unique, { ...options, resolveOwnership: false });
  const byGeometry = new Map(unique.map((geometry, index) => [geometry, projected[index]!]));
  for (const slab of pending) {
    slab.geometry = byGeometry.get(slab.geometry)!;
    slab[PRINT_GRID_KEY] = options.gridMm;
  }
}
