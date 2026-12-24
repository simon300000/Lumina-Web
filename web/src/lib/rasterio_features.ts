// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// rasterize_touched of lumina-kernels 0.1.1 (which upstream e31d78c8 uses for the vector GLB) with the interface of
// rasterio 1.5.2 (BSD-3-Clause, https://github.com/rasterio/rasterio), which upstream used before. Ported from GDAL 3.12.2
// (MIT, https://github.com/OSGeo/gdal): alg/gdalrasterize.cpp, alg/llrasterize.cpp (GDALRasterizeGeometries),
// alg/gdaltransformer.cpp (the affine transform of GenImgProj), ogr/ogrlinestring.cpp (isClockwise).
//
//   rasterio.features.rasterize([(geometry, 1), ...], out_shape, transform, fill=0,
//                               all_touched=True, dtype=np.uint8)                          -> rasterize()
//
// Only what the product calls is ported: all_touched=True, burn value 1, fill 0, an output of uint8, geometries of
// polygons; points and lines are not.

/** rasterio's Affine (a, b, c, d, e, f): x = a * column + b * row + c, y = d * column + e * row + f. */
export type Affine = readonly [number, number, number, number, number, number];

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
        // Upstream e31d78c8 uses rasterize_touched of lumina-kernels, which has plain arithmetic here. (arm64 GDAL, which
        // it used before, fuses each `a + x * b`; that burns other pixels at some pixel edges.)
        xs.push(inverse[0] + sx * inverse[1] + sy * inverse[2]);
        ys.push(inverse[3] + sx * inverse[4] + sy * inverse[5]);
      }
      partSizes.push(count);
    }
    if (xs.length === 0) continue;
    lineAllTouched(width, height, partSizes, xs, ys, burner);
    filledPolygon(width, height, partSizes, xs, ys, burner);
  }
  return mask;
}

