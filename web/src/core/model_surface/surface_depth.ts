// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/assembly.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// How much solid material is below the pattern, and whether the cutter for its pocket is free above it.
// Needs `await initGeos()` and `await initManifold()` first.

import { fma } from "../../lib/fma.ts";
import { linspace } from "../../lib/np_math.ts";
import { norm } from "../../lib/np_reduce.ts";
import { argsortStable } from "../../lib/np_sort.ts";
import { formatFixed } from "../../lib/py_builtins.ts";
import { cos, radians } from "../../lib/py_math.ts";
import type { Trimesh } from "../../lib/trimesh.ts";
import {
  type Bounds, type Geometry, GeometryCollection, LineString, MultiLineString, MultiPoint, MultiPolygon, Point, Polygon,
  type PreparedGeometry, withPrepared,
} from "../../wasm/geos.ts";
import { analyzeClosedShells, anyNeedsUnion } from "./cleanup.ts";
import { polygonComponents } from "./footprint.ts";
import { type LocalPoint, LocalTriangles, polygonOf } from "./local_triangles.ts";
import { meshWatertight, takeFaces } from "./mesh_data.ts";
import { ModelSurfaceError, type PlaneFrame, type SurfaceFootprint, type Vec3 } from "./types.ts";
import {
  MODEL_SURFACE_CONCAVITY_UNSUPPORTED, MODEL_SURFACE_THICKNESS_UNKNOWN, getPreparedBooleanMesh,
} from "./validation.ts";

const CUTTER_MAX_EPSILON_MM = 0.02;
/** Chords between staggered float32 STL rim vertices can drift up to 0.6 µm. */
const RIM_TOLERANCE_MM = 6e-4;

export const cutterEpsilonMm = (pocketDepthMm: number | null = null): number =>
  pocketDepthMm === null ? CUTTER_MAX_EPSILON_MM : Math.min(CUTTER_MAX_EPSILON_MM, Math.max(0.002, pocketDepthMm * 0.05));

/** Return the verified outward cutter reach above the fitted plane over `polygon`. */
export const cutterOutwardReachMm = (
  baseMesh: Trimesh, footprint: SurfaceFootprint, polygon: Geometry, pocketDepthMm: number | null = null,
): number => reachOver(selectedTriangles(baseMesh, footprint), polygon, pocketDepthMm);

const reachOver = (selected: LocalTriangles | null, polygon: Geometry, pocketDepthMm: number | null): number =>
  (selected === null ? 0.0 : maxHeightOver(selected, polygon)) + cutterEpsilonMm(pocketDepthMm);

/**
 * Verify that every separate part of the pattern embeds into solid material. On a concave selection the
 * fitted plane can be above a trough, so that the bottom of the pattern would be in air.
 */
export function validatePatternComponentEmbedment(
  baseMesh: Trimesh, footprint: SurfaceFootprint, pocketPolygon: Geometry, embedDepthMm: number,
): void {
  if (!hasValidFaces(footprint, baseMesh)) return;
  const selected = selectedTriangles(baseMesh, footprint);
  const minSupport = cutterEpsilonMm(embedDepthMm);
  for (const component of polygonComponents(pocketPolygon)) {
    const minHeight = selected === null ? null : minHeightOver(selected, component);
    if (minHeight === null) throw new ModelSurfaceError(`${MODEL_SURFACE_CONCAVITY_UNSUPPORTED}: no_surface_support`);
    const localEmbed = embedDepthMm + minHeight;
    if (localEmbed < minSupport - 1e-6) {
      throw new ModelSurfaceError(
        `${MODEL_SURFACE_CONCAVITY_UNSUPPORTED}: pattern=${formatFixed(embedDepthMm, 6)}, ` +
        `min_surface_height=${formatFixed(minHeight, 6)}, local_embed=${formatFixed(localEmbed, 6)}, ` +
        `required_support=${formatFixed(minSupport, 6)}`,
      );
    }
  }
}

/** Whether the footprint names faces and the mesh has all of them. */
const hasValidFaces = ({ face_indices: indices }: SurfaceFootprint, mesh: Trimesh): boolean =>
  indices.length > 0 && indices.every((index) => Number.isInteger(index) && index >= 0 && index < mesh.faceCount);

/** The frame with a unit normal, or null if it has none. */
function unitFrame({ frame }: SurfaceFootprint): PlaneFrame | null {
  const [x, y, z] = frame.normal;
  const length = norm(Float64Array.of(x, y, z));
  return length <= 1e-9 ? null : { ...frame, normal: [x / length, y / length, z / length] };
}

/** The selected faces that are not vertical in the frame, or null if there are none. */
function selectedTriangles(mesh: Trimesh, footprint: SurfaceFootprint): LocalTriangles | null {
  const frame = unitFrame(footprint);
  if (frame === null || !hasValidFaces(footprint, mesh)) return null;
  const triangles = LocalTriangles.fromFaces(frame, mesh.vertices, takeFaces(mesh.faces, footprint.face_indices)).projectable();
  return triangles.count === 0 ? null : triangles;
}

