// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_geometry.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Shared contour vectorization, frame clearance and physical wall measurements of cloisonné designs.
 * Coordinates are mm with Y up; image rows go down. Call `await initGeos()` first.
 */

import { rint } from "../lib/np_round.ts";
import { pyRoundInt } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";
import {
  type Geometry, LineString, Polygon, clipByRect, getParts, lineMerge, polygonize, unionAll,
  withPrepared, withSTRtree,
} from "../wasm/geos.ts";
import { DIST_L2, DIST_MASK_PRECISE, type OpenCV } from "../wasm/opencv.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";

/** Region numbers of an image, row by row. 0 is outside. */
export interface LabelImage {
  readonly data: Int32Array;
  readonly height: number;
  readonly width: number;
}

/**
 * `_edge_runs`: one line per straight run of pixel edges between different labels, joined. With `exterior`, the edges
 * between a label and 0, else those between two labels.
 */
export function edgeRuns({ data, height, width }: LabelImage, pitch: number, exterior: boolean): Geometry {
  const segments: LineString[] = [];
  for (const isVertical of [false, true]) {
    const [lines, length] = isVertical ? [width, height] : [height, width];
    const [lineStep, step] = isVertical ? [1, width] : [width, 1];
    for (let line = 0; line <= lines; line++) {
      let start = -1;
      for (let at = 0; at <= length; at++) {
        let isEdge = false;
        if (at < length) {
          const after = line * lineStep + at * step;
          const a = line > 0 ? data[after - lineStep]! : 0;
          const b = line < lines ? data[after]! : 0;
          isEdge = a !== b && (a === 0 || b === 0) === exterior;
        }
        if (isEdge === start >= 0) continue;
        if (isEdge) {
          start = at;
          continue;
        }
        segments.push(new LineString(isVertical
          ? Float64Array.of(line * pitch, (height - start) * pitch, line * pitch, (height - at) * pitch)
          : Float64Array.of(start * pitch, (height - line) * pitch, at * pitch, (height - line) * pitch)));
        start = -1;
      }
    }
  }
  return unionAll(segments);
}

/** `_smooth_chain`: bounded quadratic corner fillets. All arcs that meet at a node keep that node. */
export function smoothChain(line: LineString, pitch: number, width: number): LineString {
  const { xy } = line.simplify(Math.min(pitch * 0.94, width * 0.28)) as LineString;
  const isClosed = line.isRing;
  const count = xy.length / 2 - (isClosed ? 1 : 0);
  if (count < 3) return line;
  const curve: number[] = [xy[0]!, xy[1]!];
  const [first, last] = isClosed ? [0, count - 1] : [1, count - 2];
  for (let corner = first; corner <= last; corner++) {
    // A ring may also meet another arc at its coincident endpoints, so the corner there stays sharp.
    if (isClosed && corner === 0) continue;
    const x = xy[corner * 2]!;
    const y = xy[corner * 2 + 1]!;
    const tangent = (side: number): [number, number] => {
      const dx = xy[side * 2]! - x;
      const dy = xy[side * 2 + 1]! - y;
      const share = Math.min(0.38, (0.65 * width) / Math.max(1e-12, Math.sqrt(dx * dx + dy * dy)));
      return [x + dx * share, y + dy * share];
    };
    const [ax, ay] = tangent(corner - 1);
    const [bx, by] = tangent((corner + 1) % count);
    for (let step = 0; step < 5; step++) {
      const t = step * 0.25;
      const s = 1 - t;
      curve.push(s * s * ax + 2 * t * s * x + t * t * bx, s * s * ay + 2 * t * s * y + t * t * by);
    }
  }
  const end = isClosed ? 0 : (count - 1) * 2;
  curve.push(xy[end]!, xy[end + 1]!);
  const candidate = new LineString(Float64Array.from(curve));
  return candidate.isSimple ? candidate : line;
}

/** `_shared_faces`: one polygon for each connected region, with smooth borders that neighbours share exactly. */
export function sharedFaces(labels: LabelImage, pitch: number, width: number, tolerance = 0): Geometry[] {
  const outer = edgeRuns(labels, pitch, true);
  const inner = edgeRuns(labels, pitch, false);
  // Noding the two sets also cuts inner arcs that end at the silhouette.
  const arcs = getParts(lineMerge(unionAll([outer, inner]))) as LineString[];
  // Arcs of the silhouette stay as they are. At a vertex with two arcs they cannot change sides without a third one.
  const isOuter = withPrepared(outer, (prepared) =>
    prepared.test("covers", arcs.map((arc) => arc.interpolate(0.5, true))));
  const curves = arcs.map((arc, index): Geometry =>
    isOuter[index] ? arc : smoothChain(arc, pitch, width).simplify(tolerance));
  // Smoothing must never introduce a crossing. Going back to the original arcs ends at the pixel partition.
  for (;;) {
    checkTaskCancelled();
    const conflicts = new Set<number>();
    withSTRtree(curves, (tree) => {
      for (const predicate of ["crosses", "overlaps"] as const) {
        const [left, right] = tree.query(curves, predicate);
        left.forEach((a, pair) => {
          if (a === right[pair]) return;
          conflicts.add(a);
          conflicts.add(right[pair]!);
        });
      }
    });
    const changed = [...conflicts].filter((index) => curves[index] !== arcs[index]);
    if (changed.length === 0) break;
    for (const index of changed) curves[index] = arcs[index]!;
  }
  return getParts(polygonize(curves));
}

