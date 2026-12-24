// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The parts of Shapely 2.2.0 that upstream uses, on GEOS 3.14.1 (2D only).
 * Semantics (None handling, defaults, errors, result order) follow Shapely
 * (BSD-3-Clause, https://github.com/shapely/shapely).
 *
 * Geometries are immutable JavaScript values that hold only coordinates. Every
 * call copies its input into WebAssembly memory and frees it before returning,
 * so geometries never need to be released. Only {@link STRtree} and
 * {@link PreparedGeometry} keep native memory: call `free()` on them, or use
 * {@link withSTRtree} / {@link withPrepared}.
 *
 * Call `await initGeos()` once per thread before using anything that computes.
 * Array results keep the order of the input. Coordinate arrays are interleaved
 * `x, y`. Never modify the arrays that a geometry exposes.
 */

import { MemoryError, PyTypeError, UnicodeDecodeError, ValueError, registerError } from "../engine/errors.ts";
import { type EmscriptenModule, loadWasm } from "./loader.ts";

// --------------------------------------------------------------------- errors

export class ShapelyError extends Error {}
registerError("ShapelyError", ShapelyError);

export class GEOSException extends ShapelyError {}
registerError("GEOSException", GEOSException);

export class GeometryTypeError extends ShapelyError {}
registerError("GeometryTypeError", GeometryTypeError);

export class TopologicalError extends ShapelyError {}
registerError("TopologicalError", TopologicalError);

/** WebAssembly memory ran out. This is never a ShapelyError. */
const memoryError = (): MemoryError => new MemoryError("Could not allocate memory");

const TYPE_ERROR = "One of the Geometry inputs is of incorrect geometry type.";

// --------------------------------------------------------------------- module

type Fn = (...args: number[]) => number;

interface GeosModule extends EmscriptenModule {
  HEAP32: Int32Array;
  HEAPF64: Float64Array;
  [name: `_lg_${string}`]: Fn;
}

let instance: GeosModule | undefined;

/** Loads the module. Later calls reuse it. */
export async function initGeos(): Promise<void> {
  instance ??= await loadWasm<GeosModule>("geos");
}

function geos(): GeosModule {
  if (!instance) throw new Error("GEOS is not loaded: await initGeos() first");
  return instance;
}

/** Bytes currently reserved by the module. WebAssembly memory never shrinks. */
export function geosMemoryBytes(): number {
  return geos().HEAPU8.length;
}

export function geosVersionString(): string {
  const m = geos();
  return readString(m, m._lg_geos_version()).split("-")[0]!;
}

function readString(m: GeosModule, pointer: number): string {
  const start = pointer >>> 0;
  let end = start;
  while (m.HEAPU8[end] !== 0) end += 1;
  return new TextDecoder().decode(m.HEAPU8.subarray(start, end));
}

function malloc(m: GeosModule, bytes: number): number {
  // Also rejects sizes that would wrap around in the 32-bit ABI.
  const pointer = bytes < 2 ** 32 ? m._malloc(Math.max(bytes, 1)) >>> 0 : 0;
  if (pointer === 0) throw memoryError();
  return pointer;
}

function raise(m: GeosModule): never {
  const message = readString(m, m._lg_error());
  if (message.includes("bad_alloc")) throw memoryError();
  switch (m._lg_status()) {
    case 1:
      throw new GEOSException(message);
    case 2:
      throw new Error("Only 2D geometries are supported");
    default:
      throw new Error(message);
  }
}

/** Runs a native call that returns a non-null pointer or 1 on success. */
function checked(m: GeosModule, result: number): number {
  if (result === 0) raise(m);
  return result;
}

// ----------------------------------------------------------------- geometries

export const GeometryType = {
  POINT: 0,
  LINESTRING: 1,
  LINEARRING: 2,
  POLYGON: 3,
  MULTIPOINT: 4,
  MULTILINESTRING: 5,
  MULTIPOLYGON: 6,
  GEOMETRYCOLLECTION: 7,
} as const;

const TYPE_NAMES = [
  "Point", "LineString", "LinearRing", "Polygon",
  "MultiPoint", "MultiLineString", "MultiPolygon", "GeometryCollection",
] as const;
export type GeometryTypeName = (typeof TYPE_NAMES)[number];

export type Bounds = readonly [number, number, number, number];
export type Coordinate = readonly [number, number];
/** An interleaved `x, y` array, or a list of coordinates or points. */
export type CoordinatesLike = Float64Array | readonly (Coordinate | Point)[];

export interface BufferOptions {
  /** Default 16 for the method and 8 for the function, as in Shapely. */
  quadSegs?: number;
  capStyle?: keyof typeof CAP_STYLES | number;
  joinStyle?: keyof typeof JOIN_STYLES | number;
  mitreLimit?: number;
  singleSided?: boolean;
}

const CAP_STYLES = { round: 1, flat: 2, square: 3 } as const;
const JOIN_STYLES = { round: 1, mitre: 2, bevel: 3 } as const;
const PRECISION_MODES = { valid_output: 0, pointwise: 1, keep_collapsed: 2 } as const;
const MAKE_VALID_METHODS = { linework: 0, structure: 1 } as const;

function enumValue(options: Readonly<Record<string, number>>, item: string | number): number {
  if (typeof item === "number") return item;
  const value = Object.hasOwn(options, item) ? options[item] : undefined;
  if (value === undefined) {
    throw new ValueError(`'${item}' is not a valid option, must be one of '${Object.keys(options).join("', '")}'`);
  }
  return value;
}

const EMPTY_XY = new Float64Array(0);

export abstract class BaseGeometry {
  abstract readonly typeId: number;
  /** GEOS precision-model scale; 0 is floating precision. */
  readonly scale: number = 0;
  readonly srid: number = 0;
  #valid: boolean | undefined;

  abstract get isEmpty(): boolean;
  abstract get area(): number;
  abstract get length(): number;
  /** `[minx, miny, maxx, maxy]`, NaN when empty. */
  abstract get bounds(): Bounds;

  get geomType(): GeometryTypeName {
    return TYPE_NAMES[this.typeId]!;
  }

  get isValid(): boolean {
    return (this.#valid ??= unaryBool(0, this));
  }

  get isSimple(): boolean {
    return unaryBool(1, this);
  }

  get boundary(): Geometry | null {
    return boundary(this as unknown as Geometry);
  }

  get centroid(): Point {
    return unary(UnaryOp.CENTROID, self(this)) as Point;
  }

  get convexHull(): Geometry {
    return convexHull(self(this));
  }

  get envelope(): Geometry {
    return unary(UnaryOp.ENVELOPE, self(this))!;
  }

  get minimumRotatedRectangle(): Geometry {
    return unary(UnaryOp.MINIMUM_ROTATED_RECTANGLE, self(this))!;
  }

  representativePoint(): Point {
    return pointOnSurface(self(this)) as Point;
  }

  normalize(): Geometry {
    return normalize(self(this));
  }

  buffer(distance: number, options: BufferOptions = {}): Geometry {
    if (options.mitreLimit === 0) throw new ValueError("Cannot compute offset from zero-length line segment");
    if (!Number.isFinite(distance)) throw new ValueError("buffer distance must be finite");
    return buffer(self(this), distance, { quadSegs: 16, ...options });
  }

  simplify(tolerance: number, preserveTopology = true): Geometry {
    return simplify(self(this), tolerance, preserveTopology)!;
  }

  intersection(other: Geometry, gridSize?: number): Geometry {
    return intersection(self(this), other, gridSize);
  }

  difference(other: Geometry, gridSize?: number): Geometry {
    return difference(self(this), other, gridSize);
  }

  union(other: Geometry, gridSize?: number): Geometry {
    return union(self(this), other, gridSize);
  }

  symmetricDifference(other: Geometry, gridSize?: number): Geometry {
    return symmetricDifference(self(this), other, gridSize);
  }

  distance(other: Geometry): number {
    return distance(self(this), other);
  }

  intersects(other: Geometry): boolean {
    return predicate("intersects", self(this), other);
  }

  within(other: Geometry): boolean {
    return predicate("within", self(this), other);
  }

  contains(other: Geometry): boolean {
    return predicate("contains", self(this), other);
  }

  containsProperly(other: Geometry): boolean {
    return predicate("contains_properly", self(this), other);
  }

  overlaps(other: Geometry): boolean {
    return predicate("overlaps", self(this), other);
  }

  crosses(other: Geometry): boolean {
    return predicate("crosses", self(this), other);
  }

  touches(other: Geometry): boolean {
    return predicate("touches", self(this), other);
  }

  covers(other: Geometry): boolean {
    return predicate("covers", self(this), other);
  }

  coveredBy(other: Geometry): boolean {
    return predicate("covered_by", self(this), other);
  }

  disjoint(other: Geometry): boolean {
    return predicate("disjoint", self(this), other);
  }

  /** Topological equality. For Python `a == b`, use {@link equalsIdentical}. */
  equals(other: Geometry): boolean {
    return predicate("equals", self(this), other);
  }

  equalsExact(other: Geometry, tolerance = 0): boolean {
    return predicate("equals_exact", self(this), other, tolerance);
  }

  dwithin(other: Geometry, maximum: number): boolean {
    return predicate("dwithin", self(this), other, maximum);
  }
}

function self(geometry: BaseGeometry): Geometry {
  return geometry as unknown as Geometry;
}

abstract class CoordinateGeometry extends BaseGeometry {
  readonly xy: Float64Array = EMPTY_XY;

  get isEmpty(): boolean {
    return this.xy.length === 0;
  }

  get area(): number {
    return 0;
  }

  get length(): number {
    return 0;
  }

  get bounds(): Bounds {
    return xyBounds([this.xy]);
  }

  get coords(): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 0; i < this.xy.length; i += 2) out.push([this.xy[i]!, this.xy[i + 1]!]);
    return out;
  }
}

