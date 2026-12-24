// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/export_material_selection.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Transfer source material facts to FatCat's native selection policy.
 *
 * Load the machine registry and FatCat (`loadFatcat`) before calling these functions. Importing this
 * module also connects `presentMaterialSelection` to `toHttpException`.
 */

import { setMaterialSelectionPresenter } from "../api/errors.ts";
import { FileNotFoundError, IndexError, PyTypeError, ValueError } from "../engine/errors.ts";
import { getEngineId, removeFile } from "../engine/storage.ts";
import { isPyNumber, pyBool, pyGetItem, pyIntNumber, pyLower, pyStr, pyTypeName } from "../lib/py_builtins.ts";
import {
  type MetadataTarget, buildBuiltinProjectSettingsRequest, composeProjectSettings, externalSpoolFilamentMap,
  nativeBuildPlateUid, nativeSourceForTarget, resolveProjectMaterials, selectMetadataTarget,
  selectUserTemplateMetadataTarget,
} from "../utils/fatcat_metadata.ts";
import { resolveExportDevice } from "../utils/slicer_3mf_support.ts";
import {
  buildTemplateProjectRequest, importedTemplateBuildPlate, loadTemplate, templateExportProcessSettings,
} from "./custom_3mf_templates.ts";
import { NativeMaterialSelectionError } from "./errors.ts";
import { type PreviewColors, resolveCoatingMaterial } from "./export_materials.ts";
import { loadMachineRegistry } from "./machine_registry.ts";
import { materialOutputNames } from "./material_lut_synthesis.ts";
import { type ExportPlan, resolveExportPlan } from "./print_layers.ts";
import { buildVirtualMaterialRegistry } from "./recipe_virtual_materials.ts";
import { prepareTemplateForExport } from "./template_material_mapping.ts";

/** A native selection. Numbers follow `python_json.ts`, which keeps 1 and 1.0 apart. */
export type MaterialSelection = Record<string, any>;

/** The fields of `MaterialParams` that are needed here. */
export interface ArchiveMaterial {
  readonly name: string;
  readonly material_type: string | null;
  readonly estimated_rgb: ArrayLike<number>;
}

/** The field of `LUTMetadata` that is needed here. Other fields are only passed on. */
export interface SourceLutMetadata {
  readonly palette?: readonly unknown[] | null;
}

/** The fields of a `ColorSystem` entry that are needed here. */
export interface ColorSystemConfig {
  readonly slots: readonly string[];
  /** The keys are slot numbers. */
  readonly preview: PreviewColors;
  readonly map: Readonly<Record<string, number>>;
}

/** Functions of other modules: they load data or are not ported here. */
export interface MaterialSelectionDependencies {
  /** `core/material_lut_provider.load_materials`. `materialsDir` is missing for the normal library. */
  loadMaterials(
    directoryNames: readonly string[], options: { materialsDir?: string },
  ): Promise<readonly ArchiveMaterial[]>;
  /**
   * The path from `LUTManager.resolve_source_selection`. If it makes a file for `legacy_multi` or
   * `native_bundle`, it must be a temporary file of this engine (`newTempPath`), which is then deleted here.
   */
  resolveSourceSelection(options: {
    sourceKind: string; lutName: unknown; lutNames: unknown; materialType: unknown; vendor: unknown;
    dbNames: unknown;
  }): Promise<string>;
  /** The metadata from `LUTManager.load_lut_with_metadata`. */
  loadLutMetadata(path: string): Promise<SourceLutMetadata | null>;
  /** `config.ColorSystem.get`. */
  getColorSystem(colorMode: string): ColorSystemConfig;
  /** `core/pipeline/preview_color_utils.build_palette_preview_colors`. */
  buildPalettePreviewColors(
    palette: readonly unknown[], colorConfig: ColorSystemConfig,
  ): [names: readonly string[], colors: PreviewColors];
  /** `core/pipeline/preview_color_utils.build_lut_material_types`. */
  buildLutMaterialTypes(
    metadata: SourceLutMetadata | null, names: readonly string[],
  ): ReadonlyMap<string, string | null>;
  /** `core/converter._resolve_material_archive_backing_color_id`. */
  resolveMaterialArchiveBackingColorId(selectedMaterials: unknown, index: unknown): number;
}

