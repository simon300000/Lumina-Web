// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/footprint.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Needs `await initGeos()` and `await initManifold()` first.

import { RuntimeError } from "../../engine/errors.ts";
import { cross, dot, matmul, norm, pairwiseSum } from "../../lib/np_reduce.ts";
import { cos, radians } from "../../lib/py_math.ts";
import type { FaceArray, Trimesh, VertexArray } from "../../lib/trimesh.ts";
import {
  type Coordinate, type Geometry, GeometryCollection, MultiPolygon, Polygon, affineTransform, makeValid,
  makeValidIfNeeded, unionAll, withSTRtree,
} from "../../wasm/geos.ts";
import { analyzeClosedShells, anyNeedsUnion } from "./cleanup.ts";
import {
  type UnitNormals, cachedFor, meshAreaFaces, meshUnitNormals, meshWatertight, rowsTimesVector, takeFaces,
} from "./mesh_data.ts";
import {
  ModelSurfaceError, type PlaneFrame, type SurfaceCandidate, type SurfaceFootprint, type Vec2, type Vec3,
} from "./types.ts";
import {
  MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED, MODEL_SURFACE_NO_PLANAR_REGION, getPreparedBooleanMesh,
} from "./validation.ts";

const MICRO_GAP_CLOSE_MM = 1e-4;
const MIN_PHYSICAL_ISLAND_AREA_MM2 = 1e-6;
const MIN_NUMERICAL_HOLE_AREA_MM2 = 1e-9;
const LOCAL_SURFACE_MATCH_TOL_MM = 2e-4;
const LOCAL_NORMAL_MATCH_MIN_DOT = cos(radians(0.5));

/** What the footprint of a mesh with unioned shells needs to know. */
export interface FootprintBooleanContext {
  prepared: Trimesh;
  /** Face of the mesh → face of `prepared`, -1 for a face of a unioned group. */
  faceMap: Int32Array;
  faceToShell: Int32Array;
  /** Shell → faces of the union that it belongs to. */
  rebuiltGroupRanges: ReadonlyMap<number, readonly [number, number]>;
}

function booleanContextOf(mesh: Trimesh): FootprintBooleanContext | null {
  if (mesh.faceCount === 0 || !meshWatertight(mesh).isWatertight) return null;
  const analysis = analyzeClosedShells(mesh);
  if (analysis.status !== "ok" || !anyNeedsUnion(analysis)) return null;
  const { mesh: prepared, faceMap, rebuiltGroupRanges } = getPreparedBooleanMesh(mesh);
  if (faceMap === null) return null;
  const faceToShell = new Int32Array(mesh.faceCount).fill(-1);
  analysis.components.forEach((faces, shell) => {
    for (const face of faces) faceToShell[face] = shell;
  });
  return { prepared, faceMap, faceToShell, rebuiltGroupRanges };
}

/** The context for clipping footprints, or null if no shells of the mesh intersect. It is cached. */
export const prepareFootprintBooleanContext = (mesh: Trimesh): FootprintBooleanContext | null =>
  cachedFor(mesh, booleanContextOf);

/** Keep printable faces, including both lobes of a self-crossing ring. */
export function validPolygonalArea(geometry: Geometry | null): Polygon | MultiPolygon | null {
  if (geometry === null || geometry.isEmpty) return null;
  // A self-crossing ring can have zero signed area before repair.
  const valid = makeValidIfNeeded(geometry);
  if (valid instanceof Polygon || valid instanceof MultiPolygon) return valid.area > 0 ? valid : null;
  // Repairs can return nested collections containing collapsed lines or points.
  const polygons = polygonComponents(valid);
  if (polygons.length === 0) return null;
  return polygons.length === 1 ? polygons[0]! : unionAll(polygons) as Polygon | MultiPolygon;
}

export function polygonComponents(geometry: Geometry | null): Polygon[] {
  if (geometry === null || geometry.isEmpty) return [];
  if (geometry instanceof Polygon) return geometry.area > 0.0 ? [geometry] : [];
  if (geometry instanceof MultiPolygon || geometry instanceof GeometryCollection) {
    return (geometry.geoms as readonly Geometry[]).flatMap(polygonComponents);
  }
  return [];
}

