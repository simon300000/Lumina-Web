// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_layer_geometry.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Canonical physical-grid geometry for native Vector layer runs.
 *
 * Native SVG coordinates are converted to millimetres and noded on one shared
 * integer grid before any 3D allocation. This makes shared boundaries identical
 * by construction and keeps independent printable islands explicit.
 *
 * Rings and vertices are interleaved x, y arrays of print-grid integers
 * ("units"). Physical coordinates are `unit * gridMm`.
 */

import { Trimesh } from "../lib/trimesh.ts";
import { sum } from "../lib/np_reduce.ts";
import { fsum } from "../lib/py_fsum.ts";
import { forEachEdgeGroup, sortFaceEdges } from "../lib/trimesh_ops.ts";
import { ValueError } from "../engine/errors.ts";
import { triangulateFloat64 } from "../wasm/earcut.ts";
import {
  BaseGeometry,
  GEOSException,
  type Geometry,
  GeometryCollection,
  LineString,
  MultiPolygon,
  Point,
  Polygon,
  buffer,
  constrainedDelaunayTriangles,
  getCoordinates,
  getNumCoordinates,
  getParts,
  intersection,
  makeValidIfNeeded,
  normalize,
  orient,
  scale as scaleGeometry,
  setPrecision,
  toWkb,
  withSTRtree,
} from "../wasm/geos.ts";
import { PRINT_GRID_KEY } from "./svg_coordinate_domain.ts";
import { AdaptiveMeshAccumulator } from "./vector_mesh_spill.ts";

/** Physical-grid and fidelity policy for one Vector run group. */
export interface VectorLayerGeometryPolicy {
  gridMm: number;
}

export const DEFAULT_VECTOR_LAYER_GEOMETRY_POLICY: VectorLayerGeometryPolicy = { gridMm: 0.0001 };

/** `np.spacing` for a non-negative float32. */
function float32Spacing(value: number): number {
  const float = new Float32Array([value]);
  if (!Number.isFinite(float[0]!)) return NaN;
  const start = float[0]!;
  new Uint32Array(float.buffer)[0]! += 1;
  return Math.fround(float[0]! - start);
}

/**
 * Resolve a binary grid whose coordinates are exact in float32 output.
 *
 * Distinct decimal-grid points can still become collinear after independent
 * float32 rounding. A power-of-two grid avoids that second projection. Four
 * ULPs also bound integer coordinates below the float32 significand limit.
 */
export function resolveVectorWriterGridMm(
  maximumAbsCoordinateMm: number,
  options: { minimumMm?: number } = {},
): number {
  const minimumGrid = options.minimumMm ?? DEFAULT_VECTOR_LAYER_GEOMETRY_POLICY.gridMm;
  if (
    !Number.isFinite(maximumAbsCoordinateMm) || maximumAbsCoordinateMm < 0
    || !Number.isFinite(minimumGrid) || minimumGrid <= 0
  ) {
    throw new ValueError("Vector writer grid inputs must be finite and positive");
  }
  const writerUlp = Math.abs(float32Spacing(Math.fround(maximumAbsCoordinateMm)));
  if (!Number.isFinite(writerUlp)) throw new ValueError("Vector physical coordinates exceed float32 writer range");
  const requiredGrid = Math.max(minimumGrid, writerUlp * 4);
  let exponent = Math.ceil(Math.log2(requiredGrid));
  while (2 ** exponent < requiredGrid) exponent += 1;
  while (2 ** (exponent - 1) >= requiredGrid) exponent -= 1;
  return 2 ** exponent;
}

/** Snap one coordinate with the same half-grid rule as GEOS. */
export function snapVectorWriterCoordinateMm(coordinateMm: number, options: { gridMm: number }): number {
  const { gridMm } = options;
  if (!Number.isFinite(coordinateMm) || !Number.isFinite(gridMm) || gridMm <= 0) {
    throw new ValueError("Vector writer coordinate inputs must be finite");
  }
  const scaled = coordinateMm / gridMm;
  if (!Number.isFinite(scaled)) throw new ValueError("Vector writer coordinate exceeds canonical grid range");
  return Math.floor(scaled + 0.5) * gridMm;
}

/** One canonical polygon stored only as open integer rings. */
export interface IndexedPolygon {
  exteriorUnits: Float64Array;
  holeUnits: readonly Float64Array[];
  coordinateAliasCount: number;
}

/** Compact indexed rings for one fixed-Z printable footprint. */
export interface IndexedRunGroup {
  polygons: readonly IndexedPolygon[];
  gridMm: number;
  areaMm2: number;
  coordinateCount: number;
  holeCount: number;
}

/** One checked cap and its reusable directed boundary edges (pairs of vertices). */
interface ValidatedCap {
  faces: Uint32Array;
  boundaryEdges: Uint32Array;
}

interface PhysicalLayerSlab {
  geometry: Geometry;
  zStartMm: number;
  zEndMm: number;
}

// ---------------------------------------------------------- integer arithmetic

/**
 * An exact integer: a number if it is a safe integer, otherwise a bigint. `===`, `<` and `>` are
 * then exact, also between the two types. Print-grid coordinates normally stay below 2^24, so
 * almost everything is a number. Pass coordinates (which can be larger numbers) to `subtract` first.
 */
type Int = number | bigint;

// If a rounded result is a safe integer, the operation was exact.
const toInt = (value: bigint): Int => (Number.isSafeInteger(Number(value)) ? Number(value) : value);

/** `a - b` for integer coordinates, without any limit, like Python integers. */
function subtract(a: number, b: number): Int {
  const result = a - b;
  return Number.isSafeInteger(result) ? result : BigInt(a) - BigInt(b);
}

/** `a * b + c * d` without any limit, like Python integers. */
function sumOfProducts(a: Int, b: Int, c: Int, d: Int): Int {
  if (typeof a === "number" && typeof b === "number" && typeof c === "number" && typeof d === "number") {
    const first = a * b;
    const second = c * d;
    const result = first + second;
    if (Number.isSafeInteger(first) && Number.isSafeInteger(second) && Number.isSafeInteger(result)) return result;
  }
  return toInt(BigInt(a) * BigInt(b) + BigInt(c) * BigInt(d));
}

/** Wraps around like a NumPy int64. Sums and products only need this once, at the end. */
const wrap = (value: Int): Int => (typeof value === "number" ? value : toInt(BigInt.asIntN(64, value)));

const cross = (ax: Int, ay: Int, bx: Int, by: Int): Int => sumOfProducts(ax, by, -ay, bx);
const dot = (ax: Int, ay: Int, bx: Int, by: Int): Int => sumOfProducts(ax, bx, ay, by);

