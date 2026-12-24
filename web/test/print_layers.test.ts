// SPDX-License-Identifier: AGPL-3.0-only
// Compares core/print_layers.ts, isFiveColorExtendedMode, shouldMirrorVectorExport and
// cloisonneWireWidthLimits with Python
// (tests/fixtures/print_layers, from tools/oracle/gen_print_layers.py). Tolerance: exact, also the error texts.
import { describe, expect, test } from "vitest";
import { cloisonneWireWidthLimits } from "../src/config/printer_config.ts";
import { isFiveColorExtendedMode } from "../src/core/color_modes.ts";
import {
  backingLayers,
  backingThicknessMm,
  compatibleBackingLayerHeightMm,
  magnetLayerCounts,
  minimumMagnetBackingMm,
  reliefLayerCounts,
  resolveCoatingHeightMm,
  resolveExportPlan,
  resolveVectorLineWidthMm,
} from "../src/core/print_layers.ts";
import { shouldMirrorVectorExport } from "../src/core/svg_coordinate_domain.ts";
import { fixtureText } from "./support/threemf.ts";

const cases = JSON.parse(fixtureText("print_layers/cases.json"));

const camel = (value: any): any =>
  Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), item]));

function attempt(run: () => unknown): unknown {
  try {
    return { value: run() };
  } catch (error) {
    return { error: [(error as Error).name, (error as Error).message] };
  }
}

describe("print_layers", () => {
  test("backing, relief, magnet and coating quantization", () => {
    for (const [thickness, height, layers, mm] of cases.backing) {
      expect([thickness, height, backingLayers(thickness, height), backingThicknessMm(thickness, height)])
        .toEqual([thickness, height, layers, mm]);
    }
    const { heights, float64, float32 } = cases.relief;
    for (const [height, expected] of Object.entries(float64)) {
      expect([...reliefLayerCounts(Float64Array.from(heights), Number(height))]).toEqual(expected);
    }
    for (const [height, expected] of Object.entries(float32)) {
      expect([...reliefLayerCounts(Float32Array.from(heights), Number(height))]).toEqual(expected);
    }
    for (const [thickness, height, counts, minimum] of cases.magnets) {
      expect(magnetLayerCounts(thickness, height)).toEqual(counts);
      const magnets = [{ thickness_mm: 0.5 }, { thickness_mm: thickness }];
      expect(minimumMagnetBackingMm(magnets, { layerHeightMm: height })).toBe(minimum);
    }
    for (const [value, expected] of cases.coating) expect([value, resolveCoatingHeightMm(value)]).toEqual([value, expected]);
  });

  test("compatible backing layer height", () => {
    for (const { options, expected } of cases.compatible) {
      const input = camel(options);
      if (input.baseHeightMm === null) input.baseHeightMm = NaN;
      expect(compatibleBackingLayerHeightMm(input), JSON.stringify(options)).toBe(expected);
    }
  });

  test("line width, 5-Color Extended and cloisonné wire limits", () => {
    for (const [nozzle, expected] of cases.line_width) expect(resolveVectorLineWidthMm(nozzle)).toBe(expected);
    for (const [mode, source, expected] of cases.five_color) expect(isFiveColorExtendedMode(mode, source)).toBe(expected);
    for (const [width, nozzle, expected] of cases.wire_width) {
      expect(attempt(() => cloisonneWireWidthLimits(width, nozzle))).toEqual(expected);
    }
  });

  test("mirroring of vector exports", () => {
    for (const [structure, color, faceOrientation, enableRelief, materialSource, expected] of cases.mirror) {
      expect(shouldMirrorVectorExport(structure, color, { faceOrientation, enableRelief, materialSource })).toBe(expected);
    }
  });

  test("export plans", () => {
    for (const { params, line_width: vectorLineWidth, expected } of cases.plans) {
      const actual = attempt(() => {
        const plan = resolveExportPlan(params);
        return {
          ...plan,
          structure: [plan.structure.mode, plan.structure.face],
          mirrorSingleSided: plan.mirrorSingleSided,
          opticalLayers: plan.opticalLayers,
          settings: plan.layerSettings({ vectorLineWidth }),
          metadata: plan.meshMetadata(),
        };
      });
      const wanted = "error" in expected ? expected : { value: { ...camel(expected.value), backing: camel(expected.value.backing) } };
      expect(actual, JSON.stringify(params)).toEqual(wanted);
    }
  });
});
