// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// The two functions of rasterio 1.5.2 (BSD-3-Clause, https://github.com/rasterio/rasterio) that the vector GLB path uses,
// ported from GDAL 3.12.2 (MIT, https://github.com/OSGeo/gdal): alg/polygonize.cpp, alg/polygonize_polygonizer.{h,cpp},
// alg/gdalrasterpolygonenumerator.cpp (GDALPolygonize), alg/gdalrasterize.cpp, alg/llrasterize.cpp (GDALRasterizeGeometries),
// alg/gdaltransformer.cpp (the affine transform of GenImgProj), ogr/ogrlinestring.cpp (isClockwise).
//
//   rasterio.features.shapes(source, mask=mask, connectivity=4 | 8, transform=...)       -> shapes()
//   rasterio.features.rasterize([(geometry, 1), ...], out_shape, transform, fill=0,
//                               all_touched=True, dtype=np.uint8)                          -> rasterize()
//
// Only what the product calls is ported. shapes(): the source is a 2-D array of integers (the product's is a 0/1 image
// that is also its mask); a float source (GDALFPolygonize) is not. rasterize(): all_touched=True, burn value 1, fill 0, an
// output of uint8, geometries of polygons; points and lines are not.

import { fma } from "./fma.ts";

/** rasterio's Affine (a, b, c, d, e, f): x = a * column + b * row + c, y = d * column + e * row + f. */
export type Affine = readonly [number, number, number, number, number, number];

export interface Shape {
  /** The pixel value of the polygon, as rasterio returns it. */
  value: number;
  /** The exterior ring first, then the holes; every ring is closed (the first point is repeated). Flat x, y pairs. */
  rings: Float64Array[];
}

// ------------------------------------------------------------------ shapes

const NODATA_MARKER = -51502112; // GP_NODATA_MARKER

/** GDALRasterPolygonEnumeratorT: gives every connected run of pixels of one value an id; ids of touching runs are merged. */
class PolygonEnumerator {
  idMap: number[] = [];
  value: number[] = [];
  next = 0;

  constructor(readonly connectedness: 4 | 8) {}

  private newPolygon(value: number): number {
    const id = this.next++;
    this.idMap[id] = id;
    this.value[id] = value;
    return id;
  }

  private mergePolygon(sourceId: number, destinationInit: number): void {
    const map = this.idMap;
    let destinationFinal = destinationInit;
    while (map[destinationFinal] !== destinationFinal) destinationFinal = map[destinationFinal];
    let current = destinationInit;
    while (map[current] !== current) {
      const following = map[current];
      map[current] = destinationFinal;
      current = following;
    }
    let source = sourceId;
    while (map[source] !== source) {
      const following = map[source];
      map[source] = destinationFinal;
      source = following;
    }
    map[source] = destinationFinal;
  }

  completeMerges(): void {
    const map = this.idMap;
    for (let poly = 0; poly < this.next; poly++) {
      let id = map[poly];
      while (id !== map[id]) id = map[id];
      let current = map[poly];
      map[poly] = id;
      while (current !== map[current]) {
        const following = map[current];
        map[current] = id;
        current = following;
      }
    }
  }

