// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/selection.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Sets of faces and edges are marks in flat arrays here, so large meshes stay fast.
// Candidate lists need `await initGeos()` and `await initManifold()` first (footprints).

import { ValueError } from "../../engine/errors.ts";
import { norm, pairwiseSum } from "../../lib/np_reduce.ts";
import { argsortStable } from "../../lib/np_sort.ts";
import { pyInt } from "../../lib/py_builtins.ts";
import { cos, radians } from "../../lib/py_math.ts";
import type { FaceArray, Trimesh, VertexArray } from "../../lib/trimesh.ts";
import { buildSurfaceFootprint, prepareFootprintBooleanContext } from "./footprint.ts";
import { type EdgeFaces, cachedFor, edgeFaces, meshAreaFaces, meshUnitNormals } from "./mesh_data.ts";
import {
  ModelSurfaceError, type SurfaceCandidate, type SurfaceSelection, type SurfaceSelectionOptions, type Vec3,
  clampedSurfaceSelectionOptions,
} from "./types.ts";
import {
  MODEL_SURFACE_AREA_TOO_SMALL, MODEL_SURFACE_INVALID_FACE_INDEX, MODEL_SURFACE_NO_PLANAR_REGION,
} from "./validation.ts";

export const SLICER_SURFACE_PICK_LIMIT = 254;
export const MIN_SELECTABLE_SURFACE_AREA_MM2 = 5.0;
const MAX_PLANE_REFINEMENT_ITERATIONS = 64;
const HARD_PLANE_REFINEMENT_CAP = 256;

/**
 * Select connected faces that stay within tolerance of their final fitted plane.
 *
 * Upstream's `include_same_plane_disconnected` is not ported: the route answers such a request with
 * `model_surface_multi_island_unsupported` before it selects.
 */
export function selectPlanarComponent(
  mesh: Trimesh, faceIndex: number,
  { minAreaMm2 = 0.0, ...tolerances }: Partial<SurfaceSelectionOptions> & { minAreaMm2?: number } = {},
): SurfaceSelection {
  const selection = new PlaneGrower(mesh, clampedSurfaceSelectionOptions(tolerances)).select(faceIndex);
  if (minAreaMm2 > 0.0 && selection.area_mm2 < minAreaMm2) throw new ModelSurfaceError(MODEL_SURFACE_AREA_TOO_SMALL);
  return selection;
}

/** `sort(key=area, reverse=True)`, which is stable. */
const sortByArea = (candidates: SurfaceCandidate[]): void => {
  candidates.sort((a, b) => (a.area_mm2 < b.area_mm2 ? 1 : a.area_mm2 > b.area_mm2 ? -1 : 0));
};

/** List disjoint planar and nearly planar candidates, seeded by their largest faces. */
export function listPlanarSurfaceCandidates(
  mesh: Trimesh,
  {
    minAreaMm2 = MIN_SELECTABLE_SURFACE_AREA_MM2, maxCandidates = SLICER_SURFACE_PICK_LIMIT,
    cleanedToOriginalFaceMap = null, ...tolerances
  }: Partial<SurfaceSelectionOptions> & {
    minAreaMm2?: number; maxCandidates?: number;
    /** Candidate ids and `face_index` use the numbering of the file if it is given. */
    cleanedToOriginalFaceMap?: Int32Array | null;
  } = {},
): SurfaceCandidate[] {
  const grower = new PlaneGrower(mesh, clampedSurfaceSelectionOptions(tolerances));
  const { valid } = meshUnitNormals(mesh);
  const areas = meshAreaFaces(mesh);
  const claimed = new Uint8Array(mesh.faceCount);
  const candidates: SurfaceCandidate[] = [];
  const booleanContext = prepareFootprintBooleanContext(mesh);

  // The largest faces first, so that flat regions claim shared boundary faces before slivers.
  for (const faceIndex of argsortStable(areas.map((area) => -area))) {
    if (claimed[faceIndex] === 1) continue;
    if (valid[faceIndex] !== 1 || !Number.isFinite(areas[faceIndex]!) || areas[faceIndex]! <= 1e-10) {
      claimed[faceIndex] = 1;
      continue;
    }
    const selection = grower.select(faceIndex, claimed);
    for (const face of selection.face_indices) claimed[face] = 1;
    if (selection.area_mm2 < minAreaMm2) continue;
    let footprint;
    try {
      footprint = buildSurfaceFootprint(mesh, selection.face_indices);
    } catch (error) {
      if (!(error instanceof ModelSurfaceError)) throw error;
      continue;
    }
    if (footprint.area_mm2 < minAreaMm2) continue;

    const publicFaceIndex = cleanedToOriginalFaceMap?.[faceIndex] ?? faceIndex;
    candidates.push({
      id: surfaceCandidateId(publicFaceIndex),
      face_index: publicFaceIndex,
      face_indices: selection.face_indices,
      normal: selection.normal,
      plane_origin: footprint.frame.origin,
      area_mm2: footprint.area_mm2 < selection.area_mm2 - 1e-3 ? footprint.area_mm2 : selection.area_mm2,
      face_count: selection.face_count,
      footprint,
      cleaned_face_index: faceIndex,
      union_group: booleanContext === null ? null
        : booleanContext.rebuiltGroupRanges.get(booleanContext.faceToShell[faceIndex]!) ?? null,
    });
    const cap = Math.max(0, maxCandidates);
    if (cap > 0 && candidates.length > cap * 4) {
      sortByArea(candidates);
      candidates.length = cap;
    }
  }
  sortByArea(candidates);
  return candidates.slice(0, Math.max(0, maxCandidates));
}

