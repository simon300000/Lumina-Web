// SPDX-License-Identifier: AGPL-3.0-only

/**
 * NumPy sums in native_svg_adapter.py and svg_hole_compensation.py. The rules and references
 * (tools/oracle/gen_svg_adapter_sums.py) were committed in 8e6c5c20, before the port was changed:
 * decisions, error types, messages, reason codes, and the points and their order are all E.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { NativeSvgInternalError, NativeSvgInvalidError } from "../../src/core/errors";
import { type NativeSvgModule, analyzeNativeSvg } from "../../src/core/native_svg_adapter";
import { type HoleCompensationKernel, compensateSvgRegions } from "../../src/core/svg_hole_compensation";
import { ValueError } from "../../src/engine/errors";
import { addReduceat } from "../../src/lib/np_reduce";
import { Polygon, initGeos } from "../../src/wasm/geos";
import { SMALL, load } from "../wasm/svg_core_cases";
import type { ReferenceAnalysis, ReferenceCollection } from "../wasm/svg_core_compare";
import { toNativeResult } from "./svg_adapter_fixtures";

type StoredCollection = Omit<ReferenceCollection, "rgba_f64" | "contributor_weights"> & {
  rgba_f64: string[];
  contributor_weights: string[];
};

const fixture = load<{
  numpy: string;
  reduceat: { name: string; shape: [number, number]; starts: number[]; values: string[]; result: string[] }[];
  decisions: { name: string; raw: StoredCollection; visible: StoredCollection; error: [string, string, string | null] | null }[];
  rings: { points: number; scale: number; order_depends_on_sum: boolean; ring: string[]; output: string[] }[];
}>(SMALL, "sums.json.gz");

const number = (hex: string): number => Buffer.from(hex, "hex").readDoubleBE();
const hex = (value: number): string => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return bytes.toString("hex");
};

beforeAll(() => initGeos());

function decide(raw: StoredCollection, visible: StoredCollection): [string, string, string | null] | null {
  const collection = (c: StoredCollection): ReferenceCollection => ({
    ...c, rgba_f64: c.rgba_f64.map(number), contributor_weights: c.contributor_weights.map(number),
  });
  const outline: ReferenceCollection = {
    coordinates: [0, 0, 5, 0, 5, 5, 0, 5, 0, 0], ring_offsets: [0, 5], polygon_offsets: [0, 1],
    geometry_offsets: [0, 1], hole_parent: [-1], rgba: [0, 0, 0, 255], rgba_f64: [0, 0, 0, 1],
    draw_indices: [0], source_indices: [0], source_kinds: [0], contributor_offsets: [0, 1],
    contributor_draw_indices: [0], contributor_source_indices: [0], contributor_source_kinds: [0],
    contributor_weights: [1], counts: [1, 1, 0],
  };
  const analysis: ReferenceAnalysis = {
    status: "supported", reason_code: "", schema_version: 4, image_vectorizer_origin: false,
    input_paint_count: raw.counts[0]!, scale_factor: 1, grid_to_source_unit: 0.5,
    max_flattening_error_mm: 0, max_quantization_error_mm: 0,
    bbox: [0, 0, 99, 9], viewport_bounds: [0, 0, 99, 9],
    raw: collection(raw), visible: collection(visible), silhouette: outline,
    fragments: {
      count: 0, reason_codes: [], reason_ids: [], rgba: [], rgba_f64: [], draw_indices: [],
      source_indices: [], source_kinds: [], subpath_indices: [],
    },
  };
  const native: NativeSvgModule = {
    SVG_CORE_VERSION: "0.3.5", RESULT_SCHEMA_VERSION: 4, svgCoreBuildIdentity: () => "test",
    analyzeSvg: () => toNativeResult(analysis),
  };
  try {
    analyzeNativeSvg(new Uint8Array(0), 100, 0.02, { native, expandStrokeToFill: true });
    return null;
  } catch (error) {
    if (error instanceof NativeSvgInternalError || error instanceof NativeSvgInvalidError) {
      return [error.name, error.message, error.reason_code];
    }
    if (error instanceof ValueError) return ["ValueError", error.message, null];
    throw error;
  }
}

describe("NumPy sums", () => {
  // Added after the port used addReduceat(). It compares the references above with all bits.
  it("gives the same bits for add.reduceat", () => {
    const results = fixture.reduceat.map((test) => [test.name, Array.from(
      addReduceat(Float64Array.from(test.values, number), test.starts, test.shape[1]), hex)]);
    expect(results.length).toBe(51);
    expect(results.flatMap(([, values]) => values).length).toBe(453);
    expect(results).toEqual(fixture.reduceat.map((test) => [test.name, test.result]));
  });

  it.each(["weights", "rgb", "special", "several"])("makes the same %s decisions", (group) => {
    const cases = fixture.decisions.filter((test) => test.name.startsWith(`${group}/`));
    expect(cases.length).toBeGreaterThan(4);
    const different = cases.flatMap((test) => {
      const actual = decide(test.raw, test.visible);
      return JSON.stringify(actual) === JSON.stringify(test.error) ? [] : [test.name];
    });
    expect(different).toEqual([]);
  }, 60_000);

  it("gives hole compensation the same points in the same order", () => {
    expect(fixture.rings.filter((test) => test.order_depends_on_sum).length).toBe(60);
    const different = fixture.rings.flatMap((test, index) => {
      let captured: readonly Float64Array[] = [];
      const native: HoleCompensationKernel = {
        findHolesMm: (rings) => {
          captured = rings;
          return [[], []];
        },
        projectRegionsToGrid: () => {
          throw new Error("not expected");
        },
      };
      const polygon = new Polygon(Float64Array.from(test.ring, number));
      compensateSvgRegions([{ geometry: polygon }], { native, silhouette: polygon, scaleFactor: test.scale });
      const actual = Array.from(captured[0] ?? [], hex);
      return JSON.stringify(actual) === JSON.stringify(test.output) ? [] : [`${index}: ${test.points} points`];
    });
    expect(different).toEqual([]);
  });
});