/** Project selected mesh faces into a 2D footprint with one outer ring and its true holes. */
export function buildSurfaceFootprint(mesh: Trimesh, faceIndices: readonly number[]): SurfaceFootprint {
  if (faceIndices.length === 0) throw new ModelSurfaceError("Surface selection is empty.");
  const frame = frameFromFaces(mesh, faceIndices);
  const selectedFaces = takeFaces(mesh.faces, faceIndices);

  // Real holes are exact boundary loops of the patch, however small. Shared edges give no loops.
  const loops = extractProjectedBoundaryLoops(mesh.vertices, selectedFaces, frame);
  if (loops !== null && loops.outer.length > 1 &&
    loops.outer.filter((loop) => new Polygon(loop).area > MIN_PHYSICAL_ISLAND_AREA_MM2).length > 1) {
    throw new ModelSurfaceError(MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED);
  }
  let polygon: Polygon | null = null;
  if (loops?.outer.length === 1) {
    const candidate = new Polygon(loops.outer[0], loops.holes);
    if (candidate.isValid && candidate.area > 0.0) polygon = candidate;
  }
  polygon ??= footprintViaUnion(mesh.vertices, selectedFaces, frame, loops === null || loops.holes.length > 0);
  return polygonFootprint(...clipToExposedSurface(mesh, faceIndices, frame, polygon), faceIndices);
}

const toVec2 = (coordinates: readonly Coordinate[]): Vec2[] => coordinates.map(([x, y]) => [x, y]);

function polygonFootprint(frame: PlaneFrame, polygon: Polygon, faceIndices: readonly number[]): SurfaceFootprint {
  const [minx, miny, maxx, maxy] = polygon.bounds;
  const interiors = polygon.interiors;
  return {
    frame,
    outer: toVec2(polygon.exterior.coords),
    holes: interiors.map((ring) => toVec2(ring.coords)),
    bounds_min: [minx, miny],
    bounds_max: [maxx, maxy],
    bounds_width_mm: maxx - minx,
    bounds_height_mm: maxy - miny,
    area_mm2: polygon.area,
    hole_count: interiors.length,
    face_indices: [...faceIndices],
  };
}

/** Join only connected, exposed patches of the same boolean union, for grouped selection. */
export function groupedSurfaceCandidate(
  seed: SurfaceCandidate, candidates: readonly SurfaceCandidate[],
): SurfaceCandidate {
  if (seed.union_group === null) return seed;
  const { frame } = seed.footprint;
  const axes = Float64Array.of(...frame.u_axis, ...frame.v_axis);
  const patches: { candidate: SurfaceCandidate; polygon: Polygon }[] = [];
  for (const candidate of candidates) {
    if (candidate.union_group?.[0] !== seed.union_group[0] || candidate.union_group[1] !== seed.union_group[1] ||
      dot(Float64Array.from(candidate.normal), Float64Array.from(seed.normal)) < 1 - 1e-9) continue;
    const { footprint } = candidate;
    const delta = Float64Array.from(footprint.frame.origin, (value, axis) => value - frame.origin[axis]!);
    if (Math.abs(dot(delta, Float64Array.from(frame.normal))) > LOCAL_SURFACE_MATCH_TOL_MM) continue;
    // Project the already clipped patch, keeping its holes and the face numbers.
    const { u_axis: u, v_axis: v } = footprint.frame;
    const [a, b, d, e] = matmul(axes, Float64Array.of(u[0], v[0], u[1], v[1], u[2], v[2]), 3);
    const [x, y] = rowsTimesVector(axes, delta);
    patches.push({ candidate, polygon: affineTransform(footprintPolygon(footprint), [a!, b!, d!, e!, x!, y!]) });
  }
  if (patches.length < 2) return seed;
  const anchor = footprintPolygon(seed.footprint).representativePoint();
  const region = polygonComponents(unionAll(patches.map(({ polygon }) => polygon))).find((part) => part.covers(anchor));
  if (region === undefined) throw new RuntimeError("The selected surface is not part of its union.");
  const indices = patches.filter(({ polygon }) => region.covers(polygon.representativePoint()))
    .flatMap(({ candidate }) => candidate.face_indices).sort((a, b) => a - b);
  if (indices.length === seed.face_count) return seed;
  const [centeredFrame, centered] = centerPolygon(frame, region);
  return {
    ...seed,
    footprint: polygonFootprint(centeredFrame, centered, indices),
    plane_origin: centeredFrame.origin,
    face_indices: indices,
    face_count: indices.length,
    area_mm2: region.area,
  };
}