/**
 * Request parameters or a source context, with Python's keys. `undefined` means that a key is missing,
 * and `null` is `None`. This matters for `lut_metadata` in a source context. `preview_colors` is a `Map`.
 */
export type SelectionParams = Readonly<Record<string, any>>;

const get = (mapping: SelectionParams, key: string): any => mapping[key] ?? null;
const textOr = (value: unknown, fallback: string): string => (pyBool(value) ? pyStr(value) : fallback);

/** `{**source, **params}`: a key whose value is `undefined` is missing. */
function mergeFacts(source: SelectionParams, params: SelectionParams): Record<string, any> {
  return { ...source, ...Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) };
}

/** Bind SDK identities to the existing device and plate settings. */
export function presentMaterialSelection(
  selection: Readonly<MaterialSelection>,
  options: { deviceProfileId?: string | null; target?: MetadataTarget | null } = {},
): MaterialSelection {
  const item = (key: string): any => pyGetItem(selection, key);
  const result: MaterialSelection = { ...selection };
  const registry = loadMachineRegistry();
  const source = nativeSourceForTarget(options.target ?? {
    slicerId: pyStr(item("slicer_id")),
    applicationVersion: selectUserTemplateMetadataTarget({
      slicer: pyStr(item("slicer_id")), buildPlateId: null,
    }).applicationVersion,
    machineUid: pyStr(item("machine_uid")),
    nozzleUid: pyStr(item("nozzle_uid")),
    buildPlateUid: pyStr(item("build_plate_uid")),
  });
  const profiles = [...registry.devicesById.values()].filter((profile) =>
    profile.slicerId === item("slicer_id") &&
    profile.sourceProfileName === pyGetItem(source, "source_machine_profile_name") &&
    `nozzle:${profile.nozzleSize}mm` === item("nozzle_uid"));
  const profile = profiles.find((entry) => entry.deviceProfileId === options.deviceProfileId) ?? profiles[0];
  if (profile === undefined) {
    throw new ValueError("No Lumina device identity for the selected native material target");
  }
  result["device_profile_id"] = profile.deviceProfileId;
  result["machine_profile_id"] = profile.machineProfileId;
  const nativePlates = new Map<string, Record<string, unknown>>(
    (item("build_plates") as any[]).map((plate) => [pyGetItem(plate, "build_plate_uid"), plate]),
  );
  result["build_plates"] = profile.buildPlates.flatMap((plate) => {
    const native = nativePlates.get(nativeBuildPlateUid(plate.id));
    return native ? [{ ...native, id: plate.id, name: plate.displayName }] : [];
  });
  return result;
}

setMaterialSelectionPresenter((selection) => presentMaterialSelection(selection));

/** `"{:02X}".format(value)`. */
function hexByte(value: unknown): string {
  if (value === null || value === undefined) {
    throw new PyTypeError("unsupported format string passed to NoneType.__format__");
  }
  const number = typeof value === "boolean" ? Number(value) : value;
  const isInteger = typeof number === "bigint" || (typeof number === "number" && Number.isInteger(number));
  if (!isInteger) {
    throw new ValueError(`Unknown format code 'X' for object of type '${pyTypeName(value)}'`);
  }
  const integer = BigInt(number);
  const sign = integer < 0n ? "-" : "";
  const digits = (integer < 0n ? -integer : integer).toString(16).toUpperCase();
  return sign + digits.padStart(2 - sign.length, "0");
}