  processLine(lastValues: Float64Array | null, values: Float64Array, lastIds: Int32Array | null, ids: Int32Array, size: number): void {
    const map = this.idMap;
    if (lastValues === null || lastIds === null) {
      for (let i = 0; i < size; i++) {
        if (values[i] === NODATA_MARKER) ids[i] = -1;
        else if (i === 0 || values[i] !== values[i - 1]) ids[i] = this.newPolygon(values[i]);
        else ids[i] = ids[i - 1];
      }
      return;
    }
    const eight = this.connectedness === 8;
    for (let i = 0; i < size; i++) {
      if (values[i] === NODATA_MARKER) {
        ids[i] = -1;
      } else if (i > 0 && values[i] === values[i - 1]) {
        ids[i] = ids[i - 1];
        if (lastValues[i] === values[i] && map[lastIds[i]] !== map[ids[i]]) this.mergePolygon(lastIds[i], ids[i]);
        if (eight && lastValues[i - 1] === values[i] && map[lastIds[i - 1]] !== map[ids[i]]) this.mergePolygon(lastIds[i - 1], ids[i]);
        if (eight && i < size - 1 && lastValues[i + 1] === values[i] && map[lastIds[i + 1]] !== map[ids[i]]) {
          this.mergePolygon(lastIds[i + 1], ids[i]);
        }
      } else if (lastValues[i] === values[i]) {
        ids[i] = lastIds[i];
      } else if (i > 0 && eight && lastValues[i - 1] === values[i]) {
        ids[i] = lastIds[i - 1];
        if (i < size - 1 && lastValues[i + 1] === values[i] && map[lastIds[i + 1]] !== map[ids[i]]) this.mergePolygon(lastIds[i + 1], ids[i]);
      } else if (i < size - 1 && eight && lastValues[i + 1] === values[i]) {
        ids[i] = lastIds[i + 1];
      } else {
        ids[i] = this.newPolygon(values[i]);
      }
    }
  }
}

// The edge tracing of gdal::polygonizer (Teng, Wang and Liu, "An Efficient Algorithm for Raster-to-Vector Data Conversion").

interface Arc {
  /** row, column pairs */
  points: number[];
  followsRightHand: boolean;
  /** the index of the next arc of the ring */
  connection: number;
}

/** An arc and its index in its polygon; copied by value like GDAL's IndexedArc. */
interface IndexedArc {
  arc: Arc;
  index: number;
}

class RasterPolygon {
  bottomRightRow = 0;
  bottomRightCol = 0;
  arcs: Arc[] = [];

  newArc(followsRightHand: boolean): IndexedArc {
    const index = this.arcs.length;
    const arc: Arc = { points: [], followsRightHand, connection: index };
    this.arcs.push(arc);
    return { arc, index };
  }

  setArcConnection(arc: IndexedArc, next: IndexedArc): void {
    this.arcs[arc.index].connection = next.index;
  }
}

interface TwoArm {
  row: number;
  col: number;
  polyInside: RasterPolygon | null;
  polyAbove: RasterPolygon | null;
  polyLeft: RasterPolygon | null;
  horOuter: IndexedArc | null;
  horInner: IndexedArc | null;
  verInner: IndexedArc | null;
  verOuter: IndexedArc | null;
  solidHorizontal: boolean;
  solidVertical: boolean;
}

const newArm = (): TwoArm => ({
  row: 0, col: 0, polyInside: null, polyAbove: null, polyLeft: null, horOuter: null, horInner: null, verInner: null,
  verOuter: null, solidHorizontal: false, solidVertical: false,
});

