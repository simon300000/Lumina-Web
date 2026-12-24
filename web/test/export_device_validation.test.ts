// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Reference: tests/fixtures/services/export_validation/cases.json from
// tools/oracle/gen_services_export_validation.py (rules in its header): ok / HTTP status and detail / error class
// and str(error), plus the template loader's arguments, all compared exactly. FatCat's Prusa catalog comes from
// tests/fixtures/machine_registry/prusa_catalog.json (dumped from the Python FatCat); loadFatcat is stubbed.
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureLoads } from "./support/threemf.ts";
import { currentErrors } from "./support/old_errors";

const templateCalls: unknown[][] = [];
let templateStub: { return?: boolean; raise?: [string, unknown] } | null = null;
const raised: Record<string, (arg: any) => Error> = {};

vi.mock("../src/utils/fatcat_metadata.ts", () => ({
  nativeProjectSourceCatalog: () => fixtureLoads("machine_registry/prusa_catalog.json"),
}));
vi.mock("../src/wasm/fatcat.ts", () => ({ loadFatcat: async () => ({}) }));
vi.mock("../src/utils/bambu_3mf_writer.ts", () => ({
  loadExportProjectSettings: async (
    printerId: string, slicer: string, nozzleSize: unknown, deviceProfileId: unknown,
    options: { custom3mfTemplateId?: string | null },
  ) => {
    templateCalls.push([printerId, slicer, nozzleSize, deviceProfileId, options.custom3mfTemplateId ?? null]);
    if (templateStub?.raise) {
      const [kind, arg] = templateStub.raise;
      throw raised[kind]!(arg);
    }
    return {};
  },
}));

const { validateExportDeviceSelection, machineRegistryPath } = await import("../src/api/export_device_validation.ts");
const { setMachineRegistrySource, MachineRegistrySelectionError } = await import("../src/core/machine_registry.ts");
const coreErrors = await import("../src/core/errors.ts");
const engineErrors = await import("../src/engine/errors.ts");
const { HTTPException } = await import("../src/engine/http.ts");

const classes: Record<string, new (...args: any[]) => Error> = {
  CoreValidationError: coreErrors.CoreValidationError,
  MaterialRegistryPackageError: coreErrors.MaterialRegistryPackageError,
  TemplateLayoutError: coreErrors.TemplateLayoutError,
  CoreError: coreErrors.CoreError,
  FileNotFoundError: engineErrors.FileNotFoundError,
  ValueError: engineErrors.ValueError,
  MachineRegistrySelectionError,
  KeyError: engineErrors.KeyError,
  RuntimeError: engineErrors.RuntimeError,
};
for (const [name, cls] of Object.entries(classes)) raised[name] = (arg) => (arg === null ? new cls() : new cls(arg));

const reference = currentErrors(JSON.parse(
  readFileSync(new URL("../../tests/fixtures/services/export_validation/cases.json", import.meta.url), "utf8"),
), { stage: "export", validation: ["template is invalid"] });
const bundledJson = readFileSync(new URL("../../upstream/machine_registry/registry.json", import.meta.url), "utf8");

const { ensureMachineRegistrySource } = await import("../src/api/machine_registry_source.ts");
const { resolveMachineRegistryRoot } = await import("../src/core/machine_registry.ts");

// The validation loads the site registry once (api/machine_registry_source.ts); each case then injects its own.
let siteSource: ReturnType<typeof resolveMachineRegistryRoot> = null;
beforeAll(async () => {
  await ensureMachineRegistrySource();
  siteSource = resolveMachineRegistryRoot();
  setMachineRegistrySource(null);
});
afterEach(() => setMachineRegistrySource(null));

describe("validate_export_device_selection matches the original", () => {
  for (const entry of reference.cases) {
    it(entry.name, async () => {
      const registry: string = entry.registry;
      setMachineRegistrySource(
        registry === "missing" ? null : { registryJson: registry === "bundled" ? bundledJson : reference.registries[registry] },
      );
      templateCalls.length = 0;
      templateStub = entry.template_stub;
      const a = entry.args;
      let outcome: unknown;
      try {
        await validateExportDeviceSelection({
          printerId: a.printer_id, slicer: a.slicer, nozzleSize: a.nozzle_size,
          deviceProfileId: a.device_profile_id, buildPlateId: a.build_plate_id,
          ...("custom_3mf_template_id" in a ? { custom3mfTemplateId: a.custom_3mf_template_id } : {}),
          ...("supports_custom_template" in a ? { supportsCustomTemplate: a.supports_custom_template } : {}),
        });
        outcome = { ok: true };
      } catch (error) {
        if (error instanceof HTTPException) {
          outcome = { http: [error.status_code, error.detail] };
        } else {
          const [kind, message] = entry.result.error ?? [];
          expect(error, String(error)).toBeInstanceOf(classes[kind]!);
          outcome = { error: [kind, (error as Error).message] };
          expect(message).toBeDefined();
        }
      }
      expect(outcome).toEqual(entry.result);
      expect(templateCalls).toEqual(entry.template_calls);
    });
  }
});

describe("registry path", () => {
  it("is loaded from the published registry.json", () => {
    expect(siteSource?.registryJson).toBe(bundledJson);
  });

  it("is the injected source", () => {
    expect(machineRegistryPath()).toBeNull();
    const source = { registryJson: bundledJson };
    setMachineRegistrySource(source);
    expect(machineRegistryPath()).toBe(source);
  });
});
