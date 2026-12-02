// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (_iter_raster_polygon_components,
// _coords_to_raster_points, _geometry_raster_contours, _paint_raster_contours, _rasterize_geometry_roi_mask)
// @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The preview-grid rasterisation of one geometry inside a padded pixel ROI, shared by the region-edit projection
// (matched_rgb_overrides.ts) and the analytic GLB preview (pipeline/vector_glb_preview.ts).

import { type Geometry, GeometryCollection, MultiPolygon, Polygon } from "../../wasm/geos.ts";
import type { OpenCV } from "../../wasm/opencv.ts";

/** A scalar scale, or `(scale_x, scale_y)`. */
export type CoordScale = number | readonly [number, number];

/** A pixel mask of a region of the canvas: rows y0..y1, columns x0..x1, one 0/1 byte per pixel. */
export interface RoiMask {
  y0: number; y1: number; x0: number; x1: number;
  mask: Uint8Array;
}

/** `_iter_raster_polygon_components`: the polygon leaves, in geometry order. */
export function iterRasterPolygonComponents(geometry: Geometry | null | undefined): Polygon[] {
  if (geometry === null || geometry === undefined || geometry.isEmpty) return [];
  if (geometry instanceof Polygon) return [geometry];
  if (geometry instanceof MultiPolygon || geometry instanceof GeometryCollection) {
    return (geometry.geoms as readonly Geometry[]).flatMap((child) => iterRasterPolygonComponents(child));
  }
  return [];
}

/** `.astype(np.int32)` of a float: truncation toward zero, as on macOS arm64. */
const toInt32 = (value: number): number => {
  if (Number.isNaN(value)) return -2147483648;
  const t = Math.trunc(value);
  return t > 2147483647 || t < -2147483648 ? -2147483648 : t;
};

/** `_coords_to_raster_points`: coordinates times the scale, truncated; null for fewer than 3 points. */
function rasterPoints(ring: Float64Array, coordScale: CoordScale): Int32Array | null {
  const [scaleX, scaleY] = typeof coordScale === "number" ? [coordScale, coordScale] : coordScale;
  if (ring.length / 2 < 3) return null;
  return Int32Array.from(ring, (value, i) => toInt32(value * (i % 2 === 0 ? scaleX : scaleY)));
}

/** `_geometry_raster_contours`: integer exterior and hole contours of every polygon. */
function geometryRasterContours(geometry: Geometry | null | undefined, coordScale: CoordScale): [Int32Array, Int32Array[]][] {
  const contours: [Int32Array, Int32Array[]][] = [];
  for (const polygon of iterRasterPolygonComponents(geometry)) {
    if (polygon.isEmpty) continue;
    const exterior = rasterPoints(polygon.rings[0]!, coordScale);
    if (exterior === null) continue;
    const holes = polygon.rings.slice(1).map((ring) => rasterPoints(ring, coordScale)).filter((ring) => ring !== null);
    contours.push([exterior, holes]);
  }
  return contours;
}

/**
 * `_rasterize_geometry_roi_mask`: OpenCV fill (each exterior, then its holes) in the bounding box of the exteriors,
 * padded by one pixel and clipped to the canvas. An empty ROI has no rows and columns.
 */
export function rasterizeGeometryRoiMask(
  cv: OpenCV, geometry: Geometry | null | undefined, height: number, width: number, coordScale: CoordScale,
): RoiMask | null {
  const contours = geometryRasterContours(geometry, coordScale);
  if (contours.length === 0) return null;
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [exterior] of contours) {
    for (let i = 0; i < exterior.length; i += 2) {
      minX = Math.min(minX, exterior[i]!); maxX = Math.max(maxX, exterior[i]!);
      minY = Math.min(minY, exterior[i + 1]!); maxY = Math.max(maxY, exterior[i + 1]!);
    }
  }
  const x0 = Math.max(0, minX - 1);
  const y0 = Math.max(0, minY - 1);
  const x1 = Math.min(width, maxX + 2);
  const y1 = Math.min(height, maxY + 2);
  if (x0 >= x1 || y0 >= y1) return { y0: 0, y1: 0, x0: 0, x1: 0, mask: new Uint8Array(0) };
  const region = { data: new Uint8Array((y1 - y0) * (x1 - x0)), height: y1 - y0, width: x1 - x0, channels: 1 };
  // `contour - origin` in int32, as NumPy.
  const shift = (points: Int32Array) => points.map((v, i) => v - (i % 2 === 0 ? x0 : y0));
  for (const [exterior, holes] of contours) {
    cv.fillPoly(region, [shift(exterior)], 255);
    for (const hole of holes) cv.fillPoly(region, [shift(hole)], 0);
  }
  return { y0, y1, x0, x1, mask: region.data.map((v) => (v ? 1 : 0)) };
}
