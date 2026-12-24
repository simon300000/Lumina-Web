// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/fatcat_metadata.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Shared Lumina-to-FatCat metadata adapter. Lumina owns geometry, thumbnails and layer
 * modifiers; Fat Cat composes the selected target's project and package metadata.
 *
 * Call `loadFatcat()` (`wasm/fatcat.ts`) first; all functions here are synchronous. Project
 * JSON keeps Python's int/float distinction (see `lib/python_json.ts`), so never pass it
 * through JSON.parse/JSON.stringify.
 */
import {
  ExternalSpoolSelectionError, NativeMaterialSelectionError, TemplateHardwareMismatchError, TemplateLayoutError,
} from "../core/errors.ts";
import { LUMINA_PROJECT_PRESET_NAME } from "../core/machine_process_overlay.ts";
import {
  type DeviceProfile, MachineRegistrySelectionError, loadMachineRegistry, resolveMachineRegistryRoot,
  validateDeviceProfileSelection,
} from "../core/machine_registry.ts";
import { p3cManualFilamentMaps } from "../core/template_material_mapping.ts";
import { formatNativeNozzleSize, getPrinterProfile, normalizeSlicerSoftwareId } from "../config/printers.ts";
import {
  FileNotFoundError, JSONDecodeError, KeyError, PyTypeError, RuntimeError, ValueError,
} from "../engine/errors.ts";
import {
  formatGeneral, pyBool, pyCasefold, pyFloatValue, pyGet, pyGetItem, pyIntNumber, pyLower, pyRepr, pyStr, pyStrip,
} from "../lib/py_builtins.ts";
import { isPyNumber, pyFloat, pyJsonDumps, pyJsonLoads, toNumber } from "../lib/python_json.ts";
import { pathName } from "../lib/python_path.ts";
import type { Bounds } from "../lib/trimesh.ts";
import type { PackageReader } from "../lib/zip_file.ts";
import { ProjectValidationError, getFatcat } from "../wasm/fatcat.ts";
import { decodeUtf8 } from "../wasm/call.ts";

/** A JSON object in the representation of `lib/python_json.ts`. */
export type JsonObject = Record<string, any>;

/** Layout facts and native tower styles returned by FatCat (snake_case keys). */
export type ProjectLayout = JsonObject;

/** Fixed composer envelope around an opaque native project. */
export interface ProjectComposition extends JsonObject {
  project_settings_json: string;
  effective_settings: JsonObject;
  metadata_defaults: JsonObject;
  wipe_tower_dialect: JsonObject;
  build_item_properties: Record<string, string>;
  source_slot_mappings?: { source_id: string; slots: { source_slot_index: number; output_slot_index: number }[] }[];
  merged_slots?: { slot_id: number; slot_name: string; preview_color: string; material_id: string }[];
}

/** Composer output. */
export interface ModelComposition extends JsonObject {
  root_model: JsonObject;
  parts: JsonObject[];
  content_types: JsonObject[];
  relationships: JsonObject[];
  build_items?: { model_index: number; transform: string; properties: Record<string, string> }[];
}

/** An explicit output target shared by both composers. */
export interface MetadataTarget {
  readonly slicerId: string;
  readonly applicationVersion: string;
  readonly machineUid: string;
  readonly nozzleUid: string;
  readonly buildPlateUid: string;
}

/** Slicer identity needed to read source material slots. */
export type SourceMaterialTarget = Pick<MetadataTarget, "slicerId" | "applicationVersion">;

/** The geometry facts consumed by the model request builder. */
export interface MeshMetadataEntry {
  readonly mesh: { readonly bounds: Bounds | null };
  readonly objectName: string;
}

const COMPACT = { ensureAscii: false, separators: [",", ":"] } as const;

const PLATE_UIDS: Readonly<Record<string, string>> = {
  "cool-plate": "plate:cool",
  "smooth-cool-plate": "plate:cool",
  "engineering-plate": "plate:engineering",
  "smooth-pei-plate": "plate:smooth-pei",
  "smooth-high-temp-plate": "plate:smooth-pei",
  "textured-pei-plate": "plate:textured-pei",
  "textured-cool-plate": "plate:textured-cool",
  "supertack-plate": "plate:supertack",
};

const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

/** Assign X2D heads by exact exported material name and final slot order. */
export function externalSpoolFilamentMap(
  material: string,
  slotNames: readonly string[],
  options: { slicerId: string; machineUid: string; sourceSlotIndices?: ReadonlyMap<string, number> | null },
): number[] {
  if (options.slicerId !== "BambuStudio" || options.machineUid !== "bambu-lab:x2d") {
    throw new ExternalSpoolSelectionError(
      "External spool selection requires the built-in Bambu Studio X2D profile.",
    );
  }
  const matches = slotNames.filter((name) => name === material).length;
  if (matches > 1) {
    throw new ExternalSpoolSelectionError(
      `External spool material ${pyRepr(material)} matches multiple exported slots.`,
    );
  }
  if (!matches && !options.sourceSlotIndices?.has(material)) {
    throw new ExternalSpoolSelectionError(
      `External spool material ${pyRepr(material)} is missing from the exported palette.`,
    );
  }
  return slotNames.map((name) => (name === material ? 2 : 1));
}

/** Pass saved SwapTek assignments to FatCat in its one-based plate notation. Changes `request`. */
export function applyP3cHotendMapping(request: JsonObject, project: JsonObject): void {
  if (hasOwn(request["plate"], "filament_maps")) return;
  const heads = p3cManualFilamentMaps(project, request["slicer_id"], {});
  if (heads !== null) request["plate"]["filament_maps"] = heads;
}