export class Point extends CoordinateGeometry {
  override get typeId(): 0 {
    return GeometryType.POINT;
  }

  constructor(x?: number | Coordinate, y?: number) {
    super();
    if (x === undefined) return;
    const [px, py] = typeof x === "number" ? [x, y] : x;
    if (py === undefined) throw new ValueError("Point needs 2 coordinates");
    assign(this, { xy: Float64Array.of(px, py) });
  }

  get x(): number {
    if (this.isEmpty) return NaN;
    return this.xy[0]!;
  }

  get y(): number {
    if (this.isEmpty) return NaN;
    return this.xy[1]!;
  }
}

export class LineString extends CoordinateGeometry {
  override get typeId(): number {
    return GeometryType.LINESTRING;
  }

  constructor(coordinates?: CoordinatesLike | LineString) {
    super();
    if (coordinates === undefined) return;
    const xy = coordinates instanceof LineString ? coordinates.xy : toXY(coordinates);
    if (xy.length === 2) {
      throw new GEOSException("IllegalArgumentException: point array must contain 0 or >1 elements\n");
    }
    assign(this, { xy });
  }

  override get length(): number {
    return lineLength(this.xy);
  }

  get isClosed(): boolean {
    return unaryBool(3, this);
  }

  get isRing(): boolean {
    return unaryBool(2, this);
  }

  /** The point at this distance along the line; `normalized` measures in fractions of the length. */
  interpolate(distance: number, normalized = false): Point {
    return lineInterpolatePoint(this, [distance], normalized)[0]!;
  }
}

export class LinearRing extends LineString {
  override get typeId(): number {
    return GeometryType.LINEARRING;
  }

  constructor(coordinates?: CoordinatesLike | LineString) {
    super();
    if (coordinates === undefined) return;
    if (coordinates instanceof LinearRing) return coordinates;
    if (coordinates instanceof LineString && !coordinates.isValid) {
      throw new TopologicalError("An input LineString must be valid.");
    }
    assign(this, { xy: closedRing(coordinates instanceof LineString ? coordinates.xy : toXY(coordinates)) });
  }
}

export class Polygon extends BaseGeometry {
  /** Closed rings as interleaved coordinates: the exterior, then the holes. Empty when the polygon is empty. */
  readonly rings: readonly Float64Array[] = [];

  override get typeId(): 3 {
    return GeometryType.POLYGON;
  }

  constructor(shell?: CoordinatesLike | LineString | Polygon | null, holes?: readonly (CoordinatesLike | LineString)[] | null) {
    super();
    if (shell === undefined || shell === null) return;
    if (shell instanceof Polygon) return shell;
    const rings = [new LinearRing(shell), ...(holes ?? []).map((hole) => new LinearRing(hole))].map((ring) => ring.xy);
    assign(this, { rings: checkedRings(rings) });
  }

  get exterior(): LinearRing {
    return makeCoordinates(GeometryType.LINEARRING, this.rings[0] ?? EMPTY_XY, this.scale, this.srid) as LinearRing;
  }

  get interiors(): LinearRing[] {
    return this.rings.slice(1).map(
      (ring) => makeCoordinates(GeometryType.LINEARRING, ring, this.scale, this.srid) as LinearRing,
    );
  }

  get isEmpty(): boolean {
    return this.rings.length === 0;
  }

  get area(): number {
    let area = 0;
    this.rings.forEach((ring, index) => {
      const value = Math.abs(signedRingArea(ring));
      area += index === 0 ? value : -value;
    });
    return area;
  }

  get length(): number {
    return this.rings.reduce((total, ring) => total + lineLength(ring), 0);
  }

  get bounds(): Bounds {
    return xyBounds(this.rings.slice(0, 1));
  }
}

export abstract class BaseMultipartGeometry<Part extends Geometry = Geometry> extends BaseGeometry {
  readonly geoms: readonly Part[] = [];

  get isEmpty(): boolean {
    return this.geoms.every((part) => part.isEmpty);
  }

  get area(): number {
    return this.geoms.reduce((total, part) => total + part.area, 0);
  }

  get length(): number {
    return this.geoms.reduce((total, part) => total + part.length, 0);
  }

  get bounds(): Bounds {
    let result: [number, number, number, number] | undefined;
    for (const part of this.geoms) {
      if (part.isEmpty) continue;
      const [minx, miny, maxx, maxy] = part.bounds;
      if (!result) result = [minx, miny, maxx, maxy];
      else {
        if (minx < result[0]) result[0] = minx;
        if (miny < result[1]) result[1] = miny;
        if (maxx > result[2]) result[2] = maxx;
        if (maxy > result[3]) result[3] = maxy;
      }
    }
    return result ?? [NaN, NaN, NaN, NaN];
  }
}

export class MultiPoint extends BaseMultipartGeometry<Point> {
  override get typeId(): 4 {
    return GeometryType.MULTIPOINT;
  }

  constructor(points: readonly (Point | Coordinate)[] = []) {
    super();
    assign(this, { geoms: points.map((point) => (point instanceof Point ? point : new Point(point))) });
  }
}

export class MultiLineString extends BaseMultipartGeometry<LineString> {
  override get typeId(): 5 {
    return GeometryType.MULTILINESTRING;
  }

  constructor(lines: readonly (LineString | CoordinatesLike)[] = []) {
    super();
    assign(this, { geoms: lines.map((line) => new LineString(line)) });
  }
}

export class MultiPolygon extends BaseMultipartGeometry<Polygon> {
  override get typeId(): 6 {
    return GeometryType.MULTIPOLYGON;
  }

  /** Drops null and empty polygons, like `shapely.geometry.MultiPolygon`. */
  constructor(
    polygons?: MultiPolygon | readonly (Geometry | null | readonly [CoordinatesLike, (readonly CoordinatesLike[])?])[],
  ) {
    super();
    if (polygons === undefined) return;
    if (polygons instanceof MultiPolygon) return polygons;
    const kept = polygons.filter((part) => part !== null && !(part instanceof BaseGeometry && part.isEmpty));
    if (kept.some((part) => part instanceof MultiPolygon)) {
      throw new ValueError("Sequences of multi-polygons are not valid arguments");
    }
    const geoms = kept.map((part) => {
      if (part instanceof Polygon) return part;
      if (part instanceof BaseGeometry) {
        throw new ValueError(
          `Input must be valid Polygon objects or sequences of (shell, holes) tuples, got a ${part.geomType}`,
        );
      }
      const [shell, holes] = part as readonly [CoordinatesLike, (readonly CoordinatesLike[])?];
      return new Polygon(shell, holes);
    });
    assign(this, { geoms });
  }
}

export class GeometryCollection extends BaseMultipartGeometry {
  override get typeId(): 7 {
    return GeometryType.GEOMETRYCOLLECTION;
  }

  constructor(geoms?: Geometry | readonly (Geometry | null)[] | null) {
    super();
    if (geoms === undefined || geoms === null) return;
    const parts = geoms instanceof BaseMultipartGeometry ? geoms.geoms : geoms instanceof BaseGeometry ? [geoms] : geoms;
    assign(this, { geoms: (parts as readonly (Geometry | null)[]).filter((part) => part !== null) });
  }
}

export type Geometry =
  | Point | LineString | LinearRing | Polygon
  | MultiPoint | MultiLineString | MultiPolygon | GeometryCollection;