/** `"#{:02X}{:02X}{:02X}".format(*rgb[:3])`. */
function rgbHex(rgb: unknown): string {
  if (rgb === null || rgb === undefined || typeof rgb === "boolean" || isPyNumber(rgb)) {
    throw new PyTypeError(`'${pyTypeName(rgb)}' object is not subscriptable`);
  }
  const channels: ArrayLike<unknown> = Array.from(rgb as ArrayLike<unknown>).slice(0, 3);
  const parts = [0, 1, 2].map((index) => {
    if (index >= channels.length) {
      throw new IndexError(`Replacement index ${index} out of range for positional args tuple`);
    }
    return hexByte(channels[index]);
  });
  return `#${parts.join("")}`;
}

/** `_source_materials`: the materials in the order of their slots. */
export async function sourceMaterials(
  params: SelectionParams, sourceContext: SelectionParams | null, dependencies: MaterialSelectionDependencies,
  givenPlan: ExportPlan | null = null,
): Promise<Record<string, any>[]> {
  const source = sourceContext ?? params;
  const isMaterialArchive = get(source, "material_source") === "material_archive";
  let metadata: SourceLutMetadata | null = null;
  let names: string[];
  let colors: PreviewColors;
  let types: ReadonlyMap<string, string | null> = new Map();
  if (isMaterialArchive) {
    const root = [get(source, "materials_dir"), get(source, "project_materials_dir")].find(pyBool);
    const outputs = materialOutputNames(
      get(source, "selected_materials"), get(source, "material_backing_material_dir_name"),
    );
    const materials = await dependencies.loadMaterials(outputs, root === undefined ? {} : { materialsDir: root });
    names = materials.map((material) => material.name);
    colors = new Map(materials.map(({ estimated_rgb: rgb }, index) => [
      index, [pyIntNumber(rgb[0]), pyIntNumber(rgb[1]), pyIntNumber(rgb[2]), 255],
    ]));
    types = new Map(materials.map((material) => [material.name, material.material_type]));
  } else {
    metadata = get(source, "lut_metadata");
    if (metadata === null) {
      let path: string = get(source, "lut_path");
      let ownsPath = false;
      if (!pyBool(path)) {
        path = await dependencies.resolveSourceSelection({
          sourceKind: textOr(get(params, "source_kind"), "legacy_single"),
          lutName: get(params, "lut_name"),
          lutNames: get(params, "lut_names"),
          materialType: get(params, "material_type"),
          vendor: get(params, "vendor"),
          dbNames: get(params, "db_names"),
        });
        ownsPath = ["legacy_multi", "native_bundle"].includes(get(params, "source_kind"));
      }
      try {
        metadata = await dependencies.loadLutMetadata(path);
      } finally {
        // Only temporary files are in the directory of this engine, as in TEMP_DIR.
        if (ownsPath && path.startsWith(`${getEngineId()}/`)) await removeFile(path);
      }
    }
    const colorConfig = dependencies.getColorSystem(textOr(get(params, "color_mode"), "4-Color (RYBW)"));
    const palette = metadata?.palette ?? [];
    if (palette.length > 0) {
      const [paletteNames, paletteColors] = dependencies.buildPalettePreviewColors(palette, colorConfig);
      names = [...paletteNames];
      colors = paletteColors;
    } else {
      names = [...colorConfig.slots];
      colors = colorConfig.preview;
    }
  }
  // Use a complete or expanded canonical palette from the preview, while
  // retaining the full source palette for older caches of used slots only.
  const cachedNames = sourceContext === null ? null : get(source, "slot_names");
  if (Array.isArray(cachedNames) && cachedNames.length > 0 && cachedNames.length >= names.length) {
    names = [...cachedNames];
    const cachedColors = get(source, "preview_colors");
    if (cachedColors instanceof Map) colors = cachedColors;
    // Use the same explicit metadata (or its absence) as generation,
    // rather than a reloaded LUT's inferred, potentially smaller palette.
    if (!isMaterialArchive && source["lut_metadata"] !== undefined) metadata = source["lut_metadata"];
  }
  if (!isMaterialArchive) types = dependencies.buildLutMaterialTypes(metadata, names);

  const plan = givenPlan ?? resolveExportPlan(mergeFacts(source, params));
  const profiles = get(params, "native_filament_profiles");
  const addChoice = (record: Record<string, any>): Record<string, any> => {
    const { name } = record;
    const choice = profiles instanceof Map ? profiles.get(name)
      : pyBool(profiles) && Object.hasOwn(profiles, name) ? profiles[name] : null;
    if (pyBool(choice)) record["native_filament_profile_name"] = choice;
    return record;
  };
  const coating = plan.coatingHeightMm
    ? resolveCoatingMaterial(get(params, "coating_material"), {
      slotNames: names, previewColors: colors, materialTypes: types,
    })
    : null;
  const records = names.map((name, index) => {
    const key = [name, index, String(index)].find((candidate) => colors.has(candidate));
    const rgb = key === undefined ? [128, 128, 128] : colors.get(key);
    return addChoice({ name, colour: rgbHex(rgb), material_type: types.get(name) ?? null });
  });
  const overrides = get(source, "recipe_overrides");
  const [virtuals] = buildVirtualMaterialRegistry(pyBool(overrides) ? overrides : [], records.length);
  const identity = (name: string, color: string): string => JSON.stringify([pyLower(name), pyLower(color)]);
  const seen = new Set(records.map((record) => identity(record["name"], record["colour"])));
  for (const material of virtuals) {
    const key = identity(material.name, material.hex);
    if (seen.has(key)) continue;
    seen.add(key);
    records.push(addChoice({ name: material.name, colour: material.hex }));
  }
  if (coating && !records.some((record) => record["name"] === coating.name)) {
    records.push(addChoice({
      name: coating.name, colour: rgbHex(coating.rgb), material_type: coating.materialType,
    }));
  }
  return records;
}

