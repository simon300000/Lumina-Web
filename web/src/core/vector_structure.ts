// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_structure.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Shared structural coverage and material partition for vector models: contour normalization (also used
 * by the legacy SVG parser), unions with GEOS recovery, backing holes, footprints and the structure plan.
 * `__setstate__` (pickle) and the per-analysis cache of resolve_structure_plan (only faster) are not ported.
 */

import { getLogger } from "../api/structured_logging.ts";
import { PyTypeError, RuntimeError, ValueError } from "../engine/errors.ts";
import { pyBool, pyFloatValue, pyIterate } from "../lib/py_builtins.ts";
import {
  BaseGeometry, GEOSException, type Geometry, GeometryCollection, type MaybeGeometry, MultiPolygon, Polygon,
  ShapelyError, box, difference, disjointSubsetUnionAll, getPrecision, intersection, makeValidIfNeeded, relatePattern, scale as scaleGeometry, setPrecision,
  unionAll,
} from "../wasm/geos.ts";
import * as geosBufferFast from "./geos_buffer_fast.ts";
import { expandOutline } from "./outline_geometry.ts";
import { SvgCoordinateDomain } from "./svg_coordinate_domain.ts";
import { resolveVectorWriterGridMm } from "./vector_layer_geometry.ts";

const log = getLogger("core.vector_structure");
const GEOS_UNION_FALLBACK_GRID_STEPS: readonly number[] = [1e-7, 1e-6, 1e-5, 1e-4, 1e-3];

/** Keep only positive-area polygonal components, dropping 0D/1D remnants. */
function extractPolygonalOnly(geometry: Geometry): Geometry {
  if (geometry.isEmpty) return new GeometryCollection();
  if (geometry instanceof Polygon) return geometry.area > 0 ? geometry : new GeometryCollection();
  const polygons: Polygon[] = [];
  const collect = (candidate: Geometry): void => {
    if (candidate.isEmpty) return;
    if (candidate instanceof Polygon) {
      if (candidate.area > 0) polygons.push(candidate);
    } else if (candidate instanceof MultiPolygon || candidate instanceof GeometryCollection) {
      for (const child of candidate.geoms) collect(child);
    }
  };
  collect(geometry);
  if (polygons.length === 0) return new GeometryCollection();
  return polygons.length === 1 ? polygons[0]! : new MultiPolygon(polygons);
}

/** Escalating snap-grid steps, including coarsening above integer grids. */
function fallbackGridSteps(uniformPrecision: number): readonly number[] {
  if (uniformPrecision <= 0) return GEOS_UNION_FALLBACK_GRID_STEPS;
  const steps = [uniformPrecision, ...GEOS_UNION_FALLBACK_GRID_STEPS.filter((step) => step > uniformPrecision)];
  if (uniformPrecision >= GEOS_UNION_FALLBACK_GRID_STEPS.at(-1)!) {
    steps.push(uniformPrecision * 2, uniformPrecision * 4, uniformPrecision * 10);
  }
  return [...new Set(steps)];
}

export interface SafeUnionOptions {
  /** Caller label for the log. */
  context: string;
  /** Try `disjointSubsetUnionAll` first. */
  allowDisjointFastPath?: boolean;
  /** Keep a positive precision grid that all geometries share. */
  respectUniformPrecision?: boolean;
  /** Drop points, lines and zero-area polygons from the result. */
  polygonalOnly?: boolean;
  /** Replacements for tests. */
  disjointUnionFn?: ((geometries: readonly Geometry[]) => Geometry) | null;
  unaryUnionFn?: (geometries: readonly Geometry[]) => Geometry;
  unionAllFn?: (geometries: readonly Geometry[], gridSize: number) => Geometry;
}

/**
 * Union geometries. Normal input takes the same path as a plain union. Only after a GEOSException are the inputs
 * repaired, snapped to increasing grids, and cleaned with buffer(0); the last error is thrown if nothing works.
 * Other errors are not caught.
 */