/** NumPy int64 `ax * by - ay * bx`. */
export const int64Cross = (ax: Int, ay: Int, bx: Int, by: Int): Int => wrap(cross(ax, ay, bx, by));
/** NumPy int64 `ax * bx + ay * by`. */
export const int64Dot = (ax: Int, ay: Int, bx: Int, by: Int): Int => wrap(dot(ax, ay, bx, by));
/** Python `abs`. */
const abs = (value: Int): Int => (value < 0 ? -value : value);
/** NumPy int64 `np.abs`: the result for -2^63 is -2^63. */
export const int64Abs = (value: Int): Int => wrap(abs(value));
/** Python `a + b`. */
const add = (a: Int, b: Int): Int => sumOfProducts(a, 1, b, 1);

/** `np.rint`. */
function rint(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction < 0.5) return floor;
  if (fraction > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

export function signedTwiceTriangle(units: Float64Array, faces: ArrayLike<number>, face: number): Int {
  const a = faces[3 * face]! * 2;
  const b = faces[3 * face + 1]! * 2;
  const c = faces[3 * face + 2]! * 2;
  return int64Cross(
    subtract(units[b]!, units[a]!), subtract(units[b + 1]!, units[a + 1]!),
    subtract(units[c]!, units[a]!), subtract(units[c + 1]!, units[a + 1]!),
  );
}

export function signedTwiceRingArea(ring: Float64Array): number {
  const terms = new Float64Array(ring.length / 2);
  for (let i = 0; i < ring.length; i += 2) {
    const next = (i + 2) % ring.length;
    terms[i / 2] = ring[i]! * ring[next + 1]! - ring[i + 1]! * ring[next]!;
  }
  return sum(terms);
}

function concatRings(rings: readonly Float64Array[]): Float64Array {
  const out = new Float64Array(rings.reduce((total, ring) => total + ring.length, 0));
  let cursor = 0;
  for (const ring of rings) {
    out.set(ring, cursor);
    cursor += ring.length;
  }
  return out;
}

/** Gives every distinct coordinate one id, in `(x, y)` order. */
function coordinateIds(units: Float64Array): { ids: Uint32Array; order: Uint32Array; count: number } {
  const order = new Uint32Array(units.length / 2).map((_, index) => index);
  order.sort((a, b) => units[2 * a]! - units[2 * b]! || units[2 * a + 1]! - units[2 * b + 1]! || a - b);
  const ids = new Uint32Array(order.length);
  let count = 0;
  order.forEach((vertex, position) => {
    const previous = order[position - 1];
    if (
      previous !== undefined
      && (units[2 * vertex] !== units[2 * previous] || units[2 * vertex + 1] !== units[2 * previous + 1])
    ) {
      count += 1;
    }
    ids[vertex] = count;
  });
  return { ids, order, count: order.length === 0 ? 0 : count + 1 };
}

// ------------------------------------------------------- contacts between rings

/** Insert exact point contacts into every ring segment they lie on. Nothing wraps: upstream uses Python integers. */
export function ringWithContactNodes(ring: Float64Array, contacts: ReadonlyMap<string, readonly [number, number]>): Float64Array {
  if (contacts.size === 0) return ring;
  const output: number[] = [];
  for (let i = 0; i < ring.length; i += 2) {
    const next = (i + 2) % ring.length;
    const startX = ring[i]!;
    const startY = ring[i + 1]!;
    output.push(startX, startY);
    const deltaX = subtract(ring[next]!, startX);
    const deltaY = subtract(ring[next + 1]!, startY);
    const squaredLength = dot(deltaX, deltaY, deltaX, deltaY);
    const interior: { projection: Int; point: readonly [number, number] }[] = [];
    for (const point of contacts.values()) {
      const relativeX = subtract(point[0], startX);
      const relativeY = subtract(point[1], startY);
      const projection = dot(relativeX, relativeY, deltaX, deltaY);
      if (cross(relativeX, relativeY, deltaX, deltaY) === 0 && projection > 0 && projection < squaredLength) {
        interior.push({ projection, point });
      }
    }
    interior.sort((a, b) => (a.projection < b.projection ? -1 : 1));
    for (const { point } of interior) output.push(point[0], point[1]);
  }
  return Float64Array.from(output);
}

/** Represent every cross-ring point contact as an explicit ring vertex. */
export function nodeIndexedPolygonRingContacts(polygon: IndexedPolygon): IndexedPolygon {
  const rings = [polygon.exteriorUnits, ...polygon.holeUnits];
  if (rings.length <= 1) return polygon;
  const ringLines = rings.map((ring) => new LineString(concatRings([ring, ring.subarray(0, 2)])));
  const contacts = rings.map(() => new Map<string, readonly [number, number]>());
  const [sources, targets] = withSTRtree(ringLines, (tree) => tree.query(ringLines, "intersects"));
  const pairs: [number, number][] = [];
  sources.forEach((first, match) => {
    if (first < targets[match]!) pairs.push([first, targets[match]!]);
  });
  const intersections = pairs.length === 0 ? [] : intersection(
    pairs.map(([first]) => ringLines[first]!), pairs.map(([, second]) => ringLines[second]!),
  );
  pairs.forEach(([first, second], index) => {
    for (const part of getParts(intersections[index]!)) {
      if (!(part instanceof Point)) throw new ValueError("Vector polygon rings overlap on the writer grid");
      const { x, y } = part;
      if (!Number.isInteger(x) || !Number.isInteger(y)) {
        throw new ValueError("Vector polygon ring contact left the canonical grid");
      }
      const key = `${x},${y}`;
      contacts[first]!.set(key, [x, y]);
      contacts[second]!.set(key, [x, y]);
    }
  });

  const occurrences = contacts.reduce((total, items) => total + items.size, 0);
  const unique = new Set(contacts.flatMap((items) => [...items.keys()]));
  const coordinateAliasCount = occurrences - unique.size;
  if (coordinateAliasCount === 0) return polygon;
  const [exteriorUnits, ...holeUnits] = rings.map((ring, index) => ringWithContactNodes(ring, contacts[index]!));
  return { exteriorUnits: exteriorUnits!, holeUnits, coordinateAliasCount };
}

// --------------------------------------------------------------- polygon parts

/** Extract positive-area polygons while discarding dimensional residue. */
export function printablePolygonParts(geometry: Geometry): Polygon[] {
  if (geometry instanceof GeometryCollection) return geometry.geoms.flatMap(printablePolygonParts);
  if (!(geometry instanceof Polygon || geometry instanceof MultiPolygon)) return [];
  if (geometry.isEmpty || geometry.area <= 0) return [];
  if (!geometry.isValid) return printablePolygonParts(makeValidIfNeeded(geometry));
  return geometry instanceof Polygon ? [geometry] : geometry.geoms.flatMap(printablePolygonParts);
}

/** Return printable polygon parts, ignoring zero-area collection residue. */
function polygonParts(geometry: Geometry): Polygon[] {
  const parts = printablePolygonParts(geometry);
  if (parts.length === 0) throw new ValueError("Vector run group requires polygonal geometry");
  return parts;
}

export function indexedPolygonAreaMm2(polygon: IndexedPolygon, gridMm: number): number {
  let twiceAreaUnits = Math.abs(signedTwiceRingArea(polygon.exteriorUnits));
  twiceAreaUnits -= fsum(polygon.holeUnits.map((ring) => Math.abs(signedTwiceRingArea(ring))));
  if (!Number.isFinite(twiceAreaUnits) || twiceAreaUnits <= 0) {
    throw new ValueError("Vector canonical polygon has non-positive area");
  }
  return twiceAreaUnits * gridMm * gridMm * 0.5;
}

/** Give an open ring one start (lowest y, then x) independent of its SVG serialization. */
function canonicalizeRingStart(ring: Float64Array): Float64Array {
  let start = 0;
  for (let i = 2; i < ring.length; i += 2) {
    if (ring[i + 1]! < ring[start + 1]! || (ring[i + 1] === ring[start + 1] && ring[i]! < ring[start]!)) start = i;
  }
  return start === 0 ? ring : concatRings([ring.subarray(start), ring.subarray(0, start)]);
}

function reversedRing(ring: Float64Array): Float64Array {
  const out = new Float64Array(ring.length);
  for (let i = 0; i < ring.length; i += 2) {
    out[i] = ring[ring.length - 2 - i]!;
    out[i + 1] = ring[ring.length - 1 - i]!;
  }
  return out;
}

export function orientedPolygonRings(polygon: IndexedPolygon): Float64Array[] {
  return [polygon.exteriorUnits, ...polygon.holeUnits].map((ring, index) => {
    const signedArea = signedTwiceRingArea(ring);
    if (signedArea === 0 || !Number.isFinite(signedArea)) {
      throw new ValueError("Vector canonical ring has zero signed area");
    }
    return canonicalizeRingStart(signedArea > 0 === (index === 0) ? ring : reversedRing(ring));
  });
}

/** Return the planar-triangulation face count for possibly touching rings. */
function canonicalCapFaceCount(rings: readonly Float64Array[], coordinateAliasCount: number): number {
  if (coordinateAliasCount < 0) throw new ValueError("Vector canonical cap has invalid coordinate aliases");
  const vertexCount = rings.reduce((total, ring) => total + ring.length / 2, 0);
  const faceCount = vertexCount + 2 * (rings.length - 1) - 2 - 2 * coordinateAliasCount;
  if (faceCount <= 0) throw new ValueError("Vector canonical cap has no printable faces");
  return faceCount;
}

// ------------------------------------------------------------------- cap checks

/** One cap's vertices: print-grid units, their physical scale, and shared lookups. */
export class CapVertices {
  readonly count: number;
  /**
   * Like upstream, the units are calculated back from the physical coordinates. At 2^51 and
   * above, they can differ from the original units if the grid is not a power of two.
   */
  readonly units: Float64Array;
  /** Vertex → id of its distinct coordinate. */
  readonly ids: Uint32Array;
  /** Vertices sorted by coordinate. */
  readonly order: Uint32Array;
  readonly distinct: number;
  /** The float32 coordinates that the writer stores. */
  readonly writer: Float32Array;

  constructor(ringUnits: Float64Array, readonly gridMm: number) {
    this.count = ringUnits.length / 2;
    this.units = ringUnits.map((value) => rint((value * gridMm) / gridMm) + 0);
    const { ids, order, count } = coordinateIds(this.units);
    this.ids = ids;
    this.order = order;
    this.distinct = count;
    this.writer = Float32Array.from(ringUnits, (value) => value * gridMm);
  }

  /** An undirected edge between two coordinates. Exact below about 94 million vertices. */
  edgeKey(a: number, b: number): number {
    const first = this.ids[a]!;
    const second = this.ids[b]!;
    return Math.min(first, second) * this.distinct + Math.max(first, second);
  }

  /** Doubled XY area of the stored float32 triangle, computed in float64. */
  writerArea(a: number, b: number, c: number): number {
    const w = this.writer;
    return (w[2 * b]! - w[2 * a]!) * (w[2 * c + 1]! - w[2 * a + 1]!)
      - (w[2 * b + 1]! - w[2 * a + 1]!) * (w[2 * c]! - w[2 * a]!);
  }
}

function expectedBoundaryKeys(vertices: CapVertices, ringEnds: readonly number[]): Float64Array {
  const keys = new Float64Array(vertices.count);
  let start = 0;
  for (const end of ringEnds) {
    for (let i = start; i < end; i += 1) keys[i] = vertices.edgeKey(i, i + 1 === end ? start : i + 1);
    start = end;
  }
  return keys;
}

/** Return the noded ring arc represented by one triangulator edge. */
export function straightRingChain(
  vertices: CapVertices, ringEnds: readonly number[], startIndex: number, endIndex: number,
): number[] | null {
  const { units, ids } = vertices;
  const startX = units[2 * startIndex]!;
  const startY = units[2 * startIndex + 1]!;
  const deltaX = subtract(units[2 * endIndex]!, startX);
  const deltaY = subtract(units[2 * endIndex + 1]!, startY);
  const squaredLength = int64Dot(deltaX, deltaY, deltaX, deltaY);
  let ringStart = 0;
  for (const ringEnd of ringEnds) {
    const size = ringEnd - ringStart;
    const starts: number[] = [];
    const ends: number[] = [];
    for (let position = 0; position < size; position += 1) {
      if (ids[ringStart + position] === ids[startIndex]) starts.push(position);
      if (ids[ringStart + position] === ids[endIndex]) ends.push(position);
    }
    for (const first of starts) {
      for (const last of ends) {
        if (first === last) continue;
        for (const step of [1, -1]) {
          const length = ((((last - first) * step) % size) + size) % size + 1;
          if (length <= 2) continue;
          const chain: number[] = [];
          let previous: Int = -1; // a projection is never negative
          for (let i = 0; i < length; i += 1) {
            const vertex = ringStart + ((((first + i * step) % size) + size) % size);
            const relativeX = subtract(units[2 * vertex]!, startX);
            const relativeY = subtract(units[2 * vertex + 1]!, startY);
            const projection = int64Dot(relativeX, relativeY, deltaX, deltaY);
            if (
              int64Cross(relativeX, relativeY, deltaX, deltaY) !== 0
              || projection < 0 || projection > squaredLength || projection <= previous
            ) {
              break;
            }
            previous = projection;
            chain.push(vertex);
          }
          if (chain.length === length) return chain;
        }
      }
    }
    ringStart = ringEnd;
  }
  return null;
}

/** Faces that use two corners from the given pair of vertices. */
function facesWithEdge(faces: ArrayLike<number>, first: number, second: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < faces.length; i += 3) {
    let hits = 0;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = faces[i + corner]!;
      if (vertex === first || vertex === second) hits += 1;
    }
    if (hits === 2) out.push(i / 3);
  }
  return out;
}

