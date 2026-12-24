// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/cleanup.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Dictionaries over vertices, edges and faces are flat arrays here, so large meshes stay fast. The cached
// shell analysis is keyed by the arrays of the mesh (mesh_data.ts), not by a digest in the metadata.
// Manifold calls need `await initManifold()` first.

import { BuiltinError } from "../../engine/errors.ts";
import { CKDTree } from "../../lib/kdtree.ts";
import { cross, pairwiseSum, rowDots } from "../../lib/np_reduce.ts";
import { argsortStable } from "../../lib/np_sort.ts";
import { type Bounds, type FaceArray, Trimesh, type VertexArray } from "../../lib/trimesh.ts";
import { checkWatertight, forEachEdgeGroup, meshVolume, sortFaceEdges } from "../../lib/trimesh_ops.ts";
import { Manifold } from "../../wasm/manifold.ts";
import {
  type EdgeFaces, PartExtractor, cachedFor, edgeFaces, meshWatertight, setCachedFor, takeFaces,
} from "./mesh_data.ts";
import {
  MODEL_SURFACE_SELECTION_TOO_COMPLEX, type MeshCleanupReport, ModelSurfaceError, isModelSurfaceFatalError,
} from "./types.ts";

export const DEFAULT_VERTEX_WELD_TOLERANCE_MM = 1e-4;
export const DEFAULT_DEGENERATE_AREA_EPS_MM2 = 1e-10;
const MAX_WELD_NEIGHBOR_PAIRS = 200_000;
const MAX_WELD_CLUSTER_SIZE = 32;
const MAX_SHELL_INTERSECTION_PAIRS = 4_096;
const MIN_SHELL_VOLUME_MM3 = 1e-9;
const MIN_SHELL_THICKNESS_MM = 1e-9;
const MIN_OVERLAP_VOLUME_MM3 = 1e-6;

/** Connected group of closed shells coupled by real volumetric overlap. */
export interface ShellInteractionGroup {
  shellIndices: readonly number[];
  hasPartialIntersection: boolean;
  hasContainment: boolean;
  hasFailure: boolean;
  needsUnion: boolean;
}

/** Per-shell topology, containment depth, and local-union analysis. */
export interface ClosedShellAnalysis {
  status: "ok" | "not_watertight" | "not_volume";
  /** The faces of each shell. */
  components: readonly Int32Array[];
  signedVolumes: readonly number[];
  depths: readonly (number | null)[];
  groups: readonly ShellInteractionGroup[];
}

export const anyNeedsUnion = (analysis: ClosedShellAnalysis): boolean =>
  analysis.groups.some((group) => group.needsUnion);

const singleShellGroup = (index: number): ShellInteractionGroup => ({
  shellIndices: [index], hasPartialIntersection: false, hasContainment: false, hasFailure: false, needsUnion: false,
});

/** `MeshCleanupReport.modified`. */
export const isCleanupModified = (report: MeshCleanupReport): boolean =>
  report.welded_vertices > 0 || report.removed_degenerate_faces > 0 || report.repaired_winding;

/**
 * Weld open-crack vertices, drop degenerate slivers, and repair winding. The face map goes from the original
 * face index to the cleaned one, with -1 for removed faces.
 */
export function cleanModelSurfaceMeshWithMap(
  mesh: Trimesh,
  {
    weldToleranceMm = DEFAULT_VERTEX_WELD_TOLERANCE_MM, degenerateAreaEpsMm2 = DEFAULT_DEGENERATE_AREA_EPS_MM2,
  }: { weldToleranceMm?: number; degenerateAreaEpsMm2?: number } = {},
): [mesh: Trimesh, report: MeshCleanupReport, faceMap: Int32Array] {
  const faceCount = mesh.faceCount;
  const report: MeshCleanupReport = { welded_vertices: 0, removed_degenerate_faces: 0, repaired_winding: false };
  if (mesh.vertices.length === 0 || faceCount === 0) {
    return [mesh, report, Int32Array.from({ length: faceCount }, (_, face) => face)];
  }

  // First merge exact duplicate vertices, so that boundary detection sees the true shared edges.
  let [vertices, faces] = mergeExactDuplicateVertices(mesh.vertices, mesh.faces);
  if (weldToleranceMm > 0.0 && vertices.length > 3) {
    [vertices, faces, report.welded_vertices] =
      weldOpenBoundaryVertices(vertices, faces, weldToleranceMm, degenerateAreaEpsMm2);
  }

  const valid = validFaceMask(vertices, faces, degenerateAreaEpsMm2);
  const faceMap = new Int32Array(faceCount).fill(-1);
  const kept = new Int32Array(faceCount);
  let keptCount = 0;
  for (let face = 0; face < faceCount; face += 1) {
    if (valid[face] !== 1) continue;
    faceMap[face] = keptCount;
    kept[keptCount] = face;
    keptCount += 1;
  }
  report.removed_degenerate_faces = faceCount - keptCount;
  if (keptCount < faceCount) faces = takeFaces(faces, kept.subarray(0, keptCount));
  const metadata = { ...mesh.metadata };
  if (faces.length === 0) return [new Trimesh(vertices, faces, metadata), report, faceMap];

  [vertices, faces] = compactReferencedVertices(vertices, faces);
  const [cleaned, repaired] = repairWindingIfNeeded(new Trimesh(vertices, faces, metadata));
  report.repaired_winding = repaired;
  return [cleaned, report, faceMap];
}

