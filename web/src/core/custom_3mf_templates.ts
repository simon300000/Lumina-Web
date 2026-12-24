// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/custom_3mf_templates.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Persistent user project templates. / 持久化用户项目模板。
 *
 * The original keeps one JSON document per template in the user-data directory
 * (`3mf-templates/<uuid hex>.json`) and per-project ones in the temp directory
 * (`project_3mf_templates/<uuid hex>.json`). A static site has no file system, so the
 * documents live behind the injected {@link TemplateStore}; the stored text is the same
 * JSON document with the same id. The engine backs it with IndexedDB in the user-data area.
 */

import {
  BadZipFile, FileNotFoundError, JSONDecodeError, KeyError, OSError, PyTypeError, UnicodeDecodeError, ValueError,
} from "../engine/errors.ts";
import { withCause } from "../engine/http.ts";
import { SUPPORTED_SLICERS, normalizeSlicerSoftwareId } from "../config/printers.ts";
import { compareCodePoints, PyFloat, pyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json.ts";
import {
  pyBool, pyFloatValue, pyGet, pyGetItem, pyInt, pyLower, pyRound, pyStr, pyTypeName, pyStrip,
} from "../lib/py_builtins.ts";
import { openZipFile } from "../lib/zip_file.ts";
import { DEFAULT_EXPORT_SETTINGS, exportProcessSettings } from "../utils/slicer_3mf_support.ts";
import {
  type MetadataTarget,
  detectTemplateSource,
  importTemplateMetadata,
  nativeProjectSourceCatalog,
  processSettingAliases,
  projectSourceHints,
  readProjectLayout,
  readProjectMaterialSlots,
  resolveTemplateBuildPlate,
  selectUserTemplateMetadataTarget,
  templateImportParts,
} from "../utils/fatcat_metadata.ts";
import { BrowserTemplateStore } from "./custom_3mf_template_store.ts";
import { InvalidSavedTemplateError, TemplateLayoutError, TemplateSlotCapacityError } from "./errors.ts";
import { type ExportPlan, resolveExportPlan, resolveVectorLineWidthMm } from "./print_layers.ts";
import { prepareTemplateForExport } from "./template_material_mapping.ts";
import { ZipBudget, checkZipArchiveSize, preflightZipDirectory } from "./zip_budget.ts";

export const TEMPLATE_MAX_ARCHIVE_BYTES = 512 * 1024 ** 2;
export const TEMPLATE_MAX_ENTRIES = 4096;
export const TEMPLATE_MAX_PART_BYTES = 128 * 1024 ** 2;
export const TEMPLATE_MAX_EXPANDED_BYTES = 2 * 1024 ** 3;
const IMPORT_PART_KEYS = ["project_settings", "source_model", "slice_info", "model_settings", "plate_sidecar"];

/** `user`: the persistent user templates; `project`: per-project templates in temp storage. */
export type TemplateScope = "user" | "project";

/** Asynchronous document store; each document is the template's JSON text. */
export interface TemplateStore {
  /** Ids (canonical hex file stems, without `.json`) of the stored documents. */
  list(scope: TemplateScope): Promise<string[]>;
  /** The document text, or null when it does not exist. */
  read(scope: TemplateScope, id: string): Promise<string | null>;
  /** Replace the document atomically. */
  write(scope: TemplateScope, id: string, text: string): Promise<void>;
  /** Remove the document; false when it did not exist. */
  delete(scope: TemplateScope, id: string): Promise<boolean>;
}

/** In-memory {@link TemplateStore} for tests. */
export class MemoryTemplateStore implements TemplateStore {
  readonly documents = new Map<TemplateScope, Map<string, string>>([
    ["user", new Map()],
    ["project", new Map()],
  ]);

  async list(scope: TemplateScope): Promise<string[]> {
    return [...this.documents.get(scope)!.keys()];
  }

  async read(scope: TemplateScope, id: string): Promise<string | null> {
    return this.documents.get(scope)!.get(id) ?? null;
  }

  async write(scope: TemplateScope, id: string, text: string): Promise<void> {
    this.documents.get(scope)!.set(id, text);
  }

  async delete(scope: TemplateScope, id: string): Promise<boolean> {
    return this.documents.get(scope)!.delete(id);
  }
}

let defaultStore: TemplateStore | null = null;

/** Set the store used when a call does not pass one (done by the engine at startup). */
export function setTemplateStore(store: TemplateStore | null): void {
  defaultStore = store;
}

function resolveStore(store?: TemplateStore): TemplateStore {
  // In the browser every Worker uses the IndexedDB and OPFS store unless another one was set.
  if (store === undefined && defaultStore === null && typeof indexedDB !== "undefined") {
    defaultStore = new BrowserTemplateStore();
  }
  const resolved = store ?? defaultStore;
  if (resolved === null) throw new Error("Template store has not been set (setTemplateStore)");
  return resolved;
}

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

interface TemplateLocation {
  scope: TemplateScope;
  id: string;
}

/** Python `UUID(text).hex`; throws ValueError for anything `uuid.UUID` rejects. */
function uuidHex(text: unknown): string {
  if (typeof text !== "string") throw new ValueError("badly formed hexadecimal UUID string");
  const hex = text.replaceAll("urn:", "").replaceAll("uuid:", "").replace(/^[{}]+|[{}]+$/g, "").replaceAll("-", "");
  if (Array.from(hex).length !== 32) throw new ValueError("badly formed hexadecimal UUID string");
  const value = pyInt(hex, 16);
  if (value < 0n || value >= 1n << 128n) throw new ValueError("int is out of range (need a 128-bit value)");
  return value.toString(16).padStart(32, "0");
}

function templateLocation(templateId: string): TemplateLocation {
  let scope: TemplateScope = "user";
  let rest: unknown = templateId;
  if (typeof templateId === "string" && templateId.startsWith("project:")) {
    scope = "project";
    rest = templateId.slice("project:".length);
  }
  let canonical: string;
  try {
    canonical = uuidHex(rest);
  } catch {
    throw new ValueError("Invalid custom 3MF template ID");
  }
  return { scope, id: canonical };
}

function documentPath(location: TemplateLocation): string {
  const directory = location.scope === "project" ? "project_3mf_templates" : "3mf-templates";
  return `${directory}/${location.id}.json`;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new UnicodeDecodeError("utf-8", bytes, 0, 1, "invalid start byte");
  }
}

