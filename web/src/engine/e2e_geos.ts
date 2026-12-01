// SPDX-License-Identifier: AGPL-3.0-only

/** Runs `geos.wasm` and `earcut.wasm` in a compute Worker for tests/e2e/geos.spec.ts. */
import { initEarcut, triangulateFloat64 } from "../wasm/earcut";
import * as g from "../wasm/geos";
import { wasmMemoryBytes } from "../wasm/loader";

export async function runGeosCheck() {
  await Promise.all([g.initGeos(), initEarcut()]);
  const loadedBytes = g.geosMemoryBytes();
  const trackedBytes = wasmMemoryBytes();

  let error: { isGeosException: boolean; name: string; message: string } | null = null;
  try {
    g.intersection(new g.Polygon([[0, 0], [1, 1], [1, 0], [0, 1]]), g.box(0, 0, 1, 1));
  } catch (reason) {
    error = {
      isGeosException: reason instanceof g.GEOSException,
      name: (reason as Error).name,
      message: (reason as Error).message,
    };
  }
  const holed = new g.Polygon([[0, 0], [10, 0], [10, 10], [0, 10]], [[[2, 2], [7, 2], [7, 7], [2, 7]]]);
  const triangles = g.constrainedDelaunayTriangles(holed);
  const results = {
    geos: g.geosVersionString(),
    // Computed after the error, so the module must still work.
    union: g.unionAll([g.box(0, 0, 4, 4), g.box(2, 2, 6, 6)]).area,
    fixed: [...g.intersection(g.box(0, 0, 4.4, 4), g.box(1.6, 1, 9, 9), 1).bounds],
    tree: g.withSTRtree(
      Array.from({ length: 6 }, (_, x) => g.box(x, 0, x + 1.5, 1)),
      (tree) => [...tree.query(g.box(1.6, 0.2, 2.2, 0.4), "intersects")],
    ),
    contains: [...g.containsXY(holed, [1, 5, 0, NaN], [1, 5, 0, 1])],
    triangles: [g.getParts(triangles).length, triangles.area],
    buffer: new g.Point(1, 2).buffer(3).area,
    wkb: g.toWkbHex(g.box(0, 0, 1, 2)),
    earcut: [...triangulateFloat64(Float64Array.of(0, 0, 10, 0, 10, 10, 5, 4, 0, 10), [5])],
  };

  const boxes = Array.from({ length: 40_000 }, (_, index) => {
    const x = Math.floor(index / 200) * 2;
    const y = (index % 200) * 2;
    return g.box(x, y, x + 1, y + 1);
  });
  const grid = g.unionAll(boxes);
  return {
    scope: self.constructor.name,
    isolated: crossOriginIsolated,
    error,
    results,
    grid: [g.getParts(grid).length, grid.area],
    memory: { loadedBytes, trackedBytes, finalBytes: g.geosMemoryBytes(), finalTrackedBytes: wasmMemoryBytes() },
  };
}
