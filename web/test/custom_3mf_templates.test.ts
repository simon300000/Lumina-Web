// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact (return values, error types and messages, the stored JSON text, listing order, which files exist).
// Reference: tests/fixtures/templates/template_cases.json from tools/oracle/gen_templates.py, a scripted sequence of
// operations on the original module. The FatCat-bound functions are replaced by the same deterministic fakes on both
// sides, so this checks custom_3mf_templates.py itself. The Python file system is mapped onto the injected
// TemplateStore; messages that contain a file path are compared with the directory removed.
import { describe, expect, it, vi } from "vitest";
import { fixtureBytes, fixtureLoads } from "./support/threemf.ts";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "../src/lib/python_json.ts";
import { ValueError } from "../src/engine/errors.ts";
import { pyGetItem } from "../src/lib/py_builtins.ts";

vi.mock("../src/utils/fatcat_metadata.ts", () => {
  const importParts = (slicerId: string) =>
    slicerId === "BambuStudio"
      ? {
          source_model: "3D/3dmodel.model", slice_info: "Metadata/slice_info.config",
          project_settings: "Metadata/project_settings.config", model_settings: "Metadata/model_settings.config",
          plate_sidecar: "Metadata/plate_1.json",
        }
      : {
          source_model: "3D/3dmodel.model", slice_info: "Metadata/slice_info.config",
          project_settings: `Metadata/${slicerId}_project.config`, model_settings: `Metadata/${slicerId}_model.config`,
          plate_sidecar: `Metadata/${slicerId}_plate.json`,
        };
  return {
    templateImportParts: importParts,
    detectTemplateSource: (sourceModel: string | null, sliceInfo: string | null) => {
      const text = (sourceModel ?? "") + (sliceInfo ?? "");
      if (text.includes("invalid-source")) throw new ValueError("Invalid template source");
      if (text.includes("OrcaSlicer")) return { source_slicer: "OrcaSlicer" };
      if (text.includes("Bambu")) return { source_slicer: "BambuStudio" };
      return { source_slicer: null };
    },
    importTemplateMetadata: (
      projectSettingsJson: string, sourceModel: string | null, sliceInfo: string | null, modelSettings: string | null,
      sidecar: string | null, options: { slicerId: string; explicitSlicerHint: boolean },
    ) => {
      const settings: any = pyJsonLoads(projectSettingsJson);
      if (settings["invalid"]) throw new ValueError("Invalid project input");
      const sidecarValue: any = sidecar ? pyJsonLoads(sidecar) : null;
      const has = (key: string) => Object.prototype.hasOwnProperty.call(settings, key);
      return {
        settings, plate_value: has("plate") ? settings["plate"] : null,
        sidecar_bed: sidecarValue !== null && typeof sidecarValue === "object" && !Array.isArray(sidecarValue) && "bed" in sidecarValue
          ? sidecarValue["bed"] : null,
        printer_model: has("printer_model") ? settings["printer_model"] : "P1S", selected_slicer: options.slicerId,
        nozzle_diameter: has("nozzle") ? settings["nozzle"] : "0.4",
        filament_count: has("filament_settings_id") ? settings["filament_settings_id"].length : 0,
        source_slicer: sourceModel && sourceModel.includes("Bambu") ? "BambuStudio" : null,
        source_version: options.explicitSlicerHint ? "1.0" : null,
        calls: [modelSettings, sliceInfo === null],
      };
    },
    selectUserTemplateMetadataTarget: (options: { slicer: string; buildPlateId: string | null }) => ({
      slicerId: options.slicer, applicationVersion: "app-1", buildPlateUid: `plate:${options.buildPlateId === null ? "None" : options.buildPlateId}`,
    }),
    readProjectMaterialSlots: (project: any, _options: unknown) =>
      (pyGetItem(project, "filament_settings_id") as unknown[]).map((_, index) => ({ slot: index })),
    nativeProjectSourceCatalog: (slicerId: string) =>
      slicerId === "PrusaSlicer" ? { filament_slot_policy: "preserve_native_capacity" } : {},
    processSettingAliases: (slicerId: string) =>
      slicerId === "PrusaSlicer" ? {} : { initial_layer_height: "initial_layer_print_height", wall: "wall_loops" },
    // Only read when it is called by functions that the cases do not use.
    readProjectLayout: () => { throw new Error("not used"); },
    resolveTemplateBuildPlate: () => { throw new Error("not used"); },
    projectSourceHints: (project: any) => {
      const hints: Record<string, string> = {};
      for (const key of ["source_slicer", "source_version"]) {
        const value = project[`_lumina_template_${key}`];
        if (typeof value === "string" && value) hints[key] = value;
      }
      return hints;
    },
  };
});

const templates = await import("../src/core/custom_3mf_templates.ts");
const { MemoryTemplateStore } = templates;

const cases = fixtureLoads("templates/template_cases.json");

const normalizePath = (text: string): string => text.replace(/'[^']*\/([0-9a-f]{32}\.json)'/g, "'<dir>/$1'");