/** Return the SDK identity for an existing Lumina plate choice. */
export function nativeBuildPlateUid(buildPlateId: string): string {
  if (buildPlateId.startsWith("prusa-sheet:")) return buildPlateId;
  return hasOwn(PLATE_UIDS, buildPlateId) ? PLATE_UIDS[buildPlateId]! : "";
}

/** Resolve slicer identity for a saved project with its own settings. */
export function selectUserTemplateMetadataTarget(options: {
  slicer: string;
  buildPlateId: string | null | undefined;
}): MetadataTarget {
  const slicerId = normalizeSlicerSoftwareId(options.slicer);
  const identity = metadataTargetIdentity(slicerId);
  return {
    slicerId,
    applicationVersion: pyStr(pyGetItem(identity, "application_version")),
    machineUid: "",
    nozzleUid: "",
    buildPlateUid: nativeBuildPlateUid(options.buildPlateId || ""),
  };
}

/** `functools.lru_cache(maxsize=None)` for one string argument. Errors are not cached. */
function cached<T>(compute: (key: string) => T): (key: string) => T {
  const values = new Map<string, T>();
  return (key) => {
    if (!values.has(key)) values.set(key, compute(key));
    return values.get(key)!;
  };
}

/** Read Fat Cat's public machine identity catalog for one target. Do not change the result. */
export const nativeProjectSourceCatalog = cached((slicerId: string): JsonObject => {
  const targetSlicerId = canonicalSlicerId(slicerId);
  const catalog = parseNativeJson(getFatcat().nativeProjectSourceCatalog(targetSlicerId));
  if (pyGet(catalog, "slicer_id") !== targetSlicerId) {
    throw new RuntimeError("Fat Cat source catalog returned a different slicer identity");
  }
  return catalog;
});

/** Read input aliases from FatCat's public process contract. */
export const processSettingAliases = cached((slicer: string): Record<string, string> => {
  const slicerId = canonicalSlicerId(slicer);
  const version = pyGetItem(metadataTargetIdentity(slicerId), "application_version") as string;
  const fields = pyJsonLoads(getFatcat().listNativeFields(slicerId, version));
  return pyGetItem(pyGetItem(fields, "process_settings_contract"), "aliases") as Record<string, string>;
});

/** The dict overloads of the original binding serialize their arguments like this. */
function dictionaryJson(value: JsonObject): string {
  return pyJsonDumps(value, { ...COMPACT, allowNan: false, sortKeys: true });
}

/** Return one exact public source record for a stable Fat Cat target. */
export function nativeSourceForTarget(target: MetadataTarget): JsonObject {
  return nativeProjectSource({
    slicer_id: target.slicerId,
    application_version: target.applicationVersion,
    machine_uid: target.machineUid,
    nozzle_uid: target.nozzleUid,
  });
}

function nativeProjectSource(request: JsonObject): JsonObject {
  return pyJsonLoads(getFatcat().nativeProjectSource(dictionaryJson(request))) as JsonObject;
}

/** Resolve a Lumina registry selection to Fat Cat's stable identity. */
export function selectMetadataTarget(options: {
  slicer: string;
  printerId: string;
  nozzleSize: unknown;
  deviceProfileId: string | null | undefined;
  buildPlateId: string | null | undefined;
}): MetadataTarget {
  const { slicer, printerId, nozzleSize, deviceProfileId, buildPlateId } = options;
  const targetSlicerId = canonicalSlicerId(normalizeSlicerSoftwareId(slicer));
  const nozzle = formatNativeNozzleSize(nozzleSize);
  if (nozzle === null) throw new ValueError(`Unsupported native nozzle selection: ${pyRepr(nozzleSize)}`);

  if (resolveMachineRegistryRoot() === null) {
    throw new FileNotFoundError("Machine registry not found: registry.json");
  }
  const registry = loadMachineRegistry();
  let profile: DeviceProfile;
  if (deviceProfileId) {
    try {
      [profile] = validateDeviceProfileSelection(registry, {
        deviceProfileId,
        printerId,
        slicer: targetSlicerId,
        nozzleSize: nozzle,
        buildPlateId: buildPlateId ?? null,
      });
    } catch (error) {
      if (error instanceof MachineRegistrySelectionError) throw new ValueError(error.message, { cause: error });
      throw error;
    }
  } else {
    const configured = getPrinterProfile(printerId);
    const matches = [...registry.devicesById.values()].filter((item) =>
      item.supported &&
      item.slicerId === targetSlicerId &&
      item.nozzleSize === nozzle &&
      pyCasefold(item.displayName) === pyCasefold(configured.displayName) &&
      pyCasefold(item.brand) === pyCasefold(configured.brand));
    if (matches.length !== 1) {
      throw new ValueError(
        "Fat Cat built-in export requires one exact Lumina registry device; " +
          `found ${matches.length} for ${targetSlicerId}/${configured.displayName}/${nozzle}`,
      );
    }
    profile = matches[0]!;
  }

  const selectedPlateId = pyStrip(String(buildPlateId || profile.defaultBuildPlateId || ""));
  let plateUid = "";
  if (selectedPlateId) {
    try {
      registry.resolveBuildPlate(profile.deviceProfileId, selectedPlateId);
    } catch (error) {
      if (error instanceof KeyError) throw new ValueError(pyStrip(error.message, "'"), { cause: error });
      throw error;
    }
    plateUid = nativeBuildPlateUid(selectedPlateId);
    if (!plateUid) {
      throw new ValueError(`Fat Cat has no build-plate identity for Lumina selection ${pyRepr(selectedPlateId)}`);
    }
  }

  const applicationVersion = pyGetItem(metadataTargetIdentity(targetSlicerId), "application_version");
  const nozzleUid = `nozzle:${nozzle}mm`;
  const source = nativeProjectSource({
    slicer_id: targetSlicerId,
    application_version: applicationVersion,
    source_machine_profile_name: profile.sourceProfileName,
    nozzle_uid: nozzleUid,
  });
  const availability = pyGet(source, "availability");
  if (!pyBool(availability) || pyGet(availability, "machine") !== "available") {
    throw new ValueError(
      `Fat Cat native machine source is unavailable for ${profile.sourceProfileName} ${nozzleUid}`,
    );
  }
  return {
    slicerId: targetSlicerId,
    applicationVersion: pyStr(applicationVersion),
    machineUid: pyStr(pyGetItem(source, "machine_uid")),
    nozzleUid,
    buildPlateUid: plateUid,
  };
}