/** Read the parts that an import needs from a package within the template limits. Each part is read once. */
async function openTemplateParts(
  file: Blob, partsBySlicer: ReadonlyMap<string, Readonly<Record<string, string>>>,
): Promise<{ read(part: string): Promise<string>; optional(part: string): Promise<string | null> }> {
  await preflightZipDirectory(file, TEMPLATE_MAX_ENTRIES);
  const archive = await openZipFile(file);
  const budget = new ZipBudget(TEMPLATE_MAX_ENTRIES, TEMPLATE_MAX_PART_BYTES, TEMPLATE_MAX_EXPANDED_BYTES);
  budget.preflight(archive.entries, new Set(
    [...partsBySlicer.values()].flatMap((paths) => IMPORT_PART_KEYS.map((key) => paths[key]!)),
  ));
  const parts = new Map<string, string>();
  const read = async (part: string): Promise<string> => {
    const known = parts.get(part);
    if (known !== undefined) return known;
    // As in zipfile, the last entry with a name wins.
    const member = archive.entries.findLast((entry) => entry.name === part);
    if (member === undefined) throw new KeyError(part);
    if (member.method !== 0 && member.method !== 8) throw new BadZipFile("Unsupported 3MF part compression");
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for await (const chunk of budget.chunks(archive, member)) chunks.push(chunk);
    const text = decodeUtf8(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    parts.set(part, text);
    return text;
  };
  return { read, optional: async (part) => (archive.has(part) ? read(part) : null) };
}

/** The Python exception types `import_template` turns into one friendly `ValueError`. */
function isGeometryOnlyError(error: unknown): boolean {
  return error instanceof BadZipFile || error instanceof KeyError ||
    error instanceof JSONDecodeError || error instanceof UnicodeDecodeError;
}

function newTemplateId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/**
 * `import_template_stream`: store project settings, excluding source geometry. The package is not trusted: it is
 * read from the file in chunks and within limits. / 保存项目配置，不保存来源模型。
 */
export async function importTemplate(
  file: Blob,
  name: string,
  options: { slicerHint?: string | null; store?: TemplateStore; idFactory?: () => string } = {},
): Promise<Record<string, any>> {
  const { slicerHint = null } = options;
  checkZipArchiveSize(file.size, TEMPLATE_MAX_ARCHIVE_BYTES);
  let selected: string | null = null;
  if (slicerHint) {
    selected = normalizeSlicerSoftwareId(slicerHint);
    if (!SUPPORTED_SLICERS.some((item) => item.id === selected)) {
      throw new ValueError("Selected slicer is not supported for custom templates");
    }
  }
  let result: Record<string, any>;
  let settings: Record<string, any>;
  try {
    const partsBySlicer = new Map(SUPPORTED_SLICERS.map(({ id }) => [id, templateImportParts(id)]));
    const { read, optional } = await openTemplateParts(file, partsBySlicer);
    const sourcePaths = partsBySlicer.get("BambuStudio")!;
    const sourceModel = await optional(sourcePaths["source_model"]!);
    const sliceInfo = await optional(sourcePaths["slice_info"]!);
    const source = detectTemplateSource(sourceModel, sliceInfo);
    const sourceSlicer = source["source_slicer"];
    const targetSlicer = selected || sourceSlicer;
    if (targetSlicer === null || targetSlicer === undefined) {
      throw new ValueError("Save the template as a project in a supported slicer first");
    }
    const paths = partsBySlicer.get(targetSlicer);
    if (paths === undefined) throw new KeyError(targetSlicer);
    result = importTemplateMetadata(
      await read(paths["project_settings"]!),
      await optional(paths["source_model"]!),
      await optional(paths["slice_info"]!),
      await optional(paths["model_settings"]!),
      await optional(paths["plate_sidecar"]!),
      { slicerId: targetSlicer, explicitSlicerHint: selected !== null },
    );
    settings = result["settings"];
    if (result["plate_value"] !== null) settings["_lumina_template_plate_value"] = result["plate_value"];
    if (result["sidecar_bed"] !== null) settings["_lumina_template_sidecar_bed"] = result["sidecar_bed"];
  } catch (error) {
    if (isGeometryOnlyError(error)) {
      throw new ValueError("Import a project 3MF containing printer and material settings, not a geometry-only 3MF");
    }
    throw error;
  }
  const templateId = (options.idFactory ?? newTemplateId)();
  const metadata: Record<string, any> = {
    id: templateId,
    name: pyStrip(name) || "3MF template",
    printer_model: result["printer_model"],
    slicer: result["selected_slicer"],
    nozzle_diameter: result["nozzle_diameter"],
    filament_count: result["filament_count"],
    source_slicer: result["source_slicer"],
    source_version: result["source_version"],
    print_process: extractPrintProcess(settings, { nozzleDiameter: result["nozzle_diameter"] }),
  };

  const target = selectUserTemplateMetadataTarget({ slicer: metadata["slicer"], buildPlateId: null });
  const prepared = prepareTemplateForExport(settingsWithSource(settings, metadata), { target });
  readProjectMaterialSlots(prepared, { target });
  const text = pyJsonDumps({ metadata, settings }, { ensureAscii: false });
  await resolveStore(options.store).write("user", templateLocation(templateId).id, text);
  return metadata;
}

/** `dict(value)` of a saved JSON value. */
function pyDict(value: any): Record<string, any> {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat)) {
    return { ...value };
  }
  if ((Array.isArray(value) || typeof value === "string") && value.length === 0) return {};
  throw new PyTypeError(`cannot convert '${pyTypeName(value)}' object to a dictionary`);
}