export type MaybeGeometry = Geometry | null;

type Fields = { xy?: Float64Array; rings?: readonly Float64Array[]; geoms?: readonly Geometry[]; scale?: number; srid?: number };

/** The only place that writes the readonly fields, always on a new object. */
function assign<T extends BaseGeometry>(target: T, fields: Fields): T {
  return Object.assign(target, fields);
}

function makeCoordinates(typeId: number, xy: Float64Array, scale: number, srid: number): Geometry {
  const target = typeId === GeometryType.POINT ? new Point() : typeId === GeometryType.LINESTRING ? new LineString() : new LinearRing();
  return assign(target, { xy, scale, srid });
}

function makePolygon(rings: readonly Float64Array[], scale: number, srid: number): Polygon {
  return assign(new Polygon(), { rings, scale, srid });
}

function makeCollection(typeId: number, geoms: readonly Geometry[], scale: number, srid: number): Geometry {
  let target: Geometry;
  switch (typeId) {
    case GeometryType.MULTIPOINT:
      target = new MultiPoint();
      break;
    case GeometryType.MULTILINESTRING:
      target = new MultiLineString();
      break;
    case GeometryType.MULTIPOLYGON:
      target = new MultiPolygon();
      break;
    default:
      target = new GeometryCollection();
  }
  return assign(target, { geoms, scale, srid });
}

function toXY(coordinates: CoordinatesLike): Float64Array {
  if (coordinates instanceof Float64Array) {
    if (coordinates.length % 2 !== 0) throw new ValueError("Coordinate arrays must hold x, y pairs");
    return coordinates.slice();
  }
  const out = new Float64Array(coordinates.length * 2);
  coordinates.forEach((item, index) => {
    const pair = item instanceof Point ? item.xy : (item as Coordinate);
    if (pair.length !== 2) throw new ValueError("Only 2D coordinates are supported");
    out[index * 2] = pair[0]!;
    out[index * 2 + 1] = pair[1]!;
  });
  return out;
}

/** Shapely `linearrings`: closes the ring when it has 3 points or differing ends. */
function closedRing(xy: Float64Array): Float64Array {
  const n = xy.length / 2;
  if (n === 0) return EMPTY_XY;
  let ring = xy;
  if (n === 3 || xy[0] !== xy[2 * n - 2] || xy[1] !== xy[2 * n - 1]) {
    ring = new Float64Array(2 * n + 2);
    ring.set(xy);
    ring[2 * n] = xy[0]!;
    ring[2 * n + 1] = xy[1]!;
  }
  if (ring.length < 8) throw new ValueError("A linearring requires at least 4 coordinates.");
  if (ring[0] !== ring[ring.length - 2] || ring[1] !== ring[ring.length - 1]) {
    throw new GEOSException("IllegalArgumentException: Points of LinearRing do not form a closed linestring");
  }
  return ring;
}

/** GEOS polygon rules: an empty shell makes the polygon empty and cannot have holes. */
function checkedRings(rings: readonly Float64Array[]): readonly Float64Array[] {
  if (rings.length === 0 || rings[0]!.length > 0) return rings;
  if (rings.slice(1).some((ring) => ring.length > 0)) {
    throw new GEOSException("IllegalArgumentException: shell is empty but holes are not");
  }
  return [];
}

// geos::algorithm::Area::ofRingSigned
function signedRingArea(xy: Float64Array): number {
  const n = xy.length / 2;
  if (n < 3) return 0;
  const x0 = xy[0]!;
  let p1y = xy[1]!;
  let p2x = xy[2]! - x0;
  let p2y = xy[3]!;
  let sum = 0;
  for (let i = 1; i < n - 1; i += 1) {
    const p0y = p1y;
    const p1x = p2x;
    p1y = p2y;
    p2x = xy[2 * i + 2]! - x0;
    p2y = xy[2 * i + 3]!;
    sum += p1x * (p0y - p2y);
  }
  return sum / 2;
}

// geos::algorithm::Length::ofLine
function lineLength(xy: Float64Array): number {
  let total = 0;
  for (let i = 2; i < xy.length; i += 2) {
    const dx = xy[i]! - xy[i - 2]!;
    const dy = xy[i + 1]! - xy[i - 1]!;
    total += Math.sqrt(dx * dx + dy * dy);
  }
  return total;
}

function xyBounds(lines: readonly Float64Array[]): Bounds {
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  let empty = true;
  for (const xy of lines) {
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i]!;
      const y = xy[i + 1]!;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
      empty = false;
    }
  }
  return empty ? [NaN, NaN, NaN, NaN] : [minx, miny, maxx, maxy];
}

// ---------------------------------------------------------------- flat batches

/**
 * Geometries in the flat native layout (see `native/wasm/geos/binding.cpp`).
 * The arrays own their buffers, so a batch can be transferred to a Worker.
 * Precision models and SRIDs are kept, unlike with WKB.
 */
export interface GeometryBatch {
  count: number;
  ints: Int32Array;
  scales: Float64Array;
  coords: Float64Array;
}

interface Cursor {
  ints: number;
  scales: number;
  coords: number;
}

function measure(geometry: MaybeGeometry, size: Cursor): void {
  if (geometry === null || geometry === undefined) {
    size.ints += 1;
    return;
  }
  size.ints += 3;
  size.scales += 1;
  if (geometry instanceof Polygon) {
    size.ints += geometry.rings.length;
    for (const ring of geometry.rings) size.coords += ring.length;
  } else if (geometry instanceof BaseMultipartGeometry) {
    for (const part of geometry.geoms) measure(part, size);
  } else if (geometry instanceof CoordinateGeometry) {
    size.coords += geometry.xy.length;
  } else {
    throw new PyTypeError("One of the arguments is of incorrect type. Please provide only Geometry objects.");
  }
}

function write(geometry: MaybeGeometry, batch: Omit<GeometryBatch, "count">, at: Cursor): void {
  const { ints, scales, coords } = batch;
  if (geometry === null || geometry === undefined) {
    ints[at.ints++] = -1;
    return;
  }
  ints[at.ints++] = geometry.typeId;
  ints[at.ints++] = geometry.srid;
  scales[at.scales++] = geometry.scale;
  if (geometry instanceof Polygon) {
    ints[at.ints++] = geometry.rings.length;
    for (const ring of geometry.rings) {
      ints[at.ints++] = ring.length / 2;
      coords.set(ring, at.coords);
      at.coords += ring.length;
    }
  } else if (geometry instanceof BaseMultipartGeometry) {
    ints[at.ints++] = geometry.geoms.length;
    for (const part of geometry.geoms) write(part, batch, at);
  } else {
    ints[at.ints++] = geometry.xy.length / 2;
    coords.set(geometry.xy, at.coords);
    at.coords += geometry.xy.length;
  }
}

function read(batch: Omit<GeometryBatch, "count">, at: Cursor): MaybeGeometry {
  const { ints, scales, coords } = batch;
  const typeId = ints[at.ints++]!;
  if (typeId < 0) return null;
  const srid = ints[at.ints++]!;
  const n = ints[at.ints++]!;
  const scale = scales[at.scales++]!;
  const take = (count: number): Float64Array => {
    const xy = coords.slice(at.coords, at.coords + 2 * count);
    at.coords += 2 * count;
    return xy;
  };
  if (typeId <= GeometryType.LINEARRING) return makeCoordinates(typeId, take(n), scale, srid);
  if (typeId === GeometryType.POLYGON) {
    const rings: Float64Array[] = [];
    for (let i = 0; i < n; i += 1) rings.push(take(ints[at.ints++]!));
    return makePolygon(rings, scale, srid);
  }
  const parts: Geometry[] = [];
  for (let i = 0; i < n; i += 1) parts.push(read(batch, at)!);
  return makeCollection(typeId, parts, scale, srid);
}

export function encodeGeometries(geometries: readonly MaybeGeometry[]): GeometryBatch {
  const size: Cursor = { ints: 0, scales: 0, coords: 0 };
  for (const geometry of geometries) measure(geometry, size);
  const batch: GeometryBatch = {
    count: geometries.length,
    ints: new Int32Array(size.ints),
    scales: new Float64Array(size.scales),
    coords: new Float64Array(size.coords),
  };
  const at: Cursor = { ints: 0, scales: 0, coords: 0 };
  for (const geometry of geometries) write(geometry, batch, at);
  return batch;
}

export function decodeGeometries(batch: GeometryBatch): MaybeGeometry[] {
  const at: Cursor = { ints: 0, scales: 0, coords: 0 };
  const out: MaybeGeometry[] = [];
  for (let i = 0; i < batch.count; i += 1) out.push(read(batch, at));
  return out;
}

