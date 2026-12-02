// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Occlusion clipping and the steps after it. */

import { type Geometry, type MaybeGeometry, type STRtree, makeValidIfNeeded, unionAll, withSTRtree } from "../../wasm/geos.ts";
import { unionOccluders } from "./legacy_geometry.ts";
import { isVectorHandledError, normalizeContoursMany } from "./legacy_normalize.ts";
import type { Rgb } from "./legacy_style.ts";
import { log } from "./legacy_support.ts";

/** A shape to clip. */
export interface OcclusionInput {
  poly: MaybeGeometry;
  color: Rgb;
  geometry_normalized?: boolean;
}

/** A visible region. `draw_order` is the index of its shape. */
export interface ClippedShape {
  geometry: Geometry;
  color: Rgb;
  draw_order: number;
  geometry_normalized?: boolean;
}

const handled = <T>(run: () => T, otherwise: (error: Error) => T): T => {
  try {
    return run();
  } catch (error) {
    if (isVectorHandledError(error)) return otherwise(error);
    throw error;
  }
};

/** `_clip_occlusion_result_item`. */
function clipShape(
  item: OcclusionInput, index: number, geometry: Geometry, occluders: readonly Geometry[],
): ClippedShape | null {
  let clipped: Geometry | null = geometry;
  if (occluders.length > 0) {
    const occluder = occluders.length === 1 ? occluders[0]! : unionOccluders(occluders);
    const repair = (value: Geometry): Geometry => (value.isValid ? value : value.buffer(0));
    clipped = handled<Geometry | null>(
      () => geometry.difference(occluder),
      () => handled<Geometry | null>(() => repair(geometry).difference(repair(occluder)), () => null),
    );
  }
  if (clipped === null || clipped.isEmpty) return null;
  clipped = makeValidIfNeeded(clipped);
  if (clipped.isEmpty) return null;
  return {
    geometry: clipped,
    color: item.color,
    draw_order: index,
    geometry_normalized: occluders.length === 0 && Boolean(item.geometry_normalized),
  };
}

/**
 * Upstream uses a thread pool for more than 512 shapes, when a task can use at least two CPUs (the server
 * reports how many tasks share them). Both ways give the same shapes, fields, order and errors. The only
 * difference: when one part of the pool fails, upstream logs a warning and starts again without threads. The
 * port has no threads, but it keeps both ways for the same numbers of shapes, as on a computer that is not
 * busy. `worker_count` is 1 in the warning.
 */
const PARALLEL_MIN_SHAPES = 513;
const QUERY_SIZE = 256;

/** `_try_parallel_clip_occlusion`. */
function clipTogether(
  shapes: readonly OcclusionInput[], orders: readonly number[], geometries: readonly Geometry[], tree: STRtree,
): ClippedShape[] | null {
  if (orders.length < PARALLEL_MIN_SHAPES) return null;
  return handled<ClippedShape[] | null>(() => {
    const candidates = new Map<number, Geometry[]>(orders.map((order) => [order, []]));
    for (let start = 0; start < geometries.length; start += QUERY_SIZE) {
      const [source, found] = tree.query(geometries.slice(start, start + QUERY_SIZE), "intersects");
      source.forEach((index, k) => {
        const order = orders[start + index]!;
        if (orders[found[k]!]! > order) candidates.get(order)!.push(geometries[found[k]!]!);
      });
    }
    return orders.flatMap((order, index) => {
      const clipped = clipShape(shapes[order]!, order, geometries[index]!, candidates.get(order)!);
      return clipped === null ? [] : [clipped];
    });
  }, (error) => {
    log.warning("Parallel vector occlusion unavailable; using serial clipping", {
      event: "vector_occlusion_parallel_failed",
      error_type: error.name,
      error_message: error.message,
      shape_count: shapes.length,
      worker_count: 1,
    });
    return null;
  });
}

/** The serial part of `_clip_occlusion`, from the top shape to the bottom one. */
function clipOneByOne(
  shapes: readonly OcclusionInput[], orders: readonly number[], geometries: readonly Geometry[], tree: STRtree,
): ClippedShape[] {
  const result: ClippedShape[] = [];
  for (let index = orders.length - 1; index >= 0; index -= 1) {
    const order = orders[index]!;
    const geometry = geometries[index]!;
    let filtered = true;
    let found: Int32Array;
    try {
      found = tree.query(geometry, "intersects");
    } catch (error) {
      if (!isVectorHandledError(error)) throw error;
      filtered = false;
      found = handled(() => tree.query(geometry), () => new Int32Array(0));
    }
    const occluders: Geometry[] = [];
    for (const candidate of found) {
      if (orders[candidate]! <= order) continue;
      const occluder = geometries[candidate]!;
      if (filtered || handled(() => occluder.intersects(geometry), () => false)) occluders.push(occluder);
    }
    const clipped = clipShape(shapes[order]!, order, geometry, occluders);
    if (clipped !== null) result.push(clipped);
  }
  return result.reverse();
}

/**
 * `_clip_occlusion`: each shape keeps only what the shapes above it do not cover. The silhouette is the union of
 * all shapes, or null when there are none or the union fails. Upstream only calculates it on request.
 */
export function clipOcclusion(
  shapes: readonly OcclusionInput[], returnSilhouette: boolean,
): { clipped: ClippedShape[]; silhouette: Geometry | null } {
  const orders: number[] = [];
  const geometries: Geometry[] = [];
  shapes.forEach(({ poly }, index) => {
    if (poly === null || poly.isEmpty) return;
    orders.push(index);
    geometries.push(poly);
  });
  if (geometries.length === 0) return { clipped: [], silhouette: null };
  const clipped = withSTRtree(geometries, (tree) =>
    clipTogether(shapes, orders, geometries, tree) ?? clipOneByOne(shapes, orders, geometries, tree));
  const silhouette = returnSilhouette ? handled<Geometry | null>(() => unionAll(geometries), () => null) : null;
  return { clipped, silhouette };
}

/** `_postprocess_clipped_shapes`: normalizes the shapes that were changed. */
export function postprocessClippedShapes<T extends { geometry: MaybeGeometry; geometry_normalized?: boolean }>(
  shapes: readonly T[],
): (T & { geometry: Geometry; geometry_normalized: true })[] {
  const pending = shapes.filter((item) => item.geometry_normalized !== true);
  const normalized = normalizeContoursMany(pending.map((item) => item.geometry));
  let next = 0;
  return shapes.flatMap((item) => {
    const geometry = item.geometry_normalized === true ? item.geometry : normalized[next++]!;
    return geometry === null || geometry.isEmpty ? [] : [{ ...item, geometry, geometry_normalized: true as const }];
  });
}
