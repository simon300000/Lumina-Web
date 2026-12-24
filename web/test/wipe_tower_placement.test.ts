// SPDX-License-Identifier: AGPL-3.0-only
// Compares core/wipe_tower_placement.ts with upstream Python (tools/oracle/gen_wipe_tower.py)
// and ports upstream/tests/test_wipe_tower_placement_unit.py.
//
// Tolerances:
// - booleans, reason/warning codes, wall types, nulls and the chosen candidate: exact;
// - coordinates, sizes and depths: exact (float64_basic_ops in tests/fixtures/tolerances.json), except
//   layouts with a rotated tower, which use sin/cos: <= 1e-12 absolute or relative (float64_math_functions).
//   The first version of this test allowed 1e-9; it was tightened when tolerances.json was added.
// - pyHypot against math.hypot: exact.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  Rect,
  WIPE_TOWER_MANUAL_WARNING_CODE,
  type EstimateWipeTowerDepthOptions,
  type Polygon2D,
  type WipeTowerPlacementRequest,
  type WipeTowerPlacementRequestInit,
  type WipeTowerPlacementResult,
  createWipeTowerPlacementRequest,
  estimateRequestTowerDepth,
  estimateWipeTowerDepth,
  placeModelAroundFixedTower,
  pyHypot,
  solveWipeTowerPlacement,
  towerFootprintDimensions,
  widthCanStillWin,
} from "../src/core/wipe_tower_placement.ts";

const MATH_FUNCTION_TOLERANCE = 1e-12;

const load = (path: string): any =>
  JSON.parse(readFileSync(new URL(`../../tests/${path}`, import.meta.url), "utf8"));

const camelCase = (name: string): string =>
  name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

const camelKeys = (value: Record<string, unknown>): any =>
  Object.fromEntries(Object.entries(value).map(([key, item]) => [camelCase(key), item]));

/** Differences between a ported value and the reference, under the tolerances above. */
function differences(actual: unknown, expected: unknown, path = "", tolerance = 0): string[] {
  const value = actual instanceof Rect
    ? [actual.left, actual.bottom, actual.right, actual.top]
    : actual;
  if (Array.isArray(expected) && Array.isArray(value) && expected.length === value.length) {
    return expected.flatMap((item, index) => differences(value[index], item, `${path}[${index}]`, tolerance));
  }
  const equal = typeof expected === "number" && typeof value === "number"
    ? value === expected || Math.abs(value - expected) <= tolerance * Math.max(1, Math.abs(expected))
    : value === expected;
  return equal ? [] : [`${path}: ${JSON.stringify(value)} != ${JSON.stringify(expected)}`];
}

function layoutDifferences(layout: any): string[] {
  const init = camelKeys(layout.request);
  const { left, bottom, right, top } = layout.request.model_bounds;
  const request = createWipeTowerPlacementRequest({
    ...init,
    modelBounds: new Rect(left, bottom, right, top),
  });
  const depth = estimateRequestTowerDepth(request, request.towerWidth);
  const results = { expected: solveWipeTowerPlacement(request), fixed_tower: placeModelAroundFixedTower(request) };
  const tolerance = request.towerRotation === 0 ? 0 : MATH_FUNCTION_TOLERANCE;
  return [
    ...differences(depth, layout.estimated_depth, "depth", tolerance),
    ...differences(towerFootprintDimensions(request, request.towerWidth, depth), layout.footprint, "footprint", tolerance),
    ...Object.entries(results).flatMap(([name, result]) =>
      Object.entries(camelKeys(layout[name])).flatMap(([key, expected]) =>
        differences(result[key as keyof WipeTowerPlacementResult], expected, `${name}.${key}`, tolerance))),
  ].map((difference) => `${layout.name} ${difference}`);
}