/** Copies geometries into a native list. The caller owns the returned pointer. */
function nativeList(m: GeosModule, geometries: readonly MaybeGeometry[]): number {
  const size: Cursor = { ints: 0, scales: 0, coords: 0 };
  for (const geometry of geometries) measure(geometry, size);
  const doubles = size.scales + size.coords;
  const block = malloc(m, doubles * 8 + size.ints * 4);
  try {
    const batch = {
      scales: m.HEAPF64.subarray(block / 8, block / 8 + size.scales),
      coords: m.HEAPF64.subarray(block / 8 + size.scales, block / 8 + doubles),
      ints: m.HEAP32.subarray(block / 4 + doubles * 2, block / 4 + doubles * 2 + size.ints),
    };
    const at: Cursor = { ints: 0, scales: 0, coords: 0 };
    for (const geometry of geometries) write(geometry, batch, at);
    return checked(
      m,
      m._lg_decode!(geometries.length, block + doubles * 8, block, block + size.scales * 8),
    );
  } finally {
    m._free(block);
  }
}

/** Reads and frees a native list. */
function takeList(m: GeosModule, list: number): MaybeGeometry[] {
  let encoded = 0;
  let count: number;
  try {
    count = m._lg_list_size!(list);
    encoded = checked(m, m._lg_encode!(list));
  } finally {
    m._lg_list_free!(list);
  }
  try {
    const ints = (m._lg_encoded_ints!(encoded) >>> 0) / 4;
    const scales = (m._lg_encoded_scales!(encoded) >>> 0) / 8;
    const coords = (m._lg_encoded_coords!(encoded) >>> 0) / 8;
    return decodeGeometries({
      count,
      ints: m.HEAP32.subarray(ints, ints + m._lg_encoded_ints_size!(encoded)),
      scales: m.HEAPF64.subarray(scales, scales + m._lg_encoded_scales_size!(encoded)),
      coords: m.HEAPF64.subarray(coords, coords + m._lg_encoded_coords_size!(encoded)),
    });
  } finally {
    m._lg_encoded_free!(encoded);
  }
}

function withList<T>(geometries: readonly MaybeGeometry[], use: (m: GeosModule, list: number) => T): T {
  const m = geos();
  const list = nativeList(m, geometries);
  try {
    return use(m, list);
  } finally {
    m._lg_list_free!(list);
  }
}

function withDoubles<T>(m: GeosModule, values: ArrayLike<number>, use: (pointer: number) => T): T {
  const pointer = malloc(m, values.length * 8);
  try {
    m.HEAPF64.set(values, pointer / 8);
    return use(pointer);
  } finally {
    m._free(pointer);
  }
}

// ------------------------------------------------------------ array functions

/** A scalar input gives a scalar result; an array input gives an array. */
export type GeometryArray = readonly MaybeGeometry[];
export type GeometryInput = MaybeGeometry | GeometryArray;

function isArray(input: unknown): input is readonly unknown[] {
  return Array.isArray(input);
}

const UnaryOp = {
  BOUNDARY: 0,
  ENVELOPE: 1,
  CONVEX_HULL: 2,
  CENTROID: 3,
  POINT_ON_SURFACE: 4,
  NORMALIZE: 5,
  ORIENT_POLYGONS: 6,
  BUFFER: 7,
  SIMPLIFY: 8,
  SIMPLIFY_PRESERVE: 9,
  MAKE_VALID: 10,
  SET_PRECISION: 11,
  CONSTRAINED_DELAUNAY: 12,
  MINIMUM_ROTATED_RECTANGLE: 13,
  LINE_MERGE: 15,
  NODE: 16,
  CLIP_BY_RECT: 17,
  MAXIMUM_INSCRIBED_CIRCLE: 18,
  LINE_INTERPOLATE: 19,
} as const;

function unaryArray(
  op: number, input: GeometryArray, parameters: readonly number[] = [], values: ArrayLike<number> = [],
): MaybeGeometry[] {
  return withList(input, (m, list) =>
    withDoubles(m, [...parameters, 0], (parameterPointer) =>
      withDoubles(m, values, (valuePointer) =>
        takeList(m, checked(m, m._lg_unary!(op, list, parameterPointer, valuePointer, values.length))))));
}

function unary(
  op: number, input: MaybeGeometry, parameters: readonly number[] = [], value?: number,
): MaybeGeometry {
  return unaryArray(op, [input], parameters, value === undefined ? [] : [value])[0]!;
}

function mapUnary(
  op: number, input: GeometryInput, parameters: readonly number[] = [], value?: number | ArrayLike<number>,
): MaybeGeometry | MaybeGeometry[] {
  const values = value === undefined ? [] : typeof value === "number" ? [value] : value;
  if (isArray(input) || (value !== undefined && typeof value !== "number")) {
    const geometries = (isArray(input) ? input : [input]) as GeometryArray;
    if (values.length !== 1 && values.length !== 0 && geometries.length !== 1 && values.length !== geometries.length) {
      throw new ValueError("operands could not be broadcast together");
    }
    if (value !== undefined && values.length === 0) return [];
    return unaryArray(op, geometries, parameters, values);
  }
  return unaryArray(op, [input as MaybeGeometry], parameters, values)[0]!;
}

function unaryBool(op: number, geometry: BaseGeometry): boolean {
  return unaryBools(op, [self(geometry)])[0]!;
}

function unaryBools(op: number, geometries: GeometryArray): boolean[] {
  return withList(geometries, (m, list) => {
    const out = malloc(m, geometries.length);
    try {
      checked(m, m._lg_unary_bool!(op, list, out));
      return Array.from(m.HEAPU8.subarray(out, out + geometries.length), (value) => value === 1);
    } finally {
      m._free(out);
    }
  });
}

type Unary = {
  <T extends Geometry>(geometry: T): Geometry;
  (geometry: MaybeGeometry): MaybeGeometry;
  (geometry: GeometryArray): MaybeGeometry[];
};

/** Null for geometry collections, as in Shapely. */
export const boundary = ((geometry: GeometryInput) => mapUnary(UnaryOp.BOUNDARY, geometry)) as {
  (geometry: MaybeGeometry): MaybeGeometry;
  (geometry: GeometryArray): MaybeGeometry[];
};
export const convexHull = ((geometry: GeometryInput) => mapUnary(UnaryOp.CONVEX_HULL, geometry)) as Unary;
export const pointOnSurface = ((geometry: GeometryInput) => mapUnary(UnaryOp.POINT_ON_SURFACE, geometry)) as Unary;
export const normalize = ((geometry: GeometryInput) => mapUnary(UnaryOp.NORMALIZE, geometry)) as Unary;
export const constrainedDelaunayTriangles = ((geometry: GeometryInput) =>
  mapUnary(UnaryOp.CONSTRAINED_DELAUNAY, geometry)) as Unary;

/** `shapely.line_merge`, with directed=False. */
export const lineMerge = ((geometry: GeometryInput) => mapUnary(UnaryOp.LINE_MERGE, geometry)) as Unary;
export const node = ((geometry: GeometryInput) => mapUnary(UnaryOp.NODE, geometry)) as Unary;

export function clipByRect(geometry: Geometry, xmin: number, ymin: number, xmax: number, ymax: number): Geometry {
  return unary(UnaryOp.CLIP_BY_RECT, geometry, [xmin, ymin, xmax, ymax])!;
}

/**
 * The radius line: the first point is the center, the length is the radius. The tolerance must be
 * positive; Shapely's automatic one (None or 0) is not here, because upstream always passes a value.
 */
export function maximumInscribedCircle(geometry: Geometry, tolerance: number): LineString {
  return unary(UnaryOp.MAXIMUM_INSCRIBED_CIRCLE, geometry, [], tolerance) as LineString;
}

/** `shapely.line_interpolate_point(line, distances)`: negative distances count from the end. */
export function lineInterpolatePoint(line: LineString, distances: ArrayLike<number>, normalized = false): Point[] {
  return mapUnary(UnaryOp.LINE_INTERPOLATE, line, [normalized ? 1 : 0], distances) as Point[];
}

export function orientPolygons<T extends Geometry>(geometry: T, options?: { exteriorCw?: boolean }): T;
export function orientPolygons(geometry: GeometryArray, options?: { exteriorCw?: boolean }): MaybeGeometry[];
export function orientPolygons(
  geometry: GeometryInput, options: { exteriorCw?: boolean } = {},
): MaybeGeometry | MaybeGeometry[] {
  return mapUnary(UnaryOp.ORIENT_POLYGONS, geometry, [options.exteriorCw ? 1 : 0]);
}