/** Return the stable public id for a surface candidate seed face. */
export function surfaceCandidateId(faceIndex: number): string {
  return `surface-${Math.trunc(faceIndex)}`;
}

/** Decode a public surface candidate id into its seed face index. */
export function faceIndexFromSurfaceCandidateId(candidateId: string): number {
  const prefix = "surface-";
  if (!candidateId.startsWith(prefix)) throw new ModelSurfaceError("Selected surface candidate is invalid.");
  let faceIndex: bigint;
  try {
    faceIndex = pyInt(candidateId.slice(prefix.length));
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new ModelSurfaceError("Selected surface candidate is invalid.");
  }
  if (faceIndex < 0n) throw new ModelSurfaceError("Selected surface candidate is invalid.");
  return Number(faceIndex);
}

/** `_EdgeFaceAdjacency`: faces that use a vertex twice have no neighbors. */
const meshEdgeFaces = (mesh: Trimesh): EdgeFaces => cachedFor(mesh, selectionEdgeFaces);
const selectionEdgeFaces = (mesh: Trimesh): EdgeFaces =>
  edgeFaces(mesh.faces, mesh.vertexCount, { skipCollapsed: true });

/** Plane as the six numbers `normal, origin`. */
type Plane = Float64Array;

/** Marks for a set of small integers that can be emptied at once. */
class MarkSet {
  private readonly marks: Int32Array;
  private current = 1;

  constructor(size: number) {
    this.marks = new Int32Array(size);
  }

  clear(): void {
    this.current += 1;
  }

  has(value: number): boolean {
    return this.marks[value] === this.current;
  }

  add(value: number): void {
    this.marks[value] = this.current;
  }
}

/** Region growing on one mesh with fixed tolerances. Its scratch arrays are used again for every seed. */
class PlaneGrower {
  private readonly faces: FaceArray;
  private readonly vertices: VertexArray;
  private readonly normals: Float64Array;
  private readonly valid: Uint8Array;
  private readonly areas: Float64Array;
  private readonly edges: EdgeFaces;
  private readonly minDot: number;
  private readonly planeToleranceMm: number;
  private readonly selected: MarkSet;
  private readonly allowed: MarkSet;
  private readonly visitedEdges: MarkSet;
  /** Every edge is visited once and adds at most its faces. */
  private readonly queue: Int32Array;

  constructor(mesh: Trimesh, options: SurfaceSelectionOptions) {
    this.faces = mesh.faces;
    this.vertices = mesh.vertices;
    ({ normals: this.normals, valid: this.valid } = meshUnitNormals(mesh));
    this.areas = meshAreaFaces(mesh);
    this.edges = meshEdgeFaces(mesh);
    this.minDot = cos(radians(options.angleToleranceDeg));
    this.planeToleranceMm = options.planeToleranceMm;
    this.selected = new MarkSet(mesh.faceCount);
    this.allowed = new MarkSet(mesh.faceCount);
    this.visitedEdges = new MarkSet(this.edges.edgeCount);
    this.queue = new Int32Array(mesh.faces.length + 1);
  }

