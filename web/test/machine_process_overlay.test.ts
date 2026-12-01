// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact (strings and key order), against
// tests/fixtures/machine_registry/process_overlay_cases.json from tools/oracle/gen_machine_registry.py.
import { describe, expect, it, vi } from "vitest";
import { expectOutcome, fixtureLoads } from "./support/threemf.ts";
import { pyJsonDumps } from "../src/lib/python_json.ts";

vi.mock("../src/utils/fatcat_metadata.ts", () => ({ nativeProjectSourceCatalog: () => ({ sources: [] }) }));

const {
  LUMINA_PROJECT_PRESET_NAME, PROTECTED_LUMINA_PROCESS_SETTINGS, buildLuminaProcessSettings, mergeLuminaProcessSettings,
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
});