function oppositeVertex(faces: ArrayLike<number>, face: number, first: number, second: number): number {
  for (let corner = 0; corner < 3; corner += 1) {
    const vertex = faces[3 * face + corner]!;
    if (vertex !== first && vertex !== second) return vertex;
  }
  throw new Error("Vector canonical cap face has no opposite vertex");
}

/** Split cap triangles at collinear ring nodes omitted by triangulators. */
export function restoreNodedCapBoundary(
  vertices: CapVertices, capFaces: Uint32Array, ringEnds: readonly number[],
): Uint32Array {
  let faces = expandWriterDegenerateCapFaces(vertices, capFaces);
  const expected = new Set(expectedBoundaryKeys(vertices, ringEnds));
  for (let split = 0; split < vertices.count; split += 1) {
    const edges = sortFaceEdges(faces, vertices.count);
    let unexpected = -1;
    forEachEdgeGroup(edges, (start, end) => {
      if (unexpected >= 0 || end - start !== 1) return;
      const edge = edges.order[start]!;
      if (!expected.has(vertices.edgeKey(edges.low[edge]!, edges.high[edge]!))) unexpected = edge;
    });
    if (unexpected < 0) return faces;

    const first = edges.low[unexpected]!;
    const second = edges.high[unexpected]!;
    const chain = straightRingChain(vertices, ringEnds, first, second);
    if (chain === null) throw new ValueError("Vector canonical cap introduced a non-ring boundary edge");
    const owning = facesWithEdge(faces, first, second);
    if (owning.length !== 1) throw new ValueError("Vector canonical cap boundary edge has ambiguous ownership");
    const face = owning[0]!;
    const opposite = oppositeVertex(faces, face, first, second);
    const next = new Uint32Array(faces.length + 3 * (chain.length - 2));
    next.set(faces.subarray(0, 3 * face));
    for (let i = 0; i < chain.length - 1; i += 1) next.set([chain[i]!, chain[i + 1]!, opposite], 3 * (face + i));
    next.set(faces.subarray(3 * face + 3), 3 * (face + chain.length - 1));
    faces = next;
  }
  throw new ValueError("Vector canonical cap could not restore all ring nodes");
}