function scalarText(input: unknown): string {
  let value = input;
  if (Array.isArray(value)) {
    if (value.length === 0) return "";
    value = value[0];
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  return pyStr(value);
}

function rgbHex(value: unknown): string {
  if (typeof value === "string") {
    const text = pyStrip(value).toUpperCase();
    if (text.startsWith("#") && ([...text].length === 7 || [...text].length === 9)) {
      return [...text].slice(0, 7).join("");
    }
  }
  const invalid = (): ValueError => new ValueError(`invalid Fat Cat material colour: ${pyRepr(value)}`);
  let channels: number[];
  if (typeof value === "string") channels = [...value].slice(0, 3).map(colourChannel);
  else if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    channels = Array.from(value as ArrayLike<unknown>).slice(0, 3).map(colourChannel);
  } else throw invalid();
  if (channels.length !== 3) throw invalid();
  if (channels.some((channel) => channel < 0 || channel > 255)) throw invalid();
  return `#${channels.map((channel) => channel.toString(16).toUpperCase().padStart(2, "0")).join("")}`;

  function colourChannel(channel: unknown): number {
    try {
      return pyIntNumber(channel);
    } catch (error) {
      // Python also lets OverflowError (infinity) through.
      if (error instanceof ValueError || error instanceof PyTypeError) throw invalid();
      throw error;
    }
  }
}

function canonicalSlicerId(slicerId: string): string {
  return normalizeSlicerSoftwareId(slicerId || "");
}

/** Build explicit material and process selections for Fat Cat C++. */
export function buildProjectSettingsRequest(
  settings: Readonly<Record<string, unknown>>,
  materialColours: readonly unknown[],
  options: {
    target: MetadataTarget;
    materialMode?: string;
    materialUids?: readonly string[] | null;
    filamentSlotMode?: string;
    defaultFilamentSourceSlot?: number | null;
    filamentSourceSlots?: readonly (number | null)[] | null;
    disableCutRetraction?: boolean;
  },
): JsonObject {
  if (materialColours.length === 0) {
    throw new ValueError("Fat Cat metadata requires at least one material colour");
  }
  const { target } = options;
  const colours = materialColours.map(rgbHex);
  const request: JsonObject = {
    slicer_id: target.slicerId,
    application_version: target.applicationVersion,
    machine_uid: target.machineUid,
    nozzle_uid: target.nozzleUid,
    build_plate_uid: target.buildPlateUid,
    material_mode: options.materialMode ?? "preserve_template",
    filament_slot_mode: options.filamentSlotMode ?? "preserve",
    enable_prime_tower: "1",
    filament_colour: colours,
    filament_multi_colour: [...colours],
  };
  if (options.materialUids != null) request["material_uids"] = [...options.materialUids];
  if (options.defaultFilamentSourceSlot != null) {
    request["default_filament_source_slot"] = options.defaultFilamentSourceSlot;
  }
  if (options.filamentSourceSlots != null) request["filament_source_slots"] = [...options.filamentSourceSlots];
  if (options.disableCutRetraction) request["disable_cut_retraction"] = true;
  const process: JsonObject = {};
  for (const [key, value] of Object.entries(settings)) {
    if (value !== null && value !== undefined) process[key] = scalarText(value);
  }
  request["process_settings"] = process;
  return request;
}

/** Build a Fat Cat bundled-source request from explicit Lumina facts. */
export function buildBuiltinProjectSettingsRequest(
  settings: Readonly<Record<string, unknown>>,
  materials: readonly Readonly<Record<string, unknown>>[],
  options: {
    target: MetadataTarget;
    filamentSlotMode?: string;
    nativePrintProfileName?: string | null;
    nativeFilamentProfileNames?: readonly string[] | null;
    sourceSlotColours?: Readonly<Record<string, unknown>> | null;
    mergeSources?: readonly JsonObject[] | null;
  },
): JsonObject {
  if (materials.length === 0) throw new ValueError("Fat Cat built-in metadata requires at least one material");
  const { target } = options;
  const colour = (material: Readonly<Record<string, unknown>>): unknown =>
    hasOwn(material, "colour") ? material["colour"] : "#808080";
  const request = buildProjectSettingsRequest(settings, materials.map(colour), {
    target,
    materialMode: "preserve_template",
    filamentSlotMode: options.filamentSlotMode ?? "preserve",
  });
  if (!target.buildPlateUid) delete request["build_plate_uid"];
  Object.assign(request, {
    project_source: "fatcat_native",
    hardware_mode: "preserve_source",
    machine_uid: target.machineUid,
    nozzle_uid: target.nozzleUid,
    source_materials: materials.map((material) => {
      const entry: JsonObject = {
        name: pyBool(material["name"]) ? pyStr(material["name"]) : "",
        colour: rgbHex(colour(material)),
      };
      if (material["material_type"] != null) entry["material_type"] = pyStr(material["material_type"]);
      if (pyBool(material["native_filament_profile_name"])) {
        entry["native_filament_profile_name"] = pyStr(material["native_filament_profile_name"]);
      }
      return entry;
    }),
  });
  if (target.buildPlateUid) request["build_plate_uid"] = target.buildPlateUid;
  // Bambu Studio keeps the identity of the system process preset.
  if (target.slicerId !== "BambuStudio") request["project_preset_name"] = LUMINA_PROJECT_PRESET_NAME;
  if (options.nativePrintProfileName) request["native_print_profile_name"] = options.nativePrintProfileName;
  if (options.nativeFilamentProfileNames != null) {
    request["native_filament_profile_names"] = [...options.nativeFilamentProfileNames];
  }
  if (options.sourceSlotColours && Object.keys(options.sourceSlotColours).length > 0) {
    request["source_slot_colours"] = Object.fromEntries(
      Object.entries(options.sourceSlotColours).map(([key, value]) => [key, rgbHex(value)]),
    );
  }
  if (options.mergeSources != null) request["merge_sources"] = options.mergeSources.map((source) => ({ ...source }));
  return request;
}

