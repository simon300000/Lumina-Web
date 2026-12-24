// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact for strings, booleans, ints/floats typing and key order of the JSON payloads; request fields
// are compared as numbers with `toEqual` (the values are copied or computed with the same IEEE operations).
// Reference: tests/fixtures/machine_registry/slicer_3mf_support_cases.json from tools/oracle/gen_machine_registry.py.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorTypeOf, expectOutcome, fixtureLoads } from "./support/threemf.ts";
import { deepcopyJson } from "../src/lib/py_builtins.ts";
import { PyFloat, pyJsonDumps, toNumber } from "../src/lib/python_json.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import { Rect, WipeTowerPlacementResult } from "../src/core/wipe_tower_placement.ts";

vi.mock("../src/utils/fatcat_metadata.ts", async (original) => ({
  ...(await original<typeof import("../src/utils/fatcat_metadata.ts")>()),
  nativeProjectSourceCatalog: () => fixtureLoads("machine_registry/prusa_catalog.json"),
}));

const { setMachineRegistrySource } = await import("../src/core/machine_registry.ts");
const support = await import("../src/utils/slicer_3mf_support.ts");

const cases = fixtureLoads("machine_registry/slicer_3mf_support_cases.json");
const registryJson = readFileSync(new URL("../../upstream/machine_registry/registry.json", import.meta.url), "utf8");
const catalog = fixtureLoads("machine_registry/prusa_catalog.json");
const assetPath = `slicers/PrusaSlicer/${catalog.application_version}/picker-assets.json`;
const assetIndex = readFileSync(new URL("../../tests/fixtures/machine_registry/prusa_picker_assets.json", import.meta.url), "utf8");

beforeAll(() => loadFatcat());
beforeAll(() => setMachineRegistrySource({ registryJson, assetIndexJson: { [assetPath]: assetIndex } }));
afterAll(() => setMachineRegistrySource(null));

const rectList = (rect: Rect): number[] => [rect.left, rect.bottom, rect.right, rect.top];
const plainRequest = (request: any): any => {
  const result: any = {};
  for (const [key, value] of Object.entries(request)) result[key] = value instanceof Rect ? rectList(value) : value;
  return result;
};
const numbers = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v instanceof PyFloat ? v.value : v)));