const allFinite = (values: VertexArray): boolean => {
  for (let index = 0; index < values.length; index += 1) if (!Number.isFinite(values[index]!)) return false;
  return true;
};

/** Group number of equal rows of 32-bit words, in the order of their first row. */
function uniqueRowGroups(words: Uint32Array, width: number): { groupOf: Int32Array; firstRow: Int32Array } {
  const rows = words.length / width;
  let capacity = 16;
  while (capacity < rows * 2) capacity *= 2;
  const table = new Int32Array(capacity).fill(-1);
  const groupOf = new Int32Array(rows);
  const firstRow = new Int32Array(rows);
  let groups = 0;
  for (let row = 0; row < rows; row += 1) {
    const at = row * width;
    let hash = 0;
    for (let word = 0; word < width; word += 1) {
      hash = Math.imul(hash ^ words[at + word]!, 0x9e3779b1);
      hash ^= hash >>> 15;
    }
    let slot = (hash >>> 0) & (capacity - 1);
    for (;;) {
      const group = table[slot]!;
      if (group < 0) {
        table[slot] = groups;
        firstRow[groups] = row;
        groupOf[row] = groups;
        groups += 1;
        break;
      }
      const other = firstRow[group]! * width;
      let word = 0;
      while (word < width && words[other + word] === words[at + word]) word += 1;
      if (word === width) {
        groupOf[row] = group;
        break;
      }
      slot = (slot + 1) & (capacity - 1);
    }
  }
  return { groupOf, firstRow: firstRow.slice(0, groups) };
}

/** Merge bit-identical vertices without changing the face order or coordinates. */
function mergeExactDuplicateVertices(vertices: VertexArray, faces: FaceArray): [VertexArray, FaceArray] {
  if (vertices.length <= 3 || !allFinite(vertices)) return [vertices, faces];
  // -0.0 counts as +0.0.
  const normalized = new Float64Array(vertices.length);
  for (let index = 0; index < vertices.length; index += 1) normalized[index] = vertices[index]! + 0;
  const { groupOf, firstRow } = uniqueRowGroups(new Uint32Array(normalized.buffer), 6);
  if (3 * firstRow.length === vertices.length) return [vertices, faces];
  const merged = new Float64Array(firstRow.length * 3);
  for (let group = 0; group < firstRow.length; group += 1) {
    const row = 3 * firstRow[group]!;
    for (let axis = 0; axis < 3; axis += 1) merged[3 * group + axis] = normalized[row + axis]!;
  }
  const newFaces = new Uint32Array(faces.length);
  for (let index = 0; index < faces.length; index += 1) newFaces[index] = groupOf[faces[index]!]!;
  return [merged, newFaces];
}

/** 1 for faces with three different vertices and more than the smallest area. */
function validFaceMask(vertices: VertexArray, faces: FaceArray, areaEpsMm2: number): Uint8Array {
  const mask = new Uint8Array(faces.length / 3);
  for (let face = 0; face < mask.length; face += 1) {
    const i = faces[3 * face]!;
    const j = faces[3 * face + 1]!;
    const k = faces[3 * face + 2]!;
    if (i === j || j === k || k === i) continue;
    const a = 3 * i;
    const ux = vertices[3 * j]! - vertices[a]!;
    const uy = vertices[3 * j + 1]! - vertices[a + 1]!;
    const uz = vertices[3 * j + 2]! - vertices[a + 2]!;
    const wx = vertices[3 * k]! - vertices[a]!;
    const wy = vertices[3 * k + 1]! - vertices[a + 1]!;
    const wz = vertices[3 * k + 2]! - vertices[a + 2]!;
    const x = uy * wz - uz * wy;
    const y = uz * wx - ux * wz;
    const z = ux * wy - uy * wx;
    const twiceArea = Math.sqrt((x * x + y * y) + z * z);
    if (Number.isFinite(twiceArea) && twiceArea > 2.0 * areaEpsMm2) mask[face] = 1;
  }
  return mask;
}

function facesWhere(faces: FaceArray, mask: Uint8Array): Uint32Array {
  const kept: number[] = [];
  for (let face = 0; face < mask.length; face += 1) if (mask[face] === 1) kept.push(face);
  return takeFaces(faces, kept);
}