/** `shapely.geometry.polygon.orient`. */
export function orient(polygon: Polygon, sign = 1): Polygon {
  return orientPolygons(polygon, { exteriorCw: sign < 0 });
}

export function buffer(geometry: Geometry, distance: number, options?: BufferOptions): Geometry;
export function buffer(geometry: MaybeGeometry, distance: number, options?: BufferOptions): MaybeGeometry;
export function buffer(
  geometry: GeometryInput, distance: number | ArrayLike<number>, options?: BufferOptions,
): MaybeGeometry[];
export function buffer(
  geometry: GeometryInput, distance: number | ArrayLike<number>, options: BufferOptions = {},
): MaybeGeometry | MaybeGeometry[] {
  return mapUnary(
    UnaryOp.BUFFER,
    geometry,
    [
      options.quadSegs ?? 8,
      enumValue(CAP_STYLES, options.capStyle ?? "round"),
      enumValue(JOIN_STYLES, options.joinStyle ?? "round"),
      options.mitreLimit ?? 5,
      options.singleSided ? 1 : 0,
    ],
    distance,
  );
}

export function simplify(geometry: MaybeGeometry, tolerance: number, preserveTopology?: boolean): MaybeGeometry;
export function simplify(
  geometry: GeometryInput, tolerance: number | ArrayLike<number>, preserveTopology?: boolean,
): MaybeGeometry[];
export function simplify(
  geometry: GeometryInput, tolerance: number | ArrayLike<number>, preserveTopology = true,
): MaybeGeometry | MaybeGeometry[] {
  return mapUnary(preserveTopology ? UnaryOp.SIMPLIFY_PRESERVE : UnaryOp.SIMPLIFY, geometry, [], tolerance);
}

export interface MakeValidOptions {
  method?: keyof typeof MAKE_VALID_METHODS;
  keepCollapsed?: boolean;
}

/**
 * `shapely.make_valid`. `shapely.validation.make_valid` returns valid inputs
 * unchanged: use {@link makeValidIfNeeded} for that one.
 */
export function makeValid(geometry: Geometry, options?: MakeValidOptions): Geometry;
export function makeValid(geometry: GeometryArray, options?: MakeValidOptions): MaybeGeometry[];
export function makeValid(geometry: GeometryInput, options: MakeValidOptions = {}): MaybeGeometry | MaybeGeometry[] {
  const method = options.method ?? "linework";
  if (!Object.hasOwn(MAKE_VALID_METHODS, method)) throw new ValueError(`Unknown method: ${method}`);
  if (method === "linework" && options.keepCollapsed === false) {
    throw new ValueError("The 'linework' method does not support 'keep_collapsed=False'");
  }
  return mapUnary(UnaryOp.MAKE_VALID, geometry, [MAKE_VALID_METHODS[method], options.keepCollapsed === false ? 0 : 1]);
}

/** `shapely.validation.make_valid`. */
export function makeValidIfNeeded(geometry: Geometry): Geometry {
  return geometry.isValid ? geometry : makeValid(geometry);
}

export function explainValidity(geometry: Geometry): string {
  return withList([geometry], (m, list) => {
    const pointer = checked(m, m._lg_valid_reason!(list));
    try {
      return readString(m, pointer);
    } finally {
      m._free(pointer);
    }
  });
}

export type SetPrecisionMode = keyof typeof PRECISION_MODES;

export function setPrecision<T extends MaybeGeometry>(
  geometry: T, gridSize: number, mode?: SetPrecisionMode,
): T extends null ? null : Geometry;
export function setPrecision(geometry: GeometryArray, gridSize: number, mode?: SetPrecisionMode): MaybeGeometry[];
export function setPrecision(
  geometry: GeometryInput, gridSize: number, mode: SetPrecisionMode = "valid_output",
): MaybeGeometry | MaybeGeometry[] {
  return mapUnary(UnaryOp.SET_PRECISION, geometry, [enumValue(PRECISION_MODES, mode)], gridSize);
}

/** 0 is floating precision; NaN for null. */
export function getPrecision(geometry: MaybeGeometry): number {
  if (geometry === null) return NaN;
  return geometry.scale === 0 ? 0 : 1 / geometry.scale;
}

export function getSrid(geometry: MaybeGeometry): number {
  return geometry === null ? -1 : geometry.srid;
}

const BinaryOp = { INTERSECTION: 0, DIFFERENCE: 1, UNION: 2, SYMMETRIC_DIFFERENCE: 3, SHORTEST_LINE: 4 } as const;

function broadcastLength(a: GeometryArray, b: GeometryArray): number {
  if (a.length === b.length || b.length === 1) return a.length;
  if (a.length === 1) return b.length;
  throw new ValueError(`operands could not be broadcast together with shapes (${a.length},) (${b.length},)`);
}

function mapBinary(
  op: number, a: GeometryInput, b: GeometryInput, gridSize: number | undefined,
): MaybeGeometry | MaybeGeometry[] {
  // NumPy ufuncs return None for every pair when the grid size is NaN.
  const left = (isArray(a) ? a : [a]) as GeometryArray;
  const right = (isArray(b) ? b : [b]) as GeometryArray;
  const n = broadcastLength(left, right);
  let result: MaybeGeometry[];
  if (gridSize !== undefined && Number.isNaN(gridSize)) result = new Array<null>(n).fill(null);
  else {
    result = withList(left, (m, leftList) =>
      withList(right, (_m, rightList) =>
        takeList(m, checked(m, m._lg_binary!(op, leftList, rightList, gridSize ?? NaN)))));
  }
  return isArray(a) || isArray(b) ? result : result[0]!;
}

type Binary = {
  (a: Geometry, b: Geometry, gridSize?: number): Geometry;
  (a: MaybeGeometry, b: MaybeGeometry, gridSize?: number): MaybeGeometry;
  (a: GeometryInput, b: GeometryInput, gridSize?: number): MaybeGeometry[];
};

/** Leave `gridSize` undefined for Shapely's default; 0 selects the prec variant. */
export const intersection = ((a: GeometryInput, b: GeometryInput, gridSize?: number) =>
  mapBinary(BinaryOp.INTERSECTION, a, b, gridSize)) as Binary;
export const difference = ((a: GeometryInput, b: GeometryInput, gridSize?: number) =>
  mapBinary(BinaryOp.DIFFERENCE, a, b, gridSize)) as Binary;
export const union = ((a: GeometryInput, b: GeometryInput, gridSize?: number) =>
  mapBinary(BinaryOp.UNION, a, b, gridSize)) as Binary;
export const symmetricDifference = ((a: GeometryInput, b: GeometryInput, gridSize?: number) =>
  mapBinary(BinaryOp.SYMMETRIC_DIFFERENCE, a, b, gridSize)) as Binary;

/** `shapely.ops.nearest_points`. */
export function nearestPoints(a: Geometry, b: Geometry): [Point, Point] {
  const line = mapBinary(BinaryOp.SHORTEST_LINE, a, b, undefined) as LineString | null;
  if (line === null) {
    throw new ValueError(a.isEmpty ? "The first input geometry is empty" : "The second input geometry is empty");
  }
  const { xy } = line;
  return [new Point(xy[0]!, xy[1]!), new Point(xy[2]!, xy[3]!)];
}

const ReduceOp = {
  UNION_ALL: 0,
  DISJOINT_SUBSET_UNION_ALL: 1,
  INTERSECTION_ALL: 2,
  SYMMETRIC_DIFFERENCE_ALL: 3,
  POLYGONIZE: 4,
} as const;

function reduce(op: number, geometries: GeometryInput, gridSize?: number): Geometry {
  const input = (isArray(geometries) ? geometries : [geometries]) as GeometryArray;
  return withList(input, (m, list) =>
    takeList(m, checked(m, m._lg_reduce!(op, list, gridSize ?? NaN))))[0]!;
}

/** Also `shapely.ops.unary_union`, which never passes a grid size. */
export function unionAll(geometries: GeometryInput, gridSize?: number): Geometry {
  return reduce(ReduceOp.UNION_ALL, geometries, gridSize);
}

export function disjointSubsetUnionAll(geometries: GeometryInput): Geometry {
  return reduce(ReduceOp.DISJOINT_SUBSET_UNION_ALL, geometries);
}

export function intersectionAll(geometries: GeometryInput): Geometry {
  return reduce(ReduceOp.INTERSECTION_ALL, geometries);
}

export function symmetricDifferenceAll(geometries: GeometryInput): Geometry {
  return reduce(ReduceOp.SYMMETRIC_DIFFERENCE_ALL, geometries);
}

