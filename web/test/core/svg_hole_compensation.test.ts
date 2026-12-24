// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares with core/svg_hole_compensation.py. Fixed before the first run:
 * - Replay (level E): the native calls recorded from Python must receive exactly the same
 *   arguments. Given their recorded results, every record, geometry and number has the same bits.
 * - Real svg-core WebAssembly: the same errors, number of holes, patch owners and fragments.
 *   Areas may differ by 1e-9 mm² plus 1e-9 relative.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloisonneHoleCompensationError } from "../../src/core/errors";
import {
  type HoleCompensationKernel, type Region, compensateSvgRegions, compensateSvgRegionsInDomain,
  validateSvgCompensationScope,
} from "../../src/core/svg_hole_compensation";
import { SvgCoordinateDomain } from "../../src/core/svg_coordinate_domain";
import { ImportError, ValueError } from "../../src/engine/errors";
import { box, initGeos, setPrecision } from "../../src/wasm/geos";
import * as svgCore from "../../src/wasm/svg_core";
import { number } from "../wasm/svg_core_cases";
import {
  type CompensationCase, type NativeCall, buildGeometry, digest, encode, loadAdapterFixture, nativePolygons,
} from "./svg_adapter_fixtures";

const fixture = loadAdapterFixture().compensation;

beforeAll(async () => {
  await initGeos();
  await svgCore.initSvgCore({ threads: 2 });
});
afterAll(() => svgCore.disposeSvgCore());

function replay(calls: NativeCall[]) {
  let next = 0;
  const take = (actual: Record<string, unknown>) => {
    const call = calls[next++];
    if (!call) throw new Error("unexpected native call");
    const { result, error, ...expected } = call;
    expect(digest(actual)).toBe(digest(expected));
    if (error !== undefined) throw new ValueError(error);
    return result!.map(nativePolygons);
  };
  const plain = (rings: readonly Float64Array[]) => rings.map((ring) => Array.from(ring));
  const kernel: HoleCompensationKernel = {
    findHolesMm: (rings, area, width) =>
      take({ call: "find", rings: plain(rings), area, width }) as ReturnType<typeof svgCore.findHolesMm>,
    projectRegionsToGrid: (regions, units) => take({ call: "project", regions: regions.map(plain), units }),
  };
  return { kernel, finished: () => next === calls.length };
}

function run(test: CompensationCase, native: HoleCompensationKernel | null) {
  const regions: Region[] = test.regions.map((region) => ({ ...region, geometry: buildGeometry(region.geometry) }));
  const silhouette = box(-5, -5, 5, 5);
  const options = { native, silhouette, maxHoleAreaMm2: number(test.area), maxHoleWidthMm: number(test.width) };
  const scaleFactor = number(test.scale);
  try {
    if (test.grid === null) {
      return { result: compensateSvgRegions(regions, { ...options, scaleFactor }), regions, silhouette };
    }
    const domain = new SvgCoordinateDomain({
      sourceGridSize: test.grid, sourceMmPerUnit: scaleFactor, sourceBbox: [0, 0, 99, 99],
    });
    for (const region of regions) region.geometry = setPrecision(region.geometry, domain.gridSize, "pointwise");
    return { result: compensateSvgRegionsInDomain(regions, { ...options, domain }), regions, silhouette };
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return { error: "ValueError", message: error.message };
  }
}

const owners = (patches: Region[]) =>
  patches.map((patch) => (patch.compensation_source as { source_list_index: number }).source_list_index);

describe("SVG hole compensation", () => {
  it.each(fixture.cases.map((test) => [test.name, test] as const))("replays %s exactly", (_, test) => {
    const { kernel, finished } = replay(test.calls);
    const actual = run(test, kernel);
    if ("error" in test.outcome) {
      expect(actual).toEqual(test.outcome);
      expect(finished()).toBe(true);
      return;
    }
    if (!actual.result) throw new Error(`unexpected ${actual.message}`);
    const { result, regions, silhouette } = actual;
    expect({
      regions: digest(result.regions), silhouette: digest(result.silhouette), patches: digest(result.patches),
      filled_holes: result.filledHoles, added_area_mm2: encode(result.addedAreaMm2),
      fragments: digest(result.unprintableFragments), owners: owners(result.patches),
      same_silhouette: result.silhouette === silhouette, same_regions: result.regions === regions,
    }).toEqual(test.outcome);
    expect(finished()).toBe(true);
  });

  it("gives the same decisions with svg-core WebAssembly", () => {
    for (const test of fixture.cases) {
      const actual = run(test, svgCore);
      if ("error" in test.outcome) {
        expect(actual, test.name).toEqual(test.outcome);
        continue;
      }
      if (!actual.result) throw new Error(`${test.name}: unexpected ${actual.message}`);
      const { result } = actual;
      expect(result.filledHoles, test.name).toBe(test.outcome.filled_holes);
      expect(owners(result.patches), test.name).toEqual(test.outcome.owners);
      expect(digest(result.unprintableFragments), test.name).toBe(test.outcome.fragments);
      const expectedArea = Buffer.from(test.outcome.added_area_mm2.slice(1), "hex").readDoubleBE();
      expect(Math.abs(result.addedAreaMm2 - expectedArea), test.name)
        .toBeLessThanOrEqual(1e-9 + Math.abs(expectedArea) * 1e-9);
      expect(result.silhouette.isValid, test.name).toBe(true);
    }
  });

  it("needs svg-core only when it is enabled", () => {
    const regions: Region[] = [{ geometry: box(0, 0, 5, 5) }];
    const options = { native: null, silhouette: box(0, 0, 5, 5), scaleFactor: 1 };
    expect(compensateSvgRegions(regions, { ...options, maxHoleAreaMm2: 0, maxHoleWidthMm: 0 }).regions).toBe(regions);
    expect(() => compensateSvgRegions(regions, options)).toThrow(new ImportError(
      "Install or rebuild lumina-svg-core with its SVG compensation extension " +
      "(_lumina_svg_compensation) before enabling source-SVG hole compensation."));
  });

  it("refuses cloisonné only when compensation is on", () => {
    const options = { imagePath: "a.svg", modelingMode: "vector", enableCloisonne: true };
    expect(() => validateSvgCompensationScope({ ...options, enabled: true })).toThrow(CloisonneHoleCompensationError);
    expect(() => validateSvgCompensationScope({ ...options, enabled: false })).not.toThrow();
  });

  it("checks the allowed input like Python", () => {
    for (const [enabled, imagePath, modelingMode, expected] of fixture.scope) {
      let message: string | null = null;
      try {
        validateSvgCompensationScope({ enabled, imagePath, modelingMode });
      } catch (error) {
        expect(error).toBeInstanceOf(ValueError);
        message = (error as Error).message;
      }
      expect(message, `${enabled} ${imagePath} ${modelingMode}`).toBe(expected);
    }
  });
});
