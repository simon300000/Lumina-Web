// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_structure.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Contour normalization, which the legacy SVG parser uses. The other functions of vector_structure.py
 * (backing holes, footprints and the structure plan) belong to the main vector flow.
 */

import { PyTypeError, ValueError } from "../engine/errors.ts";
import {
  type Geometry, type MaybeGeometry, MultiPolygon, Polygon, ShapelyError, makeValidIfNeeded, relatePattern,
  unionAll,
} from "../wasm/geos.ts";
import * as geosBufferFast from "./geos_buffer_fast.ts";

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