  /** `_select_planar_component_from_arrays`. Faces marked in `excluded` are not selected. */
  select(seed: number, excluded: Uint8Array | null = null): SurfaceSelection {
    if (seed < 0 || seed >= this.valid.length) throw new ModelSurfaceError(MODEL_SURFACE_INVALID_FACE_INDEX);
    if (excluded?.[seed] === 1 || this.valid[seed] !== 1) throw new ModelSurfaceError(MODEL_SURFACE_NO_PLANAR_REGION);
    const seedPlane = Float64Array.of(
      this.normals[3 * seed]!, this.normals[3 * seed + 1]!, this.normals[3 * seed + 2]!,
      this.centroid(seed, 0), this.centroid(seed, 1), this.centroid(seed, 2),
    );

    let result = this.pruneToVerifiedPlane(this.growRunningPlane(seed, seedPlane, excluded), seed, seedPlane, excluded, true);
    if (!result.verified) {
      // Grow again from the fixed plane of the seed. If that fails too, keep the seed alone.
      const region = this.growFromFixedPlane(seed, seedPlane, excluded);
      result = this.pruneToVerifiedPlane(region, seed, seedPlane, excluded, false);
      if (!result.verified) result = { faces: Int32Array.of(seed), plane: seedPlane, verified: true };
    }

    const { faces, plane } = result;
    return {
      face_indices: Array.from(faces),
      normal: [plane[0]!, plane[1]!, plane[2]!] as Vec3,
      plane_origin: [plane[3]!, plane[4]!, plane[5]!] as Vec3,
      area_mm2: pairwiseSum(Float64Array.from(faces, (face) => this.areas[face]!)),
      face_count: faces.length,
      seed_mode: null,
      seed_face_index: null,
      candidate_id: null,
      angle_tolerance_deg: null,
      plane_tolerance_mm: null,
    };
  }

  /** `vertices[faces[face]].mean(axis=0)[axis]`. */
  private centroid(face: number, axis: number): number {
    const { faces, vertices } = this;
    return ((vertices[3 * faces[3 * face]! + axis]! + vertices[3 * faces[3 * face + 1]! + axis]!) +
      vertices[3 * faces[3 * face + 2]! + axis]!) / 3;
  }

  private weight(face: number): number {
    return Math.max(this.areas[face]!, 1e-9);
  }

  private alignment(face: number, plane: Plane): number {
    const { normals } = this;
    return (normals[3 * face]! * plane[0]! + normals[3 * face + 1]! * plane[1]!) + normals[3 * face + 2]! * plane[2]!;
  }

