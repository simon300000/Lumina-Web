// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares the adapter with core/native_svg_adapter.py. Standard: exact (level E). Both adapters
 * receive the same native results, so every record, number and geometry must have the same bits,
 * and every fallback, error type, message and reason code must be the same.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NativeSvgInternalError, NativeSvgInvalidError } from "../../src/core/errors";
import {
  type NativeSvgModule, NativeSvgFallback, NativeSvgGeometry, analyzeNativeSvg, loadNativeModule,
  nativeBuildIdentity, nativeRuntimeIdentity,
} from "../../src/core/native_svg_adapter";
import { ImportError, MemoryError, OSError, RuntimeError, ValueError } from "../../src/engine/errors";
import { initGeos } from "../../src/wasm/geos";
import type { NativeResult } from "../../src/wasm/svg_core";
import * as svgCore from "../../src/wasm/svg_core";
import { type Cases, type Reference, SMALL, load, number } from "../wasm/svg_core_cases";
import {
  type Change, type ReferenceOutcome, digest, loadAdapterFixture, mutate, toNativeResult,
} from "./svg_adapter_fixtures";

const fixture = loadAdapterFixture().adapter;
const NO_BYTES = new Uint8Array(0);

beforeAll(() => initGeos());
afterAll(() => svgCore.disposeSvgCore());

function fakeModule(result: NativeResult): NativeSvgModule {
  return {
    SVG_CORE_VERSION: "0.3.5", RESULT_SCHEMA_VERSION: 4, svgCoreBuildIdentity: () => "test", analyzeSvg: () => result,
  };
}

function outcome(run: () => NativeSvgGeometry | NativeSvgFallback): ReferenceOutcome {
  let result: NativeSvgGeometry | NativeSvgFallback;
  try {
    result = run();
  } catch (error) {
    if (error instanceof NativeSvgInternalError || error instanceof NativeSvgInvalidError) {
      return { error: error.name, message: error.message, reason_code: error.reason_code };
    }
    if (error instanceof ValueError) return { error: "ValueError", message: error.message, reason_code: null };
    throw error;
  }
  if (result instanceof NativeSvgFallback) {
    return { fallback: result.reasonCode, native_version: result.nativeVersion };
  }
  const timings = Object.fromEntries(Object.entries(result.stageTimings).filter(([key]) =>
    !key.endsWith("_s") && !["native_build_identity", "native_extension_path", "native_replay_worker_count"].includes(key)));
  const domain = result.svgCoordinateDomain!;
  return {
    digest: {
      shape_data: digest(result.shapeData),
      clipped_shapes: digest(result.clippedShapes),
      silhouette: digest(result.silhouette),
      scale_factor: digest(result.scaleFactor),
      bbox: digest(result.bbox),
      fragments: digest(result.unprintableFragments),
      image_vectorizer_bounds: digest(result.imageVectorizerBounds),
      domain: digest({
        source_grid_size: domain.sourceGridSize, source_mm_per_unit: domain.sourceMmPerUnit,
        source_bbox: domain.sourceBbox, version: domain.version, frame_origin_mm: domain.frameOriginMm,
        frame_extent_mm: domain.frameExtentMm, source_viewport_bounds: domain.sourceViewportBounds,
      }),
      stage_timings: digest(timings),
    },
    timing_keys: Object.keys(result.stageTimings),
    shapes: result.shapeData.length,
    visible: result.clippedShapes.length,
  };
}

describe("native SVG adapter", () => {
  it("gives the same records, geometry, fallbacks and errors", () => {
    const reference = load<Reference>(SMALL, "darwin-arm64.json.gz").analyze;
    const cases = load<Cases>(SMALL, "cases.json.gz").analyze.filter((test) => test.id in fixture.cases);
    expect(cases.length).toBeGreaterThan(900);
    for (const test of cases) {
      const native = reference[test.id]!;
      if (!("result" in native)) throw new Error(`no native result for ${test.id}`);
      const actual = outcome(() => analyzeNativeSvg(
        NO_BYTES, number(test.width), number(test.tolerance),
        { native: fakeModule(toNativeResult(native.result)), expandStrokeToFill: test.strokes }));
      expect(actual, test.id).toEqual(fixture.cases[test.id]);
    }
  }, 120_000);

  it("rejects the same damaged native results", () => {
    expect(fixture.mutations.length).toBeGreaterThan(400);
    for (const { change, outcome: expected } of fixture.mutations) {
      const exact = change.map((value) =>
        // These integers are not exact after JSON.parse.
        change[1] === "coordinates" && value === 9007199254740992 ? value : value) as Change;
      const result = toNativeResult(fixture.mutation_base);
      mutate(result, exact);
      const actual = outcome(() => analyzeNativeSvg(
        NO_BYTES, 40, 0.02, { native: fakeModule(result), expandStrokeToFill: true }));
      expect(actual, JSON.stringify(change)).toEqual(expected);
    }
  }, 120_000);

  it("passes the document and the stroke policy to svg-core", () => {
    const calls: unknown[][] = [];
    const native: NativeSvgModule = {
      ...fakeModule(toNativeResult(fixture.mutation_base)),
      analyzeSvg: (...args) => {
        calls.push(args);
        return toNativeResult(fixture.mutation_base);
      },
    };
    const svg = new Uint8Array([1, 2]);
    analyzeNativeSvg(svg, 12.5, 0.03, { native, expandStrokeToFill: true });
    analyzeNativeSvg(svg, 12.5, 0.03, { native });
    expect(calls).toEqual([[svg, 12.5, 0.03, true], [svg, 12.5, 0.03, false]]);
  });

  it("uses the legacy parser when svg-core is unavailable", () => {
    expect(outcome(() => analyzeNativeSvg(NO_BYTES, 40, 0.02, { native: null }))).toEqual(fixture.unavailable);
    expect([nativeRuntimeIdentity(null), nativeBuildIdentity(null)]).toEqual(fixture.unavailable_identity);
  });

  it("never hides a failure during the analysis", () => {
    for (const error of [
      new MemoryError("std::bad_alloc"), new RuntimeError("x"), new ImportError("x"), new OSError("x"),
      new WebAssembly.RuntimeError("unreachable"), new RangeError("Maximum call stack size exceeded"),
    ]) {
      const native: NativeSvgModule = {
        ...fakeModule(toNativeResult(fixture.mutation_base)),
        analyzeSvg: () => {
          throw error;
        },
      };
      expect(() => analyzeNativeSvg(NO_BYTES, 40, 0.02, { native })).toThrow(error);
    }
  });

  it("only treats load failures as a missing module", async () => {
    await expect(loadNativeModule(0)).rejects.toThrow(RangeError);
    const native = await loadNativeModule(2);
    expect(native).not.toBeNull();
    expect(nativeRuntimeIdentity(native)).toEqual(["native", "0.3.5", 4]);
    expect(nativeBuildIdentity(native)).toBe(svgCore.svgCoreBuildIdentity());
  });

  it("restores the working grid after deserialization", () => {
    const result = analyzeNativeSvg(NO_BYTES, 40, 0.02, {
      native: fakeModule(toNativeResult(fixture.mutation_base)), expandStrokeToFill: true,
    }) as NativeSvgGeometry;
    const restored = NativeSvgGeometry.restore({ ...result });
    expect(digest(restored.clippedShapes)).toBe(digest(result.clippedShapes));
    expect(digest(restored.shapeData)).toBe(digest(result.shapeData));
    expect(restored.geometryBackend).toBe("native");
  });
});
