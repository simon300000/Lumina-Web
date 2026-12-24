// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/validation.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Manifold calls need `await initManifold()` first.

import { BuiltinError, ValueError } from "../../engine/errors.ts";
import { Trimesh } from "../../lib/trimesh.ts";
import { areaFaces, concatenate, isVolume } from "../../lib/trimesh_ops.ts";
import { Manifold } from "../../wasm/manifold.ts";
import { analyzeClosedShells, anyNeedsUnion } from "./cleanup.ts";
import { PartExtractor, cachedFor, meshIsVolume, meshWatertight, takeFaces } from "./mesh_data.ts";
import { ModelSurfaceError, isModelSurfaceFatalError } from "./types.ts";

export const MODEL_SURFACE_MESH_NOT_WATERTIGHT = "model_surface_mesh_not_watertight";
export const MODEL_SURFACE_MESH_NOT_VOLUME = "model_surface_mesh_not_volume";
export const MODEL_SURFACE_EMPTY_GEOMETRY = "model_surface_empty_geometry";
export const MODEL_SURFACE_INVALID_FILE = "model_surface_invalid_file";
export const MODEL_SURFACE_THICKNESS_UNKNOWN = "model_surface_thickness_unknown";
export const MODEL_SURFACE_INSUFFICIENT_THICKNESS = "model_surface_insufficient_thickness";
export const MODEL_SURFACE_BOOLEAN_FAILED = "model_surface_boolean_failed";
export const MODEL_SURFACE_NO_PLANAR_REGION = "model_surface_no_planar_region";
export const MODEL_SURFACE_AREA_TOO_SMALL = "model_surface_area_too_small";
export const MODEL_SURFACE_INVALID_FACE_INDEX = "model_surface_invalid_face_index";
export const MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED = "model_surface_multi_island_unsupported";
export const MODEL_SURFACE_CONCAVITY_UNSUPPORTED = "model_surface_concavity_unsupported";

/** `trimesh.iteration.reduce_cascade`. */
export function reduceCascade<T>(operation: (a: T, b: T) => T, items: readonly T[]): T {
  if (items.length === 0) throw new ValueError("no items to reduce");
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return operation(items[0]!, items[1]!);
  let current = [...items];
  let results: T[] = [];
  // range(int(1 + np.log2(len(items)))) is evaluated once.
  const rounds = Math.floor(1 + Math.log2(current.length));
  for (let round = 0; round < rounds; round += 1) {
    results = [];
    const odd = current.length % 2;
    for (let index = 0; index < current.length - odd; index += 2) {
      results.push(operation(current[index]!, current[index + 1]!));
    }
    if (odd !== 0) results.push(current[current.length - 1]!);
    current = results;
  }
  if (results.length !== 1) throw new Error("reduce_cascade did not reduce to one item");
  return results[0]!;
}

/** Manifold arrays → `trimesh.Trimesh(vertices, faces, process=False)`. */
function meshFromManifold(vertices: Float64Array | Float32Array, numProp: number, faces: Uint32Array): Trimesh {
  const count = vertices.length / numProp;
  const xyz = new Float64Array(count * 3);
  for (let vertex = 0; vertex < count; vertex += 1) {
    for (let axis = 0; axis < 3; axis += 1) xyz[3 * vertex + axis] = vertices[vertex * numProp + axis]!;
  }
  return new Trimesh(xyz, faces.slice());
}

/**
 * `trimesh.boolean.union(meshes, engine="manifold")`: float32 meshes, joined pairwise by
 * `reduce_cascade(a + b)`, read back with `to_mesh()`.
 */