/** Indices for which `accepts` is true, by increasing `key`. */
function sortedCandidates(count: number, accepts: (index: number) => boolean, key: (index: number) => number): number[] {
  const indices: number[] = [];
  for (let index = 0; index < count; index += 1) if (accepts(index)) indices.push(index);
  return Array.from(argsortStable(Float64Array.from(indices, key)), (position) => indices[position]!);
}

const covers = (prepared: PreparedGeometry, geometry: Geometry): boolean => prepared.test("covers", geometry);

/**
 * The highest point of the triangles over `polygon`, at least 0. The height is affine on each triangle, so the
 * maximum is at a vertex of the intersection.
 */
function maxHeightOver(triangles: LocalTriangles, input: Geometry): number {
  const polygon = input.isValid ? input : input.buffer(0);
  if (polygon.isEmpty) return 0.0;
  const { bounds } = polygon;
  const top = (index: number): number => triangles.max[3 * index + 2]!;
  const order = sortedCandidates(
    triangles.count, (index) => top(index) > 1e-6 && triangles.isNear(index, bounds, 1e-7), (index) => -top(index),
  );
  return withPrepared(polygon, (prepared) => {
    let best = 0.0;
    for (const index of order) {
      if (top(index) <= best + 1e-12) break;
      const triangle = triangles.polygon(index);
      if (triangle.isEmpty || !prepared.intersects(triangle)) continue;
      if (covers(prepared, triangle)) return top(index);
      const heights = coordinatesOf(triangle.intersection(polygon)).map(([u, v]) => triangles.heightAt(index, u, v));
      if (heights.length === 0) continue;
      best = Math.max(best, clamp(maximum(heights), triangles.min[3 * index + 2]!, top(index)));
    }
    return best;
  });
}

/** The lowest point of the triangles over `polygon`, or null if none overlaps it with an area. */
function minHeightOver(triangles: LocalTriangles, input: Geometry): number | null {
  const polygon = input.isValid ? input : input.buffer(0);
  if (polygon.isEmpty) return null;
  const { bounds } = polygon;
  const bottom = (index: number): number => triangles.min[3 * index + 2]!;
  const order = sortedCandidates(triangles.count, (index) => triangles.isNear(index, bounds, 1e-7), bottom);
  return withPrepared(polygon, (prepared) => {
    let best: number | null = null;
    for (const index of order) {
      if (best !== null && bottom(index) >= best - 1e-12) break;
      const triangle = triangles.polygon(index);
      if (triangle.isEmpty || !prepared.intersects(triangle)) continue;
      if (covers(prepared, triangle)) return best === null ? bottom(index) : Math.min(best, bottom(index));
      const inter = triangle.intersection(polygon);
      if (inter.isEmpty || inter.area <= 1e-12) continue;
      const heights = coordinatesOf(inter).map(([u, v]) => triangles.heightAt(index, u, v));
      if (heights.length === 0) continue;
      const lowest = clamp(minimum(heights), bottom(index), triangles.max[3 * index + 2]!);
      best = best === null ? lowest : Math.min(best, lowest);
    }
    return best;
  });
}

/** `min(max(value, low), high)`. */
const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);
const minimum = (values: Iterable<number>): number => {
  let result = Infinity;
  for (const value of values) result = Math.min(result, value);
  return result;
};
const maximum = (values: Iterable<number>): number => {
  let result = -Infinity;
  for (const value of values) result = Math.max(result, value);
  return result;
};

/** All coordinates of a geometry. */
function coordinatesOf(geometry: Geometry): (readonly [number, number])[] {
  if (geometry.isEmpty) return [];
  if (geometry instanceof Point) return [[geometry.x, geometry.y]];
  if (geometry instanceof LineString) return [...geometry.coords];
  if (geometry instanceof Polygon) return [geometry.exterior, ...geometry.interiors].flatMap((ring) => [...ring.coords]);
  return partsOf(geometry).flatMap(coordinatesOf);
}

/** A point inside the geometry, then all its coordinates. */
const probesOf = (geometry: Geometry): (readonly [number, number])[] => {
  const inner = geometry.representativePoint();
  return [[inner.x, inner.y], ...coordinatesOf(geometry)];
};

const partsOf = (geometry: Geometry): readonly Geometry[] =>
  geometry instanceof MultiPolygon || geometry instanceof MultiLineString || geometry instanceof MultiPoint ||
    geometry instanceof GeometryCollection ? geometry.geoms : [];

/** Uniform grid over `bounds` that finds the triangles near a point. */
class GridIndex2D {
  private readonly minU: number;
  private readonly minV: number;
  private readonly inverseU: number;
  private readonly inverseV: number;
  private readonly size: number;
  private readonly cells: (number[] | undefined)[] = [];
  /** Triangles in more than 64 cells. Every query returns them. */
  private readonly large: number[] = [];