/** The vertices of edges that only one face uses, in increasing order, and the number of those edges. */
function openBoundary(faces: FaceArray, vertexCount: number): { edges: number; vertices: Int32Array } {
  const sorted = sortFaceEdges(faces, vertexCount);
  const onBoundary = new Uint8Array(vertexCount);
  let edges = 0;
  forEachEdgeGroup(sorted, (start, end) => {
    if (end - start !== 1) return;
    edges += 1;
    onBoundary[sorted.low[sorted.order[start]!]!] = 1;
    onBoundary[sorted.high[sorted.order[start]!]!] = 1;
  });
  const vertices: number[] = [];
  onBoundary.forEach((isOpen, vertex) => {
    if (isOpen === 1) vertices.push(vertex);
  });
  return { edges, vertices: Int32Array.from(vertices) };
}

/** `np.ptp(vertices[np.unique(faces)], axis=0)`. */
function extentsOf(vertices: VertexArray, faces: FaceArray): number[] {
  const { min, max } = boundsOf(vertices, faces);
  return max.map((value, axis) => value - min[axis]!);
}

function boundsOf(vertices: VertexArray, faces: FaceArray): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < faces.length; index += 1) {
    const vertex = 3 * faces[index]!;
    for (let axis = 0; axis < 3; axis += 1) {
      const value = vertices[vertex + axis]!;
      min[axis] = Math.min(min[axis]!, value);
      max[axis] = Math.max(max[axis]!, value);
    }
  }
  return { min, max };
}

/** Merge only open-boundary vertices, within strict limits on cluster diameter and displacement. */
function weldOpenBoundaryVertices(
  vertices: VertexArray, faces: FaceArray, toleranceMm: number, degenerateAreaEpsMm2: number,
): [VertexArray, FaceArray, number] {
  const unchanged: [VertexArray, FaceArray, number] = [vertices, faces, 0];
  if (!allFinite(vertices)) return unchanged;
  const vertexCount = vertices.length / 3;
  const validBefore = validFaceMask(vertices, faces, degenerateAreaEpsMm2);
  const activeFaces = facesWhere(faces, validBefore);
  if (activeFaces.length === 0) return unchanged;

  // Without boundary edges, all shells are already closed. Closed geometry is never changed.
  const boundary = openBoundary(activeFaces, vertexCount);
  if (boundary.vertices.length <= 1) return unchanged;
  const coords = new Float64Array(boundary.vertices.length * 3);
  boundary.vertices.forEach((vertex, index) => {
    for (let axis = 0; axis < 3; axis += 1) coords[3 * index + axis] = vertices[3 * vertex + axis]!;
  });
  const pairs = new CKDTree(coords).queryPairs(toleranceMm, MAX_WELD_NEIGHBOR_PAIRS);
  if (pairs === null || pairs.length === 0) return unchanged;

  const newVertices = Float64Array.from(vertices);
  const remap = Uint32Array.from({ length: vertexCount }, (_, vertex) => vertex);
  let mergedCount = 0;
  for (const members of weldClusters(coords, pairs, toleranceMm)) {
    if (members.length <= 1) continue;
    const ids = members.map((member) => boundary.vertices[member]!);
    const canonical = Math.min(...ids);
    for (let axis = 0; axis < 3; axis += 1) {
      newVertices[3 * canonical + axis] = ids.reduce((sum, id) => sum + vertices[3 * id + axis]!, -0) / ids.length;
    }
    for (const id of ids) remap[id] = canonical;
    mergedCount += members.length - 1;
  }
  if (mergedCount <= 0) return unchanged;
  const newFaces = Uint32Array.from(faces, (vertex) => remap[vertex]!);

  // Welding must not collapse valid faces, must keep the size of the model, and must close open edges.
  const validAfter = validFaceMask(newVertices, newFaces, degenerateAreaEpsMm2);
  if (validBefore.some((valid, face) => valid === 1 && validAfter[face] !== 1)) return unchanged;
  const newActiveFaces = facesWhere(newFaces, validAfter);
  if (newActiveFaces.length === 0) return unchanged;
  const oldExtents = extentsOf(vertices, activeFaces);
  const newExtents = extentsOf(newVertices, newActiveFaces);
  if (newExtents.some((extent, axis) => Math.abs(extent - oldExtents[axis]!) > 2.0 * toleranceMm + 1e-12)) {
    return unchanged;
  }
  if (openBoundary(newActiveFaces, vertexCount).edges >= boundary.edges) return unchanged;

  // Reject welding that turns an open sheet into a closed shell without volume or with coincident faces.
  const edges = edgeFaces(newActiveFaces, vertexCount, { skipCollapsed: false });
  const extractor = new PartExtractor(newVertices, vertexCount);
  for (const component of edgeConnectedFaceComponents(edges)) {
    const isOpen = component.some((face) => [0, 1, 2].some((corner) => {
      const edge = edges.edgeOf[3 * face + corner]!;
      return edges.start[edge + 1]! - edges.start[edge]! === 1;
    }));
    if (isOpen) continue;
    const part = extractor.extract(takeFaces(newActiveFaces, component));
    const { min, max } = boundsOf(part.vertices, part.faces);
    const volume = meshVolume(new Trimesh(part.vertices, part.faces));
    if (isCollapsedOrOverlapping(volume, max.map((value, axis) => value - min[axis]!), part.faces)) return unchanged;
  }
  return [newVertices, newFaces, mergedCount];
}