/** `shapely.polygonize`. `shapely.ops.polygonize(x)` is `polygonize(x).geoms`. */
export function polygonize(lines: GeometryArray): GeometryCollection {
  return reduce(ReduceOp.POLYGONIZE, lines) as GeometryCollection;
}

// 1-9 match shapely.strtree.BinaryPredicate.
const PREDICATES = {
  intersects: 1,
  within: 2,
  contains: 3,
  overlaps: 4,
  crosses: 5,
  touches: 6,
  covers: 7,
  covered_by: 8,
  contains_properly: 9,
  disjoint: 10,
  equals: 11,
  equals_exact: 12,
  equals_identical: 13,
  dwithin: 14,
} as const;

export type PredicateName = keyof typeof PREDICATES;

/** Any binary predicate. Null inputs give false. The parameter is the tolerance or distance. */
export function predicate(
  name: PredicateName, a: MaybeGeometry, b: MaybeGeometry, parameter?: number,
): boolean;
export function predicate(
  name: PredicateName, a: GeometryInput, b: GeometryInput, parameter?: number,
): boolean[];
export function predicate(
  name: PredicateName, a: GeometryInput, b: GeometryInput, parameter = 0,
): boolean | boolean[] {
  const left = (isArray(a) ? a : [a]) as GeometryArray;
  const right = (isArray(b) ? b : [b]) as GeometryArray;
  const n = broadcastLength(left, right);
  const result = withList(left, (m, leftList) =>
    withList(right, (_m, rightList) => {
      const out = malloc(m, n);
      try {
        checked(m, m._lg_predicate!(PREDICATES[name], leftList, rightList, parameter, out));
        return Array.from(m.HEAPU8.subarray(out, out + n), (value) => value === 1);
      } finally {
        m._free(out);
      }
    }));
  return isArray(a) || isArray(b) ? result : result[0]!;
}

/** `a.relate_pattern(b, pattern)`, a DE-9IM pattern such as `"**F******"`. */
export function relatePattern(a: Geometry, b: Geometry, pattern: string): boolean;
export function relatePattern(a: GeometryArray, b: Geometry, pattern: string): boolean[];
export function relatePattern(a: Geometry | GeometryArray, b: Geometry, pattern: string): boolean | boolean[] {
  const sources = (isArray(a) ? a : [a]) as GeometryArray;
  const result = withList(sources, (m, left) =>
    withList([b], (_m, right) => {
      const bytes = new TextEncoder().encode(pattern);
      const n = sources.length; // the results come first, then the pattern
      const text = malloc(m, n + bytes.length + 1);
      try {
        m.HEAPU8.set(bytes, text + n);
        m.HEAPU8[text + n + bytes.length] = 0;
        if (m._lg_relate_pattern!(left, right, text + n, text) === 0) {
          // GEOS puts one byte of the pattern in its message. Python cannot decode it if it is the first
          // byte of a longer character.
          const start = m._lg_error() >>> 0;
          const message = m.HEAPU8.slice(start, m.HEAPU8.indexOf(0, start));
          const bad = message.findIndex((byte, i) => byte >= 0xc2 && message[i + 1] === 0x0a);
          if (bad >= 0) throw new UnicodeDecodeError("utf-8", message, bad, bad + 1, "invalid continuation byte");
          raise(m);
        }
        return Array.from(m.HEAPU8.subarray(text, text + n), (value) => value === 1);
      } finally {
        m._free(text);
      }
    }));
  return isArray(a) ? result : result[0]!;
}

/** Python `a == b` for geometries: same type and exactly the same coordinates. */
export function equalsIdentical(a: MaybeGeometry, b: MaybeGeometry): boolean {
  if (a === b) return true;
  return predicate("equals_identical", a, b);
}

export function isValid(geometries: GeometryArray): boolean[] {
  return unaryBools(0, geometries);
}

export function distance(a: MaybeGeometry, b: MaybeGeometry): number;
export function distance(a: GeometryInput, b: GeometryInput): Float64Array;
export function distance(a: GeometryInput, b: GeometryInput): number | Float64Array {
  const left = (isArray(a) ? a : [a]) as GeometryArray;
  const right = (isArray(b) ? b : [b]) as GeometryArray;
  const n = broadcastLength(left, right);
  const result = withList(left, (m, leftList) =>
    withList(right, (_m, rightList) => {
      const out = malloc(m, n * 8);
      try {
        checked(m, m._lg_binary_double!(0, leftList, rightList, out));
        return m.HEAPF64.slice(out / 8, out / 8 + n);
      } finally {
        m._free(out);
      }
    }));
  return isArray(a) || isArray(b) ? result : result[0]!;
}

/** Null gives NaN. */
export function area(geometries: GeometryArray): Float64Array {
  return Float64Array.from(geometries, (geometry) => (geometry === null ? NaN : geometry.area));
}

// ------------------------------------------------------ creation and structure

export interface BoxOptions {
  ccw?: boolean;
}

/** `shapely.box` and `shapely.geometry.box`. Bounds must not be NaN. */
export function box(minx: number, miny: number, maxx: number, maxy: number, options: BoxOptions = {}): Polygon {
  const ring = options.ccw === false
    ? [minx, miny, minx, maxy, maxx, maxy, maxx, miny, minx, miny]
    : [maxx, miny, maxx, maxy, minx, maxy, minx, miny, maxx, miny];
  return makePolygon([Float64Array.from(ring)], 0, 0);
}

/** `shapely.points` from interleaved coordinates. */
export function points(xy: ArrayLike<number>): Point[] {
  const out: Point[] = [];
  for (let i = 0; i < xy.length; i += 2) out.push(new Point(xy[i]!, xy[i + 1]!));
  return out;
}

function collect<T extends Geometry>(typeId: number, partTypes: readonly number[], parts: GeometryArray): T {
  const kept = parts.filter((part) => part !== null) as Geometry[];
  if (kept.some((part) => !partTypes.includes(part.typeId))) throw new PyTypeError(TYPE_ERROR);
  return makeCollection(typeId, kept, 0, 0) as T;
}

/** `shapely.multipoints`. Skips null but, unlike the class, keeps empty parts. */
export function multipoints(parts: GeometryArray): MultiPoint {
  return collect(GeometryType.MULTIPOINT, [GeometryType.POINT], parts);
}

/** `shapely.multipolygons`. Skips null but, unlike the class, keeps empty parts. */
export function multipolygons(parts: GeometryArray): MultiPolygon {
  return collect(GeometryType.MULTIPOLYGON, [GeometryType.POLYGON], parts);
}

/** `shapely.from_ragged_array` for `GeometryType.MULTIPOLYGON`; coords are interleaved. */
export function multipolygonsFromRaggedArray(
  coords: Float64Array,
  offsets: readonly [rings: ArrayLike<number>, parts: ArrayLike<number>, geometries: ArrayLike<number>],
): MultiPolygon[] {
  const [ringOffsets, partOffsets, geometryOffsets] = offsets;
  const ringCount = ringOffsets.length - 1;
  const partCount = partOffsets.length - 1;
  const last = (values: ArrayLike<number>): number => values[values.length - 1]!;
  if (last(geometryOffsets) > partCount) {
    throw new ValueError(
      `Number of geometry parts indicated by the geometry offsets (${last(geometryOffsets)}) ` +
        `larger than indicated by the shape of the part offsets array (${partCount})`,
    );
  }
  if (last(partOffsets) > ringCount) {
    throw new ValueError(
      `Number of rings indicated by the part offsets (${last(partOffsets)}) ` +
        `larger than indicated by the shape of the linear offsets array (${ringCount})`,
    );
  }
  if (last(ringOffsets) > coords.length / 2) {
    throw new ValueError(
      `Number of coordinates indicated by the linear offsets (${last(ringOffsets)}) ` +
        `larger than the shape of the coordinates array (${coords.length / 2})`,
    );
  }
  const out: MultiPolygon[] = [];
  for (let g = 0; g < geometryOffsets.length - 1; g += 1) {
    const polygons: Polygon[] = [];
    for (let p = geometryOffsets[g]!; p < geometryOffsets[g + 1]!; p += 1) {
      const rings: Float64Array[] = [];
      for (let r = partOffsets[p]!; r < partOffsets[p + 1]!; r += 1) {
        rings.push(closedRing(coords.slice(2 * ringOffsets[r]!, 2 * ringOffsets[r + 1]!)));
      }
      polygons.push(makePolygon(checkedRings(rings), 0, 0));
    }
    out.push(makeCollection(GeometryType.MULTIPOLYGON, polygons, 0, 0) as MultiPolygon);
  }
  return out;
}