/**
 * List saved templates. The process summary is always made from the settings, so templates that were saved
 * without one have it too. / 列出已保存模板。
 */
export async function listTemplates(options: { store?: TemplateStore } = {}): Promise<any[]> {
  const store = resolveStore(options.store);
  const result: any[] = [];
  const ids = (await store.list("user")).map((id) => `${id}.json`).sort(compareCodePoints);
  for (const fileName of ids) {
    const text = await store.read("user", fileName.slice(0, -".json".length));
    if (text === null) continue;
    try {
      const document = pyJsonLoads(text) as any;
      if (document === null || typeof document !== "object" || Array.isArray(document) || !hasOwn(document, "metadata")) {
        continue;
      }
      const metadata = pyDict(document["metadata"]);
      metadata["print_process"] = extractPrintProcess(pyGet(document, "settings"), {
        nozzleDiameter: pyGet(metadata, "nozzle_diameter"),
      });
      result.push(metadata);
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof KeyError ||
        error instanceof PyTypeError)) throw error;
      continue;
    }
  }
  return result;
}

/** Load saved settings with source slicer identity. / 加载配置及来源切片软件标识。 */
export async function loadTemplate(
  templateId: string,
  options: { store?: TemplateStore } = {},
): Promise<Record<string, any>> {
  const location = templateLocation(templateId);
  const store = resolveStore(options.store);
  try {
    const text = await store.read(location.scope, location.id);
    if (text === null) throw new FileNotFoundError(2, "No such file or directory", documentPath(location));
    const document = pyJsonLoads(text);
    const settings = pyGetItem(document, "settings");
    const metadata = pyGetItem(document, "metadata");
    if (!isMapping(settings) || !isMapping(metadata)) {
      throw new PyTypeError("Saved 3MF template settings and metadata must be objects");
    }
    return settingsWithSource(settings, metadata);
  } catch (error) {
    if (!(error instanceof ValueError || error instanceof KeyError || error instanceof PyTypeError)) throw error;
    throw withCause(new InvalidSavedTemplateError(
      "The saved 3MF template is damaged. Import the original template again.",
    ), error);
  }
}