/** Complete-linkage clusters whose diameter and centroid displacement never exceed the tolerance. */
function weldClusters(coords: Float64Array, pairs: Int32Array, toleranceMm: number): number[][] {
  const left = new Float64Array(pairs.length / 2 * 3);
  for (let pair = 0; pair < pairs.length / 2; pair += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      left[3 * pair + axis] = coords[3 * pairs[2 * pair]! + axis]! - coords[3 * pairs[2 * pair + 1]! + axis]!;
    }
  }
  const order = argsortStable(rowDots(left, left, 3));
  const toleranceSquared = toleranceMm * toleranceMm + 1e-18;
  const clusterOf = new Int32Array(coords.length / 3).fill(-1);
  const clusters: number[][] = [];
  const squaredDistance = (delta: Float64Array): number => rowDots(delta, delta, 3)[0]!;

  const canMerge = (a: readonly number[], b: readonly number[]): boolean => {
    if (a.length + b.length > MAX_WELD_CLUSTER_SIZE) return false;
    for (const i of a) {
      for (const j of b) {
        const delta = Float64Array.from([0, 1, 2], (axis) => coords[3 * i + axis]! - coords[3 * j + axis]!);
        if (squaredDistance(delta) > toleranceSquared) return false;
      }
    }
    const members = [...a, ...b];
    const centroid = [0, 1, 2].map((axis) =>
      members.reduce((sum, member) => sum + coords[3 * member + axis]!, -0) / members.length);
    return members.every((member) =>
      squaredDistance(Float64Array.from(centroid, (value, axis) => coords[3 * member + axis]! - value)) <= toleranceSquared);
  };

  for (const pair of order) {
    const first = pairs[2 * pair]!;
    const second = pairs[2 * pair + 1]!;
    const a = clusterOf[first]!;
    const b = clusterOf[second]!;
    if (a < 0 && b < 0) {
      clusterOf[first] = clusters.length;
      clusterOf[second] = clusters.length;
      clusters.push([first, second]);
    } else if (a >= 0 && b < 0) {
      if (!canMerge(clusters[a]!, [second])) continue;
      clusters[a]!.push(second);
      clusterOf[second] = a;
    } else if (a < 0) {
      if (!canMerge(clusters[b]!, [first])) continue;
      clusters[b]!.push(first);
      clusterOf[first] = b;
    } else if (a !== b && canMerge(clusters[a]!, clusters[b]!)) {
      for (const member of clusters[b]!) clusterOf[member] = a;
      clusters[a]!.push(...clusters[b]!);
      clusters[b] = [];
    }
  }
  return clusters;
}

function compactReferencedVertices(vertices: VertexArray, faces: FaceArray): [VertexArray, FaceArray] {
  const used = new Uint8Array(vertices.length / 3);
  let count = 0;
  for (let index = 0; index < faces.length; index += 1) {
    if (used[faces[index]!] === 1) continue;
    used[faces[index]!] = 1;
    count += 1;
  }
  if (count === used.length) return [vertices, faces];
  const part = new PartExtractor(vertices, used.length).extract(faces);
  return [part.vertices, part.faces];
}

/** Partition faces into edge-connected shells. The faces of each are in breadth-first order. */
export function edgeConnectedFaceComponents({ edgeCount, edgeOf, start, faces }: EdgeFaces): Int32Array[] {
  const faceCount = edgeOf.length / 3;
  const visited = new Uint8Array(faceCount);
  const visitedEdges = new Uint8Array(edgeCount);
  const queue = new Int32Array(faceCount);
  const components: Int32Array[] = [];
  let queued = 0;
  for (let seed = 0; seed < faceCount; seed += 1) {
    if (visited[seed] === 1) continue;
    const first = queued;
    visited[seed] = 1;
    queue[queued++] = seed;
    for (let head = first; head < queued; head += 1) {
      for (let corner = 0; corner < 3; corner += 1) {
        const edge = edgeOf[3 * queue[head]! + corner]!;
        if (visitedEdges[edge] === 1) continue;
        visitedEdges[edge] = 1;
        for (let index = start[edge]!; index < start[edge + 1]!; index += 1) {
          const neighbor = faces[index]!;
          if (visited[neighbor] === 1) continue;
          visited[neighbor] = 1;
          queue[queued++] = neighbor;
        }
      }
    }
    components.push(queue.slice(first, queued));
  }
  return components;
}

