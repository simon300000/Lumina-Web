// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact (strings and key order), against
// tests/fixtures/machine_registry/process_overlay_cases.json from tools/oracle/gen_machine_registry.py.
import { describe, expect, it, vi } from "vitest";
import { expectOutcome, fixtureLoads } from "./support/threemf.ts";
import { deepcopyJson } from "../src/lib/py_builtins.ts";
import { pyJsonDumps } from "../src/lib/python_json.ts";

vi.mock("../src/utils/fatcat_metadata.ts", async (original) => ({
  ...(await original<typeof import("../src/utils/fatcat_metadata.ts")>()),
  nativeProjectSourceCatalog: () => ({ sources: [] }),
}));

const {
  LUMINA_PROJECT_PRESET_NAME, PROTECTED_LUMINA_PROCESS_SETTINGS, alignNativeInitialLayerInfillWidth,
  applyNativePostComposeSettings, buildLuminaProcessSettings, disableBambuMixedColorSublayer, mergeLuminaProcessSettings,
  stripNativePostComposeSettings,
} = await import("../src/core/machine_process_overlay.ts");

const cases = fixtureLoads("machine_registry/process_overlay_cases.json");

describe("machine process overlay", () => {
  it("constants", () => {
    expect(LUMINA_PROJECT_PRESET_NAME).toBe(cases.presetName);
    expect(pyJsonDumps(PROTECTED_LUMINA_PROCESS_SETTINGS)).toBe(pyJsonDumps(cases.protected));
  });

  it("buildLuminaProcessSettings", () => {
    expect(cases.build.length).toBeGreaterThan(100);
    for (const item of cases.build) {
      const { settings, nozzleSize, slicerId, aliases } = item.args;
      expectOutcome(
        () => buildLuminaProcessSettings(settings, { nozzleSize, slicerId, aliases }),
        item,
        `build ${pyJsonDumps(item.args)}`,
      );
    }
  });

  it("mergeLuminaProcessSettings", () => {
    for (const item of cases.merge) {
      const { defaults, requested, aliases } = item.args;
      expectOutcome(
        () => mergeLuminaProcessSettings(defaults, requested, { aliases }),
        item,
        `merge ${pyJsonDumps(item.args)}`,
      );
    }
  });

  it("stripNativePostComposeSettings", () => {
    for (const item of cases.strip) expectOutcome(() => stripNativePostComposeSettings(item.settings), item, `strip ${pyJsonDumps(item.settings)}`);
  });

  // These functions change the project in place.
  it.each([
    ["apply", (project: any, item: any) => applyNativePostComposeSettings(project, item.settings, item.slicer)],
    ["alignInfillWidth", (project: any, item: any) => alignNativeInitialLayerInfillWidth(project, item.nozzle, item.slicer)],
    ["mixedSublayer", (project: any, item: any) => disableBambuMixedColorSublayer(project, item.slicer)],
  ])("%s changes the composed project like Python", (group, run) => {
    expect(cases[group].length).toBeGreaterThan(20);
    for (const item of cases[group]) {
      expectOutcome(() => {
        const project = deepcopyJson(item.project);
        run(project, item);
        return project;
      }, item, `${group} ${pyJsonDumps(item)}`);
    }
  });
});