const isMapping = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);

const firstSettingValue = (raw: unknown): unknown => (Array.isArray(raw) ? raw[0] ?? null : raw ?? null);

const removeSuffix = (text: string, suffix: string): string =>
  (text.endsWith(suffix) ? text.slice(0, -suffix.length) : text);

/** `float(text)`, or null unless it is finite and greater than 0. */
function positiveFloat(text: string): number | null {
  let value: number;
  try {
    value = pyFloatValue(text);
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
  return Number.isFinite(value) && value > 0 ? value : null;
}

function templateNozzleMm(settings: Readonly<Record<string, any>>, nozzleDiameter: unknown): number {
  const raw = firstSettingValue(pyGet(settings, "nozzle_diameter")) ?? firstSettingValue(nozzleDiameter);
  if (raw === null) return 0.4;
  return positiveFloat(pyStrip(removeSuffix(pyLower(pyStrip(pyStr(raw))), "mm"))) ?? 0.4;
}

function parsePercentSetting(raw: unknown): number | PyFloat | null {
  const value = firstSettingValue(raw);
  if (value === null) return null;
  const text = pyStrip(pyStr(value));
  const hadPercent = text.endsWith("%");
  let parsed = positiveFloat(hadPercent ? pyStrip(text.slice(0, -1)) : text);
  if (parsed === null) return null;
  if (!hadPercent && parsed <= 1) parsed *= 100;
  return pyFloat(pyRound(parsed, 3));
}

function parseLengthMmSetting(raw: unknown, nozzleMm: number): number | PyFloat | null {
  const value = firstSettingValue(raw);
  if (value === null) return null;
  const text = pyLower(pyStrip(pyStr(value)));
  if (text.endsWith("%")) {
    const percent = positiveFloat(pyStrip(text.slice(0, -1)));
    return percent === null ? null : pyFloat(pyRound((nozzleMm * percent) / 100, 4));
  }
  const parsed = positiveFloat(pyStrip(removeSuffix(text, "mm")));
  return parsed === null ? null : pyFloat(pyRound(parsed, 4));
}

/** Read the optional first-layer process settings of a saved or imported template. */
export function extractPrintProcess(
  settings: unknown, options: { nozzleDiameter?: unknown } = {},
): Record<string, any> {
  const data = isMapping(settings) ? settings : {};
  const nozzleMm = templateNozzleMm(data, options.nozzleDiameter ?? null);
  const wall = firstSettingValue(pyGet(data, "wall_generator"));
  const wallText = pyLower(pyStrip(pyStr(pyBool(wall) ? wall : "arachne")));
  return {
    wall_generator: ["classic", "classicwall", "classic_wall"].includes(wallText) ? "classic" : "arachne",
    initial_layer_line_width_mm: parseLengthMmSetting(pyGet(data, "initial_layer_line_width"), nozzleMm) ??
      parseLengthMmSetting(pyGet(data, "line_width"), nozzleMm),
    min_feature_size_pct: parsePercentSetting(pyGet(data, "min_feature_size")),
    min_bead_width_pct: parsePercentSetting(pyGet(data, "min_bead_width")),
  };
}

function settingsWithSource(
  settings: Readonly<Record<string, any>>, metadata: Readonly<Record<string, any>>,
): Record<string, any> {
  const result: Record<string, any> = { ...settings };
  Object.defineProperty(result, "_lumina_template_slicer", {
    value: pyGetItem(metadata, "slicer"), writable: true, enumerable: true, configurable: true,
  });
  for (const key of ["source_slicer", "source_version"]) {
    const value = pyGet(metadata, key, null);
    if (typeof value === "string" && value) result[`_lumina_template_${key}`] = value;
  }
  return result;
}

/** Return native capacity, rejecting material slots the template cannot supply. */
export function requireTemplateSlotCapacity(
  template: Readonly<Record<string, any>>,
  requiredSlots: number,
  options: { target: MetadataTarget },
): number {
  const availableSlots = readProjectMaterialSlots(template, { target: options.target }).length;
  if (requiredSlots > availableSlots) {
    throw new TemplateSlotCapacityError(requiredSlots, availableSlots, projectSourceHints(template));
  }
  return availableSlots;
}

/** Resolve the imported bed using the native sidecar and project precedence. */
export function importedTemplateBuildPlate(
  template: Readonly<Record<string, any>>, target: MetadataTarget,
): Record<string, string> {
  return resolveTemplateBuildPlate({
    slicerId: target.slicerId,
    defaultBuildPlateUid: target.buildPlateUid,
    modelPlateValue: pyGet(template, "_lumina_template_plate_value"),
    sidecarBedValue: pyGet(template, "_lumina_template_sidecar_bed"),
    projectBedValue: pyGetItem(readProjectLayout(template, { slicerId: target.slicerId }), "bed_type"),
  });
}

/** The process settings that an export writes into a template. */
export async function templateExportProcessSettings(
  params: Readonly<Record<string, any>>,
  options: { slicer: string; backingHeightMm?: number | null; plan?: ExportPlan | null },
): Promise<Record<string, any>> {
  const { slicer, backingHeightMm = null } = options;
  const plan = options.plan ?? resolveExportPlan(
    backingHeightMm === null ? params : { ...params, bambu_base_height_mm: backingHeightMm },
  );
  let vectorLineWidth: string | null = null;
  if (!plan.surface && params["modeling_mode"] === "vector") {
    // Loaded only here: other users of this module do not need the SVG code.
    const { svgVectorRequiresRasterCompositing } = await import("./native_svg_adapter.ts");
    if (!(await svgVectorRequiresRasterCompositing(params["image_path"], "vector"))) {
      vectorLineWidth = resolveVectorLineWidthMm(params["nozzle_size"] ?? null);
    }
  }
  return exportProcessSettings(
    slicer, DEFAULT_EXPORT_SETTINGS, plan.layerSettings({ vectorLineWidth }), plan.backing.density,
  );
}

const isPyInt = (value: unknown): boolean =>
  typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));