function hasDuplicateVertexTriples(faces: FaceArray): boolean {
  if (faces.length <= 3) return false;
  const sorted = new Uint32Array(faces.length);
  for (let index = 0; index < faces.length; index += 3) {
    const a = faces[index]!;
    const b = faces[index + 1]!;
    const c = faces[index + 2]!;
    const low = Math.min(a, b, c);
    const high = Math.max(a, b, c);
    sorted[index] = low;
    sorted[index + 1] = a + b + c - low - high;
    sorted[index + 2] = high;
  }
  return 3 * uniqueRowGroups(sorted, 3).firstRow.length < faces.length;
}

/** `_component_metrics_collapsed_or_overlapping`. */
function isCollapsedOrOverlapping(volume: number, extents: readonly number[], faces: FaceArray): boolean {
  if (!Number.isFinite(volume) || Math.abs(volume) <= MIN_SHELL_VOLUME_MM3) return true;
  if (!extents.every(Number.isFinite) || Math.min(...extents) <= MIN_SHELL_THICKNESS_MM) return true;
  return hasDuplicateVertexTriples(faces);
}

function signedVolumeAndBounds(
  vertices: VertexArray, faces: FaceArray,
): { volume: number; bounds: Bounds; extents: number[] } {
  const corners = [0, 1, 2].map((corner) => {
    const out = new Float64Array(faces.length);
    for (let index = 0; index < faces.length; index += 3) {
      const vertex = 3 * faces[index + corner]!;
      out[index] = vertices[vertex]!;
      out[index + 1] = vertices[vertex + 1]!;
      out[index + 2] = vertices[vertex + 2]!;
    }
    return out;
  });
  const { min, max } = boundsOf(vertices, faces);
  const products = rowDots(corners[0]!, cross(corners[1]!, corners[2]!) as Float64Array, 3);
  return {
    volume: pairwiseSum(products) / 6.0,
    bounds: [...min, ...max] as unknown as Bounds,
    extents: max.map((value, axis) => value - min[axis]!),
  };
}