/**
 * Give every material fan at a point contact its own vertex index.
 *
 * OGC-valid polygon rings may meet at one coordinate. Constrained
 * triangulators collapse those coordinate aliases to one index, which makes
 * the future vertical edge non-manifold. The printable cap already contains
 * one edge-connected triangle fan per boundary occurrence, so reuse the
 * existing coincident ring indices to separate those fans without moving a
 * coordinate or changing coverage.
 */
export function splitCoincidentCapFans(
  vertices: CapVertices, capFaces: Uint32Array, expectedAliasCount: number,
): Uint32Array {
  const faces = capFaces.slice();
  if (vertices.count - vertices.distinct !== expectedAliasCount) {
    throw new ValueError("Vector cap coordinate aliases differ from its rings");
  }
  for (let groupStart = 0; groupStart < vertices.count;) {
    const id = vertices.ids[vertices.order[groupStart]!]!;
    let groupEnd = groupStart + 1;
    while (groupEnd < vertices.count && vertices.ids[vertices.order[groupEnd]!] === id) groupEnd += 1;
    // Vertices with equal coordinates are in ascending order.
    const aliases = vertices.order.subarray(groupStart, groupEnd);
    groupStart = groupEnd;
    if (aliases.length > 1) splitFans(faces, aliases);
  }
  return faces;
}

function splitFans(faces: Uint32Array, aliases: Uint32Array): void {
  const representative = aliases[0]!;
  const aliasSet = new Set(aliases);
  const neighborFaces = new Map<number, number[]>();
  const faceNeighbors = new Map<number, number[]>();
  for (let face = 0; face < faces.length / 3; face += 1) {
    const neighbors: number[] = [];
    let incident = false;
    for (let corner = 3 * face; corner < 3 * face + 3; corner += 1) {
      if (aliasSet.has(faces[corner]!)) {
        faces[corner] = representative;
        incident = true;
      } else neighbors.push(faces[corner]!);
    }
    if (incident) faceNeighbors.set(face, neighbors);
  }
  if (faceNeighbors.size === 0) throw new ValueError("Vector cap omitted a coincident boundary vertex");
  for (const [face, neighbors] of faceNeighbors) {
    if (neighbors.length !== 2) throw new ValueError("Vector cap has a degenerate contact fan");
    for (const neighbor of neighbors) {
      const list = neighborFaces.get(neighbor);
      if (list) list.push(face);
      else neighborFaces.set(neighbor, [face]);
    }
  }

  // Faces are visited in ascending order, so components are ordered by their lowest face.
  const remaining = new Set(faceNeighbors.keys());
  const components: number[][] = [];
  for (const start of faceNeighbors.keys()) {
    if (!remaining.delete(start)) continue;
    const component: number[] = [];
    const pending = [start];
    for (let face = pending.pop(); face !== undefined; face = pending.pop()) {
      component.push(face);
      for (const neighbor of faceNeighbors.get(face)!) {
        for (const adjacent of neighborFaces.get(neighbor)!) {
          if (remaining.delete(adjacent)) pending.push(adjacent);
        }
      }
    }
    components.push(component);
  }
  if (components.length !== aliases.length) {
    throw new ValueError("Vector cap contact fans do not match boundary occurrences");
  }
  components.forEach((component, index) => {
    for (const face of component) {
      for (let corner = 3 * face; corner < 3 * face + 3; corner += 1) {
        if (faces[corner] === representative) faces[corner] = aliases[index]!;
      }
    }
  });
}

/** Return cap boundary edges in the owning CCW triangle direction. */
function orientedCapBoundaryEdges(faces: Uint32Array, vertexCount: number): Uint32Array {
  const edges = sortFaceEdges(faces, vertexCount);
  const boundary: number[] = [];
  forEachEdgeGroup(edges, (start, end) => {
    if (end - start > 2) throw new ValueError("Vector canonical cap has non-manifold edge incidence");
    if (end - start === 2) return;
    const edge = edges.order[start]!;
    boundary.push(faces[edge]!, faces[edge % 3 === 2 ? edge - 2 : edge + 1]!);
  });
  return Uint32Array.from(boundary);
}