function errorEntry(error: any): Record<string, unknown> {
  const entry: Record<string, unknown> = { type: error?.name, message: normalizePath(String(error?.message)) };
  const extras: Record<string, string> = {
    error_type: "error_type", layout: "layout", required_slots: "required_slots", available_slots: "available_slots",
    field: "field", material_count: "material_count", value_count: "value_count", mapping_mode: "mapping_mode",
  };
  for (const [python, camel] of Object.entries(extras)) if (camel in error) entry[python] = error[camel];
  if (error?.error_type === undefined) delete entry["error_type"];
  return entry;
}

const snapshot = (store: InstanceType<typeof MemoryTemplateStore>): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const scope of ["user", "project"] as const) {
    for (const [id, text] of [...store.documents.get(scope)!].sort(([a], [b]) => (a + ".json" < b + ".json" ? -1 : 1))) {
      result[`${scope}/${id}.json`] = text;
    }
  }
  return result;
};

describe("custom 3MF templates", () => {
  it("replays the scripted sequence of the original module", async () => {
    const store = new MemoryTemplateStore();
    templates.setTemplateStore(store);
    let counter = 0;
    const idFactory = () => (++counter).toString(16).padStart(32, "0");
    let checked = 0;
    const expectedAll: Record<string, string> = {};
    for (const item of cases.operations) {
      const op = item.op;
      const label = `${pyJsonDumps(op).slice(0, 160)}`;
      let actual: { output?: unknown; error?: Record<string, unknown> };
      try {
        let output: unknown = null;
        switch (op[0]) {
          case "import":
            output = await templates.importTemplate(new Blob([fixtureBytes(`templates/zips/${op[1]}`)]), op[2], { slicerHint: op[3], idFactory });
            break;
          case "list":
            output = await templates.listTemplates();
            break;
          case "load":
            output = await templates.loadTemplate(op[1]);
            break;
          case "delete":
            output = await templates.deleteTemplate(op[1]);
            break;
          case "write":
          case "write-bytes": {
            const name: string = op[2];
            const text = op[0] === "write" ? op[3] : "�".repeat(op[3].length / 2);
            // glob("*.json") only sees .json files
            if (name.endsWith(".json")) store.documents.get(op[1])!.set(name.slice(0, -5), text);
            break;
          }
          case "mkdir":
            break;
          case "process":
            output = templates.extractPrintProcess(op[1], { nozzleDiameter: op[2] });
            break;
          case "capacity":
            output = templates.requireTemplateSlotCapacity(op[1], op[2], { target: { slicerId: op[3], applicationVersion: "app-1", buildPlateUid: "plate:None" } as any });
            break;
          case "request": {
            const o = op[4] ?? {};
            output = templates.buildTemplateProjectRequest(op[1], op[2], {
              target: { slicerId: op[3], applicationVersion: "app-1", buildPlateUid: "plate:p1" } as any,
              ...("filament_slot_mode" in o ? { filamentSlotMode: o.filament_slot_mode } : {}),
              ...("source_slot_indices" in o ? { sourceSlotIndices: o.source_slot_indices } : {}),
              ...("process_settings" in o ? { processSettings: o.process_settings } : {}),
              ...("source_profile" in o ? { sourceProfile: o.source_profile } : {}),
              ...("override_build_plate" in o ? { overrideBuildPlate: o.override_build_plate } : {}),
            });
            break;
          }
          default:
            throw new Error(`unknown operation ${op[0]}`);
        }
        actual = { output };
      } catch (error) {
        actual = { error: errorEntry(error) };
      }
      if (item.error) {
        const expected = { ...item.error, message: normalizePath(item.error.message) };
        expect({ label, error: actual.error }).toEqual({ label, error: expected });
      } else if (op[0] === "import" || op[0] === "list" || op[0] === "load" || op[0] === "capacity" || op[0] === "process" || op[0] === "request") {
        expect({ label, error: actual.error }).toEqual({ label, error: undefined });
        expect({ label, output: pyJsonDumps(actual.output) }).toEqual({ label, output: pyJsonDumps(item.output) });
      } else if (op[0] === "delete") {
        expect({ label, error: actual.error }).toEqual({ label, error: undefined });
      }
      for (const name of item.filesRemoved) delete expectedAll[name];
      Object.assign(expectedAll, item.filesChanged);
      // Files that are not *.json are invisible to the module and not represented in the store.
      const expectedFiles = Object.fromEntries(Object.entries(expectedAll).filter(([name]) => name.endsWith(".json")));
      const actualFiles = snapshot(store);
      // The raw invalid UTF-8 file is shown with replacement characters by the reference.
      expect({ label, files: actualFiles }).toEqual({ label, files: expectedFiles });
      checked += 1;
    }
    expect(checked).toBe(cases.operations.length);
    void PyFloat;
  });

  it("uses the browser store when none is injected, and requires one without IndexedDB", async () => {
    templates.setTemplateStore(null);
    if (typeof indexedDB === "undefined") {
      await expect(templates.listTemplates()).rejects.toThrow(/Template store has not been set/);
    } else {
      expect(Array.isArray(await templates.listTemplates())).toBe(true);
    }
    templates.setTemplateStore(null);
  });
});