const median = (values: Float64Array): number => {
  const sorted = values.slice().sort();
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Stream the pairs of shells whose boxes overlap, with sweep-and-prune along the best axis. */
export function* iterAabbOverlappingPairs(boxes: readonly Bounds[], eps = 1e-6): Generator<[number, number]> {
  const count = boxes.length;
  if (count <= 1) return;
  const mins = [0, 1, 2].map((axis) => Float64Array.from(boxes, (box) => box[axis]!));
  const maxs = [0, 1, 2].map((axis) => Float64Array.from(boxes, (box) => box[axis + 3]!));
  const scores = [0, 1, 2].map((axis) => {
    const low = mins[axis]!;
    const high = maxs[axis]!;
    const extents = high.map((value, index) => Math.max(value - low[index]!, eps));
    const spread = high.reduce((a, b) => Math.max(a, b)) - low.reduce((a, b) => Math.min(a, b));
    return spread / Math.max(median(extents), eps);
  });
  let axis = 0;
  for (let index = 1; index < 3; index += 1) if (scores[index]! > scores[axis]!) axis = index;
  const order = argsortStable(mins[axis]!);
  const sorted = (values: Float64Array): Float64Array => Float64Array.from(order, (index) => values[index]!);
  const min0 = sorted(mins[axis]!);
  const max0 = sorted(maxs[axis]!);
  const min1 = sorted(mins[(axis + 1) % 3]!);
  const max1 = sorted(maxs[(axis + 1) % 3]!);
  const min2 = sorted(mins[(axis + 2) % 3]!);
  const max2 = sorted(maxs[(axis + 2) % 3]!);
  for (let a = 0; a < count; a += 1) {
    const limit = max0[a]! + eps;
    for (let b = a + 1; b < count && min0[b]! <= limit; b += 1) {
      if (max1[b]! >= min1[a]! - eps && min1[b]! <= max1[a]! + eps &&
        max2[b]! >= min2[a]! - eps && min2[b]! <= max2[a]! + eps) {
        yield order[a]! < order[b]! ? [order[a]!, order[b]!] : [order[b]!, order[a]!];
      }
    }
  }
}

interface Shells {
  faces: FaceArray[];
  volumes: number[];
  bounds: Bounds[];
}

/**
 * Partition closed shells into geometric interaction groups and compute depths. Only shells whose boxes
 * overlap are intersected, and separate groups never affect each other.
 */
function analyzeOutwardShellGroups(
  vertices: VertexArray, { faces: shellFaces, volumes: signedVolumes, bounds }: Shells,
): { depths: (number | null)[]; groups: ShellInteractionGroup[] } {
  const count = shellFaces.length;
  const depths: (number | null)[] = new Array<number>(count).fill(0);
  if (count === 0) return { depths, groups: [] };
  const eps = 1e-6;
  const pairs = iterAabbOverlappingPairs(bounds, eps);
  let next = pairs.next();
  if (next.done) return { depths, groups: depths.map((_, index) => singleShellGroup(index)) };

  const solids = new Map<number, { solid: Manifold; volume: number }>();
  const failedShells = new Set<number>();
  const extractor = new PartExtractor(vertices, vertices.length / 3);
  const solidOf = (index: number): { solid: Manifold; volume: number } | null => {
    const known = solids.get(index);
    if (known !== undefined) return known;
    if (failedShells.has(index)) return null;
    const part = extractor.extract(shellFaces[index]!);
    if (signedVolumes[index]! < 0.0) swapLastTwo(part.faces);
    let solid: Manifold | null = null;
    try {
      solid = Manifold.fromMesh64(part.vertices, part.faces);
      if (solid.status() === "NoError" && !solid.isEmpty()) {
        const volume = solid.volume();
        if (Number.isFinite(volume) && volume > MIN_SHELL_VOLUME_MM3) {
          const entry = { solid, volume };
          solids.set(index, entry);
          solid = null;
          return entry;
        }
      }
    } catch (error) {
      if (isModelSurfaceFatalError(error) || !(error instanceof BuiltinError)) throw error;
    } finally {
      solid?.delete();
    }
    failedShells.add(index);
    return null;
  };

  const parent = Int32Array.from({ length: count }, (_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  const join = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA < rootB) parent[rootB] = rootA;
    else if (rootB < rootA) parent[rootA] = rootB;
  };
  const containmentShells = new Set<number>();
  const partialShells = new Set<number>();
  const failureShells = new Set<number>();
  const isStrictlyInside = (inner: Bounds, outer: Bounds): boolean => [0, 1, 2].every((axis) =>
    inner[axis]! > outer[axis]! + eps && inner[axis + 3]! < outer[axis + 3]! - eps);

  const intersectionVolume = (a: Manifold, b: Manifold): number => {
    let intersection: Manifold | null = null;
    try {
      intersection = a.intersect(b);
      return intersection.isEmpty() ? 0.0 : intersection.volume();
    } catch (error) {
      if (isModelSurfaceFatalError(error) || !(error instanceof BuiltinError)) throw error;
      return NaN;
    } finally {
      intersection?.delete();
    }
  };
  const processPair = (i: number, j: number): void => {
    const a = solidOf(i);
    const b = solidOf(j);
    const volume = a === null || b === null ? NaN : intersectionVolume(a.solid, b.solid);
    if (a === null || b === null || !Number.isFinite(volume)) {
      join(i, j);
      failureShells.add(i);
      return;
    }
    // Contact without volume is not an intersection. The limit is absolute: a limit relative to the part
    // would drop small real corner penetrations of large plates.
    if (volume <= MIN_OVERLAP_VOLUME_MM3) return;
    join(i, j);
    const tolerance = Math.max(MIN_OVERLAP_VOLUME_MM3, 1e-5 * Math.min(a.volume, b.volume));
    if (Math.abs(volume - a.volume) <= tolerance && a.volume < b.volume - tolerance &&
      isStrictlyInside(bounds[i]!, bounds[j]!)) {
      depths[i]! += 1;
      containmentShells.add(i);
    } else if (Math.abs(volume - b.volume) <= tolerance && b.volume < a.volume - tolerance &&
      isStrictlyInside(bounds[j]!, bounds[i]!)) {
      depths[j]! += 1;
      containmentShells.add(i);
    } else {
      partialShells.add(i);
    }
  };

  try {
    for (let pairCount = 1; !next.done; next = pairs.next(), pairCount += 1) {
      if (pairCount > MAX_SHELL_INTERSECTION_PAIRS) throw new ModelSurfaceError(MODEL_SURFACE_SELECTION_TOO_COMPLEX);
      processPair(...next.value);
    }
  } finally {
    for (const { solid } of solids.values()) solid.delete();
  }

  const members = new Map<number, number[]>();
  for (let index = 0; index < count; index += 1) {
    const root = find(index);
    if (!members.has(root)) members.set(root, []);
    members.get(root)!.push(index);
  }
  const rootsOf = (indices: Iterable<number>): Set<number> => new Set([...indices].map(find));
  const partialRoots = rootsOf(partialShells);
  const containmentRoots = rootsOf(containmentShells);
  const failureRoots = rootsOf([...failedShells, ...failureShells]);
  const groups = [...members.keys()].sort((a, b) => a - b).map((root): ShellInteractionGroup => {
    const shellIndices = members.get(root)!;
    const hasPartialIntersection = partialRoots.has(root);
    const hasContainment = containmentRoots.has(root);
    const hasFailure = failureRoots.has(root);
    if (hasPartialIntersection || hasFailure) for (const index of shellIndices) depths[index] = null;
    return {
      shellIndices, hasPartialIntersection, hasContainment, hasFailure,
      needsUnion: hasPartialIntersection && !hasContainment && !hasFailure &&
        shellIndices.every((index) => signedVolumes[index]! > MIN_SHELL_VOLUME_MM3),
    };
  });
  return { depths, groups };
}

/** `faces[:, [0, 2, 1]]` in place. */
function swapLastTwo(faces: Uint32Array): void {
  for (let index = 0; index < faces.length; index += 3) {
    const second = faces[index + 1]!;
    faces[index + 1] = faces[index + 2]!;
    faces[index + 2] = second;
  }
}

function groupsStatus(
  signedVolumes: readonly number[], depths: readonly (number | null)[], groups: readonly ShellInteractionGroup[],
): "ok" | "not_volume" {
  for (const group of groups) {
    if (group.hasFailure) return "not_volume";
    if (group.hasPartialIntersection) {
      if (!group.needsUnion) return "not_volume";
      continue;
    }
    for (const index of group.shellIndices) {
      const depth = depths[index]!;
      if (depth === null) return "not_volume";
      const volume = signedVolumes[index]!;
      if (Math.abs(volume) <= MIN_SHELL_VOLUME_MM3 || (volume > 0.0) !== (depth % 2 === 0)) return "not_volume";
    }
  }
  return "ok";
}

function computeClosedShells(mesh: Trimesh): ClosedShellAnalysis {
  const { vertices, faces, vertexCount } = mesh;
  const components = edgeConnectedFaceComponents(edgeFaces(faces, vertexCount, { skipCollapsed: false }));
  const failed = (status: "not_watertight" | "not_volume"): ClosedShellAnalysis =>
    ({ status, components, signedVolumes: [], depths: [], groups: [] });
  if (components.length === 0) return failed("not_volume");

  const { isWatertight, isWindingConsistent } = meshWatertight(mesh);
  const extractor = isWatertight && isWindingConsistent ? null : new PartExtractor(vertices, vertexCount);
  const shells: Shells = { faces: [], volumes: [], bounds: [] };
  for (const component of components) {
    const shellFaces = takeFaces(faces, component);
    if (extractor !== null) {
      const part = extractor.extract(shellFaces);
      const topology = checkWatertight(new Trimesh(part.vertices, part.faces));
      if (!topology.isWatertight) return failed("not_watertight");
      if (!topology.isWindingConsistent) return failed("not_volume");
    }
    const { volume, bounds, extents } = signedVolumeAndBounds(vertices, shellFaces);
    if (isCollapsedOrOverlapping(volume, extents, shellFaces)) return failed("not_volume");
    shells.faces.push(shellFaces);
    shells.volumes.push(volume);
    shells.bounds.push(bounds);
  }
  if (components.length === 1) {
    return {
      status: shells.volumes[0]! > MIN_SHELL_VOLUME_MM3 ? "ok" : "not_volume",
      components, signedVolumes: shells.volumes, depths: [0], groups: [singleShellGroup(0)],
    };
  }
  const { depths, groups } = analyzeOutwardShellGroups(vertices, shells);
  return {
    status: groupsStatus(shells.volumes, depths, groups), components, signedVolumes: shells.volumes, depths, groups,
  };
}

/** Analyze closed-shell watertightness, containment groups, and union needs. The result is cached. */
export const analyzeClosedShells = (mesh: Trimesh): ClosedShellAnalysis => cachedFor(mesh, computeClosedShells);

/**
 * `trimesh.repair.fix_winding` for one closed shell: walk the faces breadth-first from the first face of
 * trimesh's adjacency list and reverse the ones that do not fit.
 */
function fixWinding(faces: Uint32Array, vertexCount: number): Uint32Array {
  const edges = edgeFaces(faces, vertexCount, { skipCollapsed: false });
  const sorted = sortFaceEdges(faces, vertexCount);
  // trimesh sorts the shared edges by a hash: the high vertex first, then the low one.
  let first = -1;
  forEachEdgeGroup(sorted, (start, end) => {
    if (end - start !== 2) return;
    const edge = sorted.order[start]!;
    if (Math.floor(edge / 3) === Math.floor(sorted.order[start + 1]! / 3)) return;
    if (first < 0 || sorted.high[edge]! < sorted.high[first]! ||
      (sorted.high[edge] === sorted.high[first] && sorted.low[edge]! < sorted.low[first]!)) first = edge;
  });
  const result = faces.slice();
  if (first < 0) return result;
  const faceCount = faces.length / 3;
  const visited = new Uint8Array(faceCount);
  const reversed = new Uint8Array(faceCount);
  const queue = [Math.floor(first / 3)];
  visited[queue[0]!] = 1;
  for (let head = 0; head < queue.length; head += 1) {
    const face = queue[head]!;
    for (let corner = 0; corner < 3; corner += 1) {
      const edge = edges.edgeOf[3 * face + corner]!;
      const begin = edges.start[edge]!;
      if (edges.start[edge + 1]! - begin !== 2) continue;
      const other = edges.faces[begin]! === face ? edges.faces[begin + 1]! : edges.faces[begin]!;
      if (visited[other] === 1) continue;
      visited[other] = 1;
      queue.push(other);
      // The shared edge must start at different vertices in the two faces.
      const otherCorner = [0, 1, 2].find((index) => edges.edgeOf[3 * other + index] === edge)!;
      const runsSameWay = faces[3 * face + corner] === faces[3 * other + otherCorner];
      if (runsSameWay === (reversed[face] === 1)) continue;
      reversed[other] = 1;
      result[3 * other] = faces[3 * other + 2]!;
      result[3 * other + 2] = faces[3 * other]!;
    }
  }
  return result;
}

/**
 * Fix per-shell winding consistency and restore even-odd cavity/solid orientation. Interaction groups are
 * independent, and groups that intersect are never changed.
 */
function repairWindingIfNeeded(mesh: Trimesh): [Trimesh, boolean] {
  const unchanged: [Trimesh, boolean] = [mesh, false];
  const { isWatertight, isWindingConsistent } = meshWatertight(mesh);
  if (!isWatertight) return unchanged;
  const { vertices, faces, vertexCount } = mesh;
  const components = edgeConnectedFaceComponents(edgeFaces(faces, vertexCount, { skipCollapsed: false }));
  if (components.length === 0) return unchanged;

  const shells: Shells = { faces: [], volumes: [], bounds: [] };
  const windingFixed: boolean[] = [];
  const extractor = isWindingConsistent ? null : new PartExtractor(vertices, vertexCount);
  for (const component of components) {
    let shellFaces = takeFaces(faces, component);
    let isFixed = false;
    if (extractor !== null) {
      const part = extractor.extract(shellFaces);
      const topology = checkWatertight(new Trimesh(part.vertices, part.faces));
      if (!topology.isWatertight) return unchanged;
      if (!topology.isWindingConsistent) {
        const fixed = fixWinding(part.faces, part.referenced.length);
        const after = checkWatertight(new Trimesh(part.vertices, fixed));
        if (!after.isWindingConsistent || !after.isWatertight) return unchanged;
        shellFaces = fixed.map((vertex) => part.referenced[vertex]!);
        isFixed = true;
      }
    }
    const { volume, bounds, extents } = signedVolumeAndBounds(vertices, shellFaces);
    if (isCollapsedOrOverlapping(volume, extents, shellFaces)) return unchanged;
    shells.faces.push(shellFaces);
    shells.volumes.push(volume);
    shells.bounds.push(bounds);
    windingFixed.push(isFixed);
  }

  const { depths, groups } = analyzeOutwardShellGroups(vertices, shells);
  const repairedFaces = Uint32Array.from(faces);
  const finalVolumes = [...shells.volumes];
  let isAnyRepaired = false;
  for (const group of groups) {
    if (group.hasPartialIntersection || group.hasFailure) {
      if (group.shellIndices.some((index) => windingFixed[index])) return unchanged;
      continue;
    }
    for (const index of group.shellIndices) {
      const depth = depths[index]!;
      if (depth === null) continue;
      const shellFaces = shells.faces[index] as Uint32Array;
      const isInverted = (shells.volumes[index]! > 0.0) !== (depth % 2 === 0);
      if (!isInverted && !windingFixed[index]) continue;
      if (isInverted) {
        swapLastTwo(shellFaces);
        finalVolumes[index] = -shells.volumes[index]!;
      }
      components[index]!.forEach((face, row) => repairedFaces.set(shellFaces.subarray(3 * row, 3 * row + 3), 3 * face));
      isAnyRepaired = true;
    }
  }
  const analysis: ClosedShellAnalysis = {
    status: groupsStatus(finalVolumes, depths, groups), components, signedVolumes: finalVolumes, depths, groups,
  };
  if (!isAnyRepaired) {
    setCachedFor(mesh, computeClosedShells, analysis);
    return unchanged;
  }
  const candidate = new Trimesh(vertices, repairedFaces, { ...mesh.metadata });
  const after = meshWatertight(candidate);
  if (!after.isWatertight || !after.isWindingConsistent || meshVolume(candidate) <= MIN_SHELL_VOLUME_MM3) return unchanged;
  setCachedFor(candidate, computeClosedShells, analysis);
  return [candidate, true];
}
