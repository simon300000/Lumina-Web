// SPDX-License-Identifier: AGPL-3.0-only
// The ports connected to threemf and lutcore (`api/ports_wiring.ts`), with the real modules.
// References: tools/oracle/gen_services_ports2.py (tests/fixtures/services/ports2/) and the earlier
// tools/oracle/gen_services_system.py (printers, slicers, bed model). Rules, fixed before any web result, all exact:
// - templates: status and body of every step (compared as Python JSON text; responses carry plain numbers, so 1 and
//   1.0 are the same there); after every step the stored document names and the SHA-256 of each stored text, which
//   keeps them apart.
// - snapshots: Python's json.dumps(snapshot, ensure_ascii=False) equals the web snapshot from ticket.json, dumped
//   the same way.
// - luts: the `lut` result and every file of the ticket directory (names and texts).
// - printers/slicers/bed model: status and JSON body equal to the system references.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import { resetEnv, setEnv } from "../src/api/environ";
import { collectSyncAttachments } from "../src/api/feedback_assembler";
import { ensureMachineRegistrySource, machineRegistryAssetExists } from "../src/api/machine_registry_source";
import { wirePorts } from "../src/api/ports_wiring";
import { plain } from "../src/api/project_workflows";
import { type SystemPorts, setSystemPorts, systemPorts } from "../src/api/system_ports";
import { setLogSink } from "../src/api/structured_logging";
import { contributionDeps } from "../src/core/resource_contribution_deps";
import { resolveMachineRegistryRoot, setMachineRegistrySource } from "../src/core/machine_registry";
import type { EngineRequest, FormEntry } from "../src/engine/http";
import { changeUserFiles, listUserFiles } from "../src/engine/user_files";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";
import { LUTManager } from "../src/utils/lut_manager";
import { attachmentTexts, clearTickets, makeTicket, sendJson, ticketDirOf, ticketDone } from "./helpers/feedback";

const read = (path: string): string => readFileSync(new URL(`../../tests/fixtures/${path}`, import.meta.url), "utf8");
const system = <T>(name: string): T => JSON.parse(read(`services/system/${name}.json`)) as T;

interface Answer { status: number; body: unknown }

async function call(method: string, path: string, form?: FormEntry[]): Promise<{ status: number; text: string }> {
  // Like engine_worker.ts: the path is decoded.
  const url = new URL(path, "http://x");
  const request: EngineRequest = {
    // With a request ID, the app does not call crypto.randomUUID (the template IDs below count its calls).
    method, path: decodeURIComponent(url.pathname), query: url.searchParams, headers: new Headers({ "x-request-id": "test" }),
    body: form ? { kind: "form", entries: form } : null, signal: new AbortController().signal,
  };
  const response = await handleRequest(request);
  return { status: response.status, text: response.body as string };
}

async function answer(method: string, path: string): Promise<Answer> {
  const { status, text } = await call(method, path);
  return { status, body: JSON.parse(text) as unknown };
}

beforeAll(async () => {
  workerPool.start();
  setLogSink(() => undefined);
  wirePorts();
  await ensureMachineRegistrySource();
});
afterAll(() => setLogSink(() => undefined));

describe("wirePorts()", () => {
  it("connects everything main implements, including the real preview_resources", async () => {
    for (const name of ["listPrinterProfiles", "supportedSlicers", "defaultSlicerId", "loadMachineRegistry",
      "machineRegistryAssetExists", "resolveInstalledBedModel", "templates", "heightmapLoadAndValidate",
      "prepareBrowserPreview"] as const) {
      expect(systemPorts()[name], name).toBeDefined();
    }
    // converterapi connects the three functions of `api/preview_resources` directly: the port members are the real ones.
    const preview = await import("../src/api/preview_resources");
    for (const name of ["validatePreviewContext", "registerPreviewResourceUpload", "registerPreviewForArtifact"] as const) {
      expect(systemPorts()[name], name).toBe(preview[name]);
    }
    expect(typeof contributionDeps.getLutPath).toBe("function");
    for (const name of ["getAllLutFiles", "parseLut", "filamentDisplay", "lutBoardPreview", "resolveSavedMaterialDir",
      "resolveStageAParamsPath", "displayPayloadFromMaterialArchive", "pickerMetadataFromArchive",
      "materialContentHashFromFileRecords", "localMaterialContentHash", "installedMaterials", "catalogMaterialSource",
      "readInstalledLutIndex", "safeIndexInstalledPath", "registryUrl", "isStaticCatalog", "snapshotActivity"] as const) {
      expect(typeof contributionDeps[name], name).toBe("function");
    }
    expect(typeof contributionDeps.measuredGradientPreview).toBe("function");
  });

  it("injects the published registry.json and FatCat's PrusaSlicer picker asset index", () => {
    const source = resolveMachineRegistryRoot()!;
    expect(source.registryJson).toBe(readFileSync(new URL("../../upstream/machine_registry/registry.json", import.meta.url), "utf8"));
    expect(Object.keys(source.assetIndexJson ?? {})).toEqual(["slicers/PrusaSlicer/3.0.0-alpha15/picker-assets.json"]);
  });
});

