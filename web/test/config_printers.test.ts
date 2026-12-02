// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Every value is compared with the Python reference output
// (tests/fixtures/machine_registry/config_cases.json, from tools/oracle/gen_machine_registry.py).
import { describe, expect, it, vi } from "vitest";
import { fixtureLoads, expectOutcome } from "./support/threemf.ts";
import { PyFloat, pyJsonDumps } from "../src/lib/python_json.ts";

vi.mock("../src/utils/fatcat_metadata.ts", () => ({
  nativeProjectSourceCatalog: (slicerId: string) => fixtureLoads("machine_registry/prusa_catalog.json") as any,
}));

const {
  DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID, LEGACY_SLICER_ID_ALIASES, PRINTER_PROFILES, SUPPORTED_SLICERS,
  formatNativeNozzleSize, getPrinterProfile, listPrinterProfiles, normalizeNozzleSize,
  normalizePrinterProfileId, normalizeSlicerSoftwareId,
} = await import("../src/config/printers.ts");

const show = (value: unknown): string => String(pyJsonDumps(value));
const cases = fixtureLoads("machine_registry/config_cases.json");

describe("config tables", () => {
  it("match the Python tables", () => {
    expect(pyJsonDumps(SUPPORTED_SLICERS)).toBe(pyJsonDumps(cases.slicers));
    expect(DEFAULT_SLICER_ID).toBe(cases.defaultSlicerId);
    expect(DEFAULT_PRINTER_ID).toBe(cases.defaultPrinterId);
    expect(Object.fromEntries(LEGACY_SLICER_ID_ALIASES)).toEqual(cases.aliases);
    expect([...LEGACY_SLICER_ID_ALIASES.keys()]).toEqual(Object.keys(cases.aliases));
    expect(pyJsonDumps(listPrinterProfiles())).toBe(pyJsonDumps(cases.printerProfiles));
    expect(listPrinterProfiles().map((profile) => profile.id)).toEqual(cases.listPrinterProfiles);
    expect(PRINTER_PROFILES.size).toBe(cases.printerProfiles.length);
  });
});

describe("normalization", () => {
  it("normalizeSlicerSoftwareId", () => {
    for (const item of cases.normalizeSlicer) {
      expectOutcome(() => normalizeSlicerSoftwareId(item.input), item, `slicer ${show(item.input)}`);
    }
  });
  it("normalizePrinterProfileId", () => {
    for (const item of cases.normalizePrinter) {
      expectOutcome(() => normalizePrinterProfileId(item.input), item, `printer ${show(item.input)}`);
    }
  });
  it("getPrinterProfile (known, unknown and Prusa)", () => {
    for (const item of cases.getPrinterProfile) {
      expectOutcome(() => getPrinterProfile(item.input), item, `profile ${show(item.input)}`);
    }
  });
  it("normalizeNozzleSize", () => {
    for (const item of cases.normalizeNozzle) {
      expectOutcome(() => normalizeNozzleSize(item.input), item, `nozzle ${show(item.input)}`);
    }
    const special: Record<string, number | PyFloat> = { nan: NaN, inf: Infinity, "-inf": -Infinity, "-0.0": new PyFloat(-0) };
    for (const [name, value] of Object.entries(special)) {
      expectOutcome(() => normalizeNozzleSize(value), cases.specialFloats[name].normalize, name);
    }
  });
  it("formatNativeNozzleSize", () => {
    for (const item of cases.formatNozzle) {
      expectOutcome(() => formatNativeNozzleSize(item.input), item, `native ${show(item.input)}`);
    }
    const special: Record<string, number | PyFloat> = { nan: NaN, inf: Infinity, "-inf": -Infinity, "-0.0": new PyFloat(-0) };
    for (const [name, value] of Object.entries(special)) {
      expectOutcome(() => formatNativeNozzleSize(value), cases.specialFloats[name].format, name);
    }
  });
});