/** The slot fields read from a merge source. */
export interface MergeSourceSlot {
  slotId: number;
  slotName: string;
  previewColor: string;
  materialId: string;
  sourceSlotIndex?: number | null;
}

/** Pass source projects and slot identities for C++ batch composition. */
export function buildMergedProjectSettingsRequest(options: {
  target: MetadataTarget;
  sources: readonly (readonly [sourceId: string, project: JsonObject, slots: readonly MergeSourceSlot[]])[];
  sourceMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>> | null;
}): JsonObject {
  const { target } = options;
  const mergeSources = options.sources.map(([sourceId, project, slots], sourceIndex) => {
    const source: JsonObject = { source_id: sourceId, ...projectSourceHints(project) };
    const metadata = options.sourceMetadata;
    for (const key of ["source_slicer", "source_version"]) {
      const value = metadata && hasOwn(metadata, sourceId) ? metadata[sourceId]![key] : null;
      if (pyBool(value)) source[key] = value;
    }
    source["slots"] = slots.map((slot) => {
      const entry: JsonObject = {
        source_slot_id: Math.trunc(slot.slotId),
        slot_name: slot.slotName,
        preview_color: slot.previewColor,
        material_id: slot.materialId,
      };
      if (slot.sourceSlotIndex != null) entry["source_slot_index"] = Math.trunc(slot.sourceSlotIndex);
      return entry;
    });
    p3cManualFilamentMaps(project, target.slicerId, source);
    if (sourceIndex) source["project_settings"] = stripTemplateMetadata(project);
    return source;
  });
  const request: JsonObject = {
    slicer_id: target.slicerId,
    application_version: target.applicationVersion,
    hardware_mode: "preserve_source",
    material_mode: "preserve_template",
    enable_prime_tower: "1",
    merge_sources: mergeSources,
  };
  if (target.slicerId !== "BambuStudio") request["project_preset_name"] = LUMINA_PROJECT_PRESET_NAME;
  if (target.buildPlateUid) request["build_plate_uid"] = target.buildPlateUid;
  return request;
}

/** Describe final merged objects and caller-computed placement to Fat Cat. */
export function buildMergedModelMetadataRequest(options: {
  target: MetadataTarget;
  objects: readonly JsonObject[];
  bedType: string;
  wipeTowerPlacement: JsonObject;
  sourceSliceInfoXml?: string | null;
}): JsonObject {
  const request: JsonObject = {
    slicer_id: options.target.slicerId,
    application_version: options.target.applicationVersion,
    plate: { bed_type: options.bedType },
    objects: options.objects.map((model) => ({ ...model })),
    component_inputs: { wipe_tower_placement: { ...options.wipeTowerPlacement } },
  };
  if (options.sourceSliceInfoXml != null) request["source_slice_info_xml"] = options.sourceSliceInfoXml;
  return request;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) throw new ValueError("Fat Cat model metadata requires finite geometry values");
  return formatGeneral(value, 15);
}

/** Translate Lumina's queued mesh entries into Fat Cat model metadata input. */
export function buildModelMetadataRequest(options: {
  target: MetadataTarget;
  assemblyId: number;
  objectIds: readonly number[];
  entries: readonly MeshMetadataEntry[];
  materialIndexByObject: readonly number[];
  outputPath: string;
  bedType: string;
}): JsonObject {
  const { target, objectIds, entries, materialIndexByObject } = options;
  if (objectIds.length !== entries.length || entries.length !== materialIndexByObject.length) {
    throw new ValueError("Fat Cat model metadata inputs have inconsistent object lengths");
  }
  const parts = entries.map((entry, volumeId) => {
    const bounds = entry.mesh.bounds;
    if (bounds === null || !bounds.every(Number.isFinite)) {
      throw new ValueError("Fat Cat model metadata requires finite 2x3 mesh bounds");
    }
    if (!entry.objectName) throw new ValueError("Fat Cat model metadata requires a non-empty object name");
    const center = [0, 1, 2].map((axis) => (bounds[axis]! + bounds[axis + 3]!) / 2.0);
    return {
      part_id: objectIds[volumeId]!,
      name: entry.objectName,
      material_index: materialIndexByObject[volumeId]!,
      source_object_id: 0,
      source_volume_id: volumeId,
      matrix: `1 0 0 ${formatNumber(bounds[3])} 0 1 0 ${formatNumber(bounds[4])} ` +
        `0 0 1 ${formatNumber(bounds[5])} 0 0 0 1`,
      source_offset_x: formatNumber(center[0]!),
      source_offset_y: formatNumber(center[1]!),
      source_offset_z: formatNumber(center[2]!),
    };
  });
  return {
    slicer_id: target.slicerId,
    application_version: target.applicationVersion,
    assembly_id: options.assemblyId,
    instance_id: "0",
    identify_id: "1",
    source_file: pathName(options.outputPath),
    parts,
    plate: { plater_id: "1", plater_name: "", locked: false, bed_type: options.bedType },
  };
}