/** Orient and validate one cap without building a 3D fallback. */
export function validateCapIndices(
  vertices: CapVertices, capFaces: Uint32Array, ringEnds: readonly number[],
  expectedAreaMm2: number, coordinateAliasCount: number,
): ValidatedCap {
  let faces = capFaces;
  if (faces.length === 0 || faces.some((vertex) => vertex >= vertices.count)) {
    throw new ValueError("Vector canonical cap triangulation has invalid indices");
  }
  for (let i = 0; i < faces.length; i += 3) {
    if (faces[i] === faces[i + 1] || faces[i + 1] === faces[i + 2] || faces[i + 2] === faces[i]) {
      throw new ValueError("Vector canonical cap triangulation is index-degenerate");
    }
  }
  const areas = new Float64Array(faces.length / 3);
  const reversed: number[] = [];
  for (let face = 0; face < areas.length; face += 1) {
    const area = signedTwiceTriangle(vertices.units, faces, face);
    if (area === 0) throw new ValueError("Vector canonical cap triangulation is coordinate-degenerate");
    if (area < 0) reversed.push(face);
    areas[face] = Number(int64Abs(area));
  }
  for (const face of reversed) {
    const second = faces[3 * face + 1]!;
    faces[3 * face + 1] = faces[3 * face + 2]!;
    faces[3 * face + 2] = second;
  }
  const { gridMm } = vertices;
  const capArea = fsum(areas) * gridMm * gridMm * 0.5;
  if (Math.abs(capArea - expectedAreaMm2) > Math.max(1e-9, expectedAreaMm2 * 1e-9)) {
    throw new ValueError("Vector canonical cap triangulation changed coverage");
  }

  if (coordinateAliasCount !== 0) faces = splitCoincidentCapFans(vertices, faces, coordinateAliasCount);
  const boundaryEdges = orientedCapBoundaryEdges(faces, vertices.count);
  const degrees = new Uint32Array(vertices.count);
  for (const vertex of boundaryEdges) degrees[vertex]! += 1;
  if (degrees.some((degree) => degree !== 0 && degree !== 2)) {
    throw new ValueError("Vector canonical cap retains a pinched boundary vertex");
  }

  const actual = new Float64Array(boundaryEdges.length / 2);
  for (let i = 0; i < actual.length; i += 1) {
    actual[i] = vertices.edgeKey(boundaryEdges[2 * i]!, boundaryEdges[2 * i + 1]!);
  }
  actual.sort();
  const expected = expectedBoundaryKeys(vertices, ringEnds).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new ValueError("Vector canonical cap boundary differs from its rings");
  }
  return { faces, boundaryEdges };
}

/**
 * Flip a cap ear diagonal until every triangle survives float32 output.
 *
 * A triangulator can retain a zero-area ear to keep a collinear boundary
 * vertex, or emit an extremely thin positive-area ear that becomes collinear
 * in float32. In both cases the ear and its positive neighbour form a local
 * quadrilateral. Flipping their shared diagonal preserves the exact integer
 * boundary and total area while producing two writer-representable faces.
 */
export function expandWriterDegenerateCapFaces(vertices: CapVertices, capFaces: Uint32Array): Uint32Array {
  let output = capFaces.slice();
  const { units } = vertices;
  const isDegenerate = (faces: ArrayLike<number>, face: number): boolean =>
    signedTwiceTriangle(units, faces, face) === 0
    || vertices.writerArea(faces[3 * face]!, faces[3 * face + 1]!, faces[3 * face + 2]!) === 0;
  const degenerate = Uint8Array.from({ length: output.length / 3 }, (_, face) => (isDegenerate(output, face) ? 1 : 0));
  let flags: Uint8Array = degenerate;

  const findFlip = (zeroFace: number): { adjacent: number; replacement: number[] } | null => {
    const corners = Array.from(output.subarray(3 * zeroFace, 3 * zeroFace + 3));
    if (new Set(corners).size !== 3) throw new ValueError("Vector canonical cap has an index-degenerate ear");
    for (let position = 0; position < 3; position += 1) {
      const middle = corners[position]!;
      const [first, second] = corners.filter((_, index) => index !== position) as [number, number];
      const middleX = units[2 * middle]!;
      const middleY = units[2 * middle + 1]!;
      if (int64Dot(
        subtract(middleX, units[2 * first]!), subtract(middleY, units[2 * first + 1]!),
        subtract(middleX, units[2 * second]!), subtract(middleY, units[2 * second + 1]!),
      ) > 0) continue;
      for (const adjacent of facesWithEdge(output, first, second)) {
        if (adjacent === zeroFace || flags[adjacent]) continue;
        const opposite = oppositeVertex(output, adjacent, first, second);
        const replacement = [first, middle, opposite, middle, second, opposite];
        if (isDegenerate(replacement, 0) || isDegenerate(replacement, 1)) continue;
        // Upstream adds the old areas as Python integers, but the new ones as int64.
        const before = add(
          abs(signedTwiceTriangle(units, output, adjacent)), abs(signedTwiceTriangle(units, output, zeroFace)),
        );
        const after = wrap(add(
          int64Abs(signedTwiceTriangle(units, replacement, 0)), int64Abs(signedTwiceTriangle(units, replacement, 1)),
        ));
        if (before === after) return { adjacent, replacement };
      }
    }
    return null;
  };

  const maximumRepairs = Math.max(1, output.length / 3);
  for (let repair = 0; repair < maximumRepairs; repair += 1) {
    const firstDegenerate = flags.indexOf(1);
    if (firstDegenerate < 0) return output;
    // Earcut can encode a straight boundary chain as several consecutive
    // zero-area ears. Start at the end of that chain, where a positive-area
    // neighbour exists, then work inward. Deleting the first ear eagerly
    // would remove a real boundary segment.
    let repaired = false;
    for (let face = flags.lastIndexOf(1); face >= 0; face = face === 0 ? -1 : flags.lastIndexOf(1, face - 1)) {
      const flip = findFlip(face);
      if (flip === null) continue;
      output.set(flip.replacement.slice(0, 3), 3 * face);
      output.set(flip.replacement.slice(3), 3 * flip.adjacent);
      flags[face] = 0;
      repaired = true;
      break;
    }
    if (repaired) continue;
    if (signedTwiceTriangle(units, output, firstDegenerate) !== 0) {
      throw new ValueError("Vector cap contains an unrepresentable float32 ear");
    }
    output = output.filter((_, index) => Math.floor(index / 3) !== firstDegenerate);
    flags = flags.filter((_, face) => face !== firstDegenerate);
    if (output.length === 0) throw new ValueError("Vector canonical cap contains no positive-area triangles");
  }
  throw new ValueError("Vector canonical cap has too many degenerate ears");
}