  constructor(triangles: LocalTriangles, [minU, minV, maxU, maxV]: Bounds) {
    const pad = 1e-3;
    this.minU = minU - pad;
    this.minV = minV - pad;
    const { min, max } = triangles;
    const margin = (index: number): number => Math.max(
      2e-4, 2e-4 * Math.max(max[3 * index]! - min[3 * index]!, max[3 * index + 1]! - min[3 * index + 1]!),
    );
    const active: number[] = [];
    for (let index = 0; index < triangles.count; index += 1) {
      if (triangles.isNear(index, [this.minU, this.minV, maxU + pad, maxV + pad], margin(index))) active.push(index);
    }
    this.size = Math.max(1, Math.min(64, Math.trunc(Math.sqrt(active.length))));
    this.inverseU = this.size / Math.max(maxU + pad - this.minU, 1e-6);
    this.inverseV = this.size / Math.max(maxV + pad - this.minV, 1e-6);
    for (const index of active) {
      const extra = margin(index);
      const [firstU, firstV] = this.cellAt(min[3 * index]! - extra, min[3 * index + 1]! - extra);
      const [lastU, lastV] = this.cellAt(max[3 * index]! + extra, max[3 * index + 1]! + extra);
      if ((lastU - firstU + 1) * (lastV - firstV + 1) > 64) {
        this.large.push(index);
        continue;
      }
      for (let v = firstV; v <= lastV; v += 1) {
        for (let u = firstU; u <= lastU; u += 1) (this.cells[v * this.size + u] ??= []).push(index);
      }
    }
  }

  private cellAt(u: number, v: number): [number, number] {
    return [
      clamp(Math.floor((u - this.minU) * this.inverseU), 0, this.size - 1),
      clamp(Math.floor((v - this.minV) * this.inverseV), 0, this.size - 1),
    ];
  }

  query(u: number, v: number): readonly number[] {
    const [cellU, cellV] = this.cellAt(u, v);
    const found = this.cells[cellV * this.size + cellU] ?? [];
    return this.large.length === 0 ? found : [...found, ...this.large];
  }
}

type Hit = "hit" | "grazing" | "no_entry" | "no_exit";

/** The selected faces of the original mesh as a height field over the plane. */
class SelectedSurface {
  readonly minHeight: number;
  readonly maxHeight: number;
  private readonly grid: GridIndex2D;

  constructor(readonly triangles: LocalTriangles, private readonly bounds: Bounds) {
    this.minHeight = minimum(triangles.min.filter((_, index) => index % 3 === 2));
    this.maxHeight = maximum(triangles.max.filter((_, index) => index % 3 === 2));
    this.grid = new GridIndex2D(triangles, bounds);
  }

  /** The triangles at a point with their weights. Points outside the bounds are compared with every triangle. */
  hits(u: number, v: number, tolerance: number): { index: number; alpha: number; beta: number }[] {
    return this.collect(this.grid.query(u, v), u, v, tolerance);
  }

  hitsAnywhere(u: number, v: number, tolerance: number): { index: number; alpha: number; beta: number }[] {
    const [minU, minV, maxU, maxV] = this.bounds;
    if (minU <= u && u <= maxU && minV <= v && v <= maxV) return this.hits(u, v, tolerance);
    return this.collect(Array.from({ length: this.triangles.count }, (_, index) => index), u, v, tolerance);
  }

  private collect(
    candidates: readonly number[], u: number, v: number, tolerance: number,
  ): { index: number; alpha: number; beta: number }[] {
    const found: { index: number; alpha: number; beta: number }[] = [];
    for (const index of candidates) {
      const [alpha, beta] = this.triangles.barycentric(index, u, v);
      if (alpha >= -tolerance && beta >= -tolerance && alpha + beta <= 1.0 + tolerance) found.push({ index, alpha, beta });
    }
    return found;
  }

  /** The height at a point, or why there is none. */
  lookup(u: number, v: number): number | "grazing" | "no_entry" {
    const inside = this.hits(u, v, 1e-6);
    if (inside.length > 0) {
      return maximum(inside.map(({ index, alpha, beta }) => this.triangles.interpolate(index, alpha, beta)));
    }
    return this.hits(u, v, 1e-4).length > 0 ? "grazing" : "no_entry";
  }

  /** The height at a point. At a seam it is the height of the nearest edge, and 0 outside the surface. */
  heightNear(u: number, v: number): number {
    const height = this.lookup(u, v);
    if (typeof height === "number") return height;
    const near = this.hits(u, v, 1e-3);
    if (near.length === 0) return 0.0;
    return maximum(near.map(({ index, alpha, beta }) => {
      const a = clamp(alpha, 0.0, 1.0);
      const b = clamp(beta, 0.0, 1.0);
      const sum = a + b;
      return sum > 1.0 ? this.triangles.interpolate(index, a / sum, b / sum) : this.triangles.interpolate(index, a, b);
    }));
  }
}

/** Clip a triangle to `w <= wMax`. */
function clipToMaxHeight(points: readonly LocalPoint[], wMax: number): LocalPoint[] {
  return points.flatMap((a, index) => {
    const b = points[(index + 1) % points.length]!;
    const out: LocalPoint[] = a[2] <= wMax ? [a] : [];
    if ((a[2] <= wMax) !== (b[2] <= wMax)) {
      const dw = b[2] - a[2];
      const t = Math.abs(dw) <= 1e-15 ? 0.0 : clamp((wMax - a[2]) / dw, 0.0, 1.0);
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), wMax]);
    }
    return out;
  });
}

/** The inside of a polygon without a narrow band at its boundary, for clipping vertical walls. */
class PolygonInterior {
  private inner: Geometry | null = null;
  private guard: Geometry | null = null;

  constructor(private readonly polygon: Geometry, private readonly inset: number) {}