export function manifoldUnion(meshes: readonly Trimesh[]): Trimesh {
  if (!meshes.every(isVolume)) throw new ValueError("Not all meshes are volumes!");
  const created: Manifold[] = [];
  try {
    const parts = meshes.map((mesh) => {
      const solid = Manifold.fromMesh(Float32Array.from(mesh.vertices), Uint32Array.from(mesh.faces));
      created.push(solid);
      return solid;
    });
    const result = reduceCascade((a, b) => {
      const sum = a.add(b);
      created.push(sum);
      return sum;
    }, parts);
    const mesh = result.toMesh();
    return meshFromManifold(mesh.vertProperties, mesh.numProp, mesh.triVerts);
  } finally {
    for (const solid of created) solid.delete();
  }
}

/** Whether triangle `face` uses `vertex`. */
const uses = (faces: Uint32Array, face: number, vertex: number): boolean =>
  faces[3 * face] === vertex || faces[3 * face + 1] === vertex || faces[3 * face + 2] === vertex;

/**
 * Split the neighbor of a flat triangle at its existing middle vertex.
 *
 * Manifold can retain collinear faces at Boolean seams. Swapping their long edge preserves the surface,
 * vertex positions and oriented outer boundary; deleting those faces independently would leave a hole or
 * a T-junction.
 */
export function retriangulateCollinearFaces(mesh: Trimesh): Trimesh {
  const vertices = mesh.vertices;
  const faces = Uint32Array.from(mesh.faces);
  const pending = new Set<number>();
  areaFaces(mesh).forEach((area, face) => {
    if (area === 0.0) pending.add(face);
  });
  const point = (vertex: number): [number, number, number] =>
    [vertices[3 * vertex]!, vertices[3 * vertex + 1]!, vertices[3 * vertex + 2]!];
  const cross = (o: number[], a: number[], b: number[]): number[] => {
    const u = [a[0]! - o[0]!, a[1]! - o[1]!, a[2]! - o[2]!];
    const w = [b[0]! - o[0]!, b[1]! - o[1]!, b[2]! - o[2]!];
    return [u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!];
  };
  // normals @ old_normal: NumPy's matrix-vector product adds values 0 and 2 first, then value 1.
  const dot = (a: number[], b: number[]): number => (a[0]! * b[0]! + a[2]! * b[2]!) + a[1]! * b[1]!;
  while (pending.size > 0) {
    let progressed = false;
    for (const index of [...pending].sort((a, b) => a - b)) {
      const triangle = [faces[3 * index]!, faces[3 * index + 1]!, faces[3 * index + 2]!];
      const points = triangle.map(point);
      // np.sum((points - np.roll(points, -1, axis=0)) ** 2, axis=1); argmax keeps the first maximum.
      const lengths = [0, 1, 2].map((corner) => {
        const a = points[corner]!;
        const b = points[(corner + 1) % 3]!;
        return ((a[0]! - b[0]!) ** 2 + (a[1]! - b[1]!) ** 2) + (a[2]! - b[2]!) ** 2;
      });
      let edge = 0;
      for (let corner = 1; corner < 3; corner += 1) if (lengths[corner]! > lengths[edge]! || Number.isNaN(lengths[corner]!) && !Number.isNaN(lengths[edge]!)) edge = corner;
      const first = triangle[edge]!;
      const second = triangle[(edge + 1) % 3]!;
      const middle = triangle[(edge + 2) % 3]!;
      const neighbors: number[] = [];
      for (let face = 0; face < faces.length / 3; face += 1) {
        if (uses(faces, face, first) && uses(faces, face, second)) neighbors.push(face);
      }
      if (neighbors.length !== 2) throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
      const neighbor = neighbors[1] === index ? neighbors[0]! : neighbors[1]!;
      if (pending.has(neighbor)) continue;
      const neighborCorners = [faces[3 * neighbor]!, faces[3 * neighbor + 1]!, faces[3 * neighbor + 2]!];
      const opposite = neighborCorners.filter((vertex) => vertex !== first && vertex !== second);
      if (opposite.length !== 1) throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
      const tip = opposite[0]!;
      // An existing middle-to-tip edge would create a non-manifold seam.
      let hasEdge = false;
      for (let face = 0; face < faces.length / 3 && !hasEdge; face += 1) {
        if (uses(faces, face, middle) && uses(faces, face, tip)) hasEdge = true;
      }
      if (hasEdge) continue;
      const replacement = [[second, middle, tip], [middle, first, tip]];
      const old = neighborCorners.map(point);
      const oldNormal = cross(old[0]!, old[1]!, old[2]!);
      const flips = replacement.some((corners) => {
        const p = corners.map(point);
        return dot(cross(p[0]!, p[1]!, p[2]!), oldNormal) <= 0.0;
      });
      if (flips) continue;
      faces.set(replacement[0]!, 3 * index);
      faces.set(replacement[1]!, 3 * neighbor);
      pending.delete(index);
      progressed = true;
    }
    if (!progressed) throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
  }
  return new Trimesh(vertices, faces);
}