/** Triangulate canonical rings without changing their printable boundary. */
function canonicalCapFaces(
  polygon: IndexedPolygon, rings: readonly Float64Array[], units: Float64Array, ringEnds: readonly number[],
): Uint32Array {
  if (polygon.holeUnits.length === 0) {
    const faces = triangulateFloat64(units, ringEnds);
    if (faces.length === 0 || faces.some((vertex) => vertex >= units.length / 2)) {
      throw new ValueError("Vector canonical cap triangulation has invalid indices");
    }
    return faces;
  }

  const geometry = new Polygon(rings[0]!, rings.slice(1));
  let triangles: Geometry;
  try {
    triangles = constrainedDelaunayTriangles(geometry);
  } catch (error) {
    // GEOS's ear scan can stall on valid, point-touching rings depending on
    // their traversal. Rebuild that traversal once with a zero-distance
    // buffer, accepting only the exact same polygon. Original ring indices
    // below still own the caps/walls, including collinear/contact vertices.
    if (!(error instanceof GEOSException) || !geometry.isValid) throw error;
    const reordered = buffer(geometry, 0, { quadSegs: 16 });
    if (!(reordered instanceof Polygon) || !reordered.equals(geometry)) throw error;
    triangles = constrainedDelaunayTriangles(reordered);
  }
  const parts = getParts(triangles);
  if (parts.length === 0 || parts.some((part) => getNumCoordinates(part) !== 4)) {
    throw new ValueError("Vector holed cap triangulation did not produce triangles");
  }

  // The first vertex stands for all vertices that share a coordinate.
  const { order } = coordinateIds(units);
  const faces = new Uint32Array(3 * parts.length);
  parts.forEach((part, face) => {
    const { rings: [triangle] } = part as Polygon;
    for (let corner = 0; corner < 3; corner += 1) {
      const x = rint(triangle![2 * corner]!);
      const y = rint(triangle![2 * corner + 1]!);
      let low = 0;
      let high = order.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const vertex = order[middle]!;
        if (units[2 * vertex]! < x || (units[2 * vertex] === x && units[2 * vertex + 1]! < y)) low = middle + 1;
        else high = middle;
      }
      const vertex = order[low];
      if (vertex === undefined || units[2 * vertex] !== x || units[2 * vertex + 1] !== y) {
        throw new ValueError("Vector holed cap introduced a non-ring vertex");
      }
      faces[3 * face + corner] = vertex;
    }
  });
  return faces;
}

// -------------------------------------------------------------------- extrusion

/**
 * Build one closed indexed prism mesh from canonical physical rings.
 *
 * Caps and walls share the exact same ring indices. No geometric repair or
 * alternate 3D fallback is attempted after this point.
 */
export function extrudeIndexedRunGroup(
  prepared: IndexedRunGroup, options: { heightMm: number; zOffsetMm: number },
): Trimesh {
  const { heightMm: height, zOffsetMm: zOffset } = options;
  const { gridMm } = prepared;
  if (!Number.isFinite(height) || height <= 0) throw new ValueError("Vector prism height must be positive finite");
  if (!Number.isFinite(zOffset)) throw new ValueError("Vector prism Z offset must be finite");
  if (prepared.polygons.length === 0) throw new ValueError("Vector prism requires canonical polygons");
  if (Math.fround(zOffset) === Math.fround(zOffset + height)) {
    throw new ValueError("Vector prism height collapses in float32 writer space");
  }

  const items = prepared.polygons.map((polygon) => {
    const rings = orientedPolygonRings(polygon);
    return {
      polygon,
      rings,
      vertexCount: rings.reduce((total, ring) => total + ring.length / 2, 0),
      capFaceCount: canonicalCapFaceCount(rings, polygon.coordinateAliasCount),
    };
  });
  const vertexCount = items.reduce((total, item) => total + 2 * item.vertexCount, 0);
  const faceCount = items.reduce((total, item) => total + 2 * item.capFaceCount + 2 * item.vertexCount, 0);
  if (vertexCount > 2 ** 32 - 1) throw new ValueError("Vector canonical mesh exceeds uint32 vertex indices");

  const vertices = new Float64Array(3 * vertexCount);
  const faces = new Uint32Array(3 * faceCount);
  let vertexCursor = 0;
  let faceCursor = 0;
  for (const { polygon, rings, vertexCount: localCount, capFaceCount } of items) {
    const ringEnds: number[] = [];
    for (const ring of rings) ringEnds.push((ringEnds.at(-1) ?? 0) + ring.length / 2);
    const units = concatRings(rings);
    const capVertices = new CapVertices(units, gridMm);
    // Keep topology in print-grid units through triangulation. Physical
    // coordinates are only for writer-representability checks and output.
    const rawFaces = canonicalCapFaces(polygon, rings, units, ringEnds);
    const expectedArea = indexedPolygonAreaMm2(polygon, gridMm);
    const { faces: capFaces, boundaryEdges } = validateCapIndices(
      capVertices, restoreNodedCapBoundary(capVertices, rawFaces, ringEnds), ringEnds,
      expectedArea, polygon.coordinateAliasCount,
    );
    if (capFaces.length !== 3 * capFaceCount) {
      throw new ValueError("Vector canonical cap triangle count is inconsistent");
    }
    if (boundaryEdges.length !== 2 * localCount) {
      throw new ValueError("Vector canonical cap boundary edge count is inconsistent");
    }

    const bottom = vertexCursor;
    const top = vertexCursor + localCount;
    for (let i = 0; i < localCount; i += 1) {
      const x = units[2 * i]! * gridMm;
      const y = units[2 * i + 1]! * gridMm;
      vertices[3 * (bottom + i)] = x;
      vertices[3 * (bottom + i) + 1] = y;
      vertices[3 * (bottom + i) + 2] = zOffset;
      vertices[3 * (top + i)] = x;
      vertices[3 * (top + i) + 1] = y;
      vertices[3 * (top + i) + 2] = zOffset + height;
    }
    for (let i = 0; i < capFaces.length; i += 3) {
      for (let corner = 0; corner < 3; corner += 1) {
        faces[faceCursor + i + corner] = capFaces[i + 2 - corner]! + bottom;
        faces[faceCursor + capFaces.length + i + corner] = capFaces[i + corner]! + top;
      }
    }
    faceCursor += 2 * capFaces.length;
    for (let i = 0; i < boundaryEdges.length; i += 2) {
      const start = boundaryEdges[i]!;
      const end = boundaryEdges[i + 1]!;
      faces[faceCursor] = bottom + start;
      faces[faceCursor + 1] = bottom + end;
      faces[faceCursor + 2] = top + end;
      faces[faceCursor + 3] = bottom + start;
      faces[faceCursor + 4] = top + end;
      faces[faceCursor + 5] = top + start;
      faceCursor += 6;
    }
    vertexCursor += 2 * localCount;
  }
  if (vertexCursor !== vertexCount || faceCursor !== 3 * faceCount) {
    throw new ValueError("Vector canonical mesh allocation count mismatch");
  }

  return new Trimesh(vertices, faces, {
    vector_layer_geometry: {
      output_component_count: prepared.polygons.length,
      output_hole_count: prepared.holeCount,
      output_area_mm2: prepared.areaMm2,
      output_coordinate_count: prepared.coordinateCount,
      grid_mm: gridMm,
      mesh_vertex_count: vertexCount,
      mesh_face_count: faceCount,
      mesh_array_bytes: vertices.byteLength + faces.byteLength,
    },
  });
}

