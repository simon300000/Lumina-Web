// SPDX-License-Identifier: AGPL-3.0-only
// Compares core/export_material_selection.ts and core/recipe_virtual_materials.ts with Python
// (tests/fixtures/material_selection/cases.json.gz from tools/oracle/gen_material_selection.py).
//
// Rules, committed before the first Web run:
// - results are compared as compact JSON texts: values, the order of fields and lists, and 1 and 1.0 must
//   all be the same. For the presenter of every device, the SHA-256 of these texts is compared;
// - errors: same type, text and fields (a JSON text for the material selection). Only the directory in a
//   file-not-found message may differ;
// - HTTP errors: same status and same JSON text of `detail`;
// - the modules that are not ported yet are replaced by their recorded results: the calls, their order
//   and their arguments must be the same, also when one of them fails;
// - the requests for FatCat: the same JSON texts in the same order (template requests are only
//   validated, so the results do not show them);
// - a LUT file that was made for this call is deleted exactly when Python deletes it (only temporary
//   files, also after an error). Other LUT files are kept;
// - the parameters, the source context and the selections may not be changed.
import { createHash } from "node:crypto";
import { gunzipSync } from "fflate";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { toHttpException } from "../src/api/errors.ts";
import { MemoryTemplateStore, importTemplate, setTemplateStore } from "../src/core/custom_3mf_templates.ts";
import { CoreError, NativeMaterialSelectionError } from "../src/core/errors.ts";
import {
  type MaterialSelectionDependencies, presentMaterialSelection, requireExportMaterialSelection,
  resolveExportMaterialSelection, sourceMaterials,
} from "../src/core/export_material_selection.ts";
import { buildVirtualMaterialRegistry } from "../src/core/recipe_virtual_materials.ts";
import { ValueError } from "../src/engine/errors.ts";
import { fileExists, getEngineId, openFileWriter } from "../src/engine/storage.ts";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json.ts";
import {
  buildBuiltinProjectSettingsRequest, resolveProjectMaterials, selectMetadataTarget,
} from "../src/utils/fatcat_metadata.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import { fixtureBytes } from "./support/threemf.ts";
import { installMachineRegistry } from "./support/threemf_package.ts";

const requests = vi.hoisted(() => [] as unknown[]);
vi.mock("../src/utils/fatcat_metadata.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/fatcat_metadata.ts")>();
  return {
    ...original,
    composeProjectSettings: (project: any, request: any) => {
      requests.push(request);
      return original.composeProjectSettings(project, request);
    },
    resolveProjectMaterials: (request: any) => {
      requests.push(request);
      return original.resolveProjectMaterials(request);
    },
  };
});

const devices = vi.hoisted(() => ({ value: "all" }));
vi.mock("../src/core/machine_registry.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/machine_registry.ts")>();
  return {
    ...original,
    loadMachineRegistry: (...args: []) => {
      const registry = original.loadMachineRegistry(...args);
      if (devices.value === "all") return registry;
      const entries = devices.value === "none" ? [] : [...registry.devicesById];
      const copies = entries.map(([id, device]) => [
        `copy:${id}`, { ...device, deviceProfileId: `copy:${id}`, machineProfileId: "copy" },
      ] as const);
      return { devicesById: new Map([...entries, ...copies]) };
    },
  };
});

const reference = JSON.parse(
  new TextDecoder().decode(gunzipSync(fixtureBytes("material_selection/cases.json.gz"))),
) as any;
const dumps = (value: unknown): string => pyJsonDumps(value, { ensureAscii: false, separators: [",", ":"] });

const temp = `${getEngineId()}/`;
const toPath = (text: string): string => text.replace("<temp>/", temp).replace("<library>/", "library/");
const fromPath = (text: string): string => text.replace(temp, "<temp>/").replace("library/", "<library>/");

const withoutDirectory = (text: string): string => text.replace(/'[^']*\/([0-9a-f]{32}\.json)'/, "'$1'");

function describeError(error: any): any {
  const result: any = { type: error.name, message: withoutDirectory(error.message) };
  for (const key of ["error_type", "layout", "required_slots", "available_slots"]) {
    if (error[key] !== undefined) result[key] = JSON.parse(dumps(error[key]));
  }
  if (error instanceof NativeMaterialSelectionError) result.material_selection = dumps(error.material_selection);
  return result;
}

const expectedError = (error: any): any => ({ ...error, message: withoutDirectory(error.message) });