  /** The largest distance of the three corners from the plane. */
  private distance(face: number, plane: Plane): number {
    const { faces, vertices } = this;
    let largest = 0;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = 3 * faces[3 * face + corner]!;
      const x = vertices[vertex]! - plane[3]!;
      const y = vertices[vertex + 1]! - plane[4]!;
      const z = vertices[vertex + 2]! - plane[5]!;
      largest = Math.max(largest, Math.abs((x * plane[0]! + y * plane[1]!) + z * plane[2]!));
    }
    return largest;
  }

  /** `iter_unvisited_neighbors`, added to the queue unless selected. Returns the new end of the queue. */
  private pushNeighbors(face: number, end: number): number {
    const { edges, visitedEdges, selected, queue } = this;
    for (let corner = 0; corner < 3; corner += 1) {
      const edge = edges.edgeOf[3 * face + corner]!;
      if (edge < 0) return end;
      if (visitedEdges.has(edge)) continue;
      visitedEdges.add(edge);
      for (let index = edges.start[edge]!; index < edges.start[edge + 1]!; index += 1) {
        const other = edges.faces[index]!;
        if (other !== face && !selected.has(other)) queue[end++] = other;
      }
    }
    return end;
  }

  /** Grow from the seed while the plane follows the area-weighted mean of the selected faces. */
  private growRunningPlane(seed: number, seedPlane: Plane, excluded: Uint8Array | null): Int32Array {
    const { selected, queue, normals, valid } = this;
    selected.clear();
    this.visitedEdges.clear();
    selected.add(seed);
    const members = [seed];
    const seedWeight = this.weight(seed);
    const sums = seedPlane.map((value) => value * seedWeight);
    let total = seedWeight;
    const plane = seedPlane.slice();
    let end = this.pushNeighbors(seed, 0);
    for (let head = 0; head < end; head += 1) {
      const current = queue[head]!;
      if (selected.has(current) || excluded?.[current] === 1 || valid[current] !== 1) continue;
      if (this.alignment(current, plane) < this.minDot || this.distance(current, plane) > this.planeToleranceMm) continue;
      selected.add(current);
      members.push(current);
      const weight = this.weight(current);
      for (let axis = 0; axis < 3; axis += 1) {
        sums[axis]! += normals[3 * current + axis]! * weight;
        sums[axis + 3]! += this.centroid(current, axis) * weight;
      }
      total += weight;
      const length = Math.sqrt((sums[0]! * sums[0]! + sums[1]! * sums[1]!) + sums[2]! * sums[2]!);
      if (length > 1e-12) {
        for (let axis = 0; axis < 3; axis += 1) {
          plane[axis] = sums[axis]! / length;
          plane[axis + 3] = sums[axis + 3]! / total;
        }
      }
      end = this.pushNeighbors(current, end);
    }
    return Int32Array.from(members).sort();
  }

  private growFromFixedPlane(seed: number, plane: Plane, excluded: Uint8Array | null): Int32Array {
    const { valid } = this;
    return this.collect(seed, (face) => excluded?.[face] !== 1 && valid[face] === 1 &&
      !(this.alignment(face, plane) < this.minDot) && !(this.distance(face, plane) > this.planeToleranceMm));
  }

  /** The faces connected to the seed for which `accepts` is true. */
  private collect(seed: number, accepts: (face: number) => boolean): Int32Array {
    const { selected, queue } = this;
    selected.clear();
    this.visitedEdges.clear();
    selected.add(seed);
    const members = [seed];
    let end = this.pushNeighbors(seed, 0);
    for (let head = 0; head < end; head += 1) {
      const face = queue[head]!;
      if (selected.has(face) || !accepts(face)) continue;
      selected.add(face);
      members.push(face);
      end = this.pushNeighbors(face, end);
    }
    return Int32Array.from(members).sort();
  }

  private fitAreaWeightedPlane(faces: Int32Array, fallback: Plane): Plane {
    const sums = new Float64Array(6);
    const weights = Float64Array.from(faces, (face) => this.weight(face));
    faces.forEach((face, index) => {
      for (let axis = 0; axis < 3; axis += 1) {
        sums[axis]! += this.normals[3 * face + axis]! * weights[index]!;
        sums[axis + 3]! += this.centroid(face, axis) * weights[index]!;
      }
    });
    const length = norm(sums.subarray(0, 3));
    const total = pairwiseSum(weights);
    const isUsable = Number.isFinite(length) && length > 1e-12;
    return sums.map((value, index) => (index >= 3 ? value / total : isUsable ? value / length : fallback[index]!));
  }

  /** Whether each face is within both tolerances of the plane, with a small allowance. */
  private withinTolerance(faces: Int32Array, plane: Plane): Uint8Array {
    return Uint8Array.from(faces, (face) => Number(
      this.alignment(face, plane) >= this.minDot - 1e-12 && this.distance(face, plane) <= this.planeToleranceMm + 1e-12,
    ));
  }

  /** Refit and prune until every member is within tolerance of the returned plane. */
  private pruneToVerifiedPlane(
    members: Int32Array, seed: number, seedPlane: Plane, excluded: Uint8Array | null, allowsSeedFallback: boolean,
  ): { faces: Int32Array; plane: Plane; verified: boolean } {
    const seedOnly = { faces: Int32Array.of(seed), plane: seedPlane, verified: true };
    let faces = members;
    let canFallBack = allowsSeedFallback;
    const maxIterations = Math.max(
      MAX_PLANE_REFINEMENT_ITERATIONS, Math.min(members.length + 2, HARD_PLANE_REFINEMENT_CAP),
    );
    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      const plane = this.fitAreaWeightedPlane(faces, seedPlane);
      const isInside = this.withinTolerance(faces, plane);
      if (isInside.every((value) => value === 1)) return { faces, plane, verified: true };
      this.allowed.clear();
      faces.forEach((face, index) => {
        if (isInside[index] === 1) this.allowed.add(face);
      });
      if (!this.allowed.has(seed)) {
        if (!canFallBack) return seedOnly;
        canFallBack = false;
        faces = this.growFromFixedPlane(seed, seedPlane, excluded);
        continue;
      }
      // At least one face was removed, so this is never the same set again.
      faces = this.collect(seed, (face) => this.allowed.has(face));
    }
    const plane = this.fitAreaWeightedPlane(faces, seedPlane);
    return { faces, plane, verified: this.withinTolerance(faces, plane).every((value) => value === 1) };
  }
}