describe("slicer_3mf_support", () => {
  it("DEFAULT_EXPORT_SETTINGS", () => {
    expect(pyJsonDumps(support.DEFAULT_EXPORT_SETTINGS)).toBe(pyJsonDumps(cases.defaultExportSettings));
  });

  it("exportProcessSettings", () => {
    expect(cases.processSettings.length).toBeGreaterThan(200);
    for (const item of cases.processSettings) {
      expectOutcome(
        () => support.exportProcessSettings(item.slicer, support.DEFAULT_EXPORT_SETTINGS, item.overrides, item.density),
        item, `process ${item.slicer} ${pyJsonDumps(item.overrides)} ${item.density}`,
      );
    }
  });

  it("completeAnycubicPurgeVolumes", () => {
    for (const item of cases.anycubicPurge) {
      expectOutcome(() => {
        const project = deepcopyJson(item.project);
        support.completeAnycubicPurgeVolumes(project, item.slicer);
        return project;
      }, item, `purge ${item.slicer} ${pyJsonDumps(item.project)}`);
    }
  });

  it("resolveExportDevice", () => {
    expect(cases.exportDevice.length).toBeGreaterThan(200);
    for (const item of cases.exportDevice) {
      const a = item.args;
      expectOutcome(() => {
        const [nozzle, device, plate] = support.resolveExportDevice({
          printerId: a.printer_id, slicer: a.slicer, nozzleSize: a.nozzle_size,
          deviceProfileId: a.device_profile_id, buildPlateId: a.build_plate_id,
        });
        return { nozzle, device: device ? device.deviceProfileId : null, plate: plate ? plate.id : null };
      }, item, `export device ${pyJsonDumps(a)}`);
    }
  });

  it("resolveExportDevice without an injected registry skips device validation", () => {
    setMachineRegistrySource(null);
    try {
      const [nozzle, device, plate] = support.resolveExportDevice({
        printerId: "bambu-h2d", slicer: "BambuStudio", nozzleSize: "0.4", deviceProfileId: "BambuStudio:bbl:bambu-lab-a1:0.4", buildPlateId: null,
      });
      expect([nozzle, device, plate]).toEqual(["0.4", null, null]);
      expect(() => support.resolveExportDevice({
        printerId: "bambu-h2d", slicer: "BambuStudio", nozzleSize: "0.4", deviceProfileId: "x", buildPlateId: "p",
      })).toThrow("Build plate selection requires a machine registry device profile");
    } finally {
      setMachineRegistrySource({ registryJson, assetIndexJson: { [assetPath]: assetIndex } });
    }
  });

  it("buildWipeTowerPlacementRequest", () => {
    expect(cases.request.length).toBeGreaterThan(200);
    for (const item of cases.request) {
      const a = item.args;
      const label = `request ${pyJsonDumps(item.layout)} ${pyJsonDumps(a)}`;
      const run = () => {
        const request = support.buildWipeTowerPlacementRequest(item.layout, {
          modelBounds: new Rect(...(a.model_bounds as [number, number, number, number]).map(toNumber) as [number, number, number, number]),
          modelHeight: toNumber(a.model_height), materialCount: a.material_count, printerId: a.printer_id,
          slicer: a.slicer, nozzleSize: a.nozzle_size, processLayout: a.process_layout,
          coatingLayerHeightMm: a.coating_layer_height_mm === null ? null : toNumber(a.coating_layer_height_mm),
        });
        return request === null ? null : plainRequest(request);
      };
      if (item.error) {
        let caught: any;
        try { run(); } catch (error) { caught = error; }
        expect({ label, type: errorTypeOf(caught), message: caught?.message }).toEqual({ label, ...item.error });
      } else {
        expect({ label, value: numbers(run()) }).toEqual({ label, value: numbers(item.output) });
      }
    }
  });

  const resultOf = (fields: any): WipeTowerPlacementResult | null => {
    if (fields === null) return null;
    const rect = (value: any) => (value === null ? null : new Rect(...(value.map(toNumber) as [number, number, number, number])));
    return new WipeTowerPlacementResult({
      modelTranslation: fields.model_translation.map(toNumber) as [number, number],
      modelBounds: rect(fields.model_bounds)!, modelOuterBounds: rect(fields.model_outer_bounds)!,
      towerX: toNumber(fields.tower_x), towerY: toNumber(fields.tower_y), towerWidth: toNumber(fields.tower_width),
      towerDepth: toNumber(fields.tower_depth), towerRotation: toNumber(fields.tower_rotation),
      towerBounds: rect(fields.tower_bounds)!, towerOuterBounds: rect(fields.tower_outer_bounds)!,
      adapted: fields.adapted, requiresManualAdjustment: fields.requires_manual_adjustment,
      warningCode: fields.warning_code, reason: fields.reason, towerWallType: fields.tower_wall_type,
      bedBounds: rect(fields.bed_bounds), modelBrimRequiresReview: fields.model_brim_requires_review,
    });
  };

  it("buildWipeTowerPatchSettings", () => {
    for (const item of cases.patch) {
      expectOutcome(() => support.buildWipeTowerPatchSettings(resultOf(item.result)), item, `patch ${pyJsonDumps(item.result)}`);
    }
  });

  it("buildWipeTowerPlacementMetadataPayload (and its warning log)", () => {
    const logs: any[] = [];
    support.setSlicer3mfSupportLogger({ warning: (message, { extra }) => logs.push({ message, ...extra }) });
    for (const item of cases.payload) {
      logs.length = 0;
      expectOutcome(() => support.buildWipeTowerPlacementMetadataPayload(resultOf(item.result), {
        enabled: item.enabled, outputPath: "/out/a.3mf", printerId: "bambu-h2d", slicer: "BambuStudio",
      }), item, `payload ${pyJsonDumps(item.result)} ${item.enabled}`);
      expect(logs).toEqual(item.logs.map((entry: any) => {
        const { name, level, ...rest } = entry;
        expect([name, level]).toEqual(["lumina.utils.bambu_3mf_writer", "WARNING"]);
        return rest;
      }));
    }
  });
});
