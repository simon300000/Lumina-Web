// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Loads geos.wasm and earcut.wasm in a compute Worker. Expected values are from Shapely 2.2.0
 * (GEOS 3.14.1) and mapbox-earcut 2.1.0.
 *
 * Acceptance, committed before the first browser run: everything is equal, except that the buffer
 * area, which uses sin and cos, may differ by 1e-12 (relative).
 */
import type { runGeosCheck } from "../../web/src/engine/e2e_geos";
import { apiJson, expect, openApp, test } from "./fixtures";

const EXPECTED = {
  geos: "3.14.1",
  union: 28,
  fixed: [2, 1, 4, 4],
  tree: [1, 2],
  contains: [1, 0, 0, 0],
  triangles: [8, 75],
  wkb: "01030000000100000005000000000000000000F03F0000000000000000000000000000F03F0000000000000040"
    + "0000000000000000000000000000004000000000000000000000000000000000000000000000F03F0000000000000000",
  earcut: [3, 4, 0, 3, 0, 1, 3, 1, 2],
};
const BUFFER_AREA = 28.228936414913438;

test("GEOS and earcut work in a compute Worker", async ({ page, site }) => {
  await openApp(page, site);
  const { result } = await apiJson<{ result: Awaited<ReturnType<typeof runGeosCheck>> }>(
    page, "POST", "/api/e2e/task", { task: "e2e.geos", payload: {} },
  );
  expect([result.scope, result.isolated]).toEqual(["DedicatedWorkerGlobalScope", true]);

  const { buffer, ...results } = result.results;
  expect(results).toEqual(EXPECTED);
  expect(Math.abs(buffer - BUFFER_AREA)).toBeLessThanOrEqual(1e-12 * BUFFER_AREA);
  // A C++ exception crosses the WebAssembly boundary as the right class.
  expect(result.error).toEqual({
    isGeosException: true,
    name: "GEOSException",
    message: "TopologyException: side location conflict at 0.5 0.5. This can occur if the input geometry is invalid.",
  });

  // Growing the memory detaches every old view, and the Worker pool must see the new size.
  expect(result.grid).toEqual([40_000, 40_000]);
  const { loadedBytes, trackedBytes, finalBytes, finalTrackedBytes } = result.memory;
  expect(finalBytes).toBeGreaterThan(loadedBytes);
  expect(trackedBytes).toBeGreaterThan(loadedBytes); // GEOS and earcut
  expect(finalTrackedBytes - trackedBytes).toBe(finalBytes - loadedBytes);

  for (const file of ["geos.js", "geos.wasm", "earcut.js", "earcut.wasm"]) {
    expect(site.requests.filter((request) => /^GET \/wasm\/[0-9a-f]{16}\//.test(request) && request.endsWith(`/${file}`)))
      .toHaveLength(1);
  }
});
