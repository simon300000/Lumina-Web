// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/footprint.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Needs `await initGeos()` first.

import { cross, mean, norm, rowDots } from "../../lib/np_reduce.ts";
import type { Trimesh } from "../../lib/trimesh.ts";
import { faceNormals } from "../../lib/trimesh_ops.ts";
import { type Geometry, MultiPolygon, Polygon, unionAll } from "../../wasm/geos.ts";
import { ModelSurfaceError, type PlaneFrame, type SurfaceFootprint, type Vec2, type Vec3 } from "./types.ts";

/** Project selected mesh faces into a 2D footprint with holes. */
export function buildSurfaceFootprint(mesh: Trimesh, faceIndices: readonly number[]): SurfaceFootprint {
  if (faceIndices.length === 0) throw new ModelSurfaceError("Surface selection is empty.");

  const frame = frameFromFaces(mesh, faceIndices);
  const points = selectedPoints(mesh, faceIndices);
  const projected = project(frame, points);

  const polygons: Polygon[] = [];
  for (let triangle = 0; triangle < projected.length / 6; triangle += 1) {
    const coordinates: [number, number][] = [0, 1, 2].map((corner) =>
      [projected[6 * triangle + 2 * corner]!, projected[6 * triangle + 2 * corner + 1]!]);
    const polygon = new Polygon(coordinates);
    if (polygon.area > 1e-9) polygons.push(polygon);
  }
  if (polygons.length === 0) throw new ModelSurfaceError("Selected surface footprint is empty.");

  let merged: Geometry = unionAll(polygons);
  if (!merged.isValid) merged = merged.buffer(0);
  if (merged instanceof MultiPolygon) {
    // max(..., key=area) keeps the first of equal areas.
    let best = merged.geoms[0]!;
    for (const geometry of merged.geoms.slice(1)) if (geometry.area > best.area) best = geometry;
    merged = best;
  }
  if (!(merged instanceof Polygon) || !(merged.area > 0.0)) {
    throw new ModelSurfaceError("Selected surface footprint is invalid.");
  }

  const [minx, miny, maxx, maxy] = merged.bounds;
  const interiors = merged.interiors;
  return {
    frame,
    outer: merged.exterior.coords.map(([x, y]) => [x, y] as Vec2),
    holes: interiors.map((ring) => ring.coords.map(([x, y]) => [x, y] as Vec2)),
    bounds_min: [minx, miny],
    bounds_max: [maxx, maxy],
    bounds_width_mm: maxx - minx,
    bounds_height_mm: maxy - miny,
    area_mm2: merged.area,
    hole_count: interiors.length,
    face_indices: faceIndices.map((index) => Math.trunc(index)),
  };
}

/** `vertices[faces[list(face_indices)].reshape(-1)]`, rows of three. */
function selectedPoints(mesh: Trimesh, faceIndices: readonly number[]): Float64Array {
  const out = new Float64Array(faceIndices.length * 9);
  faceIndices.forEach((face, index) => {
    const row = face < 0 ? face + mesh.faceCount : face;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = mesh.faces[3 * row + corner]!;
      out.set(mesh.vertices.subarray(3 * vertex, 3 * vertex + 3), 9 * index + 3 * corner);
    }
  });
  return out;
}

const tuple3 = (values: ArrayLike<number>): Vec3 => [values[0]!, values[1]!, values[2]!];

function frameFromFaces(mesh: Trimesh, faceIndices: readonly number[]): PlaneFrame {
  const points = selectedPoints(mesh, faceIndices);
  const origin = mean({ data: points, shape: [points.length / 3, 3] }, 0) as Float64Array;

  const normals = faceNormals(mesh);
  const selected = new Float64Array(faceIndices.length * 3);
  faceIndices.forEach((face, index) => {
    const row = face < 0 ? face + mesh.faceCount : face;
    selected.set(normals.subarray(3 * row, 3 * row + 3), 3 * index);
  });
  let normal = mean({ data: selected, shape: [faceIndices.length, 3] }, 0) as Float64Array;
  const normalLength = norm(normal);
  if (!(normalLength > 0.0)) throw new ModelSurfaceError("Selected surface has invalid normal.");
  normal = normal.map((value) => value / normalLength);

  let uAxis = projectAxisOntoPlane(Float64Array.of(1.0, 0.0, 0.0), normal);
  if (uAxis === null) uAxis = projectAxisOntoPlane(Float64Array.of(0.0, 1.0, 0.0), normal);
  if (uAxis === null) throw new ModelSurfaceError("Selected surface frame is invalid.");
  let vAxis = cross(normal, uAxis) as Float64Array;
  const vLength = norm(vAxis);
  vAxis = vAxis.map((value) => value / vLength);

  return { origin: tuple3(origin), normal: tuple3(normal), u_axis: tuple3(uAxis), v_axis: tuple3(vAxis) };
}

function projectAxisOntoPlane(axis: Float64Array, normal: Float64Array): Float64Array | null {
  const along = axis[0]! * normal[0]! + axis[1]! * normal[1]! + axis[2]! * normal[2]!;
  const projected = axis.map((value, index) => value - along * normal[index]!);
  const length = norm(projected);
  if (length <= 1e-9) return null;
  return projected.map((value) => value / length);
}

/** `_project`: rows of (u, v) for rows of three. */
export function project(frame: PlaneFrame, points: Float64Array): Float64Array {
  const relative = new Float64Array(points.length);
  for (let index = 0; index < points.length; index += 1) relative[index] = points[index]! - frame.origin[index % 3]!;
  const u = rowDots(relative, Float64Array.from(frame.u_axis), 3);
  const v = rowDots(relative, Float64Array.from(frame.v_axis), 3);
  const out = new Float64Array((points.length / 3) * 2);
  for (let row = 0; row < u.length; row += 1) {
    out[2 * row] = u[row]!;
    out[2 * row + 1] = v[row]!;
  }
  return out;
}