const footprintPolygon = ({ outer, holes }: SurfaceFootprint): Polygon => new Polygon(outer, holes);

/** Trace the directed boundary loops of the patch, or null if they are not simple rings. */
function extractProjectedBoundaryLoops(
  vertices: VertexArray, faces: FaceArray, frame: PlaneFrame,
): { outer: Coordinate[][]; holes: Coordinate[][] } | null {
  // A directed edge as one number. Maps keep the order of the edges, which decides where a loop starts.
  const keyBase = 2 ** 26;
  const counts = new Map<number, number>();
  for (let index = 0; index < faces.length; index += 3) {
    const a = faces[index]!;
    const b = faces[index + 1]!;
    const c = faces[index + 2]!;
    if (a === b || b === c || c === a) continue;
    for (const key of [a * keyBase + b, b * keyBase + c, c * keyBase + a]) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const nextVertex = new Map<number, number>();
  let isPinched = false;
  for (const [key, count] of counts) {
    const to = key % keyBase;
    const from = (key - to) / keyBase;
    const net = count - (counts.get(to * keyBase + from) ?? 0);
    if (net <= 0) continue;
    if (net > 1) return null;
    if (nextVertex.has(from)) isPinched = true;
    nextVertex.set(from, to);
  }
  if (nextVertex.size === 0 || isPinched) return null;

  const visited = new Set<number>();
  const outer: Coordinate[][] = [];
  const holes: Coordinate[][] = [];
  for (const first of nextVertex.keys()) {
    if (visited.has(first)) continue;
    const loop: number[] = [];
    let current = first;
    while (!visited.has(current)) {
      visited.add(current);
      loop.push(current);
      const next = nextVertex.get(current);
      if (next === undefined) return null;
      current = next;
    }
    if (current !== first || loop.length < 3) return null;
    const ring = projectVertices(frame, vertices, loop);
    const area = signedPolygonArea(ring);
    if (Math.abs(area) <= MIN_NUMERICAL_HOLE_AREA_MM2) continue;
    ring.push(ring[0]!);
    (area > 0.0 ? outer : holes).push(ring);
  }
  return outer.length === 0 ? null : { outer, holes };
}

function signedPolygonArea(points: readonly Coordinate[]): number {
  let forward = 0;
  let backward = 0;
  points.forEach(([x, y], index) => {
    const [nextX, nextY] = points[(index + 1) % points.length]!;
    forward += x * nextY;
    backward += y * nextX;
  });
  return 0.5 * (forward - backward);
}

function footprintViaUnion(
  vertices: VertexArray, faces: FaceArray, frame: PlaneFrame, hasTopologicalHoles: boolean,
): Polygon {
  const projected = projectVertices(frame, vertices, faces);
  const polygons: Polygon[] = [];
  for (let index = 0; index < projected.length; index += 3) {
    const polygon = new Polygon(projected.slice(index, index + 3));
    if (polygon.area > 1e-9) polygons.push(polygon);
  }
  if (polygons.length === 0) throw new ModelSurfaceError("Selected surface footprint is empty.");
  let merged: Geometry = makeValidIfNeeded(unionAll(polygons));

  // Close microscopic cracks only when the patch has no real holes, so that small holes stay.
  if (!hasTopologicalHoles && (merged instanceof MultiPolygon || merged instanceof GeometryCollection ||
    (merged instanceof Polygon && merged.interiors.length > 0))) {
    const closed = makeValidIfNeeded(
      merged.buffer(MICRO_GAP_CLOSE_MM, { joinStyle: "mitre" }).buffer(-MICRO_GAP_CLOSE_MM, { joinStyle: "mitre" }),
    );
    if (!closed.isEmpty) merged = closed;
  }

  const chosen = onlyPhysicalPolygon(merged, "Selected surface footprint is invalid.");
  if (!hasTopologicalHoles && chosen.interiors.length > 0) {
    const holes = chosen.interiors.filter((ring) => new Polygon(ring).area > MIN_PHYSICAL_ISLAND_AREA_MM2);
    const candidate = new Polygon(chosen.exterior, holes);
    if (candidate.isValid && candidate.area > 0.0) return candidate;
  }
  return chosen;
}

/** The single polygon with a physical area. No such polygon gives the error `missing`. */
function onlyPhysicalPolygon(geometry: Geometry, missing: string): Polygon {
  const polygons = extractPhysicalPolygons(geometry);
  if (polygons.length === 0) throw new ModelSurfaceError(missing);
  if (polygons.length > 1) throw new ModelSurfaceError(MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED);
  return polygons[0]!;
}

function extractPhysicalPolygons(geometry: Geometry): Polygon[] {
  const parts: readonly Geometry[] = geometry instanceof Polygon ? [geometry]
    : geometry instanceof MultiPolygon || geometry instanceof GeometryCollection ? geometry.geoms : [];
  return parts.filter((part): part is Polygon => part instanceof Polygon && part.area > MIN_PHYSICAL_ISLAND_AREA_MM2);
}

const tuple3 = (values: ArrayLike<number>): Vec3 => [values[0]!, values[1]!, values[2]!];

function frameFromFaces(mesh: Trimesh, faceIndices: readonly number[]): PlaneFrame {
  const { vertices, faces } = mesh;
  const areas = meshAreaFaces(mesh);
  const units = meshUnitNormals(mesh).normals;
  const weights = Float64Array.from(faceIndices, (face) => Math.max(areas[face]!, 1e-9));
  const originSum = new Float64Array(3);
  const normalSum = new Float64Array(3);
  faceIndices.forEach((face, index) => {
    for (let axis = 0; axis < 3; axis += 1) {
      const centroid = ((vertices[3 * faces[3 * face]! + axis]! + vertices[3 * faces[3 * face + 1]! + axis]!) +
        vertices[3 * faces[3 * face + 2]! + axis]!) / 3;
      originSum[axis]! += centroid * weights[index]!;
      normalSum[axis]! += units[3 * face + axis]! * weights[index]!;
    }
  });
  const total = pairwiseSum(weights);
  const normalLength = norm(normalSum);
  if (normalLength <= 0.0) throw new ModelSurfaceError("Selected surface has invalid normal.");
  const normal = normalSum.map((value) => value / normalLength);

  const uAxis = projectAxisOntoPlane(Float64Array.of(1.0, 0.0, 0.0), normal) ??
    projectAxisOntoPlane(Float64Array.of(0.0, 1.0, 0.0), normal);
  if (uAxis === null) throw new ModelSurfaceError("Selected surface frame is invalid.");
  const vAxis = cross(normal, uAxis) as Float64Array;
  const vLength = norm(vAxis);
  return {
    origin: tuple3(originSum.map((value) => value / total)),
    normal: tuple3(normal),
    u_axis: tuple3(uAxis),
    v_axis: tuple3(vAxis.map((value) => value / vLength)),
  };
}

function projectAxisOntoPlane(axis: Float64Array, normal: Float64Array): Float64Array | null {
  const along = dot(axis, normal);
  const projected = axis.map((value, index) => value - along * normal[index]!);
  const length = norm(projected);
  return length <= 1e-9 ? null : projected.map((value) => value / length);
}

/** Corner coordinates `[u0, v0, h0, u1, ...]` of faces in a plane frame: nine values for each face. */
function cornersInFrame(frame: PlaneFrame, vertices: VertexArray, faces: FaceArray): Float64Array {
  const relative = new Float64Array(faces.length * 3);
  faces.forEach((vertex, index) => {
    for (let axis = 0; axis < 3; axis += 1) relative[3 * index + axis] = vertices[3 * vertex + axis]! - frame.origin[axis]!;
  });
  const out = new Float64Array(relative.length);
  [frame.u_axis, frame.v_axis, frame.normal].forEach((axis, column) => {
    rowsTimesVector(relative, axis).forEach((value, index) => {
      out[3 * index + column] = value;
    });
  });
  return out;
}

/** One selected triangle in the plane, with its height above it as barycentric data. */
class PlaneTriangle {
  readonly polygon: Polygon;
  private readonly inverse: number;

  /** `at` is the position of nine values from {@link cornersInFrame}. */
  constructor(private readonly corners: Float64Array, private readonly at: number) {
    this.inverse = 1.0 / PlaneTriangle.determinant(corners, at);
    this.polygon = new Polygon([0, 3, 6].map((offset): Coordinate => [corners[at + offset]!, corners[at + offset + 1]!]));
  }

  static determinant(c: Float64Array, at: number): number {
    return (c[at + 3]! - c[at]!) * (c[at + 7]! - c[at + 1]!) - (c[at + 4]! - c[at + 1]!) * (c[at + 6]! - c[at]!);
  }

  heightAt(u: number, v: number): number {
    const { corners: c, at } = this;
    const du = u - c[at]!;
    const dv = v - c[at + 1]!;
    const alpha = (du * (c[at + 7]! - c[at + 1]!) - dv * (c[at + 6]! - c[at]!)) * this.inverse;
    const beta = ((c[at + 3]! - c[at]!) * dv - (c[at + 4]! - c[at + 1]!) * du) * this.inverse;
    return (1.0 - alpha - beta) * c[at + 2]! + alpha * c[at + 5]! + beta * c[at + 8]!;
  }
}

const normalDot = (a: UnitNormals, faceA: number, b: UnitNormals, faceB: number): number =>
  (a.normals[3 * faceA]! * b.normals[3 * faceB]! + a.normals[3 * faceA + 1]! * b.normals[3 * faceB + 1]!) +
  a.normals[3 * faceA + 2]! * b.normals[3 * faceB + 2]!;

/**
 * The overlaps of rebuilt exterior faces with the selected faces where both have the same height and nearly
 * the same normal. Faces of other shells above or below the selection are left out.
 */
function exposedPolygons(
  mesh: Trimesh, faceIndices: readonly number[], prepared: Trimesh, rebuiltFaces: readonly number[], frame: PlaneFrame,
): Polygon[] {
  const sourceNormals = meshUnitNormals(mesh);
  const rebuiltNormals = meshUnitNormals(prepared);
  const sourceCorners = cornersInFrame(frame, mesh.vertices, takeFaces(mesh.faces, faceIndices));
  const sources: { face: number; triangle: PlaneTriangle }[] = [];
  faceIndices.forEach((face, row) => {
    const determinant = PlaneTriangle.determinant(sourceCorners, 9 * row);
    if (sourceNormals.valid[face] !== 1 || !Number.isFinite(determinant) || !(Math.abs(determinant) > 1e-12)) return;
    const triangle = new PlaneTriangle(sourceCorners, 9 * row);
    if (!triangle.polygon.isEmpty && triangle.polygon.area > 1e-10) sources.push({ face, triangle });
  });
  if (sources.length === 0) return [];

  const rebuiltCorners = cornersInFrame(frame, prepared.vertices, takeFaces(prepared.faces, rebuiltFaces));
  return withSTRtree(sources.map(({ triangle }) => triangle.polygon), (tree) => rebuiltFaces.flatMap((face, row) => {
    const determinant = PlaneTriangle.determinant(rebuiltCorners, 9 * row);
    if (!Number.isFinite(determinant) || Math.abs(determinant) <= 1e-12) return [];
    const rebuilt = new PlaneTriangle(rebuiltCorners, 9 * row);
    if (rebuilt.polygon.isEmpty || rebuilt.polygon.area <= 1e-9) return [];
    return Array.from(tree.query(rebuilt.polygon, "intersects")).flatMap((index) => {
      const source = sources[index]!;
      if (normalDot(sourceNormals, source.face, rebuiltNormals, face) < LOCAL_NORMAL_MATCH_MIN_DOT) return [];
      return extractPhysicalPolygons(rebuilt.polygon.intersection(source.triangle.polygon)).filter((part) => {
        const inner = part.representativePoint();
        return [...part.exterior.coords, [inner.x, inner.y] as const].every(([u, v]) =>
          Math.abs(rebuilt.heightAt(u, v) - source.triangle.heightAt(u, v)) <= LOCAL_SURFACE_MATCH_TOL_MM);
      });
    });
  }));
}

/**
 * Clip the footprint of faces in a unioned group to the part that is still outside. Faces of other groups
 * keep their exact footprint.
 */
function clipToExposedSurface(
  mesh: Trimesh, faceIndices: readonly number[], frame: PlaneFrame, polygon: Polygon,
): [PlaneFrame, Polygon] {
  const context = prepareFootprintBooleanContext(mesh);
  if (context === null || faceIndices.every((face) => context.faceMap[face]! >= 0)) return [frame, polygon];
  const { prepared } = context;

  const ranges = new Set<readonly [number, number]>();
  for (const face of faceIndices) {
    const range = context.rebuiltGroupRanges.get(context.faceToShell[face]!);
    if (range !== undefined) ranges.add(range);
  }

  // A fast filter by distance and direction; the exact comparison is in exposedPolygons.
  const normal = Float64Array.from(frame.normal);
  const normals = meshUnitNormals(mesh);
  const planeDistance = (source: Trimesh, face: number): number => Math.max(...[0, 1, 2].map((corner) => {
    const vertex = 3 * source.faces[3 * face + corner]!;
    return Math.abs(dot(
      Float64Array.from(frame.origin, (value, axis) => source.vertices[vertex + axis]! - value), normal,
    ));
  }));
  const alignment = ({ normals: units }: UnitNormals, face: number): number =>
    dot(units.subarray(3 * face, 3 * face + 3), normal);
  let residual = 0;
  let minAlignment = Infinity;
  for (const face of faceIndices) {
    residual = Math.max(residual, planeDistance(mesh, face));
    if (normals.valid[face] === 1) minAlignment = Math.min(minAlignment, alignment(normals, face));
  }
  const band = Math.max(0.02, residual + 1e-3);
  const minDot = Math.min(cos(radians(5.0)), (minAlignment === Infinity ? 1.0 : minAlignment) - 1e-3);

  const preparedNormals = meshUnitNormals(prepared);
  const preparedAreas = meshAreaFaces(prepared);
  const rebuiltFaces: number[] = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    for (let face = start; face < end; face += 1) {
      const area = preparedAreas[face]!;
      if (preparedNormals.valid[face] === 1 && alignment(preparedNormals, face) >= minDot &&
        planeDistance(prepared, face) <= band && Number.isFinite(area) && area > 1e-10) rebuiltFaces.push(face);
    }
  }
  const exposed = rebuiltFaces.length === 0 ? [] : exposedPolygons(mesh, faceIndices, prepared, rebuiltFaces, frame);
  if (exposed.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_NO_PLANAR_REGION);
  const clipped = makeValidIfNeeded(polygon.intersection(makeValidIfNeeded(unionAll(exposed))));
  return centerPolygon(frame, onlyPhysicalPolygon(clipped, MODEL_SURFACE_NO_PLANAR_REGION));
}