/** ProcessArmConnections: the 12 kinds of corners of polygon boundaries. */
function processArmConnections(current: TwoArm, above: TwoArm, left: TwoArm): void {
  const inside = current.polyInside!;
  inside.bottomRightRow = current.row;
  inside.bottomRightCol = current.col;
  current.solidVertical = current.polyInside !== left.polyInside;
  current.solidHorizontal = current.polyInside !== above.polyInside;
  current.polyAbove = above.polyInside;
  current.polyLeft = left.polyInside;
  const push = (arc: IndexedArc | null) => arc!.arc.points.push(current.row, current.col);
  const type = (above.solidVertical ? 8 : 0) | (left.solidHorizontal ? 4 : 0) | (current.solidVertical ? 2 : 0) | (current.solidHorizontal ? 1 : 0);
  switch (type) {
    case 0:
      break;
    case 3: {
      current.verInner = inside.newArc(true);
      current.horInner = inside.newArc(false);
      inside.setArcConnection(current.horInner, current.verInner);
      push(current.verInner);
      current.horOuter = above.polyInside!.newArc(true);
      current.verOuter = above.polyInside!.newArc(false);
      above.polyInside!.setArcConnection(current.verOuter, current.horOuter);
      push(current.horOuter);
      break;
    }
    case 5:
      current.horInner = left.horInner;
      current.horOuter = left.horOuter;
      break;
    case 6:
      current.verInner = left.horOuter;
      current.verOuter = left.horInner;
      push(current.verInner);
      push(current.verOuter);
      break;
    case 7:
      current.horOuter = left.horOuter;
      current.verOuter = left.horInner;
      push(left.horInner);
      current.verInner = inside.newArc(true);
      current.horInner = inside.newArc(false);
      inside.setArcConnection(current.horInner, current.verInner);
      push(current.verInner);
      break;
    case 9:
      current.horOuter = above.verInner;
      current.horInner = above.verOuter;
      push(current.horOuter);
      push(current.horInner);
      break;
    case 10:
      current.verInner = above.verInner;
      current.verOuter = above.verOuter;
      break;
    case 11:
      current.horOuter = above.verInner;
      current.verOuter = above.verOuter;
      push(current.horOuter);
      current.verInner = inside.newArc(true);
      current.horInner = inside.newArc(false);
      inside.setArcConnection(current.horInner, current.verInner);
      push(current.verInner);
      break;
    case 12:
      push(left.horOuter);
      left.polyAbove!.setArcConnection(left.horOuter!, above.verOuter!);
      push(above.verInner);
      inside.setArcConnection(above.verInner!, left.horInner!);
      break;
    case 13:
      push(left.horOuter);
      left.polyAbove!.setArcConnection(left.horOuter!, above.verOuter!);
      current.horOuter = above.verInner;
      current.horInner = left.horInner;
      push(current.horOuter);
      break;
    case 14:
      push(left.horOuter);
      left.polyAbove!.setArcConnection(left.horOuter!, above.verOuter!);
      current.verInner = above.verInner;
      current.verOuter = left.horInner;
      push(current.verOuter);
      break;
    case 15:
      // two pixels of the main diagonal belong to the same polygon
      if (above.polyLeft === current.polyInside) {
        current.verInner = left.horOuter;
        current.horInner = above.verOuter;
        push(current.verInner);
        push(current.horInner);
      } else {
        push(left.horOuter);
        left.polyAbove!.setArcConnection(left.horOuter!, above.verOuter!);
        current.verInner = inside.newArc(true);
        current.horInner = inside.newArc(false);
        inside.setArcConnection(current.horInner, current.verInner);
        push(current.verInner);
      }
      // two pixels of the secondary diagonal belong to the same polygon
      if (above.polyInside === left.polyInside) {
        above.polyInside!.setArcConnection(above.verInner!, left.horInner!);
        push(above.verInner);
        current.horOuter = above.polyInside!.newArc(true);
        current.verOuter = above.polyInside!.newArc(false);
        push(current.horOuter);
        above.polyInside!.setArcConnection(current.verOuter, current.horOuter);
      } else {
        current.horOuter = above.verInner;
        current.verOuter = left.horInner;
        push(current.horOuter);
        push(current.verOuter);
      }
      break;
    default:
      throw new Error("polygonize: impossible arm connection " + type);
  }
}

const OUTER_POLYGON_ID = 2147483647; // THE_OUTER_POLYGON_ID, int32 max
const INVALID_POLYGON_ID = -1;

class Polygonizer {
  private readonly polygons = new Map<number, RasterPolygon>();
  readonly outer = new RasterPolygon();

  constructor(private readonly receive: (polygon: RasterPolygon, value: number) => void) {
    this.polygons.set(OUTER_POLYGON_ID, this.outer);
  }

  private getPolygon(id: number): RasterPolygon {
    let polygon = this.polygons.get(id);
    if (!polygon) {
      polygon = new RasterPolygon();
      this.polygons.set(id, polygon);
    }
    return polygon;
  }