// ------------------------------------------------------------------------------------------------ printers

interface PrinterCase extends Answer { name: string; files: string[] }

describe("printers, slicers and bed model with the real modules", () => {
  const { cases } = system<{ cases: PrinterCase[] }>("printers");
  let site: ReturnType<typeof resolveMachineRegistryRoot> = null;
  beforeAll(() => {
    site = resolveMachineRegistryRoot();
  });
  const real = (): SystemPorts => {
    wirePorts();
    return systemPorts();
  };
  /** The wired ports, with the registry text of a case and its asset files (a registry folder without images). */
  const withRegistry = (registryJson: string | null, files: string[] | null) => {
    const ports = real();
    setMachineRegistrySource(registryJson === null ? null : { registryJson });
    if (files === null) return;
    const set = new Set(files);
    setSystemPorts({
      listPrinterProfiles: ports.listPrinterProfiles, supportedSlicers: ports.supportedSlicers,
      defaultSlicerId: ports.defaultSlicerId, loadMachineRegistry: ports.loadMachineRegistry,
      resolveInstalledBedModel: ports.resolveInstalledBedModel, machineRegistryAssetExists: async (path) => set.has(path),
    });
  };
  afterAll(() => {
    setMachineRegistrySource(site);
    wirePorts();
  });

  it("printers: default", async () => {
    real();
    setMachineRegistrySource(site);
    const expected = cases.find((c) => c.name === "default")!;
    expect(await answer("GET", "/api/system/printers")).toEqual({ status: expected.status, body: expected.body });
  });

  const injected: Record<string, string | null> = {
    no_registry: null, broken_registry_json: "{broken", registry_missing_keys: '{"schema_version": 1}',
  };
  it.each(Object.entries(injected))("printers: %s", async (name, registryJson) => {
    const expected = cases.find((c) => c.name === name)!;
    withRegistry(registryJson, expected.files);
    expect(await answer("GET", "/api/system/printers")).toEqual({ status: expected.status, body: expected.body });
  });

  it("finds exactly the published image assets of the registry", async () => {
    const images = cases.find((c) => c.name === "default")!.files.filter((path) => /\.(png|jpe?g|webp|svg)$/i.test(path));
    expect(images.length).toBeGreaterThan(50);
    for (const path of images) expect(await machineRegistryAssetExists(path), path).toBe(true);
    expect(await machineRegistryAssetExists("slicers/none.png")).toBe(false);
  });

  it("slicers", async () => {
    real();
    const expected = system<{ response: Answer }>("slicers").response;
    expect(await answer("GET", "/api/system/slicers")).toEqual(expected);
  });

  const bed = system<{ cases: (Answer & { name: string; query: string; registry: string })[] }>("bed_model");
  it.each(bed.cases.map((c) => [c.name, c] as const))("bed model: %s", async (_name, expected) => {
    real();
    setMachineRegistrySource(expected.registry === "empty" ? null : site);
    const query = expected.query ? `?${expected.query}` : "";
    expect(await answer("GET", `/api/system/machine-registry/bed-model${query}`))
      .toEqual({ status: expected.status, body: expected.body });
  });
});

// ------------------------------------------------------------------------------------------------ templates

interface TemplateStep {
  kind: "list" | "import" | "delete";
  source?: string; filename?: string; name?: string; slicer?: string; template_id?: string;
  status: number; stored: Record<string, string>;
}

const templateText = read("services/ports2/templates.json");
const templateFixture = JSON.parse(templateText) as {
  steps: TemplateStep[]; snapshots: { template_id: string; snapshot: string }[];
};
/** The same file parsed keeping Python floats, for the bodies. */
const templatePy = pyJsonLoads(templateText) as { steps: { body: unknown }[] };

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

async function storedTemplates(): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const file of await listUserFiles("3mf-templates")) {
    result[file.path.slice("3mf-templates/".length)] = sha256(await file.blob.text());
  }
  return result;
}

