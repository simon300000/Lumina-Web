// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Reference: tests/fixtures/machine_registry/{registry_cases,registry_devices}.json from
// tools/oracle/gen_machine_registry.py, run against the real upstream/machine_registry/registry.json.
// FatCat's Prusa catalog is replaced by the fixture dumped from the Python FatCat (prusa_catalog.json).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { expectOutcome, fixtureLoads, fixtureText } from "./support/threemf.ts";
import { pyJsonDumps } from "../src/lib/python_json.ts";

vi.mock("../src/utils/fatcat_metadata.ts", () => ({
  nativeProjectSourceCatalog: () => fixtureLoads("machine_registry/prusa_catalog.json"),
}));

const registryModule = await import("../src/core/machine_registry.ts");
const {
  MachineRegistrySelectionError, loadMachineRegistry, registryPrinterSlug, resolveInstalledBedModel,
  resolveMachineRegistryRoot, setMachineRegistrySource, validateDeviceProfileSelection,
} = registryModule;

const cases = fixtureLoads("machine_registry/registry_cases.json");
const registryJson = readFileSync(new URL("../../upstream/machine_registry/registry.json", import.meta.url), "utf8");
const catalog = fixtureLoads("machine_registry/prusa_catalog.json");
const assetPath = `slicers/PrusaSlicer/${catalog.application_version}/picker-assets.json`;
const realAssets = fixtureText("machine_registry/prusa_picker_assets.json");

const dump = (registry: ReturnType<typeof loadMachineRegistry>) => ({
  schemaVersion: registry.schemaVersion,
  generatedAt: registry.generatedAt,
  devices: [...registry.devicesById.values()],
  plates: Object.fromEntries([...registry.buildPlatesByDeviceId].map(([id, plates]) => [id, [...plates.keys()]])),
});

describe("machine registry source", () => {
  it("is injected, described and cached", () => {
    expect(resolveMachineRegistryRoot()).toBeNull();
    expect(() => loadMachineRegistry()).toThrow(/has not been set/);
    const source = { registryJson, assetIndexJson: { [assetPath]: realAssets } };
    setMachineRegistrySource(source);
    expect(resolveMachineRegistryRoot()).toBe(source);
    expect(loadMachineRegistry()).toBe(loadMachineRegistry());
    setMachineRegistrySource(null);
    expect(resolveMachineRegistryRoot()).toBeNull();
  });
});

describe("bundled registry", () => {
  const registry = loadMachineRegistry({ registryJson, assetIndexJson: { [assetPath]: realAssets } });

  it("indexes every device exactly like Python (with the real Prusa thumbnail index)", () => {
    expect(registry.schemaVersion).toBe(cases.schemaVersion);
    expect(registry.generatedAt).toBe(cases.generatedAt);
    expect([...registry.devicesById.keys()]).toEqual(cases.deviceOrder);
  });

  it("device profiles and plates match field by field", () => {
    const reference = fixtureLoads("machine_registry/registry_devices.json");
    const actual = [...registry.devicesById.values()];
    expect(actual.length).toBe(reference.length);
    actual.forEach((device, index) => {
      expect(pyJsonDumps(device)).toBe(pyJsonDumps(reference[index]));
    });
    for (const [id, platesList] of Object.entries(cases.plates)) {
      expect([...registry.buildPlatesByDeviceId.get(id)!.keys()]).toEqual(platesList);
    }
  });

  it("validateDeviceProfileSelection", () => {
    expect(cases.selections.length).toBeGreaterThan(900);
    for (const item of cases.selections) {
      const a = item.args;
      const target = item.registryText
        ? loadMachineRegistry({ registryJson: item.registryText })
        : registry;
      expectOutcome(() => {
        const [profile, plate] = validateDeviceProfileSelection(target, {
          deviceProfileId: a.device_profile_id,
          printerId: a.printer_id,
          slicer: a.slicer,
          nozzleSize: a.nozzle_size,
          buildPlateId: a.build_plate_id,
        });
        return { profile: profile.deviceProfileId, plate: plate ? plate.id : null };
      }, item, `select ${pyJsonDumps(a)}`);
    }
  });

  it("selection errors are ValueErrors", () => {
    try {
      validateDeviceProfileSelection(registry, { deviceProfileId: "nope", printerId: "x", slicer: "x", nozzleSize: "0.4" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MachineRegistrySelectionError);
      expect((error as any).isValueError).toBe(true);
    }
  });

  it("resolveBuildPlate and getDeviceProfile", () => {
    for (const item of cases.resolvePlate) {
      expectOutcome(
        () => (item.plate === undefined ? 0 : (item.device.endsWith("'")
          ? registry.getDeviceProfile(item.device)
          : registry.resolveBuildPlate(item.device, item.plate))),
        item,
        `plate ${item.device} ${pyJsonDumps(item.plate)}`,
      );
    }
  });

  it("registryPrinterSlug and installed bed model", () => {
    for (const item of cases.slugs) expect(registryPrinterSlug(item.input)).toBe(item.output);
    expect(resolveInstalledBedModel(registry.devicesById.values().next().value!, { detectedSlicers: [] })).toBeNull();
    expect(cases.installedBedModel).toBeNull();
  });
});

describe("registry loading", () => {
  it("handles valid, invalid and malformed registries like Python", () => {
    for (const item of cases.load) {
      expectOutcome(() => dump(loadMachineRegistry({ registryJson: item.text })), item, `load ${item.name}`);
    }
  });

  it("reads the Prusa asset index", () => {
    for (const item of cases.assets) {
      const assets = item.name === "real" ? { [assetPath]: realAssets } : item.assets;
      expectOutcome(
        () => dump(loadMachineRegistry({ registryJson: JSON.stringify(miniRegistry()), assetIndexJson: assets })).devices
          .filter((device: any) => device.slicerId === "PrusaSlicer"),
        item,
        `assets ${item.name}`,
      );
    }
  });
});

function miniRegistry(): unknown {
  return JSON.parse(cases.load.find((item: any) => item.name === "valid-mini").text);
}