  processLine(ids: Int32Array, lastValues: Float64Array, thisArms: TwoArm[], lastArms: TwoArm[], row: number, cols: number): void {
    let current = thisArms[1];
    current.row = row;
    current.col = 0;
    current.polyInside = this.getPolygon(ids[0]);
    let above = lastArms[1];
    let left = thisArms[0];
    left.polyInside = this.outer;
    processArmConnections(current, above, left);
    for (let col = 1; col < cols; col++) {
      const index = col + 1;
      current = thisArms[index];
      current.row = row;
      current.col = col;
      current.polyInside = this.getPolygon(ids[col]);
      above = lastArms[index];
      left = thisArms[index - 1];
      processArmConnections(current, above, left);
    }
    current = thisArms[cols + 1];
    current.row = row;
    current.col = cols;
    current.polyInside = this.outer;
    above = lastArms[cols + 1];
    above.polyInside = this.outer;
    left = thisArms[cols];
    processArmConnections(current, above, left);

    // The polygons that were not touched on this line are complete, in the order of their ids (a std::map).
    const completed: number[] = [];
    for (const [id, polygon] of this.polygons) if (polygon.bottomRightRow + 1 === row) completed.push(id);
    completed.sort((a, b) => a - b);
    for (const id of completed) {
      const polygon = this.polygons.get(id)!;
      if (id !== INVALID_POLYGON_ID) this.receive(polygon, lastValues[polygon.bottomRightCol]);
      this.polygons.delete(id);
    }
  }
}

/** OGRPolygonWriter::receive: the arcs of a polygon become its rings, the one that holds arc 0 first. */
function polygonRings(polygon: RasterPolygon, transform: Affine | undefined): Float64Array[] {
  const rings: Float64Array[] = [];
  const accessed = new Array<boolean>(polygon.arcs.length).fill(false);
  // GDAL's geotransform: x = gt0 + column * gt1 + row * gt2, y = gt3 + column * gt4 + row * gt5, with gt = (c, a, b, f, d, e)
  const [a, b, c, d, e, f] = transform ?? [1, 0, 0, 0, 1, 0];
  for (let i = 0; i < accessed.length; i++) {
    if (accessed[i]) continue;
    const xy: number[] = [];
    const addArc = (index: number) => {
      const arc = polygon.arcs[index];
      const count = arc.points.length / 2;
      for (let k = 0; k < count; k++) {
        const at = (arc.followsRightHand ? k : count - k - 1) * 2;
        const row = arc.points[at];
        const col = arc.points[at + 1];
        // the same expression as the transformer of rasterize, so fused as well (no product call passes a transform to shapes)
        xy.push(fma(row, b, fma(col, a, c)), fma(row, e, fma(col, d, f)));
      }
    };
    addArc(i);
    let arcIndex = i;
    let next = polygon.arcs[arcIndex].connection;
    accessed[arcIndex] = true;
    while (next !== i) {
      addArc(next);
      arcIndex = next;
      next = polygon.arcs[arcIndex].connection;
      accessed[arcIndex] = true;
    }
    // OGRLinearRing::closeRings
    if (xy[0] !== xy[xy.length - 2] || xy[1] !== xy[xy.length - 1]) xy.push(xy[0], xy[1]);
    rings.push(Float64Array.from(xy));
  }
  return rings;
}

export interface ShapesOptions {
  /** Pixels where the mask is 0 are left out (a mask of the same size). */
  mask?: ArrayLike<number>;
  connectivity?: 4 | 8;
  transform?: Affine;
}

/**
 * rasterio.features.shapes of a 2-D integer array (GDALPolygonize): the polygons of the connected regions of equal value,
 * in the order GDAL emits them, with their rings, start points and values as rasterio returns them. The source is
 * row-major, `width * height` values.
 */