  clip(segment: LineString): Geometry | null {
    this.inner ??= this.polygon.buffer(-this.inset);
    let clipped: Geometry;
    if (!this.inner.isEmpty && this.inner.area > 0.0) {
      clipped = segment.intersection(this.inner);
    } else {
      if (!segment.intersects(this.polygon)) return null;
      this.guard ??= this.polygon.boundary!.buffer(1e-6);
      clipped = segment.intersection(this.polygon).difference(this.guard);
    }
    return clipped.isEmpty || clipped.length <= 1e-5 ? null : clipped;
  }
}

const lineSegments = (geometry: Geometry): [number, number, number, number][] => {
  if (geometry.isEmpty) return [];
  if (!(geometry instanceof LineString)) return partsOf(geometry).flatMap(lineSegments);
  const { coords } = geometry;
  return coords.slice(1).map(([x, y], index) => [...coords[index]!, x, y] as [number, number, number, number]);
};

/**
 * Points along a vertical wall inside the polygon with the lowest and highest `w` of the wall there. They
 * include the ends, the corners of the wall and the middle between them, so that a corner that is only a
 * point cannot hide the higher part next to it.
 */
function* wallSamples(
  wall: readonly LocalPoint[], interior: PolygonInterior,
): Generator<{ u: number; v: number; low: number; high: number }> {
  let ends: [LocalPoint, LocalPoint] | null = null;
  let longest = 0.0;
  wall.forEach((a, index) => {
    for (const b of wall.slice(index + 1)) {
      const du = b[0] - a[0];
      const dv = b[1] - a[1];
      const squared = du * du + dv * dv;
      if (squared > longest) {
        longest = squared;
        ends = [a, b];
      }
    }
  });
  if (ends === null || longest <= 1e-12) return;
  const [start, end] = ends as [LocalPoint, LocalPoint];
  const inside = interior.clip(new LineString([[start[0], start[1]], [end[0], end[1]]]));
  if (inside === null) return;
  const length = Math.sqrt(longest);
  const directionU = (end[0] - start[0]) / length;
  const directionV = (end[1] - start[1]) / length;
  const along = (u: number, v: number): number => (u - start[0]) * directionU + (v - start[1]) * directionV;
  const corners = wall.map(([u, v]) => along(u, v));

  for (const [x0, y0, x1, y1] of lineSegments(inside)) {
    if ((x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0) <= 1e-12) continue;
    const a = along(x0, y0);
    const b = along(x1, y1);
    const low = a <= b ? a : b;
    const high = a <= b ? b : a;
    if (high - low <= 1e-9) continue;
    const stops: number[] = [];
    for (const stop of [low, high, ...corners.filter((s) => low + 1e-9 < s && s < high - 1e-9)].sort((p, q) => p - q)) {
      if (stops.length === 0 || stop - stops.at(-1)! > 1e-9) stops.push(stop);
    }
    const positions = stops.flatMap((stop, index) =>
      (index + 1 < stops.length ? [stop, 0.5 * (stop + stops[index + 1]!)] : [stop]));
    for (const s of positions) {
      const heights = wall.flatMap((point, index) => {
        const next = wall[(index + 1) % wall.length]!;
        const sa = corners[index]!;
        const sb = corners[(index + 1) % wall.length]!;
        const found: number[] = Math.abs(sa - s) <= 1e-7 ? [point[2]] : [];
        if ((sa - s) * (sb - s) < 0.0 && Math.abs(sb - sa) > 1e-15) {
          found.push(point[2] + ((s - sa) / (sb - sa)) * (next[2] - point[2]));
        }
        return found;
      });
      if (heights.length === 0) continue;
      yield {
        u: start[0] + s * directionU, v: start[1] + s * directionV, low: Math.min(...heights), high: Math.max(...heights),
      };
    }
  }
}

/** Interior points of the pattern: one in each part, the centroid, and a grid of 4 by 4. */
function sampleCoordinates(polygon: Geometry): [number, number][] {
  const samples: [number, number][] = [];
  const add = (x: number, y: number): void => {
    if (!samples.some(([u, v]) => (x - u) * (x - u) + (y - v) * (y - v) <= 1e-18)) samples.push([x, y]);
  };
  for (const component of polygonComponents(polygon)) {
    const inner = component.representativePoint();
    add(inner.x, inner.y);
  }
  const [minX, minY, maxX, maxY] = polygon.bounds;
  withPrepared(polygon, (prepared) => {
    const { centroid } = polygon;
    if (prepared.contains(centroid)) add(centroid.x, centroid.y);
    for (const x of linspace(minX, maxX, 6).slice(1, -1)) {
      for (const y of linspace(minY, maxY, 6).slice(1, -1)) if (prepared.contains(new Point(x, y))) add(x, y);
    }
  });
  return samples;
}

/**
 * Faces of the rebuilt mesh that are on the original selected surface. This is needed only after a boolean
 * union made new triangles. All other faces of the same shell, such as a part that hangs over the surface,
 * stay unmarked and must be outside the cutter.
 */
