// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_optics.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Optical recipe footprints on the confirmed image grid, clipped to the enamel. Call `await initGeos()` first. */

import { uniqueRows } from "../lib/np_sort.ts";
import type { ImageArray, NumberArray } from "../lib/types.ts";
import { type Geometry, MultiPolygon, Polygon, box, getParts, setPrecision, unionAll } from "../wasm/geos.ts";
import { CrossSection, initManifold } from "../wasm/manifold.ts";
import type { EnamelCell } from "./cloisonne.ts";
import { section } from "./cloisonne_mesh.ts";
import { sectionPolygons, withManifoldScope } from "./keychain_fit.ts";
import type { RasterMask } from "./outline_geometry.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";
import { printablePolygonParts } from "./vector_layer_geometry.ts";

const GRID = 1 / 16384;

/** `_separate_ring_contacts`: trim only tangent ring vertices introduced by clipping a run to the wire. */
function separateRingContacts(shape: Geometry): Geometry {
  // Without the repeated closing point of each ring.
  const corners = getParts(shape).flatMap((part) => (part as Polygon).rings.map((ring) => ring.subarray(0, -2)));
  const xy = new Float64Array(corners.reduce((total, ring) => total + ring.length, 0));
  let at = 0;
  for (const ring of corners) {
    xy.set(ring, at);
    at += ring.length;
  }
  const { values, counts } = uniqueRows(xy, 2, { counts: true });
  const relief: Polygon[] = [];
  const radius = 4 * GRID;
  counts.forEach((count, index) => {
    if (count === 1) return;
    const [x, y] = [values[index * 2]!, values[index * 2 + 1]!];
    relief.push(box(x - radius, y - radius, x + radius, y + radius));
  });
  const result = relief.length > 0 ? shape.difference(unionAll(relief)) : shape;
  if (result instanceof Polygon || result instanceof MultiPolygon) return result;
  return new MultiPolygon(printablePolygonParts(result));
}

/** One cell for each different recipe and colour, made of the pixels that have it. */
export async function pixelFills(
  rgb: ImageArray, stacks: ImageArray<NumberArray>, solid: RasterMask, pitch: number, enamel: Geometry,
): Promise<EnamelCell[]> {
  await initManifold();
  const { height, width } = solid;
  const layers = stacks.channels;
  // Equal visible colours may encode different stacks or manual materials.
  const size = layers + 3;
  let count = 0;
  for (const value of solid.data) if (value) count += 1;
  const keys = new Int32Array(count * size);
  for (let pixel = 0, at = 0; pixel < solid.data.length; pixel++) {
    if (!solid.data[pixel]) continue;
    for (let layer = 0; layer < layers; layer++) keys[at++] = stacks.data[pixel * layers + layer]!;
    for (let c = 0; c < 3; c++) keys[at++] = rgb.data[pixel * 3 + c]!;
  }
  const { values: unique, inverse } = uniqueRows(keys, size, { inverse: true });
  // The runs of equal pixels in each row, by recipe.
  const runs: Float64Array[][] = Array.from({ length: unique.length / size }, () => []);
  for (let row = 0, pixel = 0, next = 0; row < height; row++) {
    const bottom = (height - row - 1) * pitch;
    const top = (height - row) * pitch;
    let start = 0;
    let current = -1;
    for (let column = 0; column <= width; column++) {
      const id = column < width && solid.data[pixel + column] ? inverse[next++]! : -1;
      if (id === current) continue;
      if (current >= 0) {
        const [left, right] = [start * pitch, column * pitch];
        runs[current]!.push(Float64Array.of(left, bottom, right, bottom, right, top, left, top));
      }
      [start, current] = [column, id];
    }
    pixel += width;
  }
  // Independent stacks may share a filament in just one optical layer. Separate their shells by a writer-scale
  // allowance so that diagonal and tip contacts survive float32 export without changing any grid sample.
  const clearance = Math.min(0.0004, 0.01 * pitch);
  const fills: EnamelCell[] = [];
  withManifoldScope((windowScope) => {
    const window = windowScope.keep(section(enamel));
    runs.forEach((contours, index) => {
      checkTaskCancelled();
      const polygons = withManifoldScope((scope) => {
        const isolated = scope.keep(scope.keep(new CrossSection(contours, "Positive")).offset(-clearance, "Miter"));
        return sectionPolygons(scope.keep(isolated.intersect(window)));
      });
      const shape = separateRingContacts(setPrecision(polygons, GRID));
      if (shape.isEmpty) return;
      const key = Array.from(unique.subarray(index * size, (index + 1) * size));
      fills.push({ footprint: shape, recipe: key.slice(0, -3), rgb: key.slice(-3), sourceTone: null });
    });
  });
  return fills;
}