// -------------------------------------------------------------- slabs and rings

/** Remove exact collinear interior nodes without changing a ring boundary. */
export function removeRedundantRingUnits(units: Float64Array): Float64Array {
  let output = units;
  while (output.length > 6) {
    const n = output.length / 2;
    const kept: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const previous = 2 * ((i + n - 1) % n);
      const following = 2 * ((i + 1) % n);
      const x = output[2 * i]!;
      const y = output[2 * i + 1]!;
      const incomingX = subtract(x, output[previous]!);
      const incomingY = subtract(y, output[previous + 1]!);
      const outgoingX = subtract(output[following]!, x);
      const outgoingY = subtract(output[following + 1]!, y);
      const removable = int64Cross(incomingX, incomingY, outgoingX, outgoingY) === 0
        && int64Dot(incomingX, incomingY, -outgoingX, -outgoingY) <= 0;
      if (!removable) kept.push(x, y);
    }
    if (kept.length === output.length || kept.length < 6) break;
    output = Float64Array.from(kept);
  }
  return output;
}

/** Convert one ring to a compact exact physical-grid representation. */
function indexedRingUnits(xy: Float64Array, gridMm: number): Float64Array {
  let n = xy.length / 2;
  if (n > 1 && xy[0] === xy[2 * n - 2] && xy[1] === xy[2 * n - 1]) n -= 1;
  const kept: number[] = [];
  for (let i = 0; i < n; i += 1) {
    // Adding 0 turns -0 into 0, like the int64 conversion.
    const x = rint(xy[2 * i]! / gridMm) + 0;
    const y = rint(xy[2 * i + 1]! / gridMm) + 0;
    if (i === 0 || x !== kept.at(-2) || y !== kept.at(-1)) kept.push(x, y);
  }
  if (kept.length > 2 && kept[0] === kept.at(-2) && kept[1] === kept.at(-1)) kept.length -= 2;
  const units = removeRedundantRingUnits(Float64Array.from(kept));
  if (units.length < 6) throw new ValueError("Vector layered-volume ring collapsed below three points");
  return units;
}

/** Convert one arrangement cell without discarding shared line nodes. */
function indexedPolygon(polygon: Polygon, gridMm: number): IndexedPolygon {
  const [exterior, ...holes] = orient(polygon).rings.map((ring) => indexedRingUnits(ring, gridMm));
  const prepared = nodeIndexedPolygonRingContacts({
    exteriorUnits: exterior!, holeUnits: holes, coordinateAliasCount: 0,
  });
  const [exteriorUnits, ...holeUnits] = orientedPolygonRings(prepared);
  return { exteriorUnits: exteriorUnits!, holeUnits, coordinateAliasCount: prepared.coordinateAliasCount };
}

/** Python `round(value, 9)`: exact decimal rounding, ties to even. */
function round9(value: number): number {
  const text = Math.abs(value).toFixed(9); // exact, but rounds ties up
  if (text.includes("e") || !Number.isInteger(value * 1024)) return Number(text) * Math.sign(value);
  // Only multiples of 1/1024 can lie exactly between two 9-digit decimals.
  const digits = Math.abs(value).toFixed(10);
  const isTie = digits.endsWith("5");
  const down = digits.slice(0, -1);
  const rounded = isTie && Number(down.at(-1)) % 2 === 0 ? down : text;
  return Number(rounded) * Math.sign(value);
}

export interface VectorSlab {
  geometry?: Geometry | null;
  height?: unknown;
  z_offset?: unknown;
  [PRINT_GRID_KEY]?: unknown;
  [key: string]: unknown;
}

/** Python `float(slab.get(key, 0.0))` for numbers and numeric strings. */
function slabNumber(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" && /^[+-]?(nan|inf(inity)?)$/i.test(value.trim())) {
    return /nan/i.test(value) ? NaN : value.trim().startsWith("-") ? -Infinity : Infinity;
  }
  if (typeof value === "string" && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(value.trim())) return Number(value);
  throw new ValueError("Vector layered-volume slab has invalid height");
}

const collect = (parts: readonly Polygon[]): Geometry => (parts.length === 1 ? parts[0]! : new GeometryCollection(parts));

/** Validate, scale, and snap all stepped slabs on one writer-safe grid. */
function physicalLayerSlabs(
  slabs: readonly VectorSlab[], scale: number, policy: VectorLayerGeometryPolicy,
): { slabs: PhysicalLayerSlab[]; gridMm: number } {
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new ValueError("Vector layered-volume scale must be positive finite");
  }
  let maximumAbsCoordinate = 0;
  const rawSlabs: PhysicalLayerSlab[] = [];
  for (const slab of slabs) {
    if (typeof slab !== "object" || slab === null || Array.isArray(slab)) {
      throw new ValueError("Vector layered-volume slabs must be mappings");
    }
    const zStart = slabNumber(slab.z_offset);
    const height = slabNumber(slab.height);
    const { geometry } = slab;
    if (!(geometry instanceof BaseGeometry) || geometry.isEmpty || height <= 1e-9) continue;
    const zEnd = zStart + height;
    if (!Number.isFinite(zStart) || !Number.isFinite(zEnd)) {
      throw new ValueError("Vector layered-volume Z range must be finite");
    }
    const physical = scaleGeometry(collect(polygonParts(geometry)), scale, scale, [0, 0]);
    for (const part of polygonParts(physical)) {
      maximumAbsCoordinate = Math.max(maximumAbsCoordinate, ...part.bounds.map(Math.abs));
    }
    rawSlabs.push({ geometry: physical, zStartMm: round9(zStart), zEndMm: round9(zEnd) });
  }
  if (rawSlabs.length === 0) return { slabs: [], gridMm: policy.gridMm };

  const gridMm = resolveVectorWriterGridMm(maximumAbsCoordinate, { minimumMm: policy.gridMm });
  const snappedSlabs: PhysicalLayerSlab[] = [];
  for (const slab of rawSlabs) {
    const parts: Polygon[] = [];
    for (const snapped of setPrecision(polygonParts(slab.geometry), gridMm, "valid_output")) {
      if (snapped !== null && !snapped.isEmpty) parts.push(...polygonParts(snapped));
    }
    if (parts.length > 0) snappedSlabs.push({ ...slab, geometry: collect(parts) });
  }
  return { slabs: snappedSlabs, gridMm };
}