function rebuiltSelectedFaces(
  triangles: LocalTriangles, normalW: Float64Array, polygon: Geometry, surface: SelectedSurface | null,
): Uint8Array {
  const heightTolerance = 2e-4;
  const matched = new Uint8Array(triangles.count);
  if (surface === null) {
    return matched.map((_, index) => Number(normalW[index]! > 0.5 &&
      triangles.min[3 * index + 2]! >= -heightTolerance && triangles.max[3 * index + 2]! <= heightTolerance));
  }
  const minDot = cos(radians(0.5));
  const { bounds } = polygon;
  withPrepared(polygon, (prepared) => {
    for (let index = 0; index < triangles.count; index += 1) {
      if (!(normalW[index]! > 0.5) || !triangles.isNear(index, bounds, 1e-6) ||
        triangles.max[3 * index + 2]! < surface.minHeight - heightTolerance ||
        triangles.min[3 * index + 2]! > surface.maxHeight + heightTolerance) continue;
      const normal = localNormal(triangles, index);
      if (normal === null) continue;
      const isMatch = matchProbes(triangles, index, polygon, prepared).every(([u, v, w]) =>
        surface.hitsAnywhere(u, v, 1e-6).some(({ index: other, alpha, beta }) => {
          if (Math.abs(surface.triangles.interpolate(other, alpha, beta) - w) > heightTolerance) return false;
          const [x, y, z] = localNormal(surface.triangles, other) ?? [0, 0, 0];
          return (normal[0] * x + normal[1] * y) + normal[2] * z >= minDot;
        }));
      if (isMatch) matched[index] = 1;
    }
  });
  return matched;
}

/** Points of a triangle that must be on the selected surface, taken from its part inside the polygon if it has one. */
function matchProbes(
  triangles: LocalTriangles, index: number, polygon: Geometry, prepared: PreparedGeometry,
): LocalPoint[] {
  if (Math.abs(triangles.determinants[index]!) > 1e-12) {
    const triangle = triangles.polygon(index);
    if (!triangle.isEmpty && prepared.intersects(triangle)) {
      const clip = covers(prepared, triangle) ? triangle : triangle.intersection(polygon);
      if (!clip.isEmpty && clip.area > 1e-9) {
        return probesOf(clip).map(([u, v]) => [
          u, v, clamp(triangles.heightAt(index, u, v), triangles.min[3 * index + 2]!, triangles.max[3 * index + 2]!),
        ]);
      }
    }
  }
  const points = triangles.points(index);
  const center = [0, 1, 2].map((axis) => (points[0][axis]! + points[1][axis]! + points[2][axis]!) / 3.0) as [number, number, number];
  return [center, ...points.map((point) =>
    point.map((value, axis) => 0.9 * value + 0.1 * center[axis]!) as [number, number, number])];
}

function localNormal(triangles: LocalTriangles, index: number): Vec3 | null {
  const [a, b, c] = triangles.points(index);
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
  const x = e1[1] * e2[2] - e1[2] * e2[1];
  const y = e1[2] * e2[0] - e1[0] * e2[2];
  const z = e1[0] * e2[1] - e1[1] * e2[0];
  const length = Math.sqrt((x * x + y * y) + z * z);
  return length <= 1e-12 ? null : [x / length, y / length, z / length];
}

/** Reject every face that is not selected and reaches into the space that the cutter needs above the surface. */
function checkCutterOutwardInterference(
  triangles: LocalTriangles, polygon: Geometry, selected: Uint8Array, surface: SelectedSurface | null, reachMm: number,
): void {
  const tolerance = 1e-5;
  const top = reachMm + 1e-5;
  const minHeight = surface?.minHeight ?? 0.0;
  const heightNear = (u: number, v: number): number => surface?.heightNear(u, v) ?? 0.0;
  const { bounds } = polygon;
  const interior = new PolygonInterior(polygon, 1e-4);
  withPrepared(polygon, (prepared) => {
    for (let index = 0; index < triangles.count; index += 1) {
      const minW = triangles.min[3 * index + 2]!;
      const maxW = triangles.max[3 * index + 2]!;
      if (selected[index] === 1 || !(maxW > minHeight + tolerance) || !(minW < top) ||
        !triangles.isNear(index, bounds, 1e-6)) continue;
      const points = triangles.points(index);
      const clipped = maxW <= top ? points : clipToMaxHeight(points, top);
      if (clipped.length < 3 || Math.max(...clipped.map((point) => point[2])) <= minHeight + tolerance) continue;
      if (Math.abs(triangles.determinants[index]!) > 1e-9) {
        const inter = clipToPolygon(polygonOf(clipped), polygon, prepared, 1e-9);
        if (inter === null) continue;
        for (const [u, v] of probesOf(inter)) {
          const height = clamp(triangles.heightAt(index, u, v), minW, Math.min(maxW, top));
          if (height > heightNear(u, v) + tolerance && height <= top) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
        }
      } else {
        for (const { u, v, low, high } of wallSamples(clipped, interior)) {
          if (high > heightNear(u, v) + tolerance && low < top) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
        }
      }
    }
  });
}

/** The part of a projected triangle in the polygon, or null if its area is at most `minArea`. */
function clipToPolygon(part: Polygon, polygon: Geometry, prepared: PreparedGeometry, minArea: number): Geometry | null {
  const valid = part.isValid ? part : part.buffer(0);
  if (valid.isEmpty || valid.area <= minArea || !prepared.intersects(valid)) return null;
  const inter = covers(prepared, valid) ? valid : valid.intersection(polygon);
  return inter.isEmpty || inter.area <= minArea ? null : inter;
}

