// SPDX-License-Identifier: AGPL-3.0-only
// MaterialVectorMatcher (core/vector_matchers.py), fixed layer count; the dynamic branch only up to the coverage map.
// Reference: tools/oracle/gen_vector_matchers.py -> tests/fixtures/vector_matchers/expected.json, with the grid-64
// solver cache it saved (cache_root/_solver_cache, copied into the default cache directory here). The 6-layer
// matcher builds its candidate runtime on the fly, as upstream did. Rules (fixed before the Web results were seen):
//   E: every recorded property (scalars, color_conf, slot_names, preview_colors, dynamic_layer_info,
//      material_solver_info), lut_rgb and ref_stacks (shape, dtype, values), the exact-index table, the results of
//      exact_lut_index_for_rgb and dynamic_metadata_for_fill, the KDTree points (OpenCV 8-bit Lab, integral) and
//      query indices, _rgb_to_lab_static, _normalise_recipes, the runtime mode/actual grid and the dynamic coverage
//      maps.
//   N: KDTree query distances: |web - ref| <= 1e-12 * max(1, ref).
// The dynamic solve itself is replaced on the instance by a stub that records the coverage map, as the generator
// does (vector_material_dynamic.test.ts covers the real solve).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { MaterialParams } from "../src/core/material_color_solver";
import { nativeOpenCV } from "../src/core/native_reference";
import { MaterialVectorMatcher, rgbToLabStatic } from "../src/core/vector_matchers";
import { publishLargeFile } from "../src/engine/large_files";
import { writeFile } from "../src/engine/storage";
import type { OpenCV } from "../src/wasm/opencv";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const fixtures = fileURLToPath(new URL("../../tests/fixtures/vector_matchers/", import.meta.url));
const expected: Json = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8"));
const materials: MaterialParams[] = expected.materials.map((m: Json) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb), material_type: m.material_type,
}));
const slotNames = materials.map((m) => m.name);
const previewColors = Object.fromEntries(materials.map((m, i) => [i, [...m.estimated_rgb, 255]]));
const colorConf = { name: "Material", slots: slotNames, preview: previewColors, map: Object.fromEntries(slotNames.map((n, i) => [n, i])) };

let cv: OpenCV;
beforeAll(async () => {
  cv = await nativeOpenCV();
  const dir = join(fixtures, "cache_root", "_solver_cache");
  for (const name of readdirSync(dir)) {
    await publishLargeFile(`solver_cache/${name}`, await writeFile(new Uint8Array(readFileSync(join(dir, name)))));
  }
});

const matcher = (layerCount: number, extra: Json = {}) => MaterialVectorMatcher.fromMaterials(cv, {
  materials, layerCount, layerHeightMm: expected.layer_height_mm, substrate: "white", slotNames, previewColors,
  colorConf, gridResolution: 64, ...extra,
});

const intKeys = (record: Record<string, unknown>) => ({ $int_keys: Object.entries(record).map(([k, v]) => [Number(k), v]) });

function snapshot(m: MaterialVectorMatcher): Json {
  const conf = m.color_conf;
  return {
    lut_path: m.lut_path, color_mode: m.color_mode, layer_count: m.layer_count, layer_height_mm: m.layer_height_mm,
    substrate: m.substrate, actual_grid_resolution: m.actual_grid_resolution, hue_weight: m.hue_weight,
    neighbor_coherence: m.neighbor_coherence, dynamic_layer_count_enabled: m.dynamic_layer_count_enabled,
    dynamic_min_layer_count: m.dynamic_min_layer_count, dynamic_max_layer_count: m.dynamic_max_layer_count,
    dynamic_delta_e00_tolerance: m.dynamic_delta_e00_tolerance, backing_material_index: m.backing_material_index,
    color_conf: { ...conf, preview: intKeys(conf.preview as Record<string, unknown>) }, slot_names: m.slot_names,
    preview_colors: intKeys(m.preview_colors),
    lut_rgb: { shape: m.lut_rgb.shape, dtype: m.lut_rgb.dtype, data: Array.from(m.lut_rgb.data) },
    ref_stacks: { shape: m.ref_stacks.shape, dtype: m.ref_stacks.dtype, data: Array.from(m.ref_stacks.data) },
    dynamic_layer_info: m.dynamic_layer_info, material_solver_info: m.material_solver_info,
  };
}

/** Everything of a reference snapshot, the KDTree and the exact-index table included. */
function expectSnapshot(m: MaterialVectorMatcher, ref: Json): void {
  const { kdtree, exact_fill_indices: indices, ...rest } = ref;
  expect(snapshot(m)).toEqual(rest);
  // The exact-index table: every key maps to its row, and there are no other rows.
  for (const [key, index] of indices) expect(m.exact_lut_index_for_rgb(key)).toBe(index);
  expect(m.lut_rgb.shape[0]).toBe(indices.length);
  if (kdtree === null) {
    expect(m.kdtree).toBeNull();
    return;
  }
  expect(m.kdtree!.n).toBe(kdtree.n);
  const fills = Uint8Array.from(indices.flatMap(([key]: [number[]]) => key));
  expect(Array.from(m._rgb_to_lab(fills))).toEqual(kdtree.data);
}

function expectQueries(m: MaterialVectorMatcher, ref: Json[]): void {
  for (const q of ref) {
    expect([q.rgb, m.exact_lut_index_for_rgb(q.rgb)]).toEqual([q.rgb, q.exact]);
    expect(m.dynamic_metadata_for_fill(q.rgb)).toEqual(q.dynamic);
  }
}

