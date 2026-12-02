// SPDX-License-Identifier: AGPL-3.0-only
// core/gradient_group_analyzer.py against upstream (tests/fixtures/gradient_groups, gen_gradient_groups.py).
//
// Rules, written before the port:
// - Everything is E: the JSON of the groups (indices, counts, colours, bboxes, centroids, breakdowns and
//   their order), the region id map, the remap plan and its order, errors and their texts.
// - Lab uses OpenCV's float32 cvtColor, like material_color_solver.rgb_to_lab; regions use OpenCV's
//   connectedComponentsWithStats. Both are the shared WASM build. These tests need build/wasm/opencv.
import { describe, expect, it } from "vitest";
import {
  GradientGroupAnalysisParams, REGION_ID_ENCODING_MULTIPLIER, analyzeGradientGroups,
  analyzeGradientGroupsWithRegionIdMap, buildBandingRemapPlan, gradientGroupsToJson,
  orderRegionsBySpatialAdjacency,
} from "../../src/core/gradient_group_analyzer.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";
import { readFileSync } from "node:fs";
import { loadNpz } from "../../src/lib/npy.ts";
import { type JsonValue, pyJsonLoads } from "../../src/lib/python_json.ts";

type Json = any;

const root = new URL("../../../tests/fixtures/gradient_groups/", import.meta.url);
const text = readFileSync(new URL("cases.json", root), "utf8");
const index: Json = JSON.parse(text);
// JSON.parse puts keys made of digits first, so the remap plans are read again with their order.
const remaps = (pyJsonLoads(text, { objectPairsHook: (pairs) => new Map(pairs) as unknown as JsonValue }) as Json)
  .get("cases").map((entry: Map<string, Json>) => [...(entry.get("remap") ?? new Map()).entries()]);
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const cv = await loadOpenCV();

function image(name: string) {
  const matched = arrays.get(`${name}_matched`) as Json;
  const quantized = arrays.get(`${name}_quantized`) as Json;
  const mask = arrays.get(`${name}_mask`) as Json;
  const [height, width] = matched.shape;
  return {
    matchedRgb: { data: matched.data as Uint8Array, height, width, channels: matched.shape[2] ?? 1 },
    quantizedRgb: { data: quantized.data as Uint8Array, height: quantized.shape[0], width: quantized.shape[1], channels: 3 },
    maskSolid: { data: Uint8Array.from(mask.data as ArrayLike<number>), height: mask.shape[0], width: mask.shape[1] },
  };
}

describe("gradient groups", () => {
  it("uses upstream's encoding", () => {
    expect(REGION_ID_ENCODING_MULTIPLIER).toBe(index.multiplier);
  });

  const rows = index.cases.filter((entry: Json) => "image" in entry)
    .map((entry: Json) => [`${entry.image} ${JSON.stringify(entry.params)}`, entry]) as [string, Json][];
  it.each(rows)("analyzes %s", async (_, entry) => {
    const params = new GradientGroupAnalysisParams(entry.params);
    const analysis = await analyzeGradientGroupsWithRegionIdMap({ ...image(entry.image), params, cv });
    expect(JSON.parse(JSON.stringify(gradientGroupsToJson(analysis.groups)))).toEqual(entry.groups);
    expect([...buildBandingRemapPlan(analysis.groups)]).toEqual(remaps[index.cases.indexOf(entry)]);
    const expected = arrays.get(entry.region_id_map) as Json;
    expect(analysis.regionIdMap).toBeInstanceOf(Uint32Array);
    expect(Array.from(analysis.regionIdMap)).toEqual(Array.from(expected.data as ArrayLike<number>));
    const groups = await analyzeGradientGroups({ ...image(entry.image), params, cv });
    expect(gradientGroupsToJson(groups)).toEqual(gradientGroupsToJson(analysis.groups));
  });

  it("rejects wrong shapes", async () => {
    const base = image("ramp_edge");
    const { height, width } = base.matchedRgb;
    const changes: Record<string, Json> = {
      matched_2d: { matchedRgb: { ...base.matchedRgb, channels: 1, data: new Uint8Array(height * width) } },
      matched_4: { matchedRgb: { ...base.matchedRgb, channels: 4, data: new Uint8Array(height * width * 4) } },
      quantized: { quantizedRgb: { ...base.quantizedRgb, height: height - 1, data: new Uint8Array((height - 1) * width * 3) } },
      mask: { maskSolid: { ...base.maskSolid, width: width - 1, data: new Uint8Array(height * (width - 1)) } },
    };
    for (const entry of index.cases.filter((item: Json) => "shape_error" in item)) {
      const outcome = await analyzeGradientGroups({ ...base, ...changes[entry.shape_error], cv })
        .then(() => null, (error: Error) => ({ type: error.name, message: error.message }));
      expect([entry.shape_error, outcome]).toEqual([entry.shape_error, entry.error]);
    }
  });

  it("validates parameters", () => {
    for (const { params, error } of index.invalid_params) {
      let outcome: Json = null;
      try {
        new GradientGroupAnalysisParams(params);
      } catch (caught) {
        outcome = { type: (caught as Error).name, message: (caught as Error).message };
      }
      expect(outcome).toEqual(error);
    }
  });

  it("orders regions by spatial adjacency, with upstream's ties", () => {
    for (const { regions, order } of index.order) {
      const raw = regions.map(([count, centroid]: Json, i: number) => ({
        region_index: i + 1, pixel_count: count, bbox: [0, 0, 1, 1], centroid, material_breakdown: [],
      }));
      expect(orderRegionsBySpatialAdjacency(raw).map((region) => region.region_index)).toEqual(order);
    }
  });
});