export function shapes(source: ArrayLike<number>, width: number, height: number, options: ShapesOptions = {}): Shape[] {
  const { mask, connectivity = 4, transform } = options;
  if (connectivity !== 4 && connectivity !== 8) throw new Error("Connectivity Option must be 4 or 8");
  const line = (y: number, target: Float64Array) => {
    for (let x = 0; x < width; x++) {
      target[x] = mask && mask[y * width + x] === 0 ? NODATA_MARKER : source[y * width + x];
    }
  };
  // First pass: the ids of the runs, and which ids are the same polygon.
  const first = new PolygonEnumerator(connectivity);
  let lastValues = new Float64Array(width);
  let thisValues = new Float64Array(width);
  let lastIds = new Int32Array(width);
  let thisIds = new Int32Array(width);
  for (let y = 0; y < height; y++) {
    line(y, thisValues);
    if (y === 0) first.processLine(null, thisValues, null, thisIds, width);
    else first.processLine(lastValues, thisValues, lastIds, thisIds, width);
    [lastValues, thisValues] = [thisValues, lastValues];
    [lastIds, thisIds] = [thisIds, lastIds];
  }
  first.completeMerges();

  // Second pass: the edges.
  const second = new PolygonEnumerator(connectivity);
  const result: Shape[] = [];
  const polygonizer = new Polygonizer((polygon, value) => result.push({ value, rings: polygonRings(polygon, transform) }));
  let lastArms = Array.from({ length: width + 2 }, newArm);
  let thisArms = Array.from({ length: width + 2 }, newArm);
  for (const arm of lastArms) arm.polyInside = polygonizer.outer;
  lastValues = new Float64Array(width);
  thisValues = new Float64Array(width);
  lastIds = new Int32Array(width);
  thisIds = new Int32Array(width);
  for (let y = 0; y < height + 1; y++) {
    if (y < height) line(y, thisValues);
    if (y === height) thisIds.fill(OUTER_POLYGON_ID);
    else if (y === 0) second.processLine(null, thisValues, null, thisIds, width);
    else second.processLine(lastValues, thisValues, lastIds, thisIds, width);
    if (y < height) {
      // lastIds is scratch here: it receives the final ids of this line and is passed on as the ids of the line
      for (let x = 0; x < width; x++) lastIds[x] = thisIds[x] === -1 ? -1 : first.idMap[thisIds[x]];
      polygonizer.processLine(lastIds, lastValues, thisArms, lastArms, y, width);
    } else {
      polygonizer.processLine(thisIds, lastValues, thisArms, lastArms, y, width);
    }
    [lastValues, thisValues] = [thisValues, lastValues];
    [lastIds, thisIds] = [thisIds, lastIds];
    [thisArms, lastArms] = [lastArms, thisArms];
  }
  return result;
}

// ------------------------------------------------------------------ rasterize

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;
const EPSILON_INTERSECT_ONLY = 1e-4;

/** std::round: halves go away from zero. */
const cRound = (x: number): number => (x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5));

/** OGRLineString::isClockwise of a closed ring given as x, y pairs. */
function isClockwise(xs: number[], ys: number[]): boolean {
  const n = xs.length;
  if (n < 2) return true;
  let useFallback = false;
  let v = 0;
  for (let i = 1; i < n - 1; i++) {
    if (ys[i] < ys[v] || (ys[i] === ys[v] && xs[i] > xs[v])) {
      v = i;
      useFallback = false;
    } else if (ys[i] === ys[v] && xs[i] === xs[v]) {
      useFallback = true;
    }
  }
  const nearlyEqual = (a: number, b: number) => Math.abs(a - b) < 1e-5;
  let next = v - 1;
  if (next < 0) next = n - 2;
  if (nearlyEqual(xs[next], xs[v]) && nearlyEqual(ys[next], ys[v])) useFallback = true;
  const dx0 = xs[next] - xs[v];
  const dy0 = ys[next] - ys[v];
  next = v + 1;
  if (next >= n - 1) next = 0;
  if (nearlyEqual(xs[next], xs[v]) && nearlyEqual(ys[next], ys[v])) useFallback = true;
  const dx1 = xs[next] - xs[v];
  const dy1 = ys[next] - ys[v];
  const crossProduct = dx1 * dy0 - dx0 * dy1;
  if (!useFallback) {
    if (crossProduct > 0) return false;
    if (crossProduct < 0) return true;
  }
  let sum = xs[0] * (ys[1] - ys[n - 1]);
  for (let i = 1; i < n - 1; i++) sum += xs[i] * (ys[i + 1] - ys[i - 1]);
  sum += xs[n - 1] * (ys[0] - ys[n - 2]);
  return sum < 0;
}

