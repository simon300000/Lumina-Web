// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Compute tasks for the legacy SVG parser. Register them in web/src/engine/tasks.ts with a dynamic import.
 * Errors pass through as they are. Geometries are sent as batches, because structuredClone loses their classes:
 * the caller uses `decodeLegacySvg` and `decodeSurfaceSvg`.
 */

import { type TaskContext, transferResult } from "../../engine/tasks.ts";
import { type Geometry, type GeometryBatch, type Polygon, decodeGeometries, encodeGeometries } from "../../wasm/geos.ts";
import {
  type LegacySvgGeometry, type LegacySvgOptions, analyzeLegacySvg, parseSurfaceLegacySvg, surfaceArtworkSource,
  withOpenCv,
} from "./legacy_entry.ts";
import type { LegacyBox, LegacyShape, ParsedSvg } from "./legacy_shapes.ts";

export interface LegacySvgResult extends
  Omit<LegacySvgGeometry, "shapeData" | "clippedShapes" | "silhouette" | "imageVectorizerBounds"> {
  shapeData: Omit<LegacyShape, "poly">[];
  clippedShapes: Omit<LegacySvgGeometry["clippedShapes"][number], "geometry">[];
  /** The shapes, the clipped shapes, the silhouette and the image area. */
  geometries: GeometryBatch;
}

/** Suggested name: "vector.legacy_svg". */
export async function legacySvgWorker(
  { svg, options }: { svg: Uint8Array; options: LegacySvgOptions }, _context: TaskContext,
): Promise<LegacySvgResult> {
  const { shapeData, clippedShapes, silhouette, imageVectorizerBounds, ...rest } =
    await withOpenCv((cv) => analyzeLegacySvg(svg, options, cv));
  return transferResult({
    ...rest,
    shapeData: shapeData.map(({ poly: _poly, ...fields }) => fields),
    clippedShapes: clippedShapes.map(({ geometry: _geometry, ...fields }) => fields),
    geometries: encodeGeometries([
      ...shapeData.map((item) => item.poly), ...clippedShapes.map((item) => item.geometry),
      silhouette, imageVectorizerBounds,
    ]),
  });
}

export function decodeLegacySvg({ geometries, ...result }: LegacySvgResult): LegacySvgGeometry {
  const all = decodeGeometries(geometries);
  const first = result.shapeData.length;
  return {
    ...result,
    shapeData: result.shapeData.map(({ color, ...fields }, index) => ({ poly: all[index]!, color, ...fields })),
    clippedShapes: result.clippedShapes.map((fields, index) => ({ geometry: all[first + index]!, ...fields })),
    silhouette: all[all.length - 2]!,
    imageVectorizerBounds: all[all.length - 1] as Polygon | null,
  };
}

export interface SurfaceSvgResult {
  shapes: Omit<LegacyShape, "poly">[];
  geometries: GeometryBatch;
  scaleFactor: number;
  bbox: LegacyBox;
}

/** Suggested name: "vector.legacy_surface_svg". `svg` is the document of the user. */
export async function legacySurfaceSvgWorker(
  { svg, targetWidthMm }: { svg: Uint8Array; targetWidthMm: number }, _context: TaskContext,
): Promise<SurfaceSvgResult> {
  const [shapes, scaleFactor, bbox] = await withOpenCv((cv) =>
    parseSurfaceLegacySvg(surfaceArtworkSource(svg, targetWidthMm), targetWidthMm, { cv }));
  return transferResult({
    shapes: shapes.map(({ poly: _poly, ...fields }) => fields),
    geometries: encodeGeometries(shapes.map((item) => item.poly)),
    scaleFactor,
    bbox,
  });
}

export function decodeSurfaceSvg({ shapes, geometries, scaleFactor, bbox }: SurfaceSvgResult): ParsedSvg {
  const all = decodeGeometries(geometries) as Geometry[];
  return [shapes.map(({ color, ...fields }, index) => ({ poly: all[index]!, color, ...fields })), scaleFactor, bbox];
}