export function safeUnionGeometries(geometries: Iterable<MaybeGeometry>, options: SafeUnionOptions): Geometry {
  const { context, allowDisjointFastPath = false, respectUniformPrecision = false, polygonalOnly = false } = options;
  const disjointUnion = options.disjointUnionFn === undefined ? disjointSubsetUnionAll : options.disjointUnionFn;
  const unaryUnion = options.unaryUnionFn ?? ((items: readonly Geometry[]) => unionAll(items));
  const gridUnion = options.unionAllFn ?? ((items: readonly Geometry[], grid: number) => unionAll(items, grid));
  const finalize = (result: Geometry): Geometry => (polygonalOnly ? extractPolygonalOnly(result) : result);
  const present = (items: Iterable<MaybeGeometry>): Geometry[] =>
    [...items].filter((item): item is Geometry => item !== null && !item.isEmpty);

  const items = present(geometries);
  if (items.length === 0) return new GeometryCollection();
  let uniformPrecision = 0;
  if (respectUniformPrecision) {
    const precision = getPrecision(items[0]!);
    if (Number.isFinite(precision) && precision > 0 && items.every((item) => getPrecision(item) === precision)) {
      uniformPrecision = precision;
    }
  }
  const union = (parts: readonly Geometry[]): Geometry =>
    finalize(uniformPrecision > 0 ? gridUnion(parts, uniformPrecision) : unaryUnion(parts));

  let lastError: GEOSException;
  try {
    if (uniformPrecision === 0 && allowDisjointFastPath && disjointUnion !== null) {
      try {
        return finalize(disjointUnion(items));
      } catch (error) {
        const expected = [ShapelyError, ValueError, PyTypeError, RuntimeError].some((type) => error instanceof type);
        if (!expected) throw error;
      }
    }
    return union(items);
  } catch (error) {
    if (!(error instanceof GEOSException)) throw error;
    lastError = error;
  }
  log.warning("Geometry union hit GEOS topology error; falling back to repair and fixed-grid union", {
    event: "vector_geometry_union_geos_fallback", context, geometry_count: items.length,
    uniform_precision: uniformPrecision, error_type: lastError.name, error_message: lastError.message,
  });

  /** The result of `run`, or null after a GEOSException, which is kept. */
  const attempt = (run: () => Geometry): Geometry | null => {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof GEOSException)) throw error;
      lastError = error;
      return null;
    }
  };
  const unionWithFallbacks = (parts: readonly Geometry[]): Geometry | null => {
    const direct = attempt(() => union(parts));
    if (direct !== null) return direct;
    for (const step of fallbackGridSteps(uniformPrecision)) {
      const result = attempt(() => {
        const snapped = present(parts.map((part) => setPrecision(part, step)));
        return snapped.length > 0 ? finalize(gridUnion(snapped, step)) : new GeometryCollection();
      });
      if (result !== null) return result;
    }
    return null;
  };

  const repaired = present(items.map(makeValidIfNeeded));
  if (repaired.length === 0) return new GeometryCollection();
  const result = unionWithFallbacks(repaired);
  if (result !== null) return result;
  const buffered = present(repaired.map((geometry) => {
    try {
      return geometry.buffer(0);
    } catch (error) {
      if (error instanceof GEOSException) return geometry;
      throw error;
    }
  }));
  const cleaned = buffered.length > 0 ? unionWithFallbacks(buffered) : null;
  if (cleaned !== null) return cleaned;
  throw lastError;
}

const isPolygonal = (geometry: Geometry): geometry is Polygon | MultiPolygon =>
  geometry instanceof Polygon || geometry instanceof MultiPolygon;

/** Apply scalar _normalize_contours post-buffer fallback semantics. */
export function finishNormalizedContour(
  geom: Geometry, inflated: MaybeGeometry, deflated: MaybeGeometry,
): Geometry {
  if (inflated === null || inflated.isEmpty) return geom;
  if (deflated === null || deflated.isEmpty) return geom;
  let result: Geometry;
  if (deflated.isValid && isPolygonal(deflated)) {
    result = deflated;
  } else {
    result = makeValidIfNeeded(deflated);
    if (result.geomType === "GeometryCollection") {
      const polys = (result as unknown as { geoms: readonly Geometry[] }).geoms.filter(isPolygonal);
      if (polys.length > 0) result = polys.length > 1 ? new MultiPolygon(polys) : polys[0]!;
      else result = deflated;
    }
  }

  // A morphological close is extensive by definition: it may bridge a
  // narrow gap, but it must not remove valid source area. GEOS can violate
  // that invariant for a valid MultiPolygon whose components nearly touch,
  // returning only one component after the inward buffer. Compare source
  // coverage, not net area: area added elsewhere must never compensate for
  // a deleted printable component.
  if (geom.isValid && isPolygonal(geom) && !result.isEmpty && isPolygonal(result)) {
    // DE-9IM cell IE asks whether any source interior lies in the
    // result exterior. This ignores harmless boundary-only round-off.
    if (!relatePattern(geom, result, "**F******")) {
      const sourceParts: readonly Geometry[] = geom instanceof MultiPolygon ? geom.geoms : [geom];
      const covered = relatePattern(sourceParts, result, "**F******");
      const uncoveredParts = sourceParts.filter((_part, index) => !covered[index]);
      if (uncoveredParts.length > 0) {
        const restored = unionAll([result, ...uncoveredParts]);
        if (
          !restored.isEmpty && restored.isValid && isPolygonal(restored) &&
          // GEOS may report a spurious interior/exterior DE-9IM contact
          // immediately after union even when the exact source difference
          // is empty.
          geom.difference(restored).isEmpty
        ) return restored;
      }
      return geom;
    }
  }
  return result;
}