class Burner {
  constructor(
    readonly mask: Uint8Array,
    readonly width: number,
    readonly height: number,
  ) {}

  point(y: number, x: number): void {
    if (x >= 0 && x < this.width && y >= 0 && y < this.height) this.mask[y * this.width + x] = 1;
  }

  scanline(y: number, xStart: number, xEnd: number): void {
    if (xStart > xEnd) return;
    const start = Math.max(xStart, 0);
    const end = Math.min(xEnd, this.width - 1);
    if (y >= 0 && y < this.height) this.mask.fill(1, y * this.width + start, y * this.width + end + 1);
  }
}

/** GDALdllImageLineAllTouched with bIntersectOnly = true, without a burn value variant, for replace mode. */
function lineAllTouched(width: number, height: number, partSizes: number[], xs: number[], ys: number[], burner: Burner): void {
  let n = 0;
  for (const partSize of partSizes) {
    for (let j = 1; j < partSize; j++) {
      let x = xs[n + j - 1];
      let y = ys[n + j - 1];
      let xEnd = xs[n + j];
      let yEnd = ys[n + j];
      if ((y < 0 && yEnd < 0) || (y > height && yEnd > height) || (x < 0 && xEnd < 0) || (x > width && xEnd > width)) continue;
      if (!(x >= INT_MIN && x <= INT_MAX && y >= INT_MIN && y <= INT_MAX && xEnd >= INT_MIN && xEnd <= INT_MAX && yEnd >= INT_MIN && yEnd <= INT_MAX)) {
        continue;
      }
      if (x > xEnd) {
        [x, xEnd] = [xEnd, x];
        [y, yEnd] = [yEnd, y];
      }

      // a vertical segment
      if (Math.abs(x - xEnd) < 0.01) {
        if (Math.abs(x - cRound(x)) < EPSILON_INTERSECT_ONLY && Math.abs(xEnd - cRound(xEnd)) < EPSILON_INTERSECT_ONLY) continue;
        if (yEnd < y) [y, yEnd] = [yEnd, y];
        const ix = Math.floor(xEnd);
        let iy = Math.floor(y);
        let iyEnd = Math.floor(yEnd - EPSILON_INTERSECT_ONLY);
        if (ix < 0 || ix >= width) continue;
        if (iy < 0) iy = 0;
        if (iyEnd >= height) iyEnd = height - 1;
        for (; iy <= iyEnd; iy++) burner.point(iy, ix);
        continue;
      }

      // a horizontal segment
      if (Math.abs(y - yEnd) < 0.01) {
        if (Math.abs(y - cRound(y)) < EPSILON_INTERSECT_ONLY && Math.abs(yEnd - cRound(yEnd)) < EPSILON_INTERSECT_ONLY) continue;
        if (xEnd < x) [x, xEnd] = [xEnd, x];
        let ix = Math.floor(x);
        const iy = Math.floor(y);
        let ixEnd = Math.floor(xEnd - EPSILON_INTERSECT_ONLY);
        if (iy < 0 || iy >= height) continue;
        if (ix < 0) ix = 0;
        if (ixEnd >= width) ixEnd = width - 1;
        for (; ix <= ixEnd; ix++) burner.point(iy, ix);
        continue;
      }

      // a sloped segment, from left to right
      const slope = (yEnd - y) / (xEnd - x);
      if (xEnd > width) {
        yEnd -= (xEnd - width) * slope;
        xEnd = width;
      }
      if (x < 0) {
        y += (0 - x) * slope;
        x = 0;
      }
      if (yEnd > y) {
        if (y < 0) {
          x += (0 - y) / slope;
          y = 0;
        }
        if (yEnd >= height) {
          xEnd += (yEnd - height) / slope;
          if (xEnd > width) xEnd = width;
        }
      } else {
        if (y >= height) {
          x += (height - y) / slope;
          y = height;
        }
        if (yEnd < 0) xEnd -= (yEnd - 0) / slope;
      }
      while (x >= 0 && x < xEnd) {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        if (iy >= 0 && iy < height) burner.point(iy, ix);
        let stepX = Math.floor(x + 1) - x;
        let stepY = stepX * slope;
        if (Math.floor(y + stepY) === iy) {
          x += stepX;
          y += stepY;
        } else if (slope < 0) {
          stepY = iy - y;
          if (stepY > -0.000000001) stepY = -0.000000001;
          stepX = stepY / slope;
          x += stepX;
          y += stepY;
        } else {
          stepY = iy + 1 - y;
          if (stepY < 0.000000001) stepY = 0.000000001;
          stepX = stepY / slope;
          x += stepX;
          y += stepY;
        }
      }
    }
    n += partSize;
  }
}

