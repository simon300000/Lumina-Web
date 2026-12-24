// SPDX-License-Identifier: AGPL-3.0-only
// What the GLB preview does when Manifold fails: as in upstream's `_build_color_extruded_mesh`, the colour is built by the
// Shapely v1 kernel, with the same warnings. The reference meshes are the "v1" ones of kernels.json (see glb_scene.test.ts).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setLogSink } from "../../src/api/structured_logging.ts";
import { generateSegmentedGlb } from "../../src/core/pipeline/s11_glb_preview.ts";
import { MemoryError, RuntimeError } from "../../src/engine/errors.ts";
import { readFileBytes } from "../../src/engine/storage.ts";
import * as manifold from "../../src/wasm/manifold.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const fail = vi.hoisted(() => ({ extrude: null as Error | null }));
vi.mock("../../src/wasm/manifold.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/wasm/manifold.ts")>();
  return {
    ...original,
    extrudeContours: (...args: Parameters<typeof original.extrudeContours>) => {
      if (fail.extrude) throw fail.extrude;
      return original.extrudeContours(...args);
    },
  };
});

const cv = await loadOpenCV();
let events: string[] = [];
let warnings: Record<string, unknown>[] = [];
beforeEach(() => {
  events = [];
  warnings = [];
  setLogSink((text, level) => {
    const line = JSON.parse(text);
    if (level !== "WARNING") return;
    events.push(line.event);
    warnings.push(line);
  });
});
afterEach(() => {
  fail.extrude = null;
  vi.restoreAllMocks();
  setLogSink(() => {});
});

/** A chessboard of two colours. */
async function glb(size = 24, cell = 4): Promise<{ triangles: number; names: string[] }> {
  const rgb = new Uint8Array(size * size * 3);
  const solid = new Uint8Array(size * size).fill(1);
  for (let i = 0; i < solid.length; i++) if ((Math.floor((i % size) / cell) + Math.floor(i / size / cell)) % 2 === 0) rgb[3 * i] = 200;
  const path = await generateSegmentedGlb(cv, {
    matched_rgb: { data: rgb, height: size, width: size, channels: 3 },
    mask_solid: { data: solid, height: size, width: size, channels: 1 },
  });
  const bytes = await readFileBytes(path!);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true))));
  const triangles = json.meshes.flatMap((mesh: any) => mesh.primitives)
    .reduce((sum: number, item: any) => sum + json.accessors[item.indices].count / 3, 0);
  return { triangles, names: json.nodes.map((node: any) => node.name) };
}

test("v2 is the default and logs no warning", async () => {
  const { names } = await glb();
  expect(names).toEqual(expect.arrayContaining(["color_000000", "color_c80000", "backing_plate"]));
  expect(events).toEqual([]);
});

test("a colour that v2 cannot build uses v1", async () => {
  vi.spyOn(manifold.CrossSection, "compose").mockImplementation(() => { throw new RuntimeError("compose"); });
  // Both colours have several regions. Without compose they are extruded one by one, which upstream does too.
  await glb();
  expect(events).toEqual([]);
  fail.extrude = new RuntimeError("extrude");
  expect((await glb()).names).toEqual(expect.arrayContaining(["color_000000", "color_c80000", "backing_plate"]));
  // The backing plate is one region and needs no compose.
  expect(events).toEqual(Array.from({ length: 2 }, () => ["glb_kernel_v2_no_manifolds", "glb_kernel_v2_runtime_fallback"]).flat());
  expect(warnings[0]).toMatchObject({ components: 18, failed_component_index: 0, error_type: "RuntimeError", error_message: "extrude" });
  expect(warnings[1]).toMatchObject({ mask_pixels: 288, mask_shape: [24, 24], fallback_kernel: "shapely_v1" });
});

test("when Manifold runs out of memory, v1 finishes the preview, and the next one uses v2 again", { timeout: 120_000 }, async () => {
  const MIB = 1024 ** 2;
  const { names, triangles } = await glb(280, 1);
  expect(events).toEqual([]);
  // Fill Manifold's memory, then refuse more memory to it. The other modules are smaller and can still grow.
  const grow = WebAssembly.Memory.prototype.grow;
  let largest = 0;
  let isRefused = false;
  vi.spyOn(WebAssembly.Memory.prototype, "grow").mockImplementation(function (this: WebAssembly.Memory, pages) {
    if (isRefused && this.buffer.byteLength >= largest) throw new RangeError("WebAssembly.Memory.grow(): refused");
    const result = grow.call(this, pages);
    largest = Math.max(largest, this.buffer.byteLength);
    return result;
  });
  const squares = Array.from({ length: 10_000 }, (_, i) => [0, 0, 1, 0, 1, 1, 0, 1].map((v, k) => v + 2 * (k % 2 ? Math.floor(i / 100) : i % 100)));
  const solids: manifold.Manifold[] = [];
  while (largest < 500 * MIB) solids.push(manifold.extrudeContours(squares, "EvenOdd", 1));
  isRefused = true;
  const small = await glb(280, 1);
  expect(small.names).toEqual(names);
  expect(events.slice(0, 2)).toEqual(["glb_kernel_v2_no_manifolds", "glb_kernel_v2_runtime_fallback"]);
  expect(warnings[0]).toMatchObject({ error_type: "MemoryError" });
  expect(events.length % 2).toBe(0);
  expect(small.triangles).toBeGreaterThanOrEqual(triangles);
  isRefused = false;
  events = [];
  expect(await glb(280, 1)).toEqual({ names, triangles });
  expect(events).toEqual([]);
});