/** The smallest thickness between the selected surface and any back or cavity face, at most `upperBoundMm`. */
function exactMinBackWallDepthMm(
  triangles: LocalTriangles, normalW: Float64Array, polygon: Geometry, isSkipped: (index: number) => boolean,
  surface: SelectedSurface | null, upperBoundMm: number,
): number {
  let minDepth = upperBoundMm;
  if (minDepth <= 0.0) return 0.0;
  const maxHeight = surface?.maxHeight ?? 0.0;
  const heightNear = (u: number, v: number): number => surface?.heightNear(u, v) ?? 0.0;
  const floor = Math.min(surface?.minHeight ?? 0.0, 0.0);
  const { bounds } = polygon;
  const top = (index: number): number => triangles.max[3 * index + 2]!;
  // The highest back faces first: they can give the smallest depth.
  const order = sortedCandidates(triangles.count, (index) =>
    normalW[index]! <= 1e-7 && triangles.min[3 * index + 2]! <= maxHeight + 1e-6 && floor - top(index) < minDepth - 1e-12 &&
    triangles.isNear(index, bounds, 1e-6) && !isSkipped(index), (index) => -top(index));
  const interior = new PolygonInterior(polygon, RIM_TOLERANCE_MM);
  return withPrepared(polygon, (prepared) => {
    for (const index of order) {
      const maxW = top(index);
      if (floor - maxW >= minDepth - 1e-12) break;
      const minW = triangles.min[3 * index + 2]!;
      const slope = normalW[index]!;
      const points = triangles.points(index);
      const clipped = maxW <= maxHeight + 1e-6 ? points : clipToMaxHeight(points, maxHeight + 1e-6);
      // A long wall can have a real taper even at a near-vertical angle.
      const isNearVertical = Math.abs(slope) <= 1e-3 && Math.abs(slope) * (maxW - minW) <= RIM_TOLERANCE_MM;
      if (slope < -1e-7 && !isNearVertical && Math.abs(triangles.determinants[index]!) > 2e-10) {
        if (clipped.length < 3) continue;
        const inter = clipToPolygon(polygonOf(clipped), polygon, prepared, 1e-10);
        if (inter === null) continue;
        for (const [u, v] of probesOf(inter)) {
          const back = clamp(triangles.heightAt(index, u, v), minW, maxW);
          const front = heightNear(u, v);
          if (back > front + 1e-6) continue;
          minDepth = Math.min(minDepth, Math.max(0.0, Math.min(front, 0.0) - back));
          if (minDepth <= 0.0) return 0.0;
        }
      } else if (minW < maxHeight - 1e-6) {
        if (clipped.length < 3) continue;
        for (const { u, v, low, high } of wallSamples(clipped, interior)) {
          const front = heightNear(u, v);
          if (low >= front - 1e-6 || high > front + 1e-6) continue;
          minDepth = Math.min(minDepth, Math.max(0.0, Math.min(front, 0.0) - high));
          if (minDepth <= 0.0) return 0.0;
        }
      }
    }
    return Math.max(0.0, minDepth);
  });
}

/** einsum("ij,ij->i") of one row of three: values 0 and 2 (fused), then value 1. */
const dot3 = (a: Vec3, b: Vec3): number => fma(a[2], b[2], a[0] * b[0]) + a[1] * b[1];
const cross3 = (a: Vec3, b: Vec3): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const subtract3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/**
 * Pair the selected surface entry with its first exit, or tell why there is none. Signed distances allow the
 * actual surface on either side of the fitted plane. The winding separates entering solid from leaving it.
 * `isSelected` is null if the faces of the surface are not known.
 */