describe("reference data", () => {
  test("layouts", () => {
    const layouts: any[] = load("fixtures/wipe_tower/layouts.json");
    expect(layouts.length).toBeGreaterThan(400);
    expect(layouts.flatMap(layoutDifferences)).toEqual([]);
  }, 120_000);

  const stress = "local-data/wipe_tower/layouts.json";
  test.runIf(existsSync(new URL(`../../tests/${stress}`, import.meta.url)))("stress layouts", () => {
    expect(load(stress).flatMap(layoutDifferences)).toEqual([]);
  }, 600_000);

  test("depths", () => {
    const cases: any[] = load("fixtures/wipe_tower/depths.json");
    expect(cases.flatMap((item, index) => differences(
      estimateWipeTowerDepth(camelKeys(item.options)), item.expected, String(index),
    ))).toEqual([]);
  });

  test("hypot matches CPython exactly", () => {
    const cases: [number, number, number][] = load("fixtures/wipe_tower/hypot.json");
    expect(cases.filter(([x, y, expected]) => !Object.is(pyHypot(x, y), expected))).toEqual([]);
    expect(pyHypot(-Infinity, NaN)).toBe(Infinity);
    expect(pyHypot(NaN, 1)).toBeNaN();
    expect(pyHypot(1, NaN)).toBeNaN();
  });
});

// ---------------------------------------------------------------------------
// Ported from upstream/tests/test_wipe_tower_placement_unit.py
// ---------------------------------------------------------------------------

const rectangle = (left: number, bottom: number, right: number, top: number): Polygon2D =>
  [[left, bottom], [right, bottom], [right, top], [left, top]];

function makeRequest({
  modelSize = [100, 100],
  bedSize = [180, 180],
  ...changes
}: Partial<WipeTowerPlacementRequestInit> & {
  modelSize?: [number, number];
  bedSize?: [number, number];
} = {}): WipeTowerPlacementRequest {
  return createWipeTowerPlacementRequest({
    printableArea: rectangle(0, 0, ...bedSize),
    bedExclusions: [],
    extruderPrintableAreas: [],
    modelBounds: new Rect(0, 0, ...modelSize),
    modelHeight: 2,
    modelBrim: 5,
    materialCount: 4,
    layerHeight: 0.08,
    nozzleDiameter: 0.4,
    purgeVolume: 140,
    towerX: 5,
    towerY: 145,
    towerWidth: 170,
    towerRotation: 0,
    towerBrim: 3,
    ...changes,
  });
}

function expectSafe(result: WipeTowerPlacementResult): void {
  expect(result.requiresManualAdjustment).toBe(false);
  expect(result.modelOuterBounds.intersectionArea(result.towerOuterBounds)).toBeCloseTo(0, 9);
  expect(result.modelOuterBounds.width).toBeGreaterThan(0);
  expect(result.modelOuterBounds.height).toBeGreaterThan(0);
}