/** Move the origin of the frame to the middle of the polygon. */
function centerPolygon(frame: PlaneFrame, polygon: Polygon): [PlaneFrame, Polygon] {
  let anchor = polygon.centroid;
  if (!polygon.contains(anchor)) anchor = polygon.representativePoint();
  const { x: dx, y: dy } = anchor;
  const origin = tuple3([0, 1, 2].map((axis) => frame.origin[axis]! + frame.u_axis[axis]! * dx + frame.v_axis[axis]! * dy));
  const shift = (coordinates: readonly Coordinate[]): Coordinate[] => coordinates.map(([x, y]) => [x - dx, y - dy]);
  const shifted = new Polygon(shift(polygon.exterior.coords), polygon.interiors.map((ring) => shift(ring.coords)));
  return [
    { ...frame, origin },
    shifted.isValid ? shifted : onlyPhysicalPolygon(makeValid(shifted), MODEL_SURFACE_NO_PLANAR_REGION),
  ];
}

/** `_project` for the given vertices. */
function projectVertices(frame: PlaneFrame, vertices: VertexArray, indices: ArrayLike<number>): Coordinate[] {
  const relative = new Float64Array(indices.length * 3);
  for (let index = 0; index < indices.length; index += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      relative[3 * index + axis] = vertices[3 * indices[index]! + axis]! - frame.origin[axis]!;
    }
  }
  const u = rowsTimesVector(relative, frame.u_axis);
  const v = rowsTimesVector(relative, frame.v_axis);
  return Array.from(u, (value, index): Coordinate => [value, v[index]!]);
}