export function traceSurfaceRayDepth(
  mesh: Trimesh, candidates: Iterable<number>, origin: Vec3, direction: Vec3, isSelected: Uint8Array | null,
  { entryToleranceMm = 0.02, expectedEntryMm = 0.0, minOverhangClearanceMm = null }: {
    entryToleranceMm?: number; expectedEntryMm?: number; minOverhangClearanceMm?: number | null;
  } = {},
): { status: "hit"; depthMm: number } | { status: Exclude<Hit, "hit"> } {
  const ceiling = minOverhangClearanceMm === null ? null : -Math.max(entryToleranceMm, minOverhangClearanceMm);
  const entries: number[] = [];
  const nearEntries: number[] = [];
  const otherEntries: number[] = [];
  const exits: number[] = [];
  const nearExits: number[] = [];
  const corner = (face: number, index: number): Vec3 => {
    const vertex = 3 * mesh.faces[3 * face + index]!;
    return [mesh.vertices[vertex]!, mesh.vertices[vertex + 1]!, mesh.vertices[vertex + 2]!];
  };
  for (const face of candidates) {
    const first = corner(face, 0);
    const edgeA = subtract3(corner(face, 1), first);
    const edgeB = subtract3(corner(face, 2), first);
    const directionCrossB = cross3(direction, edgeB);
    const determinant = dot3(edgeA, directionCrossB);
    if (!(Math.abs(determinant) > 1e-10)) continue;
    const inverse = 1.0 / determinant;
    const delta = subtract3(origin, first);
    const deltaCrossA = cross3(delta, edgeA);
    const u = inverse * dot3(delta, directionCrossB);
    const v = inverse * dot3(direction, deltaCrossA);
    const distance = inverse * dot3(edgeB, deltaCrossA);
    const isWithin = (margin: number): boolean => u >= -margin && v >= -margin && u + v <= 1.0 + margin;
    if (!Number.isFinite(distance) || !isWithin(1e-5)) continue;
    const isInside = isWithin(1e-9);
    if (determinant < 0.0) {
      nearExits.push(distance);
      if (isInside) exits.push(distance);
    } else if (isSelected === null || isSelected[face] === 1) {
      nearEntries.push(distance);
      if (isInside) entries.push(distance);
    } else if (isInside) otherEntries.push(distance);
  }

  const firstExit = (entry: number): number => minimum(exits.filter((distance) => distance >= entry - 1e-9));
  /** Whether the solid that starts at `other` contains the surface or is too close above it. */
  const blocks = (exit: number, surface: number): boolean =>
    exit > surface - entryToleranceMm || (ceiling !== null && exit > ceiling);
  const missingExit = (entry: number): { status: Exclude<Hit, "hit"> } =>
    ({ status: nearExits.some((distance) => distance >= entry - 1e-5) ? "grazing" : "no_exit" });
  const isTooHigh = (entry: number): boolean => ceiling !== null && entry < ceiling - 1e-6;
  if (entries.length === 0) return { status: nearEntries.length > 0 ? "grazing" : "no_entry" };

  let entry: number | null = null;
  if (isSelected !== null) {
    entry = minimum(entries);
    if (Math.abs(entry - expectedEntryMm) > entryToleranceMm || isTooHigh(entry)) return { status: "no_entry" };
    for (const other of otherEntries) {
      if (other >= entry - entryToleranceMm) continue;
      const exit = firstExit(other);
      if (exit !== Infinity && blocks(exit, entry)) return { status: "no_entry" };
    }
    if (firstExit(entry) === Infinity) return missingExit(entry);
  } else {
    // Skip separate solids beyond the reach of the cutter and take the entry at the expected height.
    for (const candidate of entries.sort((a, b) => a - b)) {
      const exit = firstExit(candidate);
      if (exit === Infinity) return missingExit(candidate);
      if (candidate < expectedEntryMm - entryToleranceMm) {
        if (blocks(exit, expectedEntryMm)) return { status: "no_entry" };
        continue;
      }
      if (candidate > expectedEntryMm + entryToleranceMm || isTooHigh(candidate)) return { status: "no_entry" };
      entry = candidate;
      break;
    }
    if (entry === null) {
      const isGrazing = nearEntries.some((distance) => distance >= expectedEntryMm - entryToleranceMm - 1e-5 &&
        distance <= expectedEntryMm + entryToleranceMm + 1e-5);
      return { status: isGrazing ? "grazing" : "no_entry" };
    }
  }
  // Exclude empty space above the true surface and material above an inset fitted plane. The overlay is
  // embedded starting at that fitted plane.
  const exit = firstExit(entry);
  return { status: "hit", depthMm: exit - entry > 1e-6 ? Math.max(0.0, exit - Math.max(entry, 0.0)) : 0.0 };
}

/** The mesh that the pocket is cut from, and which of its faces are selected (null if that is not known). */
function traceMeshOf(baseMesh: Trimesh, footprint: SurfaceFootprint): { mesh: Trimesh; isSelected: Uint8Array | null } {
  let mesh = baseMesh;
  let faces: readonly number[] | null = footprint.face_indices.length > 0 ? footprint.face_indices : null;
  if (baseMesh.faceCount > 0 && meshWatertight(baseMesh).isWatertight) {
    const analysis = analyzeClosedShells(baseMesh);
    if (analysis.status === "ok" && anyNeedsUnion(analysis)) {
      const prepared = getPreparedBooleanMesh(baseMesh);
      mesh = prepared.mesh;
      const { faceMap } = prepared;
      if (faces !== null && faceMap !== null) {
        const mapped = faces.map((face) => (Number.isInteger(face) ? faceMap[face] ?? -1 : -1));
        faces = mapped.every((face) => face >= 0) ? mapped : null;
      }
    }
  }
  if (faces === null) return { mesh, isSelected: null };
  const isSelected = new Uint8Array(mesh.faceCount);
  for (const face of faces) {
    if (!Number.isInteger(face) || face < 0 || face >= mesh.faceCount) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
    isSelected[face] = 1;
  }
  return { mesh, isSelected };
}

/** For every face the component of its unit normal along each direction. Faces without an area have 0. */
function normalComponents(mesh: Trimesh, directions: readonly Vec3[]): Float64Array[] {
  const out = directions.map(() => new Float64Array(mesh.faceCount));
  const { vertices, faces } = mesh;
  const edge = (from: number, to: number): Vec3 =>
    [vertices[to]! - vertices[from]!, vertices[to + 1]! - vertices[from + 1]!, vertices[to + 2]! - vertices[from + 2]!];
  for (let face = 0; face < mesh.faceCount; face += 1) {
    const first = 3 * faces[3 * face]!;
    const [x, y, z] = cross3(edge(first, 3 * faces[3 * face + 1]!), edge(first, 3 * faces[3 * face + 2]!));
    const length = Math.sqrt((x * x + y * y) + z * z);
    if (!(length > 1e-12)) continue;
    directions.forEach((direction, index) => {
      out[index]![face] = ((x * direction[0] + y * direction[1]) + z * direction[2]) / length;
    });
  }
  return out;
}