export interface GeoJson {
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  coordinates?: any;
  geometries?: GeoJson[];
  geometry?: GeoJson;
}

/** `shapely.geometry.shape`. */
export function shape(context: GeoJson): Geometry {
  let source = context;
  if (source.type.toLowerCase() === "feature") source = source.geometry!;
  const type = source.type.toLowerCase();
  const { coordinates } = source;
  const isEmpty = (value: unknown): boolean => !isArray(value) ? false : value.length === 0 || value.every(isEmpty);
  const build: Record<string, () => Geometry> = {
    point: () => new Point(coordinates),
    linestring: () => new LineString(coordinates),
    linearring: () => new LinearRing(coordinates),
    polygon: () => new Polygon(coordinates[0], coordinates.slice(1)),
    multipoint: () => new MultiPoint(coordinates),
    multilinestring: () => new MultiLineString(coordinates),
    multipolygon: () => new MultiPolygon(coordinates.map((part: CoordinatesLike[]) => [part[0]!, part.slice(1)])),
    geometrycollection: () => new GeometryCollection((source.geometries ?? []).map(shape)),
  };
  const empty: Record<string, () => Geometry> = {
    point: () => new Point(),
    linestring: () => new LineString(),
    linearring: () => new LinearRing(),
    polygon: () => new Polygon(),
    multipoint: () => new MultiPoint(),
    multilinestring: () => new MultiLineString(),
    multipolygon: () => new MultiPolygon(),
    geometrycollection: () => new GeometryCollection(),
  };
  const table = coordinates !== undefined && isEmpty(coordinates) ? empty : build;
  if (!Object.hasOwn(table, type)) throw new GeometryTypeError(`Unknown geometry type: '${type}'`);
  return table[type]!();
}

/** `shapely.get_parts`: null gives no parts, a single geometry (also an empty one) gives itself. */
export function getParts(input: GeometryInput): Geometry[] {
  const geometries = (isArray(input) ? input : [input]) as GeometryArray;
  const out: Geometry[] = [];
  for (const geometry of geometries) {
    if (geometry === null) continue;
    if (geometry instanceof BaseMultipartGeometry) {
      for (const part of geometry.geoms) out.push(part);
    } else out.push(geometry);
  }
  return out;
}

function forEachLine(geometry: MaybeGeometry, visit: (xy: Float64Array) => void): void {
  if (geometry === null) return;
  if (geometry instanceof Polygon) geometry.rings.forEach(visit);
  else if (geometry instanceof BaseMultipartGeometry) {
    for (const part of geometry.geoms) forEachLine(part, visit);
  } else visit(geometry.xy);
}

/** All coordinates, interleaved. */
export function getCoordinates(input: GeometryInput): Float64Array {
  const geometries = (isArray(input) ? input : [input]) as GeometryArray;
  let size = 0;
  for (const geometry of geometries) forEachLine(geometry, (xy) => (size += xy.length));
  const out = new Float64Array(size);
  let cursor = 0;
  for (const geometry of geometries) {
    forEachLine(geometry, (xy) => {
      out.set(xy, cursor);
      cursor += xy.length;
    });
  }
  return out;
}

export function getNumCoordinates(geometry: MaybeGeometry): number {
  let size = 0;
  forEachLine(geometry, (xy) => (size += xy.length));
  return size / 2;
}

// --------------------------------------------------------------------- affinity

function mapLines(geometry: Geometry, map: (xy: Float64Array) => Float64Array): Geometry {
  // Like shapely.set_coordinates, results have floating precision and SRID 0,
  // except that coordinate sequences without points are cloned.
  if (geometry instanceof Polygon) return makePolygon(geometry.rings.map(map), 0, 0);
  if (geometry instanceof BaseMultipartGeometry) {
    return makeCollection(geometry.typeId, geometry.geoms.map((part) => mapLines(part, map)), 0, 0);
  }
  return geometry.isEmpty ? geometry : makeCoordinates(geometry.typeId, map(geometry.xy), 0, 0);
}

export type AffineMatrix = readonly [a: number, b: number, d: number, e: number, xoff: number, yoff: number];
export type AffineOrigin = "center" | "centroid" | Coordinate | Point;

/** `shapely.affinity.affine_transform` with a 6-element matrix. */
export function affineTransform<T extends Geometry>(geometry: T, matrix: AffineMatrix): T {
  if (matrix.length !== 6) throw new ValueError("'matrix' expects either 6 or 12 coefficients");
  const [a, b, d, e, xoff, yoff] = matrix;
  return mapLines(geometry, (xy) => {
    const out = new Float64Array(xy.length);
    for (let i = 0; i < xy.length; i += 2) {
      const x = xy[i]!;
      const y = xy[i + 1]!;
      out[i] = a * x + b * y + xoff;
      out[i + 1] = d * x + e * y + yoff;
    }
    return out;
  }) as T;
}

function originOf(geometry: Geometry, origin: AffineOrigin): Coordinate {
  if (origin === "center") {
    const [minx, miny, maxx, maxy] = geometry.bounds;
    return [(maxx + minx) / 2, (maxy + miny) / 2];
  }
  if (origin === "centroid") return [geometry.centroid.x, geometry.centroid.y];
  return origin instanceof Point ? [origin.x, origin.y] : origin;
}

export function translate<T extends Geometry>(geometry: T, xoff = 0, yoff = 0): T {
  return geometry.isEmpty ? geometry : affineTransform(geometry, [1, 0, 0, 1, xoff, yoff]);
}

export function scale<T extends Geometry>(geometry: T, xfact = 1, yfact = 1, origin: AffineOrigin = "center"): T {
  if (geometry.isEmpty) return geometry;
  const [x0, y0] = originOf(geometry, origin);
  return affineTransform(geometry, [xfact, 0, 0, yfact, x0 - x0 * xfact, y0 - y0 * yfact]);
}

export function rotate<T extends Geometry>(
  geometry: T, angle: number, origin: AffineOrigin = "center", useRadians = false,
): T {
  if (geometry.isEmpty) return geometry;
  const radians = useRadians ? angle : (angle * Math.PI) / 180;
  let cosp = Math.cos(radians);
  let sinp = Math.sin(radians);
  if (Math.abs(cosp) < 2.5e-16) cosp = 0;
  if (Math.abs(sinp) < 2.5e-16) sinp = 0;
  const [x0, y0] = originOf(geometry, origin);
  return affineTransform(geometry, [
    cosp, -sinp, sinp, cosp, x0 - x0 * cosp + y0 * sinp, y0 - x0 * sinp - y0 * cosp,
  ]);
}

// -------------------------------------------------------------------- WKB, WKT

export interface WkbOptions {
  outputDimension?: 2 | 3 | 4;
  /** 0 big endian, 1 little endian, -1 machine order (always little endian here). */
  byteOrder?: -1 | 0 | 1;
  includeSrid?: boolean;
}

export function toWkb(geometry: Geometry, options: WkbOptions = {}): Uint8Array {
  return withList([geometry], (m, list) => {
    const sizePointer = malloc(m, 4);
    try {
      const pointer = checked(
        m,
        m._lg_to_wkb!(list, options.outputDimension ?? 4, options.byteOrder ?? -1, options.includeSrid ? 1 : 0, 1, sizePointer),
      ) >>> 0;
      try {
        return m.HEAPU8.slice(pointer, pointer + (m.HEAP32[sizePointer / 4]! >>> 0));
      } finally {
        m._free(pointer);
      }
    } finally {
      m._free(sizePointer);
    }
  });
}

/** `shapely.to_wkb(hex=True)`. */
export function toWkbHex(geometry: Geometry, options: WkbOptions = {}): string {
  let out = "";
  for (const byte of toWkb(geometry, options)) out += byte.toString(16).padStart(2, "0");
  return out.toUpperCase();
}

function withBytes(bytes: Uint8Array, use: (m: GeosModule, pointer: number) => number): Geometry {
  const m = geos();
  const pointer = malloc(m, bytes.length);
  try {
    m.HEAPU8.set(bytes, pointer);
    return takeList(m, checked(m, use(m, pointer)))[0]!;
  } finally {
    m._free(pointer);
  }
}

/** `shapely.from_wkb` for bytes or a hex string. WKB does not store precision models. */
export function fromWkb(input: Uint8Array | string): Geometry {
  let bytes: Uint8Array;
  if (typeof input === "string") {
    if (input.length % 2 !== 0 || /[^0-9a-f]/i.test(input)) {
      throw new GEOSException("ParseException: Invalid HEX char");
    }
    bytes = new Uint8Array(input.length / 2);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(input.slice(2 * i, 2 * i + 2), 16);
  } else bytes = input;
  return withBytes(bytes, (m, pointer) => m._lg_from_wkb!(pointer, bytes.length));
}