/**
 * Finalize the Boolean base after every model/print transform.
 *
 * Quantize once to the writer's coordinates, then let Manifold contract collapsed edges while preserving
 * the closed solid. Use Mesh64 for that topology operation, then retriangulate any remaining collinear
 * seams. No independent triangle filtering or wider geometric tolerance is used.
 */
export function prepareSurfaceBaseForExport(mesh: Trimesh): Trimesh {
  const vertices = Float64Array.from(Float32Array.from(mesh.vertices));
  if (!vertices.every(Number.isFinite)) throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
  let result = new Trimesh(vertices, mesh.faces);
  if (areaFaces(result).some((area) => area === 0.0)) {
    let solid: Manifold | null = null;
    try {
      solid = Manifold.fromMesh64(vertices, Uint32Array.from(mesh.faces));
      if (solid.status() !== "NoError" || solid.isEmpty()) {
        throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
      }
      const data = solid.toMesh64();
      result = meshFromManifold(data.vertProperties, data.numProp, data.triVerts);
    } catch (error) {
      if (error instanceof ModelSurfaceError || isModelSurfaceFatalError(error)) throw error;
      if (!(error instanceof BuiltinError)) throw error;
      throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
    } finally {
      solid?.delete();
    }
    if (areaFaces(result).some((area) => area === 0.0)) result = retriangulateCollinearFaces(result);
  }

  if (!result.vertices.every((value) => Math.fround(value) === value) ||
    areaFaces(result).some((area) => area === 0.0)) {
    throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
  }
  validateModelSurfaceMeshForBoolean(result);
  Object.assign(result.metadata, structuredClone(mesh.metadata));
  // The base has one material/color; its face count may change on contraction.
  result.visual.faceColors = mesh.visual.mainColor;
  return result;
}

/**
 * Validate that a model-surface mesh is safe for solid booleans: it must be closed, non-empty,
 * consistently wound and a volume, and so must each of its shells.
 */
export function validateModelSurfaceMeshForBoolean(mesh: Trimesh): void {
  if (!(mesh instanceof Trimesh) || mesh.faceCount === 0) throw new ModelSurfaceError(MODEL_SURFACE_MESH_NOT_VOLUME);
  const { isWatertight, isWindingConsistent } = meshWatertight(mesh);
  if (!isWatertight) throw new ModelSurfaceError(MODEL_SURFACE_MESH_NOT_WATERTIGHT);
  if (!isWindingConsistent || !meshIsVolume(mesh)) throw new ModelSurfaceError(MODEL_SURFACE_MESH_NOT_VOLUME);
  const { status } = analyzeClosedShells(mesh);
  if (status === "not_watertight") throw new ModelSurfaceError(MODEL_SURFACE_MESH_NOT_WATERTIGHT);
  if (status !== "ok") throw new ModelSurfaceError(MODEL_SURFACE_MESH_NOT_VOLUME);
}

/** `mesh.copy()` with fresh arrays, as trimesh deep-copies them. */
function copyMesh(mesh: Trimesh): Trimesh {
  const copy = new Trimesh(mesh.vertices.slice(), mesh.faces.slice(), structuredClone(mesh.metadata));
  copy.visual = mesh.visual.copy(copy);
  return copy;
}

