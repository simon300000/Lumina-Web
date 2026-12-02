// SPDX-License-Identifier: AGPL-3.0-only
// The thread count must not change meshes. Rules, written before the first browser run:
// - S07 (generated volume with 5 materials) and vector material meshing (4 materials of real GEOS geometry,
//   built by the `vector.material` task) run with 1 and with 4 threads in real compute Workers.
// - The SHA-256 of every output mesh is the same for both thread counts.
// - With 4 threads, S07 uses more than 1 Worker; with a small memory budget it uses 1 (`memory_budget`).
//   Vector meshing with 4 threads sends every material to `map("vector.material")` and uses more than 1
//   Worker; with 1 thread it does not call `map`.
import { apiJson, expect, openApp, test, type Page } from "./services_fixtures";

type Json = any;

const THREADS = 4;

async function runTask(page: Page, task: string, payload: unknown, threads: number): Promise<Json> {
  return (await apiJson<{ result: Json }>(page, "POST", "/api/e2e/task", { task, payload, threads })).result;
}

test.beforeEach(async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
  expect(await page.evaluate(() => navigator.hardwareConcurrency)).toBeGreaterThanOrEqual(THREADS);
});

test("S07 meshes are the same for 1 and 4 threads and for a small memory budget", async ({ page }) => {
  const payload = {
    noise: [8, 100, 140],
    meshes: {
      slot_names: ["a", "b", "c", "d", "e"], modeling_mode: "high-fidelity", target_h: 100, pixel_scale: 0.1,
      preview_colors: Object.fromEntries([0, 1, 2, 3, 4].map((id) => [id, [id, 0, 0, 255]])),
    },
  };
  const one = await runTask(page, "e2e.raster", { ...payload, availableBytes: 2 ** 40 }, 1);
  const four = await runTask(page, "e2e.raster", { ...payload, availableBytes: 2 ** 40 }, THREADS);
  const small = await runTask(page, "e2e.raster", { ...payload, availableBytes: 100_000 }, THREADS);
  console.log("S07 workers/limit", [one, four, small].map((r) => [r.workers, r.limit]));
  expect([one.workers, one.limit]).toEqual([1, "cpu_fair_share"]);
  expect(four.workers).toBeGreaterThan(1);
  expect([small.workers, small.limit]).toEqual([1, "memory_budget"]);
  expect(one.scene.length).toBe(5);
  expect(four.scene).toEqual(one.scene);
  expect(small.scene).toEqual(one.scene);
});

test("vector material meshes are the same for 1 and 4 threads", async ({ page }) => {
  const one = await runTask(page, "e2e.vectorMaterial", { materials: 4 }, 1);
  const four = await runTask(page, "e2e.vectorMaterial", { materials: 4 }, THREADS);
  console.log("vector", [one, four].map((r) => [r.maps, r.timings.materialize_parallelism_workers, r.hash]));
  expect(one.maps).toEqual([]);
  expect(one.timings.materialize_parallelism_workers).toBe(1);
  expect(four.maps).toEqual([{ name: "vector.material", payloads: 4, maxWorkers: null }]);
  expect(four.timings.materialize_parallelism_workers).toBe(THREADS);
  expect(four.timings.materialize_process_count).toBe(THREADS);
  expect(one.materials.length).toBe(4);
  for (const material of one.materials) expect(material.faces).toBeGreaterThan(0);
  expect(four.materials).toEqual(one.materials);
  expect(four.hash).toBe(one.hash);
});