export function fromWkt(text: string): Geometry {
  return withBytes(new TextEncoder().encode(`${text}\0`), (m, pointer) => m._lg_from_wkt!(pointer));
}

// ------------------------------------------------------- prepared geometry, tree

/** `shapely.prepared.prep`. Holds native memory: call `free()`. */
export class PreparedGeometry {
  readonly context: Geometry;
  #pointer: number;

  constructor(geometry: Geometry) {
    this.context = geometry;
    const m = geos();
    this.#pointer = checked(m, m._lg_prepare!(nativeList(m, [geometry])));
  }

  #use(): number {
    if (this.#pointer === 0) throw new Error("PreparedGeometry was already freed");
    return this.#pointer;
  }

  /** Tests one geometry or an array. Null gives false. */
  test(name: PredicateName, other: MaybeGeometry): boolean;
  test(name: PredicateName, other: GeometryArray): boolean[];
  test(name: PredicateName, other: GeometryInput): boolean | boolean[] {
    const pointer = this.#use();
    const others = (isArray(other) ? other : [other]) as GeometryArray;
    const result = withList(others, (m, list) => {
      const out = malloc(m, others.length);
      try {
        checked(m, m._lg_prepared_predicate!(PREDICATES[name], pointer, list, out));
        return Array.from(m.HEAPU8.subarray(out, out + others.length), (value) => value === 1);
      } finally {
        m._free(out);
      }
    });
    return isArray(other) ? result : result[0]!;
  }

  contains(other: Geometry): boolean {
    return this.test("contains", other);
  }

  intersects(other: Geometry): boolean {
    return this.test("intersects", other);
  }

  /** One byte (0 or 1) per point; NaN coordinates give 0. */
  containsXY(xs: ArrayLike<number>, ys: ArrayLike<number>): Uint8Array {
    return this.#testXY("_lg_contains_xy", xs, ys);
  }

  /** Like containsXY, but points on the boundary count too. */
  intersectsXY(xs: ArrayLike<number>, ys: ArrayLike<number>): Uint8Array {
    return this.#testXY("_lg_intersects_xy", xs, ys);
  }

  #testXY(name: "_lg_contains_xy" | "_lg_intersects_xy", xs: ArrayLike<number>, ys: ArrayLike<number>): Uint8Array {
    if (xs.length !== ys.length) throw new ValueError("x and y must have the same length");
    const pointer = this.#use();
    const m = geos();
    const n = xs.length;
    const block = malloc(m, n * 17);
    try {
      m.HEAPF64.set(xs, block / 8);
      m.HEAPF64.set(ys, block / 8 + n);
      checked(m, m[name]!(pointer, n, block, block + 8 * n, block + 16 * n));
      return m.HEAPU8.slice(block + 16 * n, block + 17 * n);
    } finally {
      m._free(block);
    }
  }

  free(): void {
    if (this.#pointer !== 0) geos()._lg_prepared_free!(this.#pointer);
    this.#pointer = 0;
  }
}

export function withPrepared<T>(geometry: Geometry, use: (prepared: PreparedGeometry) => T): T {
  const prepared = new PreparedGeometry(geometry);
  try {
    return use(prepared);
  } finally {
    prepared.free();
  }
}

/** `shapely.contains_xy` for one geometry: one byte (0 or 1) per point. */
export function containsXY(geometry: MaybeGeometry, xs: ArrayLike<number>, ys: ArrayLike<number>): Uint8Array {
  if (geometry === null) return new Uint8Array(xs.length);
  return withPrepared(geometry, (prepared) => prepared.containsXY(xs, ys));
}

/** `shapely.intersects_xy` for one geometry: one byte (0 or 1) per point. */
export function intersectsXY(geometry: MaybeGeometry, xs: ArrayLike<number>, ys: ArrayLike<number>): Uint8Array {
  if (geometry === null) return new Uint8Array(xs.length);
  return withPrepared(geometry, (prepared) => prepared.intersectsXY(xs, ys));
}

/** Source and tree indices of each match: the two rows of Shapely's result. */
export type IndexPairs = [source: Int32Array, tree: Int32Array];

export type TreePredicate = Exclude<PredicateName, "disjoint" | "equals" | "equals_exact" | "equals_identical">;

export interface QueryNearestOptions {
  maxDistance?: number;
  exclusive?: boolean;
  allMatches?: boolean;
}

/** `shapely.STRtree`. Holds native memory: call `free()`. */
export class STRtree {
  readonly geometries: GeometryArray;
  /** Number of indexed geometries (not null and not empty). */
  readonly size: number;
  #pointer: number;

  constructor(geometries: GeometryArray, nodeCapacity = 10) {
    this.geometries = geometries.slice();
    const m = geos();
    this.#pointer = checked(m, m._lg_tree_create!(nativeList(m, this.geometries), nodeCapacity));
    this.size = m._lg_tree_count!(this.#pointer);
  }

  #use(): number {
    if (this.#pointer === 0) throw new Error("STRtree was already freed");
    return this.#pointer;
  }

  /** A single geometry gives only the tree indices. The order matches Shapely. `distance` is for "dwithin". */
  query(geometry: MaybeGeometry, predicate?: TreePredicate, distance?: number): Int32Array;
  query(geometry: GeometryArray, predicate?: TreePredicate, distance?: number): IndexPairs;
  query(geometry: GeometryInput, predicate?: TreePredicate, distance?: number): Int32Array | IndexPairs {
    const tree = this.#use();
    const sources = (isArray(geometry) ? geometry : [geometry]) as GeometryArray;
    if (predicate === "dwithin") {
      if (distance === undefined) throw new ValueError("distance parameter must be provided for dwithin predicate");
      const pairs = withList(sources, (m, list) => withDoubles(m, [distance], (at) =>
        takePairs(m, checked(m, m._lg_tree_query!(tree, list, PREDICATES.dwithin, at, 1)))));
      return isArray(geometry) ? [pairs.source, pairs.tree] : pairs.tree;
    }
    const code = predicate === undefined ? 0 : PREDICATES[predicate] ?? 99;
    if (code > PREDICATES.contains_properly) {
      const valid = Object.entries(PREDICATES).filter(([, value]) => value <= PREDICATES.contains_properly);
      enumValue(Object.fromEntries(valid), predicate!);
    }
    const pairs = withList(sources, (m, list) => takePairs(m, checked(m, m._lg_tree_query!(tree, list, code, 0, 0))));
    return isArray(geometry) ? [pairs.source, pairs.tree] : pairs.tree;
  }

  /** `query_nearest(..., return_distance=True)`. */
  queryNearest(
    geometry: GeometryInput, options: QueryNearestOptions = {},
  ): { source: Int32Array; tree: Int32Array; distance: Float64Array } {
    const tree = this.#use();
    const { maxDistance, exclusive = false, allMatches = true } = options;
    if (maxDistance !== undefined && maxDistance <= 0) throw new ValueError("max_distance must be greater than 0");
    const sources = (isArray(geometry) ? geometry : [geometry]) as GeometryArray;
    return withList(sources, (m, list) =>
      takePairs(m, checked(m, m._lg_tree_nearest!(
        tree, list, maxDistance ?? 0, exclusive ? 1 : 0, allMatches ? 1 : 0, 0,
      )), true));
  }

  free(): void {
    if (this.#pointer !== 0) geos()._lg_tree_free!(this.#pointer);
    this.#pointer = 0;
  }
}

export function withSTRtree<T>(geometries: GeometryArray, use: (tree: STRtree) => T): T {
  const tree = new STRtree(geometries);
  try {
    return use(tree);
  } finally {
    tree.free();
  }
}

function takePairs(
  m: GeosModule, pairs: number, withDistance = false,
): { source: Int32Array; tree: Int32Array; distance: Float64Array } {
  try {
    const n = m._lg_pairs_size!(pairs);
    const source = (m._lg_pairs_source!(pairs) >>> 0) / 4;
    const tree = (m._lg_pairs_tree!(pairs) >>> 0) / 4;
    const distances = (m._lg_pairs_distance!(pairs) >>> 0) / 8;
    return {
      source: m.HEAP32.slice(source, source + n),
      tree: m.HEAP32.slice(tree, tree + n),
      distance: withDistance ? m.HEAPF64.slice(distances, distances + n) : new Float64Array(0),
    };
  } finally {
    m._lg_pairs_free!(pairs);
  }
}