export interface MaterialSelectionOptions {
  /** The session's source. Without it, `params` describe the source. */
  sourceContext?: SelectionParams | null;
  dependencies: MaterialSelectionDependencies;
}

async function resolveTemplateSelection(
  params: SelectionParams, sourceContext: SelectionParams | null, dependencies: MaterialSelectionDependencies,
  facts: SelectionParams, plan: ExportPlan,
): Promise<MaterialSelection> {
  const savedTemplate = await loadTemplate(pyStr(params["custom_3mf_template_id"]));
  const slicer = get(params, "slicer");
  const buildPlateId = get(params, "build_plate_id");
  let target = selectUserTemplateMetadataTarget({
    slicer: pyStr(pyBool(slicer) ? slicer : pyGetItem(savedTemplate, "_lumina_template_slicer")),
    buildPlateId,
  });
  const [, profile] = resolveExportDevice({
    printerId: textOr(get(params, "printer_id"), "bambu-h2d"),
    slicer: target.slicerId,
    nozzleSize: get(params, "nozzle_size"),
    deviceProfileId: get(params, "device_profile_id"),
    buildPlateId,
  });
  const source = sourceContext ?? params;
  const isMaterialArchive = get(source, "material_source") === "material_archive";
  let materials: Record<string, any>[];
  try {
    materials = await sourceMaterials(params, sourceContext, dependencies, plan);
  } catch (error) {
    // Report an unusable saved routing map even before a palette is selected.
    if (error instanceof ValueError || error instanceof FileNotFoundError) {
      prepareTemplateForExport(savedTemplate, { target });
    }
    throw error;
  }
  let palette = materials;
  let filamentSlotMode = isMaterialArchive ? "compact" : "auto";
  let sourceSlotIndices: Record<string, number> | null = null;
  if (plan.splitBacking) {
    // Only the backing palette is fixed before meshing. The model writer
    // projects its actual occupied material slots before publishing the ZIP.
    let backingIndex: number;
    if (isMaterialArchive) {
      const indexKey = "material_backing_material_index";
      backingIndex = dependencies.resolveMaterialArchiveBackingColorId(
        materialOutputNames(get(source, "selected_materials"), get(source, "material_backing_material_dir_name")),
        source[indexKey] === undefined ? get(params, indexKey) : source[indexKey],
      );
    } else {
      const { map } = dependencies.getColorSystem(textOr(get(params, "color_mode"), "4-Color (RYBW)"));
      const name = textOr(get(params, "backing_color_name"), "White");
      backingIndex = Object.hasOwn(map, name) ? map[name]! : 0;
    }
    const backing = materials.at(backingIndex);
    if (backing === undefined) throw new IndexError("list index out of range");
    palette = [backing];
    filamentSlotMode = "compact";
    sourceSlotIndices = { [backing["name"]]: backingIndex };
  }

  const template = prepareTemplateForExport(savedTemplate, { target, targetSlots: palette.length });
  if (!pyBool(buildPlateId)) {
    const plate = importedTemplateBuildPlate(template, target);
    target = { ...target, buildPlateUid: pyGetItem(plate, "build_plate_uid") };
  }
  composeProjectSettings(template, buildTemplateProjectRequest(template, palette, {
    target,
    filamentSlotMode,
    sourceSlotIndices,
    processSettings: await templateExportProcessSettings(facts, { slicer: target.slicerId, plan }),
    sourceProfile: {
      registry: profile !== null,
      brand: profile?.brand ?? "",
      display_name: profile?.displayName ?? "",
      slicer_id: target.slicerId,
    },
    overrideBuildPlate: true,
  }));
  return {
    ready: true, materials: [], issues: [], build_plates: [],
    slicer_id: textOr(slicer, ""), machine_uid: "", nozzle_uid: "", build_plate_uid: "",
    device_profile_id: textOr(get(params, "device_profile_id"), ""), machine_profile_id: "",
  };
}