function parseNativeJson(raw: string): JsonObject {
  let value: unknown;
  try {
    value = pyJsonLoads(raw);
  } catch (error) {
    if (error instanceof JSONDecodeError) {
      throw new RuntimeError("Fat Cat C++ returned invalid JSON", { cause: error });
    }
    throw error;
  }
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new RuntimeError("Fat Cat C++ returned a non-object result");
  }
  return value as JsonObject;
}

function targetSelection(target: SourceMaterialTarget): JsonObject {
  return { slicer_id: target.slicerId, application_version: target.applicationVersion };
}

const metadataTargetIdentity = cached((slicerId: string): JsonObject =>
  parseNativeJson(getFatcat().metadataTarget(slicerId)));

function templateSelection(slicerId: string): JsonObject {
  return {
    slicer_id: slicerId,
    application_version: pyGetItem(metadataTargetIdentity(slicerId), "application_version"),
  };
}

/** Read template text member paths from the selected Fat Cat target. */
export function templateImportParts(slicerId: string): Record<string, string> {
  return parseNativeJson(getFatcat().templateImportParts(pyJsonDumps(templateSelection(slicerId), COMPACT)));
}

/** Select the effective imported plate from Fat Cat target bindings. */
export function resolveTemplateBuildPlate(options: {
  slicerId: string;
  defaultBuildPlateUid: string;
  modelPlateValue: string | null;
  sidecarBedValue: string | null;
  projectBedValue: string | null;
}): Record<string, string> {
  return parseNativeJson(getFatcat().resolveTemplateBuildPlate(
    pyJsonDumps(templateSelection(options.slicerId), COMPACT),
    options.defaultBuildPlateUid,
    options.modelPlateValue,
    options.sidecarBedValue,
    options.projectBedValue,
  ));
}

/** Run `call`, raising Fat Cat's project errors and (optionally) RuntimeError as Lumina errors. */
function withSdkErrors<T>(call: () => T, runtimeAsValueError = false): T {
  try {
    return call();
  } catch (error) {
    if (error instanceof ProjectValidationError) throw projectValidationError(error.detail);
    if (runtimeAsValueError && error instanceof RuntimeError) {
      throw new ValueError(error.message, { cause: error });
    }
    throw error;
  }
}

/** Identify a migrated source and its declared version in Fat Cat. */
export function detectTemplateSource(sourceModelXml: string | null, sliceInfoXml: string | null): JsonObject {
  let raw: string;
  try {
    raw = getFatcat().detectTemplateSource(sourceModelXml, sliceInfoXml);
  } catch (error) {
    if (error instanceof RuntimeError) throw new ValueError(error.message, { cause: error });
    throw error;
  }
  return parseNativeJson(raw);
}

/** Interpret a user project template through Fat Cat. */
export function importTemplateMetadata(
  projectSettingsJson: string,
  sourceModelXml: string | null,
  sliceInfoXml: string | null,
  modelSettingsXml: string | null,
  plateSidecarJson: string | null,
  options: { slicerId: string; explicitSlicerHint: boolean },
): JsonObject {
  const selectionJson = pyJsonDumps(templateSelection(options.slicerId), COMPACT);
  return parseNativeJson(withSdkErrors(() => getFatcat().importTemplateMetadata(
    projectSettingsJson, sourceModelXml, sliceInfoXml, modelSettingsXml, plateSidecarJson,
    selectionJson, options.explicitSlicerHint,
  ), true));
}

/** Read resource roles, paths and relationships from Fat Cat. */
export const metadataResourceSpecs = cached((slicerId: string): Record<string, JsonObject> => {
  const resources = pyJsonLoads(getFatcat().metadataResourceSpecs(slicerId)) as JsonObject[];
  return Object.fromEntries(resources.map((resource) => [pyGetItem(resource, "role") as string, resource]));
});

/** Keep the saving application's identity separate from the export target. */
export function projectSourceHints(project: JsonObject): Record<string, string> {
  const hints: Record<string, string> = {};
  for (const key of ["source_slicer", "source_version"]) {
    const value = pyGet(project, `_lumina_template_${key}`);
    if (typeof value === "string" && value) hints[key] = value;
  }
  return hints;
}

/** Remove Lumina-only storage metadata before handing settings to the SDK. */
export function stripTemplateMetadata(project: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(project).filter(([key]) => !key.startsWith("_lumina_template_")));
}

function sourceRequest(project: JsonObject, request: JsonObject): JsonObject {
  const result: JsonObject = { ...projectSourceHints(project), ...request };
  if (hasOwn(request, "merge_sources")) {
    result["merge_sources"] = (request["merge_sources"] as JsonObject[]).map((source) => {
      const hasProject = hasOwn(source, "project_settings");
      const sourceProject: JsonObject = hasProject ? source["project_settings"] : project;
      const prepared: JsonObject = { ...projectSourceHints(sourceProject), ...source };
      if (hasProject) prepared["project_settings"] = stripTemplateMetadata(sourceProject);
      return prepared;
    });
  }
  return result;
}

function projectValidationError(detail: JsonObject): Error {
  if (pyGet(detail, "kind") === "template_layout_error") return new TemplateLayoutError(detail);
  return new NativeMaterialSelectionError(detail);
}