/** A mesh for booleans in which only the intersecting groups were unioned. */
export interface PreparedBooleanMesh {
  mesh: Trimesh;
  /** Face of the source mesh → face here, -1 for faces of a unioned group. Null: nothing was unioned. */
  faceMap: Int32Array | null;
  /** Shell of a unioned group → the `[start, end)` faces of its union. */
  rebuiltGroupRanges: ReadonlyMap<number, readonly [number, number]>;
}

function unionIntersectingGroups(mesh: Trimesh): PreparedBooleanMesh {
  validateModelSurfaceMeshForBoolean(mesh);
  const analysis = analyzeClosedShells(mesh);
  const rebuiltGroupRanges = new Map<number, readonly [number, number]>();
  if (!anyNeedsUnion(analysis)) return { mesh, faceMap: null, rebuiltGroupRanges };

  const { faces } = mesh;
  const extractor = new PartExtractor(mesh.vertices, mesh.vertexCount);
  const partOf = (indices: ArrayLike<number>): Trimesh => {
    const part = extractor.extract(takeFaces(faces, indices));
    return new Trimesh(part.vertices, part.faces);
  };
  const parts: Trimesh[] = [];
  const faceMap = new Int32Array(mesh.faceCount).fill(-1);
  let faceCount = 0;

  const isUntouched = new Uint8Array(mesh.faceCount);
  for (const group of analysis.groups) {
    if (group.needsUnion) continue;
    for (const shell of group.shellIndices) for (const face of analysis.components[shell]!) isUntouched[face] = 1;
  }
  const untouched: number[] = [];
  isUntouched.forEach((value, face) => {
    if (value !== 1) return;
    faceMap[face] = untouched.length;
    untouched.push(face);
  });
  if (untouched.length > 0) {
    parts.push(partOf(untouched));
    faceCount = untouched.length;
  }

  for (const group of analysis.groups) {
    if (!group.needsUnion) continue;
    let unioned: Trimesh;
    try {
      unioned = manifoldUnion(group.shellIndices.map((shell) => partOf(analysis.components[shell]!)));
    } catch (error) {
      if (isModelSurfaceFatalError(error)) throw error;
      if (!(error instanceof BuiltinError)) throw error;
      throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
    }
    if (!isVolume(unioned)) throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
    const range = [faceCount, faceCount + unioned.faceCount] as const;
    faceCount = range[1];
    for (const shell of group.shellIndices) rebuiltGroupRanges.set(shell, range);
    parts.push(unioned);
  }

  const result = parts.length === 1 ? parts[0]! : concatenate(parts);
  if (!meshIsVolume(result)) throw new ModelSurfaceError(MODEL_SURFACE_BOOLEAN_FAILED);
  Object.assign(result.metadata, structuredClone(mesh.metadata ?? {}));
  return { mesh: result, faceMap, rebuiltGroupRanges };
}

/**
 * Prepare a validated mesh for booleans, unioning only groups of intersecting positive shells. Other groups,
 * such as boxes with cavities and separate parts, keep their triangles. The result is cached and shared: do not
 * change it. Without a union it is `mesh` itself.
 */
export const getPreparedBooleanMesh = (mesh: Trimesh): PreparedBooleanMesh => cachedFor(mesh, unionIntersectingGroups);

/**
 * Return a validated volume mesh for model-surface booleans. `takeOwnership` (internal) allows an already
 * valid mesh to be returned without a copy.
 */
export function prepareModelSurfaceMeshForBoolean(
  mesh: Trimesh, { takeOwnership = false }: { takeOwnership?: boolean } = {},
): Trimesh {
  const prepared = unionIntersectingGroups(mesh);
  return prepared.faceMap === null && !takeOwnership ? copyMesh(mesh) : prepared.mesh;
}