/** Preflight native material choices without changing any process settings. */
export async function resolveExportMaterialSelection(
  params: SelectionParams, { sourceContext = null, dependencies }: MaterialSelectionOptions,
): Promise<MaterialSelection> {
  const facts = mergeFacts(sourceContext ?? params, params);
  if (sourceContext !== null) {
    for (const [key, fallback] of [["material_source", "lut"], ["surface_overlay_enabled", null]] as const) {
      facts[key] = [sourceContext[key], params[key], fallback].find((value) => value !== undefined);
    }
  }
  const plan = resolveExportPlan(facts);
  if (pyBool(get(params, "custom_3mf_template_id"))) {
    return resolveTemplateSelection(params, sourceContext, dependencies, facts, plan);
  }
  const deviceProfileId = get(params, "device_profile_id");
  const nozzleSize = get(params, "nozzle_size");
  const target = selectMetadataTarget({
    slicer: textOr(get(params, "slicer"), "BambuStudio"),
    printerId: textOr(get(params, "printer_id"), "bambu-h2d"),
    nozzleSize: pyBool(nozzleSize) ? nozzleSize : "0.4",
    deviceProfileId,
    buildPlateId: get(params, "build_plate_id"),
  });
  const request = buildBuiltinProjectSettingsRequest(
    {}, await sourceMaterials(params, sourceContext, dependencies, plan), { target },
  );
  return presentMaterialSelection(resolveProjectMaterials(request), { deviceProfileId, target });
}

/** Reject unresolved choices before geometry generation. */
export async function requireExportMaterialSelection(
  params: SelectionParams, options: MaterialSelectionOptions,
): Promise<MaterialSelection> {
  const selection = await resolveExportMaterialSelection(params, options);
  const material = get(params, "external_spool_material");
  if (material !== null) {
    externalSpoolFilamentMap(
      material,
      (selection["materials"] as any[]).map((slot) => pyGetItem(slot, "name")),
      { slicerId: selection["slicer_id"], machineUid: selection["machine_uid"] },
    );
  }
  if (!pyBool(selection["ready"])) throw new NativeMaterialSelectionError(selection);
  return selection;
}