/** The direction of the summed normals of the selected faces, or null if they have none. */
function meanNormal(mesh: Trimesh, faceIndices: readonly number[]): Vec3 | null {
  const { vertices } = mesh;
  const faces = takeFaces(mesh.faces, faceIndices);
  const sum: [number, number, number] = [0, 0, 0];
  for (let at = 0; at < faces.length; at += 3) {
    const [a, b, c] = [0, 1, 2].map((corner): Vec3 => {
      const vertex = 3 * faces[at + corner]!;
      return [vertices[vertex]!, vertices[vertex + 1]!, vertices[vertex + 2]!];
    }) as [Vec3, Vec3, Vec3];
    const [x, y, z] = cross3(subtract3(b, a), subtract3(c, a));
    if (!(Math.sqrt((x * x + y * y) + z * z) > 1e-12)) continue;
    sum[0] += x;
    sum[1] += y;
    sum[2] += z;
  }
  const length = Math.sqrt((sum[0] * sum[0] + sum[1] * sum[1]) + sum[2] * sum[2]);
  return length > 1e-12 ? [sum[0] / length, sum[1] / length, sum[2] / length] : null;
}

/**
 * The thickness of the solid below the pattern, measured from the fitted plane. `polygon` is the pocket; without
 * it the whole footprint is measured. An unclear result gives the error `model_surface_thickness_unknown`.
 */
export function availableSurfaceDepthMm(
  baseMesh: Trimesh, footprint: SurfaceFootprint,
  { pocketDepthMm = null, polygon = null }: { pocketDepthMm?: number | null; polygon?: Geometry | null } = {},
): number {
  const frame = unitFrame(footprint);
  if (baseMesh.vertexCount === 0 || frame === null) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
  let target: Geometry = polygon ?? new Polygon(footprint.outer, footprint.holes);
  if (!target.isValid) target = target.buffer(0);
  if (target.isEmpty) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
  const samples = sampleCoordinates(target);

  const selected = selectedTriangles(baseMesh, footprint);
  const surface = selected === null ? null : new SelectedSurface(selected, target.bounds);
  const reachMm = reachOver(selected, target, pocketDepthMm);
  const { mesh, isSelected } = traceMeshOf(baseMesh, footprint);
  const triangles = LocalTriangles.fromFaces(frame, mesh.vertices, mesh.faces);
  const grid = new GridIndex2D(triangles, target.bounds);

  const { origin, normal, u_axis: uAxis, v_axis: vAxis } = frame;
  const inward: Vec3 = [-normal[0], -normal[1], -normal[2]];
  const trace = (u: number, v: number): ReturnType<typeof traceSurfaceRayDepth> => {
    const height = surface?.lookup(u, v) ?? null;
    if (typeof height === "string") return { status: height };
    const point = [0, 1, 2].map((axis) =>
      (origin[axis]! + uAxis[axis]! * u) + vAxis[axis]! * v) as [number, number, number];
    return traceSurfaceRayDepth(mesh, grid.query(u, v), point, inward, isSelected, {
      entryToleranceMm: surface === null ? 0.02 : 0.002,
      expectedEntryMm: height === null ? 0.0 : -height,
      minOverhangClearanceMm: reachMm,
    });
  };

  const depths: number[] = [];
  for (const [u, v] of samples) {
    let results = [trace(u, v)];
    if (results[0]!.status === "grazing") {
      // The ray hit an edge: use the points next to it.
      results = ([[1e-4, 0.0], [-1e-4, 0.0], [0.0, 1e-4], [0.0, -1e-4]] as const)
        .map(([du, dv]) => new Point(u + du, v + dv))
        .filter((point) => target.contains(point))
        .map((point) => trace(point.x, point.y));
    }
    if (results.some(({ status }) => status === "no_exit")) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
    const found = results.flatMap((result) => (result.status === "hit" ? [result.depthMm] : []));
    // Every sample must have a clear result.
    if (found.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
    depths.push(minimum(found));
  }
  if (depths.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
  const rayDepth = minimum(depths);

  const surfaceNormal = polygon === null && hasValidFaces(footprint, baseMesh)
    ? meanNormal(baseMesh, footprint.face_indices) : null;
  const [normalW, normalToSurface] = normalComponents(mesh, surfaceNormal === null ? [normal] : [normal, surfaceNormal]);
  const selectedFaces = isSelected ?? rebuiltSelectedFaces(triangles, normalW!, target, surface);
  checkCutterOutwardInterference(triangles, target, selectedFaces, surface, reachMm);
  const isSkipped = (index: number): boolean =>
    selectedFaces[index] === 1 || (normalToSurface !== undefined && normalToSurface[index]! >= -1e-7);
  return Math.min(rayDepth, exactMinBackWallDepthMm(triangles, normalW!, target, isSkipped, surface, rayDepth));
}
