// SPDX-License-Identifier: AGPL-3.0-only
// `/api/system/printers` and the bed model when the machine registry cannot be loaded, with the real modules.
// Reference: tools/oracle/gen_services_regdeps.py (tests/fixtures/services/regdeps/printers.json). Rule, fixed before
// any web result: status code and JSON body of every answer exactly equal.
// A file that cannot be read in the original (missing, OSError) is a published file that cannot be downloaded here
// (`readStaticData` rejects with `ResourceLoadError`); a replaced text is the published registry.json with that text.
// Export validation with a device profile keeps answering 503 resource_load_failed (known difference: the original
// says "Machine registry is unavailable.").
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ fail: null as string | null, calls: [] as string[] }));
vi.mock("../src/engine/static_data", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/engine/static_data")>();
  const { ResourceLoadError } = await import("../src/engine/site_files");
  return {
    ...original,
    async readStaticData(path: string) {
      control.calls.push(path);
      if (control.fail !== null && path.endsWith(control.fail)) throw new ResourceLoadError(`data/${path} (HTTP 500)`);
      return original.readStaticData(path);
    },
  };
});

const { handleRequest } = await import("../src/api/app");
const { workerPool } = await import("../src/api/dependencies");
const { ensureMachineRegistrySource, MachineRegistryFileError } = await import("../src/api/machine_registry_source");
const { validateExportDeviceSelection } = await import("../src/api/export_device_validation");
const { wirePorts } = await import("../src/api/ports_wiring");
const { setLogSink } = await import("../src/api/structured_logging");
const { resolveMachineRegistryRoot, setMachineRegistrySource } = await import("../src/core/machine_registry");
const { HTTPException } = await import("../src/engine/http");

interface Answer { status: number; body: unknown }
interface Case { name: string; registry_text: string | null; removed: boolean; fail: string | null; printers: Answer; bed_model: Answer }
const reference = JSON.parse(readFileSync(new URL("../../tests/fixtures/services/regdeps/printers.json", import.meta.url), "utf8")) as
  { bed_query: string; cases: Case[] };
const byName = (name: string): Case => reference.cases.find((c) => c.name === name)!;

async function answer(path: string): Promise<Answer> {
  const url = new URL(path, "http://x");
  const response = await handleRequest({
    method: "GET", path: url.pathname, query: url.searchParams, headers: new Headers({ "x-request-id": "test" }),
    body: null, signal: new AbortController().signal,
  });
  return { status: response.status, body: JSON.parse(response.body as string) as unknown };
}

async function both(): Promise<{ printers: Answer; bed_model: Answer }> {
  return {
    printers: await answer("/api/system/printers"),
    bed_model: await answer(`/api/system/machine-registry/bed-model?${reference.bed_query}`),
  };
}

beforeAll(() => {
  workerPool.start();
  setLogSink(() => undefined);
  wirePorts();
});
afterAll(() => setLogSink(() => undefined));

// These run first: the source is loaded once per Worker, and only a failed load is tried again.
describe("registry files that cannot be downloaded", () => {
  const cases: [string, string][] = [
    ["missing", "machine_registry/registry.json"],
    ["read_oserror", "machine_registry/registry.json"],
    ["picker_assets_oserror", "/picker-assets.json"],
  ];
  it.each(cases)("%s: /printers and the bed model answer as without a registry", async (name, fail) => {
    control.fail = fail;
    control.calls.length = 0;
    try {
      const expected = byName(name);
      expect(await both()).toEqual({ printers: expected.printers, bed_model: expected.bed_model });
      expect(control.calls.some((path) => path.endsWith(fail)), "the failing file was requested").toBe(true);
    } finally {
      control.fail = null;
    }
  });

  it("export validation with a device profile still answers 503 resource_load_failed", async () => {
    control.fail = "machine_registry/registry.json";
    try {
      await expect(ensureMachineRegistrySource()).rejects.toBeInstanceOf(MachineRegistryFileError);
      const error = await validateExportDeviceSelection({
        printerId: "bambu-lab-h2d", slicer: "BambuStudio", nozzleSize: "0.4",
        deviceProfileId: "BambuStudio:bbl:bambu-lab-h2d:0.4", buildPlateId: null,
      }).then(() => null, (exc: unknown) => exc);
      expect(error).toBeInstanceOf(MachineRegistryFileError);
      expect(error).not.toBeInstanceOf(HTTPException);
    } finally {
      control.fail = null;
    }
  });

  it("loads the registry once the files can be downloaded again", async () => {
    expect(await both()).toEqual({ printers: byName("default").printers, bed_model: byName("default").bed_model });
  });
});

describe("registry texts that cannot be loaded", () => {
  let site: ReturnType<typeof resolveMachineRegistryRoot> = null;
  beforeAll(async () => {
    await ensureMachineRegistrySource();
    site = resolveMachineRegistryRoot();
  });
  afterAll(() => setMachineRegistrySource(site));

  const names = reference.cases.filter((c) => c.registry_text !== null).map((c) => c.name);
  it.each(names)("%s", async (name) => {
    const expected = byName(name);
    setMachineRegistrySource({ ...site!, registryJson: expected.registry_text! });
    expect(await both()).toEqual({ printers: expected.printers, bed_model: expected.bed_model });
  });
});