function expectTree(m: MaterialVectorMatcher, ref: Json[]): void {
  for (const q of ref) {
    const { distances, indices } = m.kdtree!.query(m._rgb_to_lab(Uint8Array.from(q.rgb)));
    expect([q.rgb, indices[0]]).toEqual([q.rgb, q.index]);
    expect(Math.abs(distances[0]! - q.distance)).toBeLessThanOrEqual(1e-12 * Math.max(1, q.distance));
  }
}

it("_rgb_to_lab_static", () => {
  expect(Array.from(rgbToLabStatic(cv, Uint8Array.from([0, 0, 0, 255, 255, 255, 12, 200, 77]))))
    .toEqual(expected.rgb_to_lab.flat.flat());
  expect(Array.from(rgbToLabStatic(cv, Uint8Array.from([1, 2, 3, 250, 10, 10, 0, 128, 255, 77, 77, 77]))))
    .toEqual(expected.rgb_to_lab.image.flat(2));
});

describe("fixed layer count (persisted grid-64 cache)", () => {
  const ref = expected.fixed5;
  it("from_materials, solve_for_fills, table rebuilds and queries", async () => {
    const m = await matcher(5, { hueWeight: 0.0 });
    expect([m._solver_cache!.constructor.name, m._solver_cache!.mode, m.actual_grid_resolution])
      .toEqual([ref.runtime.type, ref.runtime.mode, ref.runtime.grid]);
    expectSnapshot(m, ref.initial);

    await m.solve_for_fills([
      [255, 0, 0], [255, 0, 0], [0, 0, 0], [0, 0, 1], [300, -5, 10.7], "abc", null, [1, 2], "123", [true, false, 7],
      [10, 200, 30],
    ]);
    expectSnapshot(m, ref.after_fills1);
    expectQueries(m, ref.queries1);
    expectTree(m, ref.tree1);

    await m.solve_for_fills([[128, 128, 128], [255, 0, 0], [0, 0, 0], [200, 220, 240], [5, 5, 5]]);
    expectSnapshot(m, ref.after_fills2);
    expectQueries(m, ref.queries2);
    expectTree(m, ref.tree2);

    await m.solve_for_fills([null, "x", [1]]);
    expectSnapshot(m, ref.after_invalid);

    for (const c of ref.normalise_recipes) {
      const rows = c.shape[0];
      const out = m._normalise_recipes(Int32Array.from(c.input), rows);
      expect([Array.from(out), rows ? [rows, out.length / rows] : [0, m.layer_count]]).toEqual([c.output, c.output_shape]);
    }
  });

  it("solve_for_clipped_shapes", async () => {
    const m = await matcher(5);
    await m.solve_for_clipped_shapes(expected.clipped5.shapes, { scaleFactor: 2.0 });
    expectSnapshot(m, expected.clipped5.after);
    expectQueries(m, expected.clipped5.queries);
  });

  it("the copies of color_conf, slot_names and preview_colors", async () => {
    const m = await matcher(5);
    m.color_conf.name = "changed";
    m.slot_names.push("changed");
    m.preview_colors[0] = [0, 0, 0, 0];
    expectSnapshot(m, ref.initial);
  });
});

it("fixed layer count, runtime built on the fly with the cross-N fallback (6 layers)", async () => {
  const ref = expected.fixed6;
  const m = await matcher(6, { hueWeight: 0.0 });
  const runtime = m._solver_cache!;
  expect([runtime.constructor.name, runtime.mode, m.actual_grid_resolution, runtime.validCellCount])
    .toEqual([ref.runtime.type, ref.runtime.mode, ref.runtime.grid, ref.runtime.valid_cell_count]);
  await m.solve_for_fills(ref.fills);
  expectSnapshot(m, ref.after);
  expectTree(m, ref.tree);
}, 120_000);

it("dynamic layer count: properties and coverage maps (dynamic solve stubbed)", async () => {
  const ref = expected.dynamic;
  const m = await matcher(5, {
    dynamicLayerCountEnabled: true, dynamicMinLayerCount: 6, dynamicMaxLayerCount: 7, dynamicDeltaE00Tolerance: 0.75,
    backingMaterialIndex: 1,
  });
  expect(m._solver_cache).toBeNull();
  expectSnapshot(m, ref.initial);
  const coverage = () => [...m._coverage_by_fill].map(([key, value]) => [key.split(",").map(Number), value]);
  // gen_vector_matchers.py's stub_dynamic: record the coverage map each time the dynamic solver would run.
  const calls: Json[] = [];
  (m as unknown as { solveDynamicForCoverage: () => Promise<void> }).solveDynamicForCoverage = async () => {
    calls.push(coverage());
  };
  const shapes = ref.shapes.map((s: Json) => (typeof s === "object" && s !== null && "geometry" in s
    ? { ...s, geometry: s.geometry === null ? null : { area: s.geometry } } : s));

  await m.solve_for_clipped_shapes(shapes, { scaleFactor: 0.5 });
  expect(coverage()).toEqual(ref.coverage_calls[0]);
  await m.solve_for_fills([[50, 60, 70], [10, 20, 30]]);
  expect(coverage()).toEqual(ref.coverage_calls[1]);
  await m.solve_for_clipped_shapes([{ color: [9, 9, 9], geometry: { area: 0.0 } }, { color: [8, 8, 8] }],
    { scaleFactor: "bad" });
  expect(coverage()).toEqual(ref.coverage_calls[2]);
  // No fill at all: upstream does not call the dynamic solver.
  await m.solve_for_clipped_shapes([{ color: null, geometry: { area: 1.0 } }], { scaleFactor: 1.0 });
  expect(ref.coverage_calls).toHaveLength(3);
  expect(calls).toEqual(ref.coverage_calls);
  expectSnapshot(m, ref.initial);
});