/** `len(value or [])` of the first truthy value. */
function firstLength(...values: unknown[]): number {
  const value = values.find(pyBool);
  return Array.isArray(value) ? value.length : 0;
}

/** Describe a legacy native failure using the original and requested material axes. */
export function templateProjectionError(
  project: JsonObject, request: JsonObject, error: Error, fallbackField: string,
): TemplateLayoutError {
  const reason = error.message;
  const field = (reason.match(/[\p{L}\p{N}_]+/gu) ?? []).find((token) => hasOwn(project, token)) ?? fallbackField;
  const details: JsonObject = { ...projectSourceHints(project) };
  for (const key of ["source_slicer", "source_version"]) {
    const value = pyGet(request, key);
    if (pyBool(value)) details[key] = value;
  }
  Object.assign(details, {
    field,
    domain: field === "different_settings_to_system" ? "scoped_differences" : "project",
    source_slots: firstLength(pyGet(project, "filament_settings_id"), pyGet(project, "filament_colour")),
    target_slots: firstLength(pyGet(request, "source_materials")),
    reason,
  });
  const value: unknown = pyGet(project, field);
  if (Array.isArray(value)) details["actual_length"] = value.length;
  return new TemplateLayoutError(details);
}

function machineDifferenceIndex(project: JsonObject, slicerId: string | null): number | null {
  if (slicerId === "AnycubicSlicerNext") {
    // PresetBundle reads process at 0, one scope per filament colour, then the printer.
    // Native templates may omit trailing empty scopes.
    const colors: unknown = pyGet(project, "filament_colour");
    return Array.isArray(colors) && colors.length > 0 ? colors.length + 1 : null;
  }
  const scopes: unknown = pyGet(project, "different_settings_to_system");
  return Array.isArray(scopes) && scopes.length >= 2 ? scopes.length - 1 : null;
}

export function hasMachineLayerMinimum(project: JsonObject, options: { slicerId: string }): boolean {
  const index = machineDifferenceIndex(project, options.slicerId);
  const scopes: unknown = pyGet(project, "different_settings_to_system");
  if (index === null || !Array.isArray(scopes) || index >= scopes.length) return false;
  return typeof scopes[index] === "string" && scopes[index].split(";").includes("min_layer_height");
}

/** Preserve an authored minimum when the slicer reloads its system printer. Changes `project`. */
export function registerMachineLayerMinimum(project: JsonObject, options: { slicerId?: string | null } = {}): void {
  const index = machineDifferenceIndex(project, options.slicerId ?? null);
  if (index !== null) registerDifference(project, index, "min_layer_height");
}

/** Python `==` for JSON values: numbers compare by value. */
export function sameJson(left: unknown, right: unknown): boolean {
  const number = (value: unknown): number | null =>
    (typeof value === "boolean" ? Number(value) : isPyNumber(value) ? toNumber(value) : null);
  const first = number(left);
  const second = number(right);
  if (first !== null || second !== null) return first === second;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return left === right;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => hasOwn(right, key) && sameJson((left as JsonObject)[key], (right as JsonObject)[key]));
}

/** Keep post-composition edits when Bambu-family slicers reload the system process. Changes `project`. */
export function setProcessSetting(project: JsonObject, key: string, value: unknown, _slicerId: string): void {
  if (Array.isArray(pyGet(project, "different_settings_to_system")) && !sameJson(pyGet(project, key), value)) {
    registerDifference(project, 0, key);
  }
  project[key] = value;
}

function registerDifference(project: JsonObject, index: number, field: string): void {
  const value: unknown = pyGet(project, "different_settings_to_system", []);
  if (!Array.isArray(value)) return;
  const scopes: unknown[] = [...value];
  while (scopes.length <= index) scopes.push("");
  const scope = scopes[index];
  if (typeof scope !== "string") return;
  const keys = scope.split(";");
  if (keys.includes(field)) return;
  scopes[index] = [...keys.filter((key) => key), field].join(";");
  project["different_settings_to_system"] = scopes;
}

/** Read numeric layout facts through Fat Cat. */
export function readProjectLayout(project: JsonObject, options: { slicerId: string }): ProjectLayout {
  const request = sourceRequest(project, templateSelection(options.slicerId));
  const layout = parseNativeJson(withSdkErrors(() => getFatcat().readProjectLayout(
    pyJsonDumps(stripTemplateMetadata(project), { ensureAscii: false }), pyJsonDumps(request),
  )));
  if (options.slicerId === "QIDIStudio") {
    // QIDI 2.7 defaults to a square rib tower even when the project omits these keys. Its
    // native filament preset can restore a 45 mm³ purge.
    const ribWall = ["1", "true"].includes(pyLower(pyStr(pyGet(project, "prime_tower_rib_wall", "1"))));
    layout["uses_rib_wall"] = layout["tower_square_rib_body"] = ribWall;
    layout["tower_wall_types"] = ["rib", "rectangle"];
    layout["tower_rib_width"] = pyFloat(ribWall ? pyFloatValue(pyGet(project, "prime_tower_rib_width", 8)) : 0.0);
    if (!hasOwn(project, "prime_tower_infill_gap")) layout["tower_infill_spacing_ratio"] = pyFloat(1.5);
    layout["purge_volume"] = pyFloat(Math.max(45.0, toNumber(pyGetItem(layout, "purge_volume"))));
  }
  return layout;
}

/** Read warning codes from an optional placement part. */
export function readPlacementWarnings(payload: string | null): string[] {
  return pyJsonLoads(getFatcat().readPlacementWarnings(payload)) as string[];
}

