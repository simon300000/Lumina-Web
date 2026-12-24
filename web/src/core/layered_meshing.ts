// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/layered_meshing.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Exact indexed surfaces for labeled Z/Y/X voxel volumes.
 *
 * Topology stays on an integer lattice until the vertices are written. Only exposed material faces are
 * emitted. Volumes that merely touch at an edge or a point keep separate vertices.
 *
 * Positions are Numbers (exact below 2**53). Do not use 32-bit operators on positions or sizes: volumes
 * can have more than 2**31 voxels.
 */

import { OverflowError, UnboundLocalError, ValueError, registerError } from "../engine/errors.ts";
import { connectedComponents } from "../lib/csgraph.ts";
import { type IntegerArray, type Shape3, findObjects, label } from "../lib/label.ts";
import { isclose } from "../lib/np_math.ts";
import { cross, norm, rowDots, sum } from "../lib/np_reduce.ts";
import { argsort } from "../lib/np_sort.ts";
import { fsum } from "../lib/py_fsum.ts";
import type { TypedArray } from "../lib/types.ts";
import { ReservedArrays, type ReserveMemory } from "../lib/reserve.ts";
import { mapDoubledLayerZ, validateLayerZEdges } from "./layered_z.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";

/**
 * A C-ordered array with its NumPy type. `data` may use a smaller type if every value fits, so `dtype`
 * never depends on the class of `data`.
 */
export interface NdArray<T extends TypedArray = TypedArray> {
  data: T;
  shape: readonly number[];
  dtype: string;
}

/** An integer that can be larger than 2**53, as in Python. */
export type PyInt = number | bigint;

export interface LayeredMeshStats {
  source_voxel_count: PyInt;
  component_count: number;
  exposed_unit_face_count: PyInt;
  merged_patch_count: number;
  component_chunk_count: number;
  peak_component_patch_count: number;
  vertex_count: number;
  face_count: number;
  lattice_float32_bytes: number;
  materialized_bytes: number;
  source_contact_edge_pair_count: PyInt;
  source_contact_point_pair_count: PyInt;
  source_contact_normalized_edge_count: number;
}

/**
 * A `trimesh.Trimesh` with its export parts. Plain data, so it can be sent to another Worker.
 * To do: build the shared `Trimesh` and set its export parts once both are in main.
 */
export interface SurfaceMesh {
  /** Row-major Nx3. */
  vertices: Float64Array;
  /** Row-major Mx3 (int64 in upstream). */
  faces: Uint32Array;
  metadata: Record<string, unknown>;
  /** vertex start, vertex stop, face start and face stop of each closed part. Faces can exceed 2**32. */
  exportPartRanges: Float64Array;
  /** `only_when_combined_unsafe`. */
  exportPartsOnlyWhenUnsafe: boolean;
}

export interface SurfaceOptions {
  materialId: PyInt | boolean;
  heightPx: number;
  zEdges?: ArrayLike<number | bigint> | null;
  /** Development checks of `LayeredMeshPolicy`. Upstream's application code never uses them. */
  validateOutput?: boolean;
  /** Told about large arrays. The caller releases the returned arrays. */
  reserve?: ReserveMemory;
}

const UINT32_MAX = 2 ** 32 - 1;
const UINT64_MAX = 2n ** 64n - 1n;
const SIGNATURE_MAX_BYTES = 8 * 1024 * 1024;
/** Largest length of the index arrays that argsort and connectedComponents support now. */
const MAX_TOKENS = 2 ** 31 - 1;
const VALIDATION_BLOCK_FACES = 65_536;

const CUBOID_FACES = [
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
];

/** Face directions in the order in which upstream extracts them: -x, +x, -y, +y, -z, +z. */
const NORMALS = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]] as const;

/** Signal that a compact first pass left an open edge or T-junction. */
export class DiagonalContactNormalizationRequired extends ValueError {}
registerError("_DiagonalContactNormalizationRequired", DiagonalContactNormalizationRequired);

type Labels = IntegerArray | Uint8Array;

/** The reserved arrays of one calculation. Call `releaseAll` in a `finally`. */
export class MeshArrays extends ReservedArrays {
  constructor(readonly reserve?: ReserveMemory) {
    super(reserve);
  }

  /** Reserve an array that another function created without doing so. */
  track<T extends TypedArray>(array: T): T {
    if (array.byteLength > 0) this.reserve?.(array.byteLength);
    this.adopt(array);
    return array;
  }

  override release(...arrays: ArrayBufferView[]): void {
    for (const array of arrays) super.release(array);
  }

  override keep(...arrays: ArrayBufferView[]): void {
    for (const array of arrays) super.keep(array);
  }
}