/**
 * Coalesce only byte-identical footprints with contiguous Z ranges.
 *
 * SVG draw-order clipping has already removed area overlaps before material
 * recipes are assigned. Meshing therefore keeps different footprints as
 * independent closed shells instead of repeating a material-wide Boolean
 * union for every atomic Z band. Exact duplicates are cheap to recognize
 * and safe to fold vertically, which avoids coincident internal caps without
 * changing any XY boundary.
 */
function coalescedLayerSlabs(slabs: readonly PhysicalLayerSlab[]): PhysicalLayerSlab[] {
  const decoder = new TextDecoder("latin1"); // one distinct character per byte
  const grouped = new Map<string, { geometry: Geometry; intervals: [number, number][] }>();
  for (const { geometry, zStartMm, zEndMm } of slabs) {
    const key = decoder.decode(toWkb(normalize(geometry), { outputDimension: 2, byteOrder: 1 }));
    const group = grouped.get(key);
    if (group) group.intervals.push([zStartMm, zEndMm]);
    else grouped.set(key, { geometry, intervals: [[zStartMm, zEndMm]] });
  }
  const result: PhysicalLayerSlab[] = [];
  for (const { geometry, intervals } of grouped.values()) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let [start, end] = intervals[0]!;
    for (const [nextStart, nextEnd] of intervals.slice(1)) {
      if (nextStart <= end + 1e-9) {
        end = Math.max(end, nextEnd);
        continue;
      }
      result.push({ geometry, zStartMm: start, zEndMm: end });
      [start, end] = [nextStart, nextEnd];
    }
    result.push({ geometry, zStartMm: start, zEndMm: end });
  }
  return result;
}

/** Prepare every shell of one fixed-Z footprint for indexed extrusion. */
function preparedIntervalGroup(footprints: readonly Polygon[], gridMm: number): IndexedRunGroup {
  const polygons: IndexedPolygon[] = [];
  let coordinateCount = 0;
  let holeCount = 0;
  let areaMm2 = 0;
  for (const footprint of footprints) {
    for (const part of polygonParts(footprint)) {
      const prepared = indexedPolygon(part, gridMm);
      polygons.push(prepared);
      coordinateCount += prepared.exteriorUnits.length / 2;
      for (const hole of prepared.holeUnits) coordinateCount += hole.length / 2;
      holeCount += prepared.holeUnits.length;
      areaMm2 += part.area;
    }
  }
  if (polygons.length === 0) throw new ValueError("Vector interval footprint contains no printable shell");
  return { polygons, gridMm, areaMm2, coordinateCount, holeCount };
}

function integerLayerSlabs(slabs: readonly VectorSlab[], gridMm: number): PhysicalLayerSlab[] {
  if (slabs.some((slab) => Number(slab[PRINT_GRID_KEY]) !== gridMm)) {
    throw new ValueError("Material slabs do not share the declared print grid");
  }
  const prepared: PhysicalLayerSlab[] = [];
  for (const slab of slabs) {
    const geometry = slab.geometry!;
    if (geometry.isEmpty) continue;
    if (!geometry.isValid || !getCoordinates(geometry).every(Number.isInteger)) {
      throw new ValueError("Prepared print slab must contain valid integer topology");
    }
    const zStart = slabNumber(slab.z_offset);
    const zEnd = zStart + slabNumber(slab.height);
    if (!Number.isFinite(zStart) || !Number.isFinite(zEnd) || zEnd <= zStart) {
      throw new ValueError("Prepared print slab has an invalid layer interval");
    }
    prepared.push({ geometry, zStartMm: zStart, zEndMm: zEnd });
  }
  return prepared;
}

/**
 * Build one material object from independently closed layer slabs.
 *
 * SVG draw-order clipping owns area-overlap resolution. This builder only
 * snaps each prepared slab to a writer-safe grid, coalesces byte-identical
 * contiguous slabs, and extrudes every remaining polygon with shared
 * cap/wall indices. Shell coordinates are never welded or displaced during
 * concatenation; disconnected islands remain internal shells of the same
 * material object.
 */
export function buildVectorLayeredVolume(
  slabs: readonly VectorSlab[],
  options: { scaleMmPerSvgUnit: number; policy?: VectorLayerGeometryPolicy | null },
): Trimesh | null {
  const policy = options.policy ?? DEFAULT_VECTOR_LAYER_GEOMETRY_POLICY;
  const isCanonical = (slab: VectorSlab): boolean => PRINT_GRID_KEY in slab;
  const canonicalSlabs = slabs.filter(isCanonical);
  const { slabs: snappedSlabs, gridMm: snappedGridMm } = physicalLayerSlabs(
    slabs.filter((slab) => !isCanonical(slab)), options.scaleMmPerSvgUnit, policy,
  );
  let gridMm = snappedGridMm;
  if (snappedSlabs.length === 0 && canonicalSlabs.length === 0) return null;
  if (canonicalSlabs.length > 0 && snappedSlabs.length > 0 && gridMm !== policy.gridMm) {
    throw new ValueError("Mixed slab domains require the same declared print grid");
  }
  const accumulator = new AdaptiveMeshAccumulator();
  const coalescedSlabs = coalescedLayerSlabs(snappedSlabs);
  if (canonicalSlabs.length > 0) {
    gridMm = policy.gridMm;
    for (const slab of coalescedLayerSlabs(integerLayerSlabs(canonicalSlabs, gridMm))) {
      const prepared = preparedIntervalGroup(polygonParts(slab.geometry), 1);
      accumulator.add(extrudeIndexedRunGroup(
        { ...prepared, gridMm, areaMm2: prepared.areaMm2 * gridMm ** 2 },
        { heightMm: slab.zEndMm - slab.zStartMm, zOffsetMm: slab.zStartMm },
      ));
    }
  }
  for (const slab of coalescedSlabs) {
    accumulator.add(extrudeIndexedRunGroup(
      preparedIntervalGroup(polygonParts(slab.geometry), gridMm),
      { heightMm: slab.zEndMm - slab.zStartMm, zOffsetMm: slab.zStartMm },
    ));
  }
  if (accumulator.componentCount === 0) return null;
  const mesh = accumulator.finish();
  mesh.metadata.vector_layer_geometry = {
    grid_mm: gridMm,
    component_count: accumulator.componentCount,
    mesh_vertex_count: mesh.vertexCount,
    mesh_face_count: mesh.faceCount,
  };
  return mesh;
}