/** Read a template's native material capacity without guessing its array shape. */
export function readProjectMaterialSlots(
  project: JsonObject, options: { target: SourceMaterialTarget },
): JsonObject[] {
  const request = sourceRequest(project, targetSelection(options.target));
  return withSdkErrors(() => pyJsonLoads(getFatcat().extractSourceMaterialSlots(
    pyJsonDumps(stripTemplateMetadata(project), { ensureAscii: false }), "<config/>", pyJsonDumps(request),
  ))) as JsonObject[];
}

/** Read object metadata without interpreting mesh geometry. */
export function readModelObjectMetadata(modelXml: string): JsonObject[] {
  return pyJsonLoads(getFatcat().readModelObjectMetadata(modelXml)) as JsonObject[];
}

/** Serialize caller-computed layer ranges through Fat Cat. */
export function serializeLayerConfigRanges(data: JsonObject, fineLayerHeightMm: number): string {
  return getFatcat().serializeLayerConfigRanges(pyJsonDumps(data, { ensureAscii: false }), fineLayerHeightMm);
}

/** Check imported hardware against the selected source in Fat Cat. */
export function validateTemplateHardware(
  template: JsonObject, expected: JsonObject, sourceSlicer: string, selectedSlicer: string,
): void {
  try {
    getFatcat().validateTemplateHardware(
      pyJsonDumps(template, { ensureAscii: false }), pyJsonDumps(expected, { ensureAscii: false }),
      sourceSlicer, selectedSlicer,
    );
  } catch (error) {
    if (error instanceof ProjectValidationError) throw projectValidationError(error.detail);
    if (!(error instanceof ValueError || error instanceof RuntimeError)) throw error;
    const field = sourceSlicer !== selectedSlicer ? "slicer"
      : ["printer_model", "nozzle_diameter"].find((key) => !sameJson(pyGet(template, key), pyGet(expected, key))) ??
        "project_settings.config";
    throw new TemplateHardwareMismatchError({
      source_slicer: sourceSlicer,
      ...projectSourceHints(template),
      domain: "hardware",
      field,
      reason: error.message,
      source_slots: firstLength(pyGet(template, "filament_settings_id"), pyGet(template, "filament_colour")),
    });
  }
}

/** Interpret source metadata text in C++. */
export function decodeSourceMetadata(
  projectJson: string,
  modelSettingsXml: string,
  options: {
    target?: SourceMaterialTarget | null;
    sourceModelXml?: string | null;
    sliceInfoXml?: string | null;
    placementJson?: string | null;
  } = {},
): JsonObject {
  const sourceModelXml = options.sourceModelXml ?? null;
  const sliceInfoXml = options.sliceInfoXml ?? null;
  const source = detectTemplateSource(sourceModelXml, sliceInfoXml);
  const target = options.target ?? sourceTarget(source);
  const project = pyJsonLoads(projectJson) as JsonObject;
  const request = sourceRequest(project, targetSelection(target));
  for (const key of ["source_slicer", "source_version"]) {
    if (pyBool(pyGet(source, key))) request[key] = source[key];
  }
  return withSdkErrors(() => parseNativeJson(getFatcat().readSourceMetadata(
    pyJsonDumps(stripTemplateMetadata(project), { ensureAscii: false }), modelSettingsXml, pyJsonDumps(request),
    sourceModelXml, sliceInfoXml, options.placementJson ?? null,
  )));
}

function sourceTarget(source: JsonObject): SourceMaterialTarget {
  const slicerId = (pyGetItem(source, "source_slicer") as string | null) || "BambuStudio";
  return {
    slicerId,
    applicationVersion: pyGetItem(metadataTargetIdentity(slicerId), "application_version") as string,
  };
}

/** Pass a package's metadata members to Fat Cat. */
export async function readSourceMetadata(
  source: PackageReader, options: { target?: SourceMaterialTarget | null } = {},
): Promise<JsonObject> {
  return (await readSourceMetadataParts(source, options))[0];
}

/** Read and decode an optional UTF-8 member. */
export async function readOptionalText(source: PackageReader, path: string): Promise<string | null> {
  return source.has(path) ? decodeUtf8(await source.read(path)) : null;
}

/** Decode source metadata once and retain its bytes for geometry assembly. */
export async function readSourceMetadataParts(
  source: PackageReader,
  options: { target?: SourceMaterialTarget | null; sourceModelXml?: string | null } = {},
): Promise<[JsonObject, Record<string, Uint8Array>]> {
  const sourceModelXml = options.sourceModelXml ?? null;
  let target = options.target ?? null;
  if (target === null) {
    const common = templateImportParts("BambuStudio");
    target = sourceTarget(detectTemplateSource(
      sourceModelXml ?? await readOptionalText(source, common["source_model"]!),
      await readOptionalText(source, common["slice_info"]!),
    ));
  }
  const paths = templateImportParts(target.slicerId);
  const parts: Record<string, Uint8Array> = {};
  for (const role of [
    "project_settings", "model_settings", "source_model", "slice_info", "wipe_tower_placement",
  ]) {
    const path = pyGetItem(paths, role) as string;
    if (role !== "project_settings" && role !== "model_settings" && !source.has(path)) continue;
    parts[role] = role === "source_model" && sourceModelXml !== null
      ? new TextEncoder().encode(sourceModelXml)
      : await source.read(path);
  }
  const optionalText = (role: string): string | null => (hasOwn(parts, role) ? decodeUtf8(parts[role]!) : null);
  const metadata = decodeSourceMetadata(
    decodeUtf8(parts["project_settings"]!),
    decodeUtf8(parts["model_settings"]!),
    {
      target,
      sourceModelXml: optionalText("source_model"),
      sliceInfoXml: optionalText("slice_info"),
      placementJson: optionalText("wipe_tower_placement"),
    },
  );
  return [metadata, parts];
}