/**
 * Use one final material projection for early validation and 3MF export.
 *
 * The complete palette includes auxiliary materials before any plate split.
 * FatCat owns the native per-slot, variant and device-array transformations.
 */
export function buildTemplateProjectRequest(
  template: Readonly<Record<string, any>>,
  materials: readonly Readonly<Record<string, any>>[],
  options: {
    target: MetadataTarget;
    filamentSlotMode?: string;
    sourceSlotIndices?: Readonly<Record<string, number>> | null;
    processSettings?: Readonly<Record<string, any>> | null;
    sourceProfile?: Readonly<Record<string, any>> | null;
    overrideBuildPlate?: boolean;
  },
): Record<string, any> {
  const { target } = options;
  let filamentSlotMode = options.filamentSlotMode ?? "auto";
  const count = requireTemplateSlotCapacity(template, materials.length, { target });
  if (
    target.slicerId === "PrusaSlicer" &&
    nativeProjectSourceCatalog(target.slicerId)["filament_slot_policy"] === "preserve_native_capacity"
  ) {
    filamentSlotMode = "preserve";
  }
  const aliases = processSettingAliases(target.slicerId);
  const alias = (key: string): string => (hasOwn(aliases, key) ? aliases[key]! : key);
  const geometryFields = new Set(
    [
      "layer_height", "initial_layer_print_height", "initial_layer_height",
      "line_width", "initial_layer_line_width", "wall_loops",
      "top_shell_layers", "bottom_shell_layers", "sparse_infill_density",
    ].map(alias),
  );
  const indices = options.sourceSlotIndices ?? {};
  const material = (item: Readonly<Record<string, any>>, key: string): any => {
    if (!hasOwn(item, key)) throw new KeyError(key);
    return item[key];
  };
  const sourceSlots = materials.map((item, index) => {
    const key = pyStr(material(item, "name"));
    return hasOwn(indices, key) ? indices[key] : index;
  });
  if (sourceSlots.some((index) => !isPyInt(index) || !(0 <= Number(index) && Number(index) < count))) {
    throw new TemplateLayoutError({
      field: "filament_source_slots",
      domain: "material",
      source_slots: count,
      target_slots: materials.length,
      actual_length: sourceSlots.length,
      ...projectSourceHints(template),
      reason: "source slot index is outside the template material axis",
    });
  }
  const processSettings: Record<string, any> = {};
  for (const [key, value] of Object.entries(options.processSettings ?? {})) {
    if (geometryFields.has(alias(key))) processSettings[key] = value;
  }
  const slotColours: Record<string, any> = {};
  materials.forEach((item, index) => {
    slotColours[String(index)] = material(item, "colour");
  });
  const request: Record<string, any> = {
    hardware_mode: "auto",
    slicer_id: target.slicerId,
    application_version: target.applicationVersion,
    ...projectSourceHints(template),
    material_mode: "preserve_template",
    source_materials: materials.map((item) => {
      const picked: Record<string, any> = {};
      for (const key of ["name", "colour", "material_type"]) picked[key] = hasOwn(item, key) ? item[key] : null;
      return picked;
    }),
    source_slot_colours: slotColours,
    process_settings: processSettings,
    preserve_source_material_settings: true,
    filament_slot_mode: filamentSlotMode,
    filament_source_slots: sourceSlots,
    source_profile: pyBool(options.sourceProfile)
      ? { ...options.sourceProfile }
      : { registry: false, brand: "", display_name: "", slicer_id: target.slicerId },
  };
  if (options.overrideBuildPlate) request["build_plate_uid"] = target.buildPlateUid;
  return request;
}

/** Remove one explicitly selected template. / 删除指定模板。 */
export async function deleteTemplate(templateId: string, options: { store?: TemplateStore } = {}): Promise<void> {
  const location = templateLocation(templateId);
  const removed = await resolveStore(options.store).delete(location.scope, location.id);
  if (!removed) {
    throw new FileNotFoundError(2, "No such file or directory", documentPath(location));
  }
}