describe("3MF templates in IndexedDB, through the system router and the feedback snapshot", () => {
  let counter = 0;
  beforeAll(async () => {
    await changeUserFiles(async (files) => {
      await files.removeDirectory("3mf-templates");
      await files.removeDirectory("project_3mf_templates");
    });
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      const hex = (++counter).toString(16).padStart(32, "0");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as `${string}-${string}-${string}-${string}-${string}`;
    });
  });
  afterAll(() => vi.restoreAllMocks());

  it.each(templateFixture.steps.map((step, index) => [index, step] as const))("step %i", async (index, step) => {
    let result: { status: number; text: string };
    if (step.kind === "list") {
      result = await call("GET", "/api/system/3mf-templates");
    } else if (step.kind === "import") {
      const payload = step.source!.endsWith(".3mf")
        ? readFileSync(new URL(`../../tests/fixtures/threemf/templates/${step.source}`, import.meta.url))
        : Buffer.from(step.source!, "utf8");
      const form: FormEntry[] = [["file", new File([payload], step.filename!, { type: "application/octet-stream" })]];
      if (step.name !== undefined) form.push(["name", step.name]);
      if (step.slicer !== undefined) form.push(["slicer", step.slicer]);
      result = await call("POST", "/api/system/3mf-templates", form);
    } else {
      result = await call("DELETE", `/api/system/3mf-templates/${encodeURIComponent(step.template_id!)}`);
    }
    expect(result.status).toBe(step.status);
    expect(pyJsonDumps(pyJsonLoads(result.text), { ensureAscii: false }))
      .toBe(pyJsonDumps(plain(templatePy.steps[index]!.body), { ensureAscii: false }));
    expect(await storedTemplates()).toEqual(step.stored);
  });

  it.each(templateFixture.snapshots.map((item) => [item.template_id, item.snapshot] as const))(
    "feedback snapshot of %s",
    async (templateId, snapshot) => {
      setEnv("LUMINA_FEEDBACK_SERVER_URL", "off");
      await clearTickets();
      try {
        const context = {
          url: "http://localhost/", user_agent: "UA", screen_width: 1, screen_height: 1, device_pixel_ratio: 1,
          app_version: "2.0.1", language: "zh", theme: "dark", active_tab: "converter",
          active_session_ids: { converter: null, single_stage: null }, custom_3mf_template_id: templateId,
        };
        const response = await sendJson("/api/feedback/bug-report", JSON.stringify({ description: "d", context }));
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        const ticketId = response.body.ticket_id as string;
        await ticketDone(ticketId);
        const saved = pyJsonLoads(await ticketDirOf(ticketId).readText("ticket.json")) as {
          context: Record<string, unknown>;
        };
        expect(pyJsonDumps(saved.context["custom_3mf_template_snapshot"], { ensureAscii: false })).toBe(snapshot);
      } finally {
        resetEnv();
      }
    },
  );
});

// ------------------------------------------------------------------------------------------------ LUTs

describe("feedback LUT attachments with the real LUTManager.get_lut_path", () => {
  const luts = JSON.parse(read("services/ports2/luts.json")) as {
    library: string[]; all_lut_files: Record<string, string>;
    luts: { context: Record<string, unknown>; result: unknown; files: Record<string, string> }[];
  };

  beforeAll(async () => {
    await changeUserFiles(async (files) => {
      await files.removeDirectory("lut-preset");
      for (const path of luts.library) await files.write(`lut-preset/${path}`, path);
    });
    LUTManager.invalidatePresetCache();
  });
  afterAll(async () => {
    await changeUserFiles((files) => files.removeDirectory("lut-preset"));
    LUTManager.invalidatePresetCache();
  });

  it("finds the same LUTs (getAllLutFiles, also as the contribution list)", async () => {
    const expected = Object.entries(luts.all_lut_files).map(([name, path]) => [name, `lut-preset/${path}`]);
    expect(await contributionDeps.getAllLutFiles()).toEqual(expected);
    expect(await contributionDeps.getLutPath("a")).toBe("lut-preset/a.json");
  });

  it.each(luts.luts.map((item) => [JSON.stringify(item.context), item] as const))("%s", async (_name, item) => {
    const directory = await makeTicket();
    const collected = await collectSyncAttachments(directory, { context: item.context }, fileRegistry);
    expect(collected.lut).toEqual(item.result);
    expect(await attachmentTexts(directory)).toEqual(item.files);
  });
});
