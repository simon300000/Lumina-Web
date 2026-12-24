// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Reference: tests/fixtures/machine_registry/{registry_cases,registry_devices}.json from
// tools/oracle/gen_machine_registry.py, run against the real upstream/machine_registry/registry.json.
// FatCat's Prusa catalog is replaced by the fixture dumped from the Python FatCat (prusa_catalog.json).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { expectOutcome, fixtureLoads, fixtureText } from "./support/threemf.ts";
import { ValueError } from "../src/engine/errors.ts";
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
      expect(error).toBeInstanceOf(ValueError);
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

describe("bundled registry contents (upstream test_machine_registry_bundle_unit.py)", () => {
  const data = JSON.parse(registryJson);
  const bySlicer = (id: string) => data.slicers.filter((slicer: any) => slicer.slicer_id === id);
  const machine = (slicerId: string, name: string) =>
    bySlicer(slicerId)[0].machines.find((item: any) => item.display_name === name);
  const registry = loadMachineRegistry({ registryJson, assetIndexJson: { [assetPath]: realAssets } });

  it("keeps the primary slicers' native build plates and plate rules", () => {
    for (const id of ["BambuStudio", "OrcaSlicer", "SnapmakerOrca", "ElegooSlicer"]) {
      const entries = bySlicer(id);
      expect(entries.some((entry: any) => (entry.build_plates ?? []).length > 0)).toBe(true);
      for (const entry of entries) {
        if (!(entry.build_plates ?? []).length) continue;
        expect(entry.machines.every((item: any) => item.default_build_plate_id)).toBe(true);
      }
    }
    expect(machine("BambuStudio", "Bambu Lab H2D").supported_build_plate_ids).not.toContain("cool-plate");
    expect(machine("AnycubicSlicerNext", "Anycubic Kobra S1").supported_build_plate_ids).not.toContain("engineering-plate");
    const u1 = machine("SnapmakerOrca", "Snapmaker U1");
    expect([u1.supported_build_plate_ids, u1.default_build_plate_id]).toEqual([["textured-pei-plate"], "textured-pei-plate"]);
  });

  it("keeps the upgraded versions and nozzle lists", () => {
    expect(bySlicer("AnycubicSlicerNext")[0].source_version).toBe("1.3.2611.15");
    expect(bySlicer("ElegooSlicer")[0].source_version).toBe("01.05.03.08");
    const nozzles = (slicerId: string) => Object.fromEntries(
      bySlicer(slicerId)[0].machines.map((item: any) => [item.display_name, item.nozzles.map((nozzle: any) => nozzle.nozzle_size)]));
    expect(bySlicer("FlashStudio")[0].source_version).toBe("02.04.00.10");
    expect(nozzles("FlashStudio")).toEqual({
      "Flashforge AD5X": ["0.25", "0.4"], "Flashforge Creator 5": ["0.25", "0.4"], "Flashforge Creator 5 Pro": ["0.25", "0.4"],
      "Flashforge Guider 3 Ultra": ["0.4"], "Flashforge Guider4": ["0.25", "0.4"], "Flashforge Guider4 Pro": ["0.25", "0.4"],
    });
    expect(bySlicer("QIDIStudio")[0].source_version).toBe("02.07.02.73");
    expect(nozzles("QIDIStudio")).toEqual({ Q2: ["0.2", "0.4"], Q2C: ["0.2", "0.4"], "X-Max 4": ["0.2", "0.4"], "X-Plus 5": ["0.4"], "X-Smart 5": ["0.2", "0.4", "0.6", "0.8"] });
  });

  it("contains the acceptance profiles", () => {
    for (const id of [
      "AnycubicSlicerNext:anycubic:anycubic-kobra-x:0.4", "ElegooSlicer:elegoo:elegoo-centauri-carbon-2:0.4",
      "BambuStudio:bbl:bambu-lab-h2d:0.2", "BambuStudio:bbl:bambu-lab-h2d:0.4", "BambuStudio:bbl:bambu-lab-x2d:0.4",
      "BambuStudio:bbl:bambu-lab-a2l:0.4", "SnapmakerOrca:snapmaker:snapmaker-u1:0.4", "FlashStudio:flashforge:flashforge-ad5x:0.25",
      "FlashStudio:flashforge:flashforge-ad5x:0.4", "FlashStudio:flashforge:flashforge-creator-5:0.4",
      "FlashStudio:flashforge:flashforge-creator-5-pro:0.25", "FlashStudio:flashforge:flashforge-guider-3-ultra:0.4",
      "FlashStudio:flashforge:flashforge-guider4:0.4", "FlashStudio:flashforge:flashforge-guider4-pro:0.25",
      "QIDIStudio:qidi:q2:0.2", "QIDIStudio:qidi:q2:0.4", "QIDIStudio:qidi:q2c:0.4", "QIDIStudio:qidi:x-max-4:0.2",
      "QIDIStudio:qidi:x-max-4:0.4", "QIDIStudio:qidi:x-plus-5:0.4",
    ]) expect(registry.devicesById.has(id)).toBe(true);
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