describe("upstream unit tests", () => {
  test.each([2, 4, 6])("every physical tool transition reserves custom ramming (%i)", (extruderCount) => {
    const options: EstimateWipeTowerDepthOptions = {
      width: 30, modelHeight: 0.24, materialCount: 4, layerHeight: 0.08,
      nozzleDiameter: 0.4, purgeVolume: 30, cyclicToolchanges: true, extruderCount,
    };
    const ordinary = estimateWipeTowerDepth(options);
    const filamentChangeVolume = 100 * Math.PI * 1.75 ** 2 / 4;
    const withRamming = estimateWipeTowerDepth({ ...options, filamentChangeVolume });
    expect((withRamming - ordinary) * 30 * 0.08).toBeGreaterThanOrEqual(4 * filamentChangeVolume);
    expect(estimateWipeTowerDepth({ ...options, extruderCount: 1, filamentChangeVolume })).toBe(ordinary);
  });

  test("four-nozzle ramming reserves the native squared body", () => {
    const request = makeRequest({
      bedSize: [256, 256], modelSize: [6, 6], towerWidth: 30, purgeVolume: 30, modelHeight: 0.24,
      extruderCount: 4, cyclicToolchanges: true, towerSquareRibBody: true,
      towerInfillSpacingRatio: 1.65, filamentChangeVolume: 100 * Math.PI * 1.75 ** 2 / 4,
    });
    const depth = estimateRequestTowerDepth(request, request.towerWidth);
    const [width, height] = towerFootprintDimensions(request, request.towerWidth, depth);
    expect(width).toBeGreaterThanOrEqual(156.5);
    expect(height).toBeGreaterThanOrEqual(156.5);
  });

  test.each([
    { bedSize: [256, 256], modelSize: [188, 260] },
    { bedSize: [180, 180], modelSize: [100, 185] },
    { bedSize: [220, 200], modelSize: [225, 100] },
  ] as { bedSize: [number, number]; modelSize: [number, number] }[])(
    "an oversized model envelope is not a tower search failure ($modelSize)",
    ({ bedSize, modelSize }) => {
      const result = solveWipeTowerPlacement(makeRequest({ bedSize, modelSize }));
      expect(result.reason).toBe("model_envelope_exceeds_printable_bounds");
      expect(result.modelBounds.width).toBeCloseTo(modelSize[0], 9);
      expect(result.modelBounds.height).toBeCloseTo(modelSize[1], 9);
      expect(result.placementAvailable).toBe(false);
      expect(result.warningCode).toBe(WIPE_TOWER_MANUAL_WARNING_CODE);
    },
  );

  test.each([[[188, 250.7]], [[250.7, 188]]] as [[number, number]][])(
    "a brim estimate does not discard a valid side strip (%j)",
    (modelSize) => {
      const request = makeRequest({
        bedSize: [256, 256], modelSize, materialCount: 7, purgeVolume: 45, modelHeight: 0.8,
        towerWidth: 35, towerInfillSpacingRatio: 1.5, towerSquareRibBody: true, towerRibWidth: 8,
        towerWallTypes: ["rib", "rectangle"],
      });
      const result = solveWipeTowerPlacement(request);
      expect(result.placementAvailable).toBe(true);
      expect(result.modelBrimRequiresReview).toBe(true);
      expect(result.requiresManualAdjustment).toBe(true);
      expect(result.towerWallType).toBe("rectangle");
      for (const bounds of [result.modelBounds.expanded(request.edgeClearance), result.towerOuterBounds]) {
        expect(Math.min(bounds.left, bounds.bottom)).toBeGreaterThanOrEqual(0);
        expect(Math.max(bounds.right, bounds.top)).toBeLessThanOrEqual(256);
      }
      expect(result.modelOuterBounds.intersectionArea(result.towerOuterBounds)).toBe(0);
    },
  );

  test.each([0, 6, -6])("a native rib tower reserves its wall overhang (%i)", (towerExtraRibLength) => {
    const result = solveWipeTowerPlacement(makeRequest({
      bedSize: [256, 256], modelSize: [18.6, 13.2], towerWidth: 30, materialCount: 8, purgeVolume: 45,
      modelHeight: 1.2, nozzleDiameter: 0.6, towerInfillSpacingRatio: 1.5, towerRibWidth: 8,
      towerExtraRibLength,
    }));
    expectSafe(result);
    const margin = 3 + 2 + 4 + Math.max(0, towerExtraRibLength) / 2;
    expect(result.towerOuterBounds).toEqual(result.towerBounds.expanded(margin));
  });

  test("a disabled rib wall leaves the rectangle layout unchanged", () => {
    const request = makeRequest({ purgeVolume: 45 });
    expect(solveWipeTowerPlacement(request)).toEqual(
      solveWipeTowerPlacement({ ...request, towerRibWidth: 0, towerExtraRibLength: 100 }),
    );
  });

  test.each([8, 0])("a Bambu-style rib tower is squared before placement (rib %i)", (towerRibWidth) => {
    const request = makeRequest({
      bedSize: [256, 256], modelSize: [18.6, 13.2], towerWidth: 30, materialCount: 8, purgeVolume: 45,
      modelHeight: 1.2, nozzleDiameter: 0.6, towerInfillSpacingRatio: 1.5, towerRibWidth,
      towerSquareRibBody: true,
    });
    const [width, depth] = towerFootprintDimensions(request, 30, 229.125);
    expect(width).toBeCloseTo(83.25, 9);
    expect(depth).toBeGreaterThanOrEqual(83.25);
    const result = solveWipeTowerPlacement(request);
    expectSafe(result);
    expect(result.towerX + 60.215549).toBeLessThanOrEqual(256);
    expect(result.towerY + 58.41137).toBeLessThanOrEqual(256);
    expect(result.towerOuterBounds.right).toBeLessThanOrEqual(256);
    expect(result.towerOuterBounds.top).toBeLessThanOrEqual(256);
  });

  test("estimated depth reserves discrete paths and block walls", () => {
    const options = {
      modelHeight: 2, materialCount: 4, layerHeight: 0.08, nozzleDiameter: 0.4, purgeVolume: 140,
    };
    const long = estimateWipeTowerDepth({ ...options, width: 200 });
    expect(estimateWipeTowerDepth({ ...options, width: 35 })).toBeGreaterThan(long);
    expect(long).toBeGreaterThanOrEqual(5);
    expect(estimateWipeTowerDepth({
      width: 22, modelHeight: 1.2, materialCount: 4, layerHeight: 0.08, nozzleDiameter: 0.4,
      purgeVolume: 45, towerInfillSpacingRatio: 1.5,
    })).toBeCloseTo(126.5, 9);
  });

  test("tower depth budgets the largest reachable destinations once each", () => {
    const settings = {
      width: 21, modelHeight: 0.24, materialCount: 4, layerHeight: 0.1,
      nozzleDiameter: 0.4, purgeVolume: 45, extruderCount: 4,
    };
    const even = estimateWipeTowerDepth(settings);
    const mixed = estimateWipeTowerDepth({ ...settings, toolPurgeVolumes: [45, 90, 45, 90] });
    expect(mixed - even).toBeCloseTo(2 * 45 * 0.5, 9);
    expect(estimateWipeTowerDepth({ ...settings, toolPurgeVolumes: [45, 45, 45, 45] })).toBeCloseTo(even, 9);
  });

  test("auto layout replans the tower even when the template layout is safe", () => {
    const request = makeRequest({
      bedSize: [256, 256], towerX: 18.5216, towerY: 214.154, towerWidth: 220,
    });
    const result = solveWipeTowerPlacement(request);
    expect(result.adapted).toBe(true);
    expect(result.reason).toMatch(/^adapted_(top|bottom|right|left)$/);
    expect(result.modelTranslation).toEqual([78, 78]);
    expectSafe(result);
  });

  test("a locked model translation preserves batch coordinates", () => {
    const request = makeRequest({
      bedSize: [350, 320], towerX: 80, towerY: 250, towerWidth: 230,
      modelBounds: new Rect(100, 50, 110, 58), modelTranslationLocked: true,
    });
    const result = solveWipeTowerPlacement(request);
    expect(result.modelTranslation).toEqual([0, 0]);
    expect(result.modelBounds).toEqual(request.modelBounds);
    expectSafe(result);
  });

  test("a bed exclusion forces a new layout", () => {
    const result = solveWipeTowerPlacement(makeRequest({
      modelSize: [80, 80], bedExclusions: [rectangle(0, 140, 180, 180)],
    }));
    expect(result.adapted).toBe(true);
    expect(result.towerOuterBounds.bottom).toBeLessThan(140);
    expectSafe(result);
  });

  test("an impossible layout keeps the model scale and needs manual adjustment", () => {
    const result = solveWipeTowerPlacement(makeRequest({
      modelSize: [179, 179], towerX: 7.45573, towerY: 219.877, towerWidth: 240,
    }));
    expect(result.requiresManualAdjustment).toBe(true);
    expect(result.warningCode).toBe("wipe_tower_manual_adjustment_required");
    expect(result.modelBounds.width).toBeCloseTo(179, 9);
    expect(result.modelBounds.height).toBeCloseTo(179, 9);
    expect(result.towerWidth).toBeGreaterThan(0);
  });

  test("a width can still win until a better rank is proven", () => {
    expect(widthCanStillWin(null, { widthRank: 40, clearanceRank: 1 })).toBe(true);
    expect(widthCanStillWin([3, 0], { widthRank: 3, clearanceRank: 0 })).toBe(true);
    expect(widthCanStillWin([3, 1], { widthRank: 2, clearanceRank: 1 })).toBe(true);
    expect(widthCanStillWin([3, 0], { widthRank: 3, clearanceRank: 1 })).toBe(false);
    expect(widthCanStillWin([3, 0], { widthRank: 4, clearanceRank: 0 })).toBe(false);
  });

  test("rectangle bounds must be ordered", () => {
    expect(() => new Rect(1, 0, 0, 1)).toThrow("rectangle bounds must be ordered");
  });
});