/** Recover a saved Orca process list only when its parent fits the composed hardware. */
function orcaProcessPrinters(project: JsonObject, settings: JsonObject, request: JsonObject): string[] | null {
  const printers: unknown = pyGet(project, "print_compatible_printers");
  if (!Array.isArray(printers) || !printers.every((name) => typeof name === "string" && pyStrip(name))) return null;
  if (printers.length === 0) return [];
  const parents: unknown = pyGet(project, "inherits_group");
  const last: unknown = Array.isArray(parents) && parents.length > 0 ? parents.at(-1) : null;
  const parent: unknown = pyBool(last) ? last : pyGet(project, "printer_settings_id");
  if (!printers.includes(parent)) return null;
  const diameters: unknown = pyGet(settings, "nozzle_diameter");
  if (!Array.isArray(diameters) || diameters.length === 0) return null;
  const nozzle = formatNativeNozzleSize(diameters[0]);
  if (nozzle === null) return null;
  let preset: JsonObject;
  try {
    preset = nativeProjectSource({
      slicer_id: "OrcaSlicer", application_version: pyGetItem(request, "application_version"),
      source_machine_profile_name: parent, nozzle_uid: `nozzle:${nozzle}mm`,
    });
  } catch (error) {
    if (error instanceof ValueError) return null; // An unknown parent cannot identify the installed machine.
    throw error;
  }
  for (const key of ["machine_uid", "nozzle_uid"]) {
    const value = pyGet(request, key);
    if (pyBool(value) && value !== pyGetItem(preset, key)) return null;
  }
  const hardware = pyGetItem(preset, "hardware_settings") as JsonObject;
  if (pyGetItem(hardware, "printer_model") !== pyGet(settings, "printer_model")) return null;
  const native = (pyGetItem(hardware, "nozzle_diameter") as unknown[]).map(formatNativeNozzleSize);
  return sameJson(native, diameters.map(formatNativeNozzleSize)) ? printers : null;
}

/** Compose project settings from an explicit base project. */
export function composeProjectSettings(baseProject: JsonObject, request: JsonObject): ProjectComposition {
  const projectJson = pyJsonDumps(stripTemplateMetadata(baseProject), COMPACT);
  const prepared = sourceRequest(baseProject, request);
  let raw: string;
  try {
    raw = getFatcat().composeProjectSettings(projectJson, pyJsonDumps(prepared, COMPACT));
  } catch (error) {
    if (error instanceof ProjectValidationError) throw projectValidationError(error.detail);
    // Older 0.1.x readers can report template fields without structured details.
    if (
      !(error instanceof ValueError || error instanceof RuntimeError) ||
      pyGet(request, "material_mode") !== "preserve_template"
    ) {
      throw error;
    }
    throw templateProjectionError(baseProject, request, error, "project_settings.config");
  }
  const result = parseNativeJson(raw) as ProjectComposition;
  // Batch composition takes the process preset from its first source.
  const sources: unknown = pyGet(prepared, "merge_sources");
  const source: JsonObject = pyBool(sources) ? (sources as JsonObject[])[0]! : prepared;
  if (
    pyGet(request, "slicer_id") === "OrcaSlicer" && pyGet(source, "source_slicer") === "OrcaSlicer" &&
    pyGet(result["effective_settings"], "hardware_mode") === "preserve_source"
  ) {
    const settings = pyJsonLoads(result["project_settings_json"]) as JsonObject;
    const compatible = orcaProcessPrinters(baseProject, settings, prepared);
    if (compatible !== null && !sameJson(compatible, pyGet(settings, "print_compatible_printers"))) {
      settings["print_compatible_printers"] = compatible;
      result["project_settings_json"] = pyJsonDumps(settings, COMPACT);
    }
  }
  return result;
}

/** Compose a project from Fat Cat's installed native profile source. */
export function composeBuiltinProjectSettings(request: JsonObject): ProjectComposition {
  const requestJson = pyJsonDumps(sourceRequest({}, request), COMPACT);
  return parseNativeJson(
    withSdkErrors(() => getFatcat().composeProjectSettings(null, requestJson)),
  ) as ProjectComposition;
}

/** Resolve native presets and compatible plates through the composition policy. */
export function resolveProjectMaterials(request: JsonObject): JsonObject {
  // As in Python, ProjectValidationError is not converted here.
  return pyJsonLoads(getFatcat().resolveProjectMaterials(dictionaryJson(request))) as JsonObject;
}

/** Compose model/slice XML. */
export function composeModelMetadata(project: JsonObject | string, request: JsonObject): ModelComposition {
  const projectJson = typeof project === "string" ? project : pyJsonDumps(project, COMPACT);
  return parseNativeJson(withSdkErrors(
    () => getFatcat().composeModelMetadata(projectJson, pyJsonDumps(request, COMPACT)),
  )) as ModelComposition;
}

/** Apply computed tower placement and native style through FatCat's API. */
export function patchWipeTower(
  project: JsonObject, settings: JsonObject, dialect: JsonObject, options: { slicerId?: string | null } = {},
): JsonObject {
  const nativeDialect = options.slicerId === "QIDIStudio" && pyBool(pyGet(settings, "wall_type")) &&
    !hasOwn(dialect, "wall_type")
    ? { ...dialect, wall_type: { key: "prime_tower_rib_wall", values: { rectangle: "0", rib: "1" } } }
    : dialect;
  return parseNativeJson(getFatcat().patchWipeTower(
    pyJsonDumps(project, COMPACT), pyJsonDumps(settings, COMPACT), pyJsonDumps(nativeDialect, COMPACT),
  ));
}