/** Return whether one geometry qualifies for the proven dense path. */
export function isDenseNormalizationGeometry(geom: MaybeGeometry, closeDeltaMm: number): geom is MultiPolygon {
  return closeDeltaMm === 0.03 && geom instanceof MultiPolygon &&
    geom.geoms.length >= geosBufferFast.MIN_DENSE_COMPONENTS;
}

/** Morphological close: inflate -> deflate to fill micro-gaps. */
export function normalizeContours<T extends MaybeGeometry>(geom: T, closeDeltaMm = 0.03): T | Geometry {
  if (geom === null || geom.isEmpty) return geom;
  try {
    const positiveSettings = geosBufferFast.bufferSettings({ distance: closeDeltaMm });
    let inflated: MaybeGeometry = null;
    let inflatedAlreadyValidated = false;
    if (isDenseNormalizationGeometry(geom, closeDeltaMm)) {
      inflated = geosBufferFast.tryDensePositiveBuffer(geom, positiveSettings);
      inflatedAlreadyValidated = inflated !== null;
    }
    inflated ??= geom.buffer(closeDeltaMm, { quadSegs: 1, joinStyle: "mitre", mitreLimit: 2 });

    const negativeSettings = geosBufferFast.bufferSettings({ distance: -closeDeltaMm });
    let deflated: MaybeGeometry = null;
    if (isDenseNormalizationGeometry(inflated, closeDeltaMm)) {
      deflated = geosBufferFast.tryDisconnectedInwardBuffer(inflated, negativeSettings, inflatedAlreadyValidated);
    }
    deflated ??= inflated.buffer(-closeDeltaMm, { quadSegs: 1, joinStyle: "mitre", mitreLimit: 2 });
    return finishNormalizedContour(geom, inflated, deflated);
  } catch (error) {
    if (error instanceof ShapelyError || error instanceof ValueError || error instanceof PyTypeError) return geom;
    throw error;
  }
}

/** Drop backing holes smaller than `minHoleAreaMm2`. */
export function filterBackingHoles<T extends MaybeGeometry>(geom: T, minHoleAreaMm2 = 1): T | Geometry {
  if (geom === null || geom.isEmpty) return geom;
  if (geom instanceof Polygon) {
    const holes = geom.interiors.filter((hole) => new Polygon(hole).area >= minHoleAreaMm2);
    return new Polygon(geom.exterior, holes);
  }
  if (geom instanceof MultiPolygon) {
    return new MultiPolygon(geom.geoms.map((part) => filterBackingHoles(part, minHoleAreaMm2)));
  }
  return geom;
}

export function prepareFootprint(
  source: Geometry, scale: number, sourceUnitsPerUnit = 1, { returnWorking = false }: { returnWorking?: boolean } = {},
): Geometry {
  // Preserve the established structural cleanup in SVG units. Converting
  // these legacy constants directly to mm would silently change the model.
  let prepared = normalizeContours(source, 0.4 / sourceUnitsPerUnit);
  prepared = filterBackingHoles(prepared, 0.3 / sourceUnitsPerUnit ** 2);
  try {
    prepared = prepared.buffer(0.15 / sourceUnitsPerUnit, { joinStyle: "mitre", mitreLimit: 2 });
  } catch (error) {
    if (!(error instanceof ShapelyError || error instanceof ValueError)) throw error;
  }
  if (returnWorking) {
    const grid = getPrecision(source);
    return grid > 0 ? setPrecision(prepared, grid) : prepared;
  }
  return scaleGeometry(prepared, scale, scale, [0, 0]);
}

/** Structural footprints with an explicit physical coordinate scale. */
export class VectorStructurePlan {
  readonly body: Geometry;
  readonly envelope: Geometry;
  readonly outline: Geometry;
  readonly outlineWidthMm: number;
  readonly mmPerUnit: number;
  readonly precisionGrid: number;
  /** null: the same as outlineWidthMm. */
  readonly innerOutlineWidthMm: number | null;

  constructor(
    body: Geometry, envelope: Geometry, outline: Geometry, outlineWidthMm: number, mmPerUnit = 1, precisionGrid = 0,
    innerOutlineWidthMm: number | null = null,
  ) {
    this.body = body;
    this.envelope = envelope;
    this.outline = outline;
    this.outlineWidthMm = outlineWidthMm;
    this.mmPerUnit = mmPerUnit;
    this.precisionGrid = precisionGrid;
    this.innerOutlineWidthMm = innerOutlineWidthMm;
    Object.freeze(this);
  }

  /** Reuse matching working coordinates, or project a legacy mm view. */
  inUnits<T extends Geometry>(geometry: T, mmPerUnit: number): T {
    if (this.mmPerUnit === mmPerUnit) return geometry;
    const factor = this.mmPerUnit / mmPerUnit;
    return scaleGeometry(geometry, factor, factor, [0, 0]);
  }
}