/** `make_source` of tools/oracle/gen_material_selection.py. Python dictionaries of colours are Maps. */
function makeSource(value: any): any {
  if (value === null) return null;
  const source = structuredClone(value);
  if (Array.isArray(source.preview_colors)) source.preview_colors = new Map(source.preview_colors);
  else if (source.preview_colors) source.preview_colors = new Map(Object.entries(source.preview_colors));
  for (const key of ["lut_metadata"]) {
    if (source[key]) {
      source[key].palette = source[key].palette.map((entry: any) => ({ hex_color: null, ...entry }));
      source[key].extensions ??= {};
    }
  }
  if (source.lut_path) source.lut_path = toPath(source.lut_path);
  return source;
}

/** The dependencies return the recorded results, if they are called in the same way. */
function replay(calls: any[]): MaterialSelectionDependencies {
  const next = (name: string, args: any[]): any => {
    const call = calls.shift();
    const normalized = JSON.parse(JSON.stringify(args), (_, value) => (typeof value === "string" ? fromPath(value) : value));
    expect({ name, arguments: normalized }).toEqual({ name: call?.name, arguments: call?.arguments });
    if (call.error) {
      expect(call.error.type).toBe("ValueError");
      throw new ValueError(call.error.message);
    }
    return call.result;
  };
  return {
    loadMaterials: async (names, options) => next("loadMaterials", [
      names, options.materialsDir === undefined ? {} : { materials_dir: options.materialsDir },
    ]),
    resolveSourceSelection: async (options) => toPath(next("resolveSourceSelection", [{
      source_kind: options.sourceKind, lut_name: options.lutName, lut_names: options.lutNames,
      material_type: options.materialType, vendor: options.vendor, db_names: options.dbNames,
    }])),
    loadLutMetadata: async (path) => next("loadLutMetadata", [path]),
    getColorSystem: (mode) => {
      const result = next("getColorSystem", [mode]);
      return { ...result, preview: new Map(result.preview) };
    },
    buildPalettePreviewColors: (palette, colorConfig) => {
      const [names, colors] = next(
        "buildPalettePreviewColors", [palette.map((entry: any) => entry.color), colorConfig.slots],
      );
      return [names, new Map(colors)];
    },
    buildLutMaterialTypes: (metadata, names) =>
      new Map(Object.entries(next("buildLutMaterialTypes", [metadata, names]))),
    resolveMaterialArchiveBackingColorId: (selected, index) =>
      next("resolveMaterialArchiveBackingColorId", [selected, index]),
  };
}

async function execute(
  item: any, call: (params: any, source: any, dependencies: MaterialSelectionDependencies) => unknown,
): Promise<any> {
  const params = makeSource(item.params);
  const source = makeSource(item.source);
  const frozen = structuredClone([params, source]);
  const resolved = item.options.resolved ? toPath(item.options.resolved) : null;
  if (resolved) await (await openFileWriter(resolved)).close();
  const calls = structuredClone(item.calls);
  const result: any = {};
  requests.length = 0;
  try {
    result.output = dumps(await call(params, source, replay(calls)));
  } catch (error: any) {
    if (!item.error) throw error;
    result.error = describeError(error);
    if (error instanceof CoreError) {
      const response = toHttpException(error, "Native material selection");
      result.http = [response.status_code, dumps(response.detail)];
    }
  }
  expect([params, source]).toEqual(frozen);
  expect(calls).toEqual([]);
  result.requests = requests.map(dumps);
  if (resolved) result.kept = await fileExists(resolved);
  return result;
}

/** The HTTP error of the reference (upstream ec3df716) as e31d78c8 answers it: see to_http_exception and TemplateSlotCapacityError. */
function currentHttp([status, text]: [number, string]): [number, string] {
  const detail = JSON.parse(text);
  if (typeof detail === "string" && status === 422) {
    return [status, dumps({ code: "core_validation_error", message: detail, recoverable: true })];
  }
  if (detail.code === "template_slot_capacity") {
    const { required_slots: target, available_slots: source } = detail;
    return [status, dumps({ ...detail, source_slots: source, target_slots: target, field: "filament_settings_id" })];
  }
  return [status, text];
}

function expected(item: any): any {
  const result: any = item.error ? { error: expectedError(item.error) } : { output: item.output };
  if (item.http) result.http = currentHttp(item.http);
  result.requests = item.requests;
  if ("kept" in item) result.kept = item.kept;
  return result;
}