/** `_paint_poly`: scan-convert in local tiles, so that holes cannot overwrite another label. */
export function paintPoly(
  cv: OpenCV, shape: Geometry, grid: { data: Int32Array | Uint8Array; height: number; width: number }, value: number,
  [originX, originY]: readonly [number, number], step: number,
): void {
  for (const polygon of getParts(shape)) {
    if (!(polygon instanceof Polygon) || polygon.isEmpty) continue;
    const rings = polygon.rings.map((ring) => {
      const units = new Int32Array(ring.length);
      for (let at = 0; at < ring.length; at += 2) {
        units[at] = rint(((ring[at]! - originX) / step - 0.5) * 256);
        units[at + 1] = rint(((originY - ring[at + 1]!) / step - 0.5) * 256);
      }
      return units;
    });
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    const corners = rings[0]!;
    for (let at = 0; at < corners.length; at += 2) {
      minX = Math.min(minX, corners[at]!);
      maxX = Math.max(maxX, corners[at]!);
      minY = Math.min(minY, corners[at + 1]!);
      maxY = Math.max(maxY, corners[at + 1]!);
    }
    const x0 = Math.max(0, Math.floor(minX / 256) - 1);
    const y0 = Math.max(0, Math.floor(minY / 256) - 1);
    const x1 = Math.min(grid.width, Math.floor(maxX / 256) + 3);
    const y1 = Math.min(grid.height, Math.floor(maxY / 256) + 3);
    if (x0 >= x1 || y0 >= y1) continue;
    const tile: ImageArray = {
      data: new Uint8Array((y1 - y0) * (x1 - x0)), height: y1 - y0, width: x1 - x0, channels: 1,
    };
    cv.fillPoly(tile, rings, 1, 8, [-x0 * 256, -y0 * 256]);
    for (let y = y0, cell = 0; y < y1; y++) {
      for (let x = x0, at = y * grid.width + x0; x < x1; x++, at++, cell++) {
        if (tile.data[cell] !== 0) grid.data[at] = value;
      }
    }
  }
}

/** `_wire_measure`: the largest thickness of the final wall, and the largest one at a junction, in bounded memory. */
export function wireMeasure(
  cv: OpenCV, wire: Geometry, width: number, nodes: Float64Array,
): [maximum: number, junction: number] {
  const step = width / 24;
  const [x0, y0, x1, y1] = wire.bounds;
  const cols = Math.ceil((x1 - x0) / step) + 4;
  const rows = Math.ceil((y1 - y0) / step) + 4;
  const left = x0 - 2 * step;
  const top = y1 + 2 * step;
  // The inradius is already known to be below 1.1 widths. Two widths of halo keep the nearest background.
  const halo = 48;
  const tileSize = 1536;
  const radius = pyRoundInt((0.7 * width) / step);
  let maximum = 0;
  let junction = 0;
  for (let y = 0; y < rows; y += tileSize) {
    for (let x = 0; x < cols; x += tileSize) {
      checkTaskCancelled();
      const h = Math.min(tileSize, rows - y);
      const w = Math.min(tileSize, cols - x);
      const ox = left + (x - halo) * step;
      const oy = top - (y - halo) * step;
      const tile: ImageArray = {
        data: new Uint8Array((h + 2 * halo) * (w + 2 * halo)), height: h + 2 * halo, width: w + 2 * halo, channels: 1,
      };
      paintPoly(cv, clipByRect(wire, ox, oy - tile.height * step, ox + tile.width * step, oy), tile, 1, [ox, oy], step);
      const { data } = cv.distanceTransform(tile, DIST_L2, DIST_MASK_PRECISE);
      const largest = (inside: ((cell: number) => boolean) | null): number => {
        let result = 0;
        for (let row = 0, cell = 0; row < h; row++) {
          for (let column = 0, at = (row + halo) * tile.width + halo; column < w; column++, at++, cell++) {
            if (data[at]! > result && (inside === null || inside(cell))) result = data[at]!;
          }
        }
        return result * (2 * step);
      };
      maximum = Math.max(maximum, largest(null));
      const local: [number, number][] = [];
      for (let at = 0; at < nodes.length; at += 2) {
        const column = rint((nodes[at]! - (ox + halo * step)) / step - 0.5);
        const row = rint((nodes[at + 1]! - (oy - halo * step)) / -step - 0.5);
        if (column >= -radius && row >= -radius && column < w + radius && row < h + radius) local.push([column, row]);
      }
      if (local.length === 0) continue;
      const mask = cv.mat({ data: new Uint8Array(h * w), height: h, width: w, channels: 1 });
      try {
        for (const point of local) cv.circle(mask, point, radius, 1, -1);
        const { data: near } = mask.toImage();
        junction = Math.max(junction, largest((cell) => near[cell] !== 0));
      } finally {
        mask.free();
      }
    }
  }
  return [maximum, junction];
}

/** `_frame_interior`: keep a full rim outside. Close cutouts share one rim when two walls do not fit between them. */
export function frameInterior(footprint: Geometry, width: number, nozzle: number): Geometry {
  return unionAll((getParts(footprint) as Polygon[]).map((body) => {
    let inside = new Polygon(body.exterior).buffer(-width, { quadSegs: 5 });
    const holes = body.interiors.map((ring) => new Polygon(ring));
    if (holes.length === 0) return inside;
    const rings = holes.map((hole) => hole.exterior);
    const [source, near] = withSTRtree([body.exterior, ...rings], (tree) =>
      tree.query(rings, "dwithin", 2 * width + nozzle));
    const isClose = new Uint8Array(holes.length);
    source.forEach((hole, pair) => { if (near[pair] !== hole + 1) isClose[hole] = 1; });
    holes.forEach((hole, index) => {
      inside = inside.difference(hole.buffer(isClose[index] ? 0 : width, { quadSegs: 5 }));
    });
    return inside;
  }));
}