/** GDALdllImageFilledPolygon in replace mode: a pixel is inside when its centre is. */
function filledPolygon(width: number, height: number, partSizes: number[], xs: number[], ys: number[], burner: Burner): void {
  const n = xs.length;
  if (partSizes.length === 0 || n === 0) return;
  let minY = ys[0];
  let maxYValue = ys[0];
  for (let i = 1; i < n; i++) {
    if (ys[i] < minY) minY = ys[i];
    else if (ys[i] > maxYValue) maxYValue = ys[i];
  }
  const firstRow = Math.trunc(Math.max(0, minY));
  const lastRow = Math.trunc(Math.min(maxYValue, height - 1));
  const maxX = width - 1;
  const crossings = new Array<number>(n);
  for (let y = firstRow; y <= lastRow; y++) {
    const dy = y + 0.5;
    let partOffset = 0;
    let part = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (i === partOffset + partSizes[part]) {
        partOffset += partSizes[part];
        part++;
      }
      let ind1: number;
      let ind2: number;
      if (i === partOffset) {
        ind1 = partOffset + partSizes[part] - 1;
        ind2 = partOffset;
      } else {
        ind1 = i - 1;
        ind2 = i;
      }
      let dy1 = ys[ind1];
      let dy2 = ys[ind2];
      if ((dy1 < dy && dy2 < dy) || (dy1 > dy && dy2 > dy)) continue;
      let dx1 = 0;
      let dx2 = 0;
      if (dy1 < dy2) {
        dx1 = xs[ind1];
        dx2 = xs[ind2];
      } else if (dy1 > dy2) {
        [dy1, dy2] = [dy2, dy1];
        dx2 = xs[ind1];
        dx1 = xs[ind2];
      } else {
        // a horizontal segment: only the one that runs from right to left is filled (the bottom one)
        if (xs[ind1] > xs[ind2]) {
          const horizontalX1 = Math.floor(xs[ind2] + 0.5);
          const horizontalX2 = Math.floor(xs[ind1] + 0.5);
          if (horizontalX1 > maxX || horizontalX2 <= 0) continue;
          burner.scanline(y, Math.trunc(Math.max(horizontalX1, 0)), Math.trunc(Math.min(horizontalX2, width)) - 1);
        }
        continue;
      }
      if (dy < dy2 && dy >= dy1) {
        const raw = ((dy - dy1) * (dx2 - dx1)) / (dy2 - dy1) + dx1;
        const intersect = Math.min(Math.max(raw, INT_MIN), INT_MAX);
        crossings[count++] = Math.trunc(Math.floor(intersect + 0.5));
      }
    }
    const sorted = crossings.slice(0, count).sort((p, q) => p - q);
    for (let i = 0; i + 1 < count; i += 2) {
      if (sorted[i] <= maxX && sorted[i + 1] > 0) burner.scanline(y, sorted[i], sorted[i + 1] - 1);
    }
  }
}