beforeAll(async () => {
  installMachineRegistry();
  await loadFatcat();
  setTemplateStore(new MemoryTemplateStore());
  for (const [index, { file, slicer, id }] of (reference.templates as any[]).entries()) {
    await importTemplate(fixtureBytes(`threemf/templates/${file}`), `T${index}`, {
      slicerHint: slicer, idFactory: () => id,
    });
  }
});

it(`builds the same source materials (${reference.sources.length})`, async () => {
  expect(reference.sources.length).toBe(214);
  for (const item of reference.sources) {
    const actual = await execute(item, sourceMaterials);
    const { params, source, options } = item;
    expect({ params, source, options, ...actual }).toEqual({ params, source, options, ...expected(item) });
  }
});

it("builds the same virtual material registry", () => {
  expect(reference.registries.length).toBe(6);
  for (const { overrides, length, output } of reference.registries) {
    const [registry, regionMaps] = buildVirtualMaterialRegistry(overrides, length);
    // A JavaScript object would move the key "3" to the front.
    const regions = [...regionMaps].map(([key, value]) => `${dumps(key)}:${dumps([...value])}`);
    expect(`[${dumps(registry)},{${regions.join(",")}}]`).toBe(output);
  }
});

describe("complete selections", () => {
  const groups = new Map<string, any[]>();
  for (const item of reference.selections) {
    const words = item.name.split(" ");
    const group = words[0] === "template" ? words.slice(0, 2).join(" ") : words[0];
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  it("has all cases", () => {
    expect(reference.selections.length).toBe(262);
    for (const { slicer } of reference.templates) expect(groups.has(slicer) && groups.has(`template ${slicer}`)).toBe(true);
  });
  for (const [group, items] of groups) {
    it(`${group} (${items.length})`, async () => {
      for (const item of items) {
        const actual = await execute(item, (params, source, dependencies) => (
          item.call === "resolve" ? resolveExportMaterialSelection : requireExportMaterialSelection
        )(params, { sourceContext: source, dependencies }));
        expect({ name: item.name, ...actual }).toEqual({ name: item.name, ...expected(item) });
      }
    }, 120_000);
  }
});

describe("presenter", () => {
  it(`gives the same results for every device (${reference.devices.length})`, () => {
    expect(reference.devices.length).toBe(223);
    for (const { options, ...entries } of reference.devices) {
      for (const key of ["default", "plate"]) {
        const { plate, ...result } = entries[key];
        let actual: any;
        try {
          const target = selectMetadataTarget({
            slicer: options.slicer, printerId: options.printer_id, nozzleSize: options.nozzle_size,
            deviceProfileId: options.device_profile_id, buildPlateId: plate,
          });
          const selection = resolveProjectMaterials(buildBuiltinProjectSettingsRequest(
            {}, [{ name: "A", colour: "#102030", material_type: "PLA" }], { target },
          ));
          const results = [options.device_profile_id, null].flatMap((deviceProfileId) =>
            [target, null].map((given) =>
              dumps(presentMaterialSelection(selection, { deviceProfileId, target: given }))));
          actual = { sha256: createHash("sha256").update(results.join("\n")).digest("hex") };
        } catch (error) {
          if (!result.error) throw error;
          actual = { error: describeError(error) };
        }
        expect({ options, plate, ...actual }).toEqual({ options, plate, ...result });
      }
    }
  }, 600_000);

  it(`gives the same results and HTTP errors for changed selections (${reference.presented.length})`, () => {
    expect(reference.presented.length).toBe(29);
    for (const item of reference.presented) {
      const selection = pyJsonLoads(item.selection) as any;
      const actual: any = {};
      devices.value = item.devices;
      try {
        actual.output = dumps(presentMaterialSelection(selection, { deviceProfileId: item.device_profile_id }));
      } catch (error) {
        if (!item.error) throw error;
        actual.error = describeError(error);
      }
      expect(dumps(selection)).toBe(item.selection);
      try {
        const response = toHttpException(new NativeMaterialSelectionError(selection), "context");
        actual.http = [response.status_code, dumps(response.detail)];
      } catch (error) {
        if (!item.http_error) throw error;
        actual.http_error = describeError(error);
      }
      devices.value = "all";
      const { name, selection: _, device_profile_id: __, devices: ___, ...result } = item;
      expect({ name, ...actual }).toEqual({ name, ...result });
    }
    // About 1.5 s alone, but over 5 s when the full suite loads the machine.
  }, 60_000);
});