function toPyInt(value: bigint): PyInt {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

/** Nearest float32 of a non-negative integer, rounded only once. */
function toFloat32(value: bigint): number {
  let shift = 0n;
  while (value >> shift >= 2n ** 50n) shift += 1n;
  let top = value >> shift;
  if (top << shift !== value) top |= 1n; // a sticky bit, so that the second rounding sees the rest
  return Math.fround(Number(top) * 2 ** Number(shift));
}

/** A Map without V8's limit of 2**24 entries. Keys stay in insertion order. */
class LargeMap<V> {
  private readonly parts = [new Map<string, V>()];

  get(key: string): V | undefined {
    for (const part of this.parts) {
      const value = part.get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /** Add a key that is not in the map. */
  add(key: string, value: V): void {
    if (this.parts.at(-1)!.size >= 2 ** 23) this.parts.push(new Map());
    this.parts.at(-1)!.set(key, value);
  }

  get isEmpty(): boolean {
    return this.parts[0].size === 0;
  }

  * values(): Generator<V> {
    for (const part of this.parts) yield* part.values();
  }

  * entries(): Generator<[string, V]> {
    for (const part of this.parts) yield* part.entries();
  }
}

/**
 * Audit the pre-transform lattice float32 materialization.
 *
 * This is not the final 3MF writer-domain audit. The writer must separately validate coordinates after
 * S07 scale and object translation are applied.
 */
export class LatticeFloat32Audit {
  static readonly MAX_EXACT_DOUBLED_COORDINATE = 2 ** 24;
  private readonly unsafe = new LargeMap<readonly PyInt[]>();
  sourceContactNormalizedEdgeCount = 0;

  /** Check one vertex of exact doubled coordinates. */
  observe(x: number, y: number, z: PyInt): void {
    const limit = LatticeFloat32Audit.MAX_EXACT_DOUBLED_COORDINATE;
    if (Math.abs(x) < limit && Math.abs(y) < limit && (typeof z === "bigint" ? z < limit : Math.abs(z) < limit)) return;
    const key = `${Math.fround(x)},${Math.fround(y)},${typeof z === "bigint" ? toFloat32(z) : Math.fround(z)}`;
    this.add(key, [x, y, z]);
  }

  /** Add the audit of a component that was accepted. */
  merge(other: LatticeFloat32Audit): void {
    for (const [key, exact] of other.unsafe.entries()) this.add(key, exact);
    this.sourceContactNormalizedEdgeCount += other.sourceContactNormalizedEdgeCount;
  }

  private add(key: string, exact: readonly PyInt[]): void {
    const previous = this.unsafe.get(key);
    if (previous === undefined) {
      this.unsafe.add(key, exact);
    } else if (previous.some((value, dimension) => value !== exact[dimension])) {
      throw new ValueError(
        "Distinct exact lattice vertices collide in the float32 lattice float32 collision audit",
      );
    }
  }

  /** Recover the audited doubled coordinates of a float32 vertex. */
  exactCoordinates(x: number, y: number, z: number): readonly [number, number, number] {
    const limit = LatticeFloat32Audit.MAX_EXACT_DOUBLED_COORDINATE;
    const exact = [x * 2, y * 2, z * 2] as const;
    if (this.unsafe.isEmpty || exact.every((value) => Math.abs(value) < limit)) return exact;
    return (this.unsafe.get(exact.join(",")) as readonly [number, number, number] | undefined) ?? exact;
  }
}

// ---------------------------------------------------------------- segment keys

/** Small non-negative grid fields packed into one sortable key, as uint64 or exact float64. */
export class GridKeys {
  /** The largest base with 3 * base**4 < 2**64. */
  static readonly MAX_BASE = 49796;
  readonly values: Float64Array | BigUint64Array;
  private readonly words: Uint32Array | null;

  constructor(private readonly base: number, length: number, allocations = new MeshArrays()) {
    if (base <= 0) throw new ValueError("Layered mesh coordinate base must be positive");
    // The largest key is 3 * base**4 - 1.
    const maximum = 3n * BigInt(base) ** 4n;
    if (maximum > UINT64_MAX) throw new ValueError("Layered mesh grid is too large for compact topology keys");
    if (maximum <= 2n ** 53n) {
      this.values = allocations.create(Float64Array, length);
      this.words = null;
    } else {
      this.values = allocations.create(BigUint64Array, length);
      this.words = new Uint32Array(this.values.buffer); // little-endian, like all supported browsers
    }
  }

  set(index: number, first: number, second: number, third: number, fourth: number, fifth: number): void {
    const { base } = this;
    if (second < 0 || second >= base || third < 0 || third >= base || fourth < 0 || fourth >= base || fifth < 0 ||
      fifth >= base) {
      throw new ValueError("Layered mesh compact topology key is out of range");
    }
    const high = (first * base + second) * base + third; // below 3 * 49796**2 < 2**33
    const low = fourth * base + fifth; // below 49796**2 < 2**32
    const square = base * base;
    if (this.words === null) {
      this.values[index] = high * square + low;
      return;
    }
    // 64-bit high * square + low. Every intermediate value is an integer below 2**50.
    const upper = Math.floor(high / 65536) * square;
    const lower = (upper % 65536) * 65536 + (high % 65536) * square + low;
    this.words[2 * index] = lower % 2 ** 32;
    this.words[2 * index + 1] = Math.floor(upper / 65536) + Math.floor(lower / 2 ** 32);
  }

  isEqual(a: number, b: number): boolean {
    if (this.words === null) return this.values[a] === this.values[b];
    return this.words[2 * a] === this.words[2 * b] && this.words[2 * a + 1] === this.words[2 * b + 1];
  }
}

/**
 * Segment keys of grids that are too large for `GridKeys`, in the same order. Upstream e31d78c8 has no limit for
 * them. Each axis has its own range of keys, and each field only as many values as its dimension of the grid, so
 * uint64 is enough for every grid that fits in memory (two sides of 140000 cells with 200 layers).
 */
export class WideGridKeys {
  readonly values: BigUint64Array;
  /** For each axis: the first key, and the number of values of each field after the first. */
  private readonly ranges: readonly (readonly [bigint, bigint, bigint])[];

  /** `sizes`: more than the largest x, y and z coordinate. */
  constructor(sizes: readonly [number, number, number], length: number, allocations = new MeshArrays()) {
    const [x, y, z] = sizes.map(BigInt) as [bigint, bigint, bigint];
    const volume = x * y * z;
    if (volume * (x + y + z) - 1n > UINT64_MAX) {
      throw new ValueError("Layered mesh grid is too large for compact topology keys");
    }
    this.ranges = [[0n, z, x], [volume * x, z, y], [volume * (x + y), y, z]];
    this.values = allocations.create(BigUint64Array, length);
  }

  /** The fields of `GridKeys.set`: the axis of a segment, its two fixed coordinates, and its ends. */
  set(index: number, axis: number, firstFixed: number, secondFixed: number, low: number, high: number): void {
    const [start, second, along] = this.ranges[axis]!;
    this.values[index] = start +
      ((BigInt(firstFixed) * second + BigInt(secondFixed)) * along + BigInt(low)) * along + BigInt(high);
  }

  isEqual(a: number, b: number): boolean {
    return this.values[a] === this.values[b];
  }
}

// ---------------------------------------------------------------- rectangles and patches

/** A growing list of small integer rows. */
class RowList {
  private data: Int32Array;
  length = 0;

  constructor(private readonly allocations: MeshArrays) {
    this.data = allocations.create(Int32Array, 1024);
  }

  /** Make room for `count` values and return the array to write them to, starting at `length`. */
  room(count: number): Int32Array {
    if (this.length + count > this.data.length) {
      const larger = this.allocations.create(Int32Array, Math.max(this.data.length * 2, this.length + count));
      larger.set(this.data);
      const smaller = this.data;
      this.data = larger;
      this.allocations.release(smaller);
    }
    return this.data;
  }

  view(): Int32Array {
    return this.data.subarray(0, this.length);
  }
}

/**
 * Cover the nonzero cells with non-overlapping rectangles, in row-major order of their first cells.
 * Used cells are cleared, which upstream tracks in a second array.
 */
function greedyRectangles(
  available: Uint8Array, rows: number, columns: number,
  emit: (column: number, row: number, columnEnd: number, rowEnd: number) => void,
): void {
  for (let row = 0; row < rows; row++) {
    const start = row * columns;
    for (let column = 0; column < columns; column++) {
      if (available[start + column] === 0) continue;
      let columnEnd = column + 1;
      while (columnEnd < columns && available[start + columnEnd] !== 0) columnEnd++;
      let rowEnd = row + 1;
      extend: for (; rowEnd < rows; rowEnd++) {
        const next = rowEnd * columns;
        for (let candidate = column; candidate < columnEnd; candidate++) {
          if (available[next + candidate] === 0) break extend;
        }
      }
      for (let marked = row; marked < rowEnd; marked++) {
        available.fill(0, marked * columns + column, marked * columns + columnEnd);
      }
      emit(column, row, columnEnd, rowEnd);
      column = columnEnd - 1;
    }
  }
}

/** Merge a 2D boolean mask into exact non-overlapping rectangles: rows of x0, y0, x1, y1. */
export function mergeBooleanRectangles(mask: NdArray): Int32Array {
  if (mask.shape.length !== 2) throw new ValueError("rectangle merging expects a 2D boolean mask");
  // NaN counts as true.
  const available = Uint8Array.from(mask.data as ArrayLike<PyInt>, (value) => (value == 0 ? 0 : 1));
  const rectangles: number[] = [];
  greedyRectangles(available, mask.shape[0], mask.shape[1], (...row) => {
    rectangles.push(...row);
  });
  return Int32Array.from(rectangles);
}

export interface LayerGroup {
  startZ: number;
  endZ: number;
  mask: Uint8Array;
}

/** `volume[z] == materialId` for one layer, or for the whole volume when `z` is not given. */
export function selectMaterial(
  volume: NdArray, materialId: PyInt | boolean, output: Uint8Array, z?: number,
): number {
  const { data } = volume;
  const offset = z === undefined ? 0 : z * output.length;
  let id: PyInt | null = typeof materialId === "boolean" ? Number(materialId) : materialId;
  if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
    if (typeof id === "number") id = Number.isInteger(id) ? BigInt(id) : null;
  } else if (typeof id === "bigint") {
    id = BigInt(Number(id)) === id ? Number(id) : null;
  }
  let count = 0;
  if (id !== null) {
    for (let index = 0; index < output.length; index++) {
      const isSelected = data[offset + index] === id;
      output[index] = isSelected ? 1 : 0;
      if (isSelected) count++;
    }
  } else {
    output.fill(0);
  }
  return count;
}

export function equalMasks(a: Uint8Array, b: Uint8Array): boolean {
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

/** Group consecutive equal material masks without changing XY coverage. */
export function groupIdenticalMaterialLayers(volume: NdArray, materialId: PyInt): LayerGroup[] {
  if (volume.shape.length !== 3) throw new ValueError("material layer grouping expects a 3D voxel matrix");
  const [layers, height, width] = volume.shape;
  const groups: LayerGroup[] = [];
  let previous: Uint8Array | null = null;
  let startZ = 0;
  for (let z = 0; z < layers; z++) {
    checkTaskCancelled();
    const current = new Uint8Array(height * width);
    if (selectMaterial(volume, materialId, current, z) === 0) {
      if (previous !== null) groups.push({ startZ, endZ: z - 1, mask: previous });
      previous = null;
    } else if (previous === null) {
      startZ = z;
      previous = current;
    } else if (!equalMasks(current, previous)) {
      groups.push({ startZ, endZ: z - 1, mask: previous });
      startZ = z;
      previous = current;
    }
  }
  if (previous !== null) groups.push({ startZ, endZ: layers - 1, mask: previous });
  return groups;
}

/** The merged rectangles of one component: 4 corners (x, y, z) each, and their face direction. */
interface Patches {
  corners: Int32Array;
  directions: Uint8Array;
  exposedCount: number;
}

/** Extract and merge the six exposed face families of one component (a 0/1 box). */
function componentPatches(
  component: Uint8Array, shape: Shape3, origin: readonly [x: number, y: number, z: number], allocations: MeshArrays,
): Patches {
  const [depth, height, width] = shape;
  const planeSize = height * width;
  const corners = new RowList(allocations);
  const patchCounts = [0, 0, 0, 0, 0, 0];
  let exposedCount = 0;

  for (let direction = 0; direction < 6; direction++) {
    const axis = Math.floor(direction / 2); // 0 = x, 1 = y, 2 = z
    const isPositive = direction % 2 === 1;
    const planes = axis === 0 ? width : axis === 1 ? height : depth;
    const rows = axis === 2 ? height : depth;
    const columns = axis === 0 ? height : width;
    const planeStep = axis === 0 ? 1 : axis === 1 ? width : planeSize;
    const rowStep = axis === 2 ? width : planeSize;
    const columnStep = axis === 0 ? width : 1;
    const neighbor = isPositive ? planeStep : -planeStep;
    // The order of the corners gives an outward normal.
    const isReversed = direction === 0 || direction === 3 || direction === 4;
    const mask = allocations.create(Uint8Array, rows * columns);
    for (let plane = 0; plane < planes; plane++) {
      checkTaskCancelled();
      const isBoundary = plane === (isPositive ? planes - 1 : 0);
      let count = 0;
      for (let row = 0; row < rows; row++) {
        let position = plane * planeStep + row * rowStep;
        const start = row * columns;
        for (let column = 0; column < columns; column++, position += columnStep) {
          const isExposed = component[position] !== 0 && (isBoundary || component[position + neighbor] === 0);
          mask[start + column] = isExposed ? 1 : 0;
          if (isExposed) count++;
        }
      }
      if (count === 0) continue;
      exposedCount += count;
      const level = plane + (isPositive ? 1 : 0) + origin[axis];
      const uOrigin = origin[axis === 0 ? 1 : 0];
      const vOrigin = origin[axis === 2 ? 1 : 2];
      greedyRectangles(mask, rows, columns, (u0, v0, u1, v1) => {
        const out = corners.room(12);
        for (let corner = 0; corner < 4; corner++) {
          const source = isReversed ? 3 - corner : corner;
          const u = (source === 1 || source === 2 ? u1 : u0) + uOrigin;
          const v = (source >= 2 ? v1 : v0) + vOrigin;
          const at = corners.length + corner * 3;
          out[at] = axis === 0 ? level : u;
          out[at + 1] = axis === 0 ? u : axis === 1 ? level : v;
          out[at + 2] = axis === 2 ? level : v;
        }
        corners.length += 12;
        patchCounts[direction]++;
      });
    }
    allocations.release(mask);
  }
  if (corners.length === 0) throw new ValueError("Layered surface component produced no exposed patches");
  const directions = allocations.create(Uint8Array, corners.length / 12);
  let patch = 0;
  patchCounts.forEach((count, direction) => {
    directions.fill(direction, patch, patch + count);
    patch += count;
  });
  // A compact copy is not worth its memory: the list is released together with the patches.
  return { corners: corners.view(), directions, exposedCount };
}

/**
 * Split edges at every collinear endpoint on the exact integer lattice. Edges are rows of x, y, z.
 * Both passes walk along every edge. One grid with a bit per axis replaces upstream's three passes
 * over a grid that is cleared for each axis.
 */
export function splitPatchEdges(
  first: Int32Array, second: Int32Array, axes: ArrayLike<number>, allocations = new MeshArrays(),
): { start: Int32Array; end: Int32Array; counts: Int32Array } {
  const edgeCount = axes.length;
  if (edgeCount === 0 || first.length !== edgeCount * 3 || second.length !== edgeCount * 3) {
    throw new ValueError("Layered mesh patch edges have invalid shape");
  }
  const low = [first[0], first[1], first[2]];
  const high = [first[0], first[1], first[2]];
  for (let edge = 0; edge < edgeCount; edge++) {
    let isPoint = true;
    for (let dimension = 0; dimension < 3; dimension++) {
      const a = first[edge * 3 + dimension];
      const b = second[edge * 3 + dimension];
      if (a !== b) isPoint = false;
      if (a < low[dimension]) low[dimension] = a;
      if (b < low[dimension]) low[dimension] = b;
      if (a > high[dimension]) high[dimension] = a;
      if (b > high[dimension]) high[dimension] = b;
    }
    if (isPoint) throw new ValueError("Layered mesh patch contains a zero-length edge");
  }
  const xSize = high[0] - low[0] + 1;
  const ySize = high[1] - low[1] + 1;
  const steps = [1, xSize, xSize * ySize];
  const events = allocations.create(Uint8Array, steps[2] * (high[2] - low[2] + 1));
  const cell = (points: Int32Array, edge: number): number =>
    (points[edge * 3] - low[0]) + (points[edge * 3 + 1] - low[1]) * steps[1] +
    (points[edge * 3 + 2] - low[2]) * steps[2];
  for (let edge = 0; edge < edgeCount; edge++) {
    const bit = 1 << axes[edge];
    events[cell(first, edge)] |= bit;
    events[cell(second, edge)] |= bit;
  }
  checkTaskCancelled();

  const counts = allocations.create(Int32Array, edgeCount);
  let total = 0;
  for (let edge = 0; edge < edgeCount; edge++) {
    const axis = axes[edge];
    const bit = 1 << axis;
    const length = second[edge * 3 + axis] - first[edge * 3 + axis];
    const step = length > 0 ? steps[axis] : -steps[axis];
    let position = cell(first, edge);
    let count = 0;
    for (let left = Math.abs(length); left > 0; left--) {
      position += step;
      if ((events[position] & bit) !== 0) count++;
    }
    if (count <= 0) throw new ValueError("Layered mesh patch contains a zero-length edge");
    counts[edge] = count;
    total += count;
  }
  checkTaskCancelled();

  const start = allocations.create(Int32Array, total * 3);
  const end = allocations.create(Int32Array, total * 3);
  let output = 0;
  for (let edge = 0; edge < edgeCount; edge++) {
    const axis = axes[edge];
    const bit = 1 << axis;
    let previous = first[edge * 3 + axis];
    const length = second[edge * 3 + axis] - previous;
    const direction = length > 0 ? 1 : -1;
    let position = cell(first, edge);
    let value = previous;
    for (let left = Math.abs(length); left > 0; left--) {
      position += direction * steps[axis];
      value += direction;
      if ((events[position] & bit) === 0) continue;
      for (let dimension = 0; dimension < 3; dimension++) {
        start[output + dimension] = end[output + dimension] = first[edge * 3 + dimension];
      }
      start[output + axis] = previous;
      end[output + axis] = value;
      output += 3;
      previous = value;
    }
  }
  allocations.release(events);
  return { start, end, counts };
}

/**
 * Write the triangles of one split rectangle ring, with `base` added to every index. Returns their number.
 *
 * A diagonal between opposite corners creates two halves. Each half is filled as a zipper between its two
 * subdivided legs. This preserves every boundary segment, adds no center vertex, and emits the minimum
 * of `ring length - 2` non-degenerate triangles.
 */
function writeRingTriangles(
  faces: Uint32Array, offset: number, base: number, first: number, second: number, third: number, fourth: number,
): void {
  const length = first + second + third + fourth;
  const token = (position: number): number => base + (((position % length) + length) % length);
  const write = (a: number, b: number, c: number): void => {
    faces[offset] = a;
    faces[offset + 1] = b;
    faces[offset + 2] = c;
    offset += 3;
  };
  const writeHalf = (apex: number, backward: number, forward: number): void => {
    const forwardFirst = token(apex + 1);
    write(token(apex), token(apex - 1), forwardFirst);
    for (let step = 2; step <= backward; step++) write(token(apex - step + 1), token(apex - step), forwardFirst);
    const backwardEnd = token(apex - backward);
    for (let step = 2; step <= forward; step++) write(backwardEnd, token(apex + step), token(apex + step - 1));
  };
  writeHalf(first, first, second);
  writeHalf(first + second + third, third, fourth);
}

/** Local triangle indices for one split rectangle, given the number of segments on each of its edges. */
export function rectangleRingTriangleOffsets(counts: ArrayLike<number>): Uint32Array {
  if (counts.length !== 4) throw new ValueError("Layered mesh rectangle ring must have four edges");
  const [first, second, third, fourth] = Array.from(counts);
  if (first <= 0 || second <= 0 || third <= 0 || fourth <= 0) {
    throw new ValueError("Layered mesh rectangle ring has invalid edge lengths");
  }
  const faces = new Uint32Array((first + second + third + fourth - 2) * 3);
  writeRingTriangles(faces, 0, 0, first, second, third, fourth);
  return faces;
}

// ---------------------------------------------------------------- component topology

/** The voxels of one component within a volume of labels. */
class ComponentVoxels {
  constructor(
    private readonly labels: Labels, private readonly shape: Shape3, private readonly shellId: number,
  ) {}

  has(x: number, y: number, z: number): boolean {
    const [depth, height, width] = this.shape;
    return x >= 0 && x < width && y >= 0 && y < height && z >= 0 && z < depth &&
      this.labels[(z * height + y) * width + x] === this.shellId;
  }

  /** Whether a boundary edge lies between two voxels of the component that only touch there. */
  isDiagonalContact(start: Int32Array, end: Int32Array, at: number): boolean {
    const axis = start[at] !== end[at] ? 0 : start[at + 1] !== end[at + 1] ? 1 : 2;
    const x = Math.min(start[at], end[at]);
    const y = Math.min(start[at + 1], end[at + 1]);
    const z = Math.min(start[at + 2], end[at + 2]);
    // The two directions across the edge
    const [ax, ay] = axis === 0 ? [0, 1] : [1, 0];
    const [by, bz] = axis === 2 ? [1, 0] : [0, 1];
    const firstVoxel = this.has(x - ax, y - ay - by, z - bz);
    const second = this.has(x, y - by, z - bz);
    const third = this.has(x - ax, y - ay, z);
    const fourth = this.has(x, y, z);
    return (firstVoxel && fourth && !second && !third) || (second && third && !firstVoxel && !fourth);
  }
}

interface ComponentMesh {
  /** float32 lattice vertices. */
  vertices: Float32Array;
  faces: Uint32Array;
}

function meshArraysFromPatches(
  patches: Patches, heightPx: number, voxels: ComponentVoxels, audit: LatticeFloat32Audit,
  isNormalizing: boolean, allocations: MeshArrays,
): ComponentMesh {
  const { corners, directions } = patches;
  const patchCount = directions.length;
  const edgeSecond = allocations.create(Int32Array, corners.length);
  const edgeAxis = allocations.create(Uint8Array, patchCount * 4);
  let largest = 0;
  for (let edge = 0; edge < patchCount * 4; edge++) {
    const at = edge * 3;
    const next = edge % 4 === 3 ? at - 9 : at + 3;
    for (let dimension = 0; dimension < 3; dimension++) {
      edgeSecond[at + dimension] = corners[next + dimension];
      largest = Math.max(largest, corners[at + dimension]);
    }
    edgeAxis[edge] = corners[at] !== corners[next] ? 0 : corners[at + 1] !== corners[next + 1] ? 1 : 2;
  }
  const { start, end, counts } = splitPatchEdges(corners, edgeSecond, edgeAxis, allocations);
  allocations.release(edgeSecond, edgeAxis);
  checkTaskCancelled();

  const baseCount = start.length / 3;
  // Sizes of the rings: one token per segment, and one more in the middle of each diagonal contact.
  let isSplit: Uint8Array | null = null;
  let extraCount = 0;
  if (isNormalizing) {
    isSplit = allocations.create(Uint8Array, baseCount);
    for (let base = 0; base < baseCount; base++) {
      if (voxels.isDiagonalContact(start, end, base * 3)) {
        isSplit[base] = 1;
        extraCount++;
      }
    }
    audit.sourceContactNormalizedEdgeCount += Math.floor(extraCount / 4);
  }
  const tokenCount = baseCount + extraCount;
  const faceCount = tokenCount - 2 * patchCount;
  if (tokenCount > UINT32_MAX) throw new ValueError("Layered surface component exceeds uint32 lattice indices");
  if (tokenCount > MAX_TOKENS) {
    // To do: upstream continues here. This needs wide indices from argsort and connectedComponents.
    throw new Error("Layered surface components with more than 2**31 - 1 boundary segments are not supported yet");
  }

  // Coordinates are doubled exact integers. Every boundary segment starts at the token with its own
  // index, so only its end is stored.
  const coordinates: Int32Array | Float64Array = 2 * largest < 2 ** 31
    ? allocations.create(Int32Array, tokenCount * 3)
    : allocations.create(Float64Array, tokenCount * 3);
  const facesByToken = allocations.create(Uint32Array, faceCount * 3);
  const segmentEnd = allocations.create(Uint32Array, tokenCount);
  const segmentDirection = allocations.create(Uint8Array, tokenCount);
  let base = 0;
  let token = 0;
  let face = 0;
  const ringCounts = [0, 0, 0, 0];
  for (let patch = 0; patch < patchCount; patch++) {
    if (patch % 65_536 === 0) checkTaskCancelled();
    const ringBegin = token;
    for (let side = 0; side < 4; side++) {
      const sideBegin = token;
      for (const sideEnd = base + counts[patch * 4 + side]; base < sideEnd; base++) {
        const at = base * 3;
        for (let dimension = 0; dimension < 3; dimension++) {
          coordinates[token * 3 + dimension] = start[at + dimension] * 2;
        }
        token++;
        if (isSplit !== null && isSplit[base] !== 0) {
          for (let dimension = 0; dimension < 3; dimension++) {
            coordinates[token * 3 + dimension] = start[at + dimension] + end[at + dimension];
          }
          token++;
        }
      }
      ringCounts[side] = token - sideBegin;
    }
    for (let index = ringBegin; index < token; index++) {
      segmentEnd[index] = index + 1 < token ? index + 1 : ringBegin;
      segmentDirection[index] = directions[patch];
    }
    const at = face * 3;
    if (token - ringBegin === 4) {
      facesByToken[at] = facesByToken[at + 3] = ringBegin;
      facesByToken[at + 1] = facesByToken[at + 5] = ringBegin + 2;
      facesByToken[at + 2] = ringBegin + 1;
      facesByToken[at + 4] = ringBegin + 3;
    } else {
      writeRingTriangles(
        facesByToken, at, ringBegin, ringCounts[0], ringCounts[1], ringCounts[2], ringCounts[3],
      );
    }
    face += token - ringBegin - 2;
  }
  if (token !== tokenCount || face !== faceCount) {
    throw new ValueError("Layered mesh compact allocation count mismatch");
  }
  allocations.release(start, end, counts);
  if (isSplit !== null) allocations.release(isSplit);

  const tokenToVertex = tokenVertices(coordinates, segmentEnd, segmentDirection, voxels, allocations);
  allocations.release(segmentEnd, segmentDirection);
  checkTaskCancelled();

  // Vertices are numbered by their first token, so a new number always belongs to a new vertex.
  let vertexCount = 0;
  for (let index = 0; index < tokenCount; index++) if (tokenToVertex[index] === vertexCount) vertexCount++;
  const vertices = allocations.create(Float32Array, vertexCount * 3);
  for (let index = 0, next = 0; index < tokenCount; index++) {
    if (tokenToVertex[index] !== next) continue;
    const x = coordinates[index * 3];
    const y = heightPx * 2 - coordinates[index * 3 + 1];
    const z = coordinates[index * 3 + 2];
    audit.observe(x, y, z);
    vertices[next * 3] = x / 2;
    vertices[next * 3 + 1] = y / 2;
    vertices[next * 3 + 2] = z / 2;
    next++;
  }
  for (let index = 0; index < facesByToken.length; index++) facesByToken[index] = tokenToVertex[facesByToken[index]];
  allocations.release(coordinates, tokenToVertex);
  return { vertices, faces: facesByToken };
}

/** Resolve which boundary tokens are the same vertex. */
function tokenVertices(
  coordinates: Int32Array | Float64Array, segmentEnd: Uint32Array, segmentDirection: Uint8Array,
  voxels: ComponentVoxels, allocations: MeshArrays,
): Int32Array {
  const tokenCount = segmentEnd.length;
  const sizes: [number, number, number] = [0, 0, 0];
  for (let index = 0; index < coordinates.length; index++) {
    if (coordinates[index] >= sizes[index % 3]) sizes[index % 3] = coordinates[index] + 1;
  }
  const base = Math.max(3, ...sizes);
  const keys = base <= GridKeys.MAX_BASE
    ? new GridKeys(base, tokenCount, allocations) : new WideGridKeys(sizes, tokenCount, allocations);
  for (let segment = 0; segment < tokenCount; segment++) {
    const a = segment * 3;
    const b = segmentEnd[segment] * 3;
    const axis = coordinates[a] !== coordinates[b] ? 0 : coordinates[a + 1] !== coordinates[b + 1] ? 1 : 2;
    // The two coordinates across the segment are equal at both ends.
    const firstFixed = axis === 0 ? coordinates[a + 1] : coordinates[a];
    const secondFixed = axis === 2 ? coordinates[a + 1] : coordinates[a + 2];
    const from = coordinates[a + axis];
    const to = coordinates[b + axis];
    keys.set(segment, axis, firstFixed, secondFixed, Math.min(from, to), Math.max(from, to));
  }
  checkTaskCancelled();
  // Arrays that argsort and connectedComponents return are already reserved.
  const order = argsort(keys.values, allocations.reserve);
  allocations.adopt(order);
  checkTaskCancelled();

  let fourCount = 0;
  for (let begin = 0; begin < tokenCount;) {
    let stop = begin + 1;
    while (stop < tokenCount && keys.isEqual(order[begin], order[stop])) stop++;
    if (stop - begin === 4) fourCount++;
    else if (stop - begin !== 2) {
      throw new ValueError("Layered mesh boundary segment has unsupported incidence");
    }
    begin = stop;
  }

  // Each pair of matching segments joins its tokens at both ends.
  const relationFirst = allocations.create(Uint32Array, tokenCount);
  const relationSecond = allocations.create(Uint32Array, tokenCount);
  const fourSurfaces = allocations.create(Uint32Array, fourCount * 2);
  let relation = 0;
  let four = 0;
  const samePoint = (a: number, b: number): boolean =>
    coordinates[a * 3] === coordinates[b * 3] && coordinates[a * 3 + 1] === coordinates[b * 3 + 1] &&
    coordinates[a * 3 + 2] === coordinates[b * 3 + 2];
  const join = (first: number, second: number): void => {
    const firstEnd = segmentEnd[first];
    const secondEnd = segmentEnd[second];
    const isSameDirection = samePoint(first, second);
    if (isSameDirection === samePoint(first, secondEnd)) {
      throw new ValueError("Layered mesh boundary segments do not match");
    }
    relationFirst[relation] = first;
    relationSecond[relation++] = isSameDirection ? second : secondEnd;
    relationFirst[relation] = firstEnd;
    relationSecond[relation++] = isSameDirection ? secondEnd : second;
  };
  /** Whether the component fills the corner between two faces that meet at a segment. */
  const haveMaterial = (first: number, second: number): boolean => {
    const a = segmentDirection[first];
    const b = segmentDirection[second];
    if (Math.floor(a / 2) === Math.floor(b / 2)) return false; // not orthogonal
    const at = first * 3;
    const to = segmentEnd[first] * 3;
    const sample = (dimension: number): number => Math.floor(
      (coordinates[at + dimension] + coordinates[to + dimension] - NORMALS[a][dimension] - NORMALS[b][dimension]) / 4,
    );
    return voxels.has(sample(0), sample(1), sample(2));
  };
  for (let begin = 0; begin < tokenCount;) {
    const s0 = order[begin];
    const s1 = order[begin + 1];
    if (begin + 2 === tokenCount || !keys.isEqual(s0, order[begin + 2])) {
      join(s0, s1);
      begin += 2;
      continue;
    }
    const s2 = order[begin + 2];
    const s3 = order[begin + 3];
    const matches = [
      haveMaterial(s0, s1) && haveMaterial(s2, s3),
      haveMaterial(s0, s2) && haveMaterial(s1, s3),
      haveMaterial(s0, s3) && haveMaterial(s1, s2),
    ];
    if (matches.filter(Boolean).length !== 1) {
      throw new ValueError("Layered mesh could not separate a diagonal edge contact");
    }
    const pairs = matches[0] ? [s0, s1, s2, s3] : matches[1] ? [s0, s2, s1, s3] : [s0, s3, s1, s2];
    join(pairs[0], pairs[1]);
    join(pairs[2], pairs[3]);
    fourSurfaces[four++] = pairs[0];
    fourSurfaces[four++] = pairs[2];
    begin += 4;
  }
  allocations.release(order, keys.values);
  checkTaskCancelled();

  const { labels } = connectedComponents(tokenCount, relationFirst, relationSecond, allocations.reserve);
  allocations.adopt(labels);
  allocations.release(relationFirst, relationSecond);
  for (let index = 0; index < fourSurfaces.length; index += 2) {
    const a = fourSurfaces[index];
    const b = fourSurfaces[index + 1];
    const aStart = labels[a];
    const aEnd = labels[segmentEnd[a]];
    const bStart = labels[b];
    const bEnd = labels[segmentEnd[b]];
    if (Math.min(aStart, aEnd) === Math.min(bStart, bEnd) && Math.max(aStart, aEnd) === Math.max(bStart, bEnd)) {
      throw new DiagonalContactNormalizationRequired("Layered surface contact needs one local edge subdivision");
    }
  }
  allocations.release(fourSurfaces);
  return labels;
}

// ---------------------------------------------------------------- optional checks

/** Whether every edge belongs to exactly two faces. Does not look at coordinates or volume. */
export function indexedFaceEdgesArePaired(faces: Uint32Array, allocations = new MeshArrays()): boolean {
  if (faces.length === 0 || faces.length % 3 !== 0) return false;
  const keys = allocations.create(BigUint64Array, faces.length);
  const words = new Uint32Array(keys.buffer); // little-endian, like all supported browsers
  for (let index = 0; index < faces.length; index++) {
    const first = faces[index];
    const second = faces[index % 3 === 2 ? index - 2 : index + 1];
    words[2 * index] = Math.max(first, second);
    words[2 * index + 1] = Math.min(first, second);
  }
  checkTaskCancelled();
  keys.sort();
  const isEqual = (a: number, b: number): boolean =>
    words[2 * a] === words[2 * b] && words[2 * a + 1] === words[2 * b + 1];
  let isPaired = keys.length % 2 === 0;
  for (let index = 0; isPaired && index < keys.length; index += 2) {
    isPaired = isEqual(index, index + 1) && (index + 2 === keys.length || !isEqual(index + 1, index + 2));
  }
  allocations.release(keys);
  return isPaired;
}

/** Check row-major Nx3 vertices and Mx3 faces before they are kept. */
export function validateComponentArrays(
  vertices: Float32Array | Float64Array, faces: Uint32Array, expectedVolume: number, allocations = new MeshArrays(),
): void {
  if (faces.length === 0 || faces.length % 3 !== 0) {
    throw new ValueError("Layered surface meshing produced no triangles");
  }
  for (let index = 0; index < faces.length; index++) {
    if (faces[index] >= vertices.length / 3) {
      throw new ValueError("Layered surface meshing produced an invalid index");
    }
  }
  for (let at = 0; at < faces.length; at += 3) {
    if (faces[at] === faces[at + 1] || faces[at + 1] === faces[at + 2] || faces[at + 2] === faces[at]) {
      throw new ValueError("Layered surface meshing produced an index-degenerate triangle");
    }
  }

  const sixVolumes: number[] = [];
  for (let begin = 0; begin < faces.length; begin += VALIDATION_BLOCK_FACES * 3) {
    checkTaskCancelled();
    const size = Math.min(VALIDATION_BLOCK_FACES * 3, faces.length - begin);
    const corners = [new Float64Array(size), new Float64Array(size), new Float64Array(size)];
    const sides = [new Float64Array(size), new Float64Array(size)];
    for (let index = 0; index < size; index++) {
      const dimension = index % 3;
      const face = begin + index - dimension;
      for (let corner = 0; corner < 3; corner++) {
        corners[corner][index] = vertices[faces[face + corner] * 3 + dimension];
      }
      sides[0][index] = corners[1][index] - corners[0][index];
      sides[1][index] = corners[2][index] - corners[0][index];
    }
    if (norm({ data: cross(sides[0], sides[1]), shape: [size / 3, 3] }, 1).includes(0)) {
      throw new ValueError("Layered surface meshing produced a coordinate-degenerate triangle");
    }
    sixVolumes.push(sum(rowDots(corners[0], cross(corners[1], corners[2]) as Float64Array, 3)));
  }

  if (!indexedFaceEdgesArePaired(faces, allocations)) {
    throw new DiagonalContactNormalizationRequired("Layered surface meshing produced an open edge or T-junction");
  }
  // Python's max() returns either its float or the numpy.float64 that np.finfo().eps makes.
  const scaled = Math.abs(expectedVolume) * Number.EPSILON * 64;
  const atol = scaled > 1e-9 ? Float64Array.of(scaled) : 1e-9;
  if (isclose(fsum(sixVolumes) / 6, expectedVolume, { rtol: 0, atol })[0] === 0) {
    throw new ValueError("Layered surface meshing changed occupied volume");
  }
}

/**
 * Build one component, and check it if there is an expected volume. The caller must release
 * `allocations`, which own the arrays of the mesh. The patches stay reserved.
 */
function componentMesh(
  patches: Patches, heightPx: number, voxels: ComponentVoxels, audit: LatticeFloat32Audit,
  expectedVolume: number | null, reserve?: ReserveMemory,
): { mesh: ComponentMesh; allocations: MeshArrays } {
  for (const isNormalizing of [false, true]) {
    const allocations = new MeshArrays(reserve);
    let mesh: ComponentMesh | null = null;
    let isDone = false;
    try {
      if (expectedVolume === null) {
        mesh = meshArraysFromPatches(patches, heightPx, voxels, audit, isNormalizing, allocations);
      } else {
        const ownAudit = new LatticeFloat32Audit();
        mesh = meshArraysFromPatches(patches, heightPx, voxels, ownAudit, isNormalizing, allocations);
        validateComponentArrays(mesh.vertices, mesh.faces, expectedVolume, allocations);
        audit.merge(ownAudit);
      }
      isDone = true;
      return { mesh, allocations };
    } catch (error) {
      if (isNormalizing || !(error instanceof DiagonalContactNormalizationRequired)) throw error;
      if (expectedVolume !== null && mesh === null) {
        // Upstream deletes its arrays before the second try, but they do not exist yet.
        throw new UnboundLocalError(
          "cannot access local variable 'vertices' where it is not associated with a value",
        );
      }
    } finally {
      if (!isDone) allocations.releaseAll();
    }
  }
  throw new Error("unreachable");
}

// ---------------------------------------------------------------- statistics

/** Sum of `counts[z] * weights[z]`, exactly. */
function weightedSum(counts: ArrayLike<number>, weights: BigInt64Array): bigint {
  let total = 0n;
  for (let z = 0; z < weights.length; z++) total += BigInt(counts[z]) * weights[z];
  return total;
}

/** Pairs of selected voxels in different components that are `offset` apart, weighted by layer. */
function countShiftedSourceContacts(
  labels: Labels, shape: Shape3, offset: Shape3, weights: BigInt64Array | null,
): bigint {
  const [depth, height, width] = shape;
  const [dz, dy, dx] = offset;
  const shift = (dz * height + dy) * width + dx;
  let total = 0n;
  for (let z = Math.max(0, -dz); z < depth - Math.max(0, dz); z++) {
    if (weights !== null && weights[z] === 0n) continue;
    checkTaskCancelled();
    let count = 0;
    for (let y = Math.max(0, -dy); y < height - Math.max(0, dy); y++) {
      const row = (z * height + y) * width;
      const stop = row + width - Math.max(0, dx);
      for (let index = row + Math.max(0, -dx); index < stop; index++) {
        const a = labels[index];
        if (a === 0) continue;
        const b = labels[index + shift];
        if (b !== 0 && a !== b) count++;
      }
    }
    total += BigInt(count) * (weights === null ? 1n : weights[z]);
  }
  return total;
}

/** Count edge/point contacts between distinct six-connected components. */
export function countSourceContacts(
  labels: Labels, shape: Shape3, layerWidths: BigInt64Array | null,
): { edges: PyInt; points: PyInt } {
  let edges = 0n;
  let points = 0n;
  const add = (offset: Shape3, axes: number, weights: BigInt64Array | null): void => {
    if (axes < 2 || offset.some((delta, axis) => Math.abs(delta) >= shape[axis])) return;
    const pairs = countShiftedSourceContacts(labels, shape, offset, weights);
    if (axes === 2) edges += pairs;
    else points += pairs;
  };
  const axesOf = (offset: Shape3): number => offset.filter((delta) => delta !== 0).length;
  for (const dz of [0, 1]) {
    for (const dy of [-1, 0, 1]) {
      for (const dx of [-1, 0, 1]) {
        // Only one offset of each opposite pair
        if (dz === 0 && (dy < 0 || (dy === 0 && dx <= 0))) continue;
        add([dz, dy, dx], axesOf([dz, dy, dx]), dz === 0 ? layerWidths : null);
      }
    }
  }
  if (layerWidths !== null) {
    // Consecutive physical layers inside a repeated plane are absent from the compact array. Their
    // diagonal contacts still belong to the source.
    const internalWeights = layerWidths.map((layerWidth) => layerWidth - 1n);
    for (const dy of [-1, 0, 1]) {
      for (const dx of [-1, 0, 1]) add([0, dy, dx], 1 + axesOf([0, dy, dx]), internalWeights);
    }
  }
  return { edges: toPyInt(edges), points: toPyInt(points) };
}

/** Count physical unit faces without expanding repeated planes. */
export function weightedExposedFaceCount(selected: Uint8Array, shape: Shape3, widths: BigInt64Array): PyInt {
  const [depth, height, width] = shape;
  const planeSize = height * width;
  const sides = new Float64Array(depth);
  let flat = 0;
  let index = 0;
  for (let z = 0; z < depth; z++) {
    let count = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++, index++) {
        const value = selected[index];
        if (x === 0) count += value;
        else if (value !== selected[index - 1]) count++;
        if (x === width - 1) count += value;
        if (y === 0) count += value;
        else if (value !== selected[index - width]) count++;
        if (y === height - 1) count += value;
        if (z === 0) flat += value;
        else if (value !== selected[index - planeSize]) flat++;
        if (z === depth - 1) flat += value;
      }
    }
    sides[z] = count;
  }
  return toPyInt(weightedSum(sides, widths) + BigInt(flat));
}

// ---------------------------------------------------------------- assembly

function checkHeight(heightPx: number, rows: number): void {
  if (Number.isNaN(heightPx)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(heightPx)) throw new OverflowError("cannot convert float infinity to integer");
  if (!Number.isInteger(heightPx) || heightPx < rows) {
    throw new ValueError("height_px must be an integer covering the label rows");
  }
}

/** The shape and all bits of a small box, as a key. */
function signatureKey(box: Uint8Array, shape: Shape3): string {
  const codes = new Uint16Array(Math.ceil(box.length / 16));
  for (let index = 0; index < box.length; index++) {
    if (box[index] !== 0) codes[Math.floor(index / 16)] |= 1 << (index % 16);
  }
  let key = `${shape.join(",")}:`;
  for (let index = 0; index < codes.length; index += 8192) {
    key += String.fromCharCode(...codes.subarray(index, index + 8192));
  }
  return key;
}

/** The meshes of the components, one after the other. */
class MeshChunks {
  readonly chunks: ComponentMesh[] = [];
  readonly ranges: Float64Array;
  vertexCount = 0;
  faceCount = 0;
  private rangeCount = 0;

  constructor(componentCount: number, allocations: MeshArrays) {
    this.ranges = allocations.create(Float64Array, componentCount * 4);
  }

  checkVertexCount(added: number): void {
    if (this.vertexCount + added > UINT32_MAX) {
      throw new ValueError("Layered surface mesh exceeds uint32 lattice indices");
    }
  }

  /** Add `parts` components of equal size, whose faces already have the right indices. */
  add(chunk: ComponentMesh, parts: number): void {
    const vertices = chunk.vertices.length / 3;
    const faces = chunk.faces.length / 3;
    for (let part = 0; part < parts; part++) {
      this.ranges[this.rangeCount++] = this.vertexCount + (vertices / parts) * part;
      this.ranges[this.rangeCount++] = this.vertexCount + (vertices / parts) * (part + 1);
      this.ranges[this.rangeCount++] = this.faceCount + (faces / parts) * part;
      this.ranges[this.rangeCount++] = this.faceCount + (faces / parts) * (part + 1);
    }
    this.chunks.push(chunk);
    this.vertexCount += vertices;
    this.faceCount += faces;
  }
}

/**
 * Build one exact closed material surface from a Z/Y/X label volume. Returns null when the material is
 * absent.
 *
 * `zEdges` are optional Z+1 strictly increasing integer layer boundaries, starting at zero. Each label
 * plane fills its complete interval. Without them, every plane is one layer.
 */
export function buildLabeledSurfaceMesh(volume: NdArray, options: SurfaceOptions): SurfaceMesh | null {
  const allocations = new MeshArrays(options.reserve);
  try {
    const mesh = buildSurface(volume, options, allocations);
    if (mesh !== null) allocations.keep(mesh.vertices, mesh.faces, mesh.exportPartRanges);
    return mesh;
  } finally {
    allocations.releaseAll();
  }
}

function buildSurface(volume: NdArray, options: SurfaceOptions, allocations: MeshArrays): SurfaceMesh | null {
  const { materialId, heightPx, zEdges = null, validateOutput = false, reserve } = options;
  if (volume.shape.length !== 3) throw new ValueError("labels must have shape (Z, Y, X)");
  const shape = volume.shape as Shape3;
  const [depth, height, width] = shape;
  const physicalZEdges = zEdges === null ? null : validateLayerZEdges(zEdges, depth);
  const layerWidths = physicalZEdges === null ? null
    : BigInt64Array.from({ length: depth }, (_, z) => physicalZEdges[z + 1] - physicalZEdges[z]);
  checkHeight(heightPx, height);

  const selected = allocations.create(Uint8Array, depth * height * width);
  const voxelCount = selectMaterial(volume, materialId, selected);
  if (voxelCount === 0) return null;
  let logicalVoxelCount: PyInt = voxelCount;
  let logicalExposedCount: PyInt | null = null;
  if (layerWidths !== null) {
    const counts = new Float64Array(depth);
    for (let z = 0, index = 0; z < depth; z++) {
      for (let cell = 0; cell < height * width; cell++) counts[z] += selected[index++];
    }
    logicalVoxelCount = toPyInt(weightedSum(counts, layerWidths));
    logicalExposedCount = weightedExposedFaceCount(selected, shape, layerWidths);
  }
  checkTaskCancelled();
  // Labels are only compared, so upstream's int32 or int64 type does not matter here.
  const { labels, count: componentCount } = label(selected, shape, reserve);
  allocations.adopt(labels);
  allocations.release(selected);
  const contacts = countSourceContacts(labels, shape, layerWidths);
  checkTaskCancelled();
  const bounds = findObjects(labels, shape, reserve); // z, y, x start and stop of each component
  allocations.adopt(bounds);
  for (let at = 0; at < bounds.length; at += 6) {
    if (bounds[at] < 0) throw new ValueError("Layered mesh component labels are not contiguous");
  }
  const sizes = allocations.create(Float64Array, componentCount + 1);
  for (let index = 0; index < labels.length; index++) sizes[labels[index]]++;

  const audit = new LatticeFloat32Audit();
  const output = new MeshChunks(componentCount, allocations);
  let exposedCount = 0;
  let mergedPatchCount = 0;
  let chunkCount = 0;
  let peakPatchCount = 0;
  let voxelTotal = 0;
  let processedCount = 0;

  const sizeOf = (component: number, axis: number): number =>
    bounds[component * 6 + 3 + axis] - bounds[component * 6 + axis];
  // Upstream uses int64, but a box is never larger than the volume.
  const boxVolume = (component: number): number =>
    sizeOf(component, 0) * sizeOf(component, 1) * sizeOf(component, 2);
  const isCuboid = (component: number): boolean => sizes[component + 1] === boxVolume(component);

  let cuboidCount = 0;
  for (let component = 0; component < componentCount; component++) if (isCuboid(component)) cuboidCount++;
  if (cuboidCount > 0) {
    if (cuboidCount * 8 > UINT32_MAX) throw new ValueError("Layered mesh cuboid batch exceeds uint32 lattice indices");
    const vertices = allocations.create(Float32Array, cuboidCount * 24);
    const faces = allocations.create(Uint32Array, cuboidCount * 36);
    let cuboid = 0;
    for (let component = 0; component < componentCount; component++) {
      if (!isCuboid(component)) continue;
      if (cuboid % 65_536 === 0) checkTaskCancelled();
      const [z0, y0, x0, z1, y1, x1] = bounds.subarray(component * 6, component * 6 + 6);
      for (let corner = 0; corner < 8; corner++) {
        const ring = corner % 4;
        const x = ring === 1 || ring === 2 ? x1 : x0;
        const y = heightPx - (ring >= 2 ? y0 : y1);
        const z = corner < 4 ? z0 : z1;
        audit.observe(x * 2, y * 2, z * 2);
        const at = cuboid * 24 + corner * 3;
        vertices[at] = x;
        vertices[at + 1] = y;
        vertices[at + 2] = z;
      }
      for (let index = 0; index < 36; index++) faces[cuboid * 36 + index] = CUBOID_FACES[index] + cuboid * 8;
      const [depthSize, heightSize, widthSize] = [z1 - z0, y1 - y0, x1 - x0];
      exposedCount += 2 * (widthSize * heightSize + widthSize * depthSize + heightSize * depthSize);
      voxelTotal += sizes[component + 1];
      cuboid++;
    }
    output.checkVertexCount(cuboidCount * 8);
    output.add({ vertices, faces }, cuboidCount);
    mergedPatchCount += cuboidCount * 6;
    peakPatchCount = 6;
    processedCount += cuboidCount;
    chunkCount++;
  }

  /** Copy the box of a component as 0/1. */
  const componentBox = (component: number, owner: MeshArrays): { box: Uint8Array; boxShape: Shape3 } => {
    const [z0, y0, x0] = bounds.subarray(component * 6, component * 6 + 3);
    const boxShape: Shape3 = [sizeOf(component, 0), sizeOf(component, 1), sizeOf(component, 2)];
    const box = owner.create(Uint8Array, boxVolume(component));
    let at = 0;
    for (let z = z0; z < z0 + boxShape[0]; z++) {
      for (let y = y0; y < y0 + boxShape[1]; y++) {
        let source = (z * height + y) * width + x0;
        for (let x = 0; x < boxShape[2]; x++) box[at++] = labels[source++] === component + 1 ? 1 : 0;
      }
    }
    return { box, boxShape };
  };

  // Equal small components share one topology. Larger ones are built one by one, and go first.
  const groups = new LargeMap<number[]>();
  const individual: number[] = [];
  for (let component = 0; component < componentCount; component++) {
    if (isCuboid(component)) continue;
    if (boxVolume(component) > SIGNATURE_MAX_BYTES) {
      individual.push(component);
      continue;
    }
    if (component % 1024 === 0) checkTaskCancelled();
    const temporary = new MeshArrays(reserve);
    let key: string;
    try {
      const { box, boxShape } = componentBox(component, temporary);
      key = signatureKey(box, boxShape);
    } finally {
      temporary.releaseAll();
    }
    const group = groups.get(key);
    if (group === undefined) groups.add(key, [component]);
    else group.push(component);
  }
  const templates: number[][] = [];
  for (const group of groups.values()) {
    if (group.length > 1) templates.push(group);
    else individual.push(group[0]);
  }

  /** Build one component, and pass its mesh to `use` before its memory is released. */
  const buildComponent = (
    component: number, isTemplate: boolean, componentAudit: LatticeFloat32Audit,
    use: (mesh: ComponentMesh, patches: Patches, owner: MeshArrays) => void,
  ): void => {
    checkTaskCancelled();
    const temporary = new MeshArrays(reserve);
    let built: ReturnType<typeof componentMesh> | null = null;
    try {
      const { box, boxShape } = componentBox(component, temporary);
      const [z0, y0, x0] = bounds.subarray(component * 6, component * 6 + 3);
      const patches = componentPatches(box, boxShape, isTemplate ? [0, 0, 0] : [x0, y0, z0], temporary);
      const voxels = isTemplate ? new ComponentVoxels(box, boxShape, 1)
        : new ComponentVoxels(labels, shape, component + 1);
      built = componentMesh(
        patches, isTemplate ? boxShape[1] : heightPx, voxels, componentAudit,
        validateOutput ? sizes[component + 1] : null, reserve,
      );
      use(built.mesh, patches, built.allocations);
    } finally {
      built?.allocations.releaseAll();
      temporary.releaseAll();
    }
  };

  for (const group of templates) {
    const templateAudit = new LatticeFloat32Audit();
    buildComponent(group[0], true, templateAudit, (template, patches) => {
      const verticesEach = template.vertices.length;
      if ((group.length * verticesEach) / 3 > UINT32_MAX) {
        throw new ValueError("Layered mesh component template exceeds uint32 indices");
      }
      const vertices = allocations.create(Float32Array, group.length * verticesEach);
      let at = 0;
      for (let instance = 0; instance < group.length; instance++) {
        if (instance % 1024 === 0) checkTaskCancelled();
        const component = group[instance];
        const dx = bounds[component * 6 + 2];
        const dy = heightPx - bounds[component * 6 + 4];
        const dz = bounds[component * 6];
        for (let vertex = 0; vertex < verticesEach; vertex += 3) {
          const x = (template.vertices[vertex] + dx) * 2;
          const y = (template.vertices[vertex + 1] + dy) * 2;
          const z = (template.vertices[vertex + 2] + dz) * 2;
          audit.observe(x, y, z);
          vertices[at++] = x / 2;
          vertices[at++] = y / 2;
          vertices[at++] = z / 2;
        }
      }
      audit.sourceContactNormalizedEdgeCount += templateAudit.sourceContactNormalizedEdgeCount * group.length;
      output.checkVertexCount(vertices.length / 3);
      const faces = allocations.create(Uint32Array, group.length * template.faces.length);
      for (let instance = 0, index = 0; instance < group.length; instance++) {
        const base = output.vertexCount + (instance * verticesEach) / 3;
        for (let corner = 0; corner < template.faces.length; corner++) faces[index++] = template.faces[corner] + base;
      }
      output.add({ vertices, faces }, group.length);
      exposedCount += patches.exposedCount * group.length;
      mergedPatchCount += patches.directions.length * group.length;
      peakPatchCount = Math.max(peakPatchCount, patches.directions.length);
    });
    voxelTotal += sizes[group[0] + 1] * group.length;
    processedCount += group.length;
    chunkCount++;
  }

  for (const component of individual) {
    buildComponent(component, false, audit, (mesh, patches, owner) => {
      output.checkVertexCount(mesh.vertices.length / 3);
      const base = output.vertexCount;
      if (base > 0) for (let index = 0; index < mesh.faces.length; index++) mesh.faces[index] += base;
      owner.keep(mesh.vertices, mesh.faces);
      allocations.adopt(mesh.vertices);
      allocations.adopt(mesh.faces);
      output.add(mesh, 1);
      exposedCount += patches.exposedCount;
      mergedPatchCount += patches.directions.length;
      peakPatchCount = Math.max(peakPatchCount, patches.directions.length);
    });
    voxelTotal += sizes[component + 1];
    processedCount++;
    chunkCount++;
  }

  if (processedCount !== componentCount || voxelTotal !== voxelCount) {
    throw new ValueError("Layered surface component assembly is incomplete");
  }
  allocations.release(labels, bounds, sizes);
  checkTaskCancelled();

  const vertices = allocations.create(Float64Array, output.vertexCount * 3);
  const faces = allocations.create(Uint32Array, output.faceCount * 3);
  let vertexAt = 0;
  let faceAt = 0;
  for (const chunk of output.chunks.splice(0)) {
    vertices.set(chunk.vertices, vertexAt);
    faces.set(chunk.faces, faceAt);
    vertexAt += chunk.vertices.length;
    faceAt += chunk.faces.length;
    allocations.release(chunk.vertices, chunk.faces);
  }
  if (physicalZEdges !== null) {
    mapLayers(vertices, physicalZEdges, audit);
    if (validateOutput) validateComponentArrays(vertices, faces, Number(logicalVoxelCount), allocations);
  }

  const stats: LayeredMeshStats = {
    source_voxel_count: logicalVoxelCount,
    component_count: componentCount,
    exposed_unit_face_count: logicalExposedCount ?? exposedCount,
    merged_patch_count: mergedPatchCount,
    component_chunk_count: chunkCount,
    peak_component_patch_count: peakPatchCount,
    vertex_count: output.vertexCount,
    face_count: output.faceCount,
    // The sizes of upstream's arrays: float32 and uint32, then float64 and int64.
    lattice_float32_bytes: output.vertexCount * 12 + output.faceCount * 12,
    materialized_bytes: output.vertexCount * 24 + output.faceCount * 24,
    source_contact_edge_pair_count: contacts.edges,
    source_contact_point_pair_count: contacts.points,
    source_contact_normalized_edge_count: audit.sourceContactNormalizedEdgeCount,
  };
  return {
    vertices,
    faces,
    metadata: { layered_mesh_stats: stats, integer_topology_scale: 2 },
    exportPartRanges: output.ranges,
    exportPartsOnlyWhenUnsafe: true,
  };
}

/**
 * Move the vertices from plane indices to physical layers, in place. All connectivity operations use
 * plane indices, so this must come after the final positions are known.
 */
function mapLayers(vertices: Float64Array, zEdges: BigInt64Array, audit: LatticeFloat32Audit): void {
  const positions = Array.from({ length: 2 * zEdges.length - 1 }, (_, position) => position);
  const exactLayers = mapDoubledLayerZ(positions, zEdges);
  const layers = Float64Array.from(positions, (position) => toFloat32(exactLayers[position]) / 2);
  const physicalAudit = new LatticeFloat32Audit();
  for (let at = 0; at < vertices.length; at += 3) {
    const [x, y, position] = audit.exactCoordinates(vertices[at], vertices[at + 1], vertices[at + 2]);
    physicalAudit.observe(x, y, exactLayers[position]);
    vertices[at + 2] = layers[position];
  }
}