/** Python `isinstance(value, dict)` for plain data. */
const isDict = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Expand a footprint and bound acute miter tips by the requested expansion on both axes. */
export function outlineEnvelope(
  body: Geometry, width: number, grid = 0, { innerWidth = width }: { innerWidth?: number } = {},
): Geometry {
  if (body.isEmpty) return body;
  const envelope = expandOutline(body, width, innerWidth, { joinStyle: "mitre", mitreLimit: 2 });
  if (width <= 0) return envelope;
  const [x0, y0, x1, y1] = body.bounds;
  return intersection(envelope, box(x0 - width, y0 - width, x1 + width, y1 + width), grid);
}

/**
 * Resolve structure independently of color partition and mesh mutations. `analysis` is a plain object
 * with the attribute names of upstream (`structure_plan`, `silhouette`, `clipped_shapes`, `matched_shapes`,
 * `scale_factor`, `svg_coordinate_domain`); a missing key is a missing attribute.
 * `outlineWidthMm` expands the exterior and `innerOutlineWidthMm` the holes; null means the same width.
 */
export function resolveStructurePlan(
  analysis: object, outlineWidthMm = 0, innerOutlineWidthMm: number | null = null,
): VectorStructurePlan {
  const inner = innerOutlineWidthMm ?? outlineWidthMm;
  if (!Number.isFinite(inner) || inner < 0) {
    throw new ValueError("Inner outline width must be non-negative and finite.");
  }
  const attributes = analysis as Record<string, unknown>;
  const existing = attributes.structure_plan;
  if (existing instanceof VectorStructurePlan) {
    const existingInner = existing.innerOutlineWidthMm ?? existing.outlineWidthMm;
    if (existing.outlineWidthMm === outlineWidthMm && existingInner === inner) return existing;
    if (outlineWidthMm === 0 && inner === 0) {
      return new VectorStructurePlan(
        existing.body, existing.body, new GeometryCollection(), 0, existing.mmPerUnit, existing.precisionGrid,
      );
    }
    throw new ValueError("Rebuild the global vector structure before changing a tiled outline width.");
  }
  let source: Geometry | null = null;
  for (const name of ["silhouette"]) {
    const candidate = attributes[name];
    if (candidate instanceof BaseGeometry && !candidate.isEmpty) {
      source = candidate as Geometry;
      break;
    }
  }
  if (source === null) {
    // Older cached analyses may have no silhouette. Prefer pre-match
    // geometry; never derive structural coverage from modified meshes.
    let records = attributes.clipped_shapes;
    if (!Array.isArray(records) || records.length === 0) {
      records = "matched_shapes" in attributes ? attributes.matched_shapes : [];
    }
    const geometries = (pyBool(records) ? pyIterate(records) : [])
      .filter((item): item is Record<string, unknown> => isDict(item) && item.geometry instanceof BaseGeometry)
      .map((item) => item.geometry as Geometry);
    source = safeUnionGeometries(geometries, { context: "structure_plan", polygonalOnly: true });
  }
  const scale = pyFloatValue("scale_factor" in attributes ? attributes.scale_factor : 1);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new ValueError("Vector structural scale must be positive and finite.");
  }
  if (!Number.isFinite(outlineWidthMm) || outlineWidthMm < 0) {
    throw new ValueError("Vector outline width must be non-negative and finite.");
  }
  const domain = attributes.svg_coordinate_domain;
  const svgDomain = domain instanceof SvgCoordinateDomain ? domain : null;
  const planScale = svgDomain !== null ? scale : 1;
  const width = outlineWidthMm / planScale;
  let body = prepareFootprint(
    source, scale, svgDomain !== null ? svgDomain.sourceUnitsPerUnit : 1, { returnWorking: svgDomain !== null },
  );
  let envelope = outlineEnvelope(body, width, svgDomain !== null ? svgDomain.gridSize : 0, {
    innerWidth: inner / planScale,
  });
  let outline: Geometry = new GeometryCollection();
  if ((outlineWidthMm > 0 || inner > 0) && !envelope.isEmpty) {
    const writerGridMm = resolveVectorWriterGridMm(Math.max(...envelope.bounds.map(Math.abs)) * planScale);
    if (svgDomain === null) {
      // Legacy millimetre analyses must put all three footprints on
      // the same grid. Snapping only the subtraction leaves fine seams.
      body = setPrecision(body, writerGridMm);
      envelope = setPrecision(envelope, writerGridMm);
    }
    outline = difference(envelope, body, svgDomain !== null ? svgDomain.gridSize : writerGridMm);
  }
  return new VectorStructurePlan(
    body, envelope, outline, outlineWidthMm, planScale, svgDomain !== null ? svgDomain.gridSize : 0, inner,
  );
}