/** GDALInvGeoTransform for the geotransform (gt0..gt5) of an affine. */
function invertGeoTransform(gt: number[]): number[] {
  if (gt[2] === 0 && gt[4] === 0 && gt[1] !== 0 && gt[5] !== 0) {
    return [-gt[0] / gt[1], 1 / gt[1], 0, -gt[3] / gt[5], 0, 1 / gt[5]];
  }
  const det = gt[1] * gt[5] - gt[2] * gt[4];
  const magnitude = Math.max(Math.max(Math.abs(gt[1]), Math.abs(gt[2])), Math.max(Math.abs(gt[4]), Math.abs(gt[5])));
  if (Math.abs(det) <= 1e-10 * magnitude * magnitude) throw new Error("Cannot invert geotransform");
  const inverse = 1 / det;
  return [
    (gt[2] * gt[3] - gt[0] * gt[5]) * inverse,
    gt[5] * inverse,
    -gt[2] * inverse,
    (-gt[1] * gt[3] + gt[0] * gt[4]) * inverse,
    -gt[4] * inverse,
    gt[1] * inverse,
  ];
}

/** A polygon: its exterior ring, then its holes. A ring is flat x, y pairs, closed. */
export type PolygonRings = readonly ArrayLike<number>[];

/**
 * rasterio.features.rasterize([(polygon, 1), ...], out_shape=(height, width), transform, fill=0, all_touched=True,
 * dtype=np.uint8) for polygons given in the coordinates that `transform` maps to pixels. A MultiPolygon is its polygons.
 * The result is row-major, `width * height` bytes of 0 or 1.
 */
export function rasterize(polygons: readonly PolygonRings[], width: number, height: number, transform: Affine): Uint8Array {
  const mask = new Uint8Array(width * height);
  const burner = new Burner(mask, width, height);
  const [a, b, c, d, e, f] = transform;
  const inverse = invertGeoTransform([c, a, b, f, d, e]);
  for (const rings of polygons) {
    const xs: number[] = [];
    const ys: number[] = [];
    const partSizes: number[] = [];
    for (const ring of rings) {
      const count = ring.length / 2;
      const ringX: number[] = [];
      const ringY: number[] = [];
      for (let i = 0; i < count; i++) {
        ringX.push(ring[2 * i]);
        ringY.push(ring[2 * i + 1]);
      }
      // GDALCollectRingsFromGeometry keeps a clockwise ring and reverses any other
      if (!isClockwise(ringX, ringY)) {
        ringX.reverse();
        ringY.reverse();
      }
      for (let i = 0; i < count; i++) {
        // GDALGenImgProjTransform: the identity of the missing source, then the inverse geotransform of the raster
        const sx = 0 + ringX[i] * 1 + ringY[i] * 0;
        const sy = 0 + ringX[i] * 0 + ringY[i] * 1;
        // arm64 GDAL fuses each `a + x * b` into one fused multiply-add (the reference data show it; plain arithmetic
        // burns different pixels at pixel edges). There is no x86_64 reference.
        xs.push(fma(sy, inverse[2], fma(sx, inverse[1], inverse[0])));
        ys.push(fma(sy, inverse[5], fma(sx, inverse[4], inverse[3])));
      }
      partSizes.push(count);
    }
    if (xs.length === 0) continue;
    lineAllTouched(width, height, partSizes, xs, ys, burner);
    filledPolygon(width, height, partSizes, xs, ys, burner);
  }
  return mask;
}

