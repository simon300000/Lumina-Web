// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The `fatcat_metadata` 0.1.11 functions used by Lumina. Call `loadFatcat()` once in each
 * Worker; the functions are then synchronous. JSON arguments and results are text: parse
 * them with `lib/python_json.ts` when they are written again.
 */
import { gunzipSync } from "fflate";
import {
  IndexError, MemoryError, OverflowError, RuntimeError, ValueError, isMemoryError, registerError,
} from "../engine/errors.ts";
import { pyJsonLoads } from "../lib/python_json.ts";
import { CallArgs, allocate, decodeUtf8 } from "./call.ts";
import { type EmscriptenModule, loadWasm } from "./loader";
import { fetchSiteFile } from "../engine/site_files";

interface FatcatModule extends EmscriptenModule {
  FS: {
    mkdirTree(path: string): void;
    createDataFile(
      parent: string, name: string | null, data: Uint8Array, canRead: boolean, canWrite: boolean, canOwn: boolean,
    ): void;
  };
  UTF8ToString(pointer: number): string;
  _fc_call(fn: number, data: number, size: number): number;
  _fc_output(index: number): number;
  _fc_output_size(index: number): number;
  _fc_clear(): void;
  _fc_data_sha256(): number;
}

/** `fatcat_metadata.ProjectValidationError`. */
export class ProjectValidationError extends ValueError {
  detail: Record<string, unknown> = {};
}
registerError("ProjectValidationError", ProjectValidationError);

// The order must match kFunctions in native/wasm/fatcat/binding.cpp.
const FUNCTIONS = [
  "metadata_target",
  "metadata_resource_specs",
  "native_project_source_catalog",
  "native_project_source",
  "list_native_fields",
  "compose_project_settings",
  "resolve_project_materials",
  "compose_model_metadata",
  "patch_wipe_tower",
  "read_source_metadata",
  "read_project_layout",
  "read_placement_warnings",
  "read_model_object_metadata",
  "extract_source_material_slots",
  "serialize_layer_config_ranges",
  "template_import_parts",
  "resolve_template_build_plate",
  "detect_template_source",
  "import_template_metadata",
  "validate_template_hardware",
] as const;
type FunctionName = (typeof FUNCTIONS)[number];

const [VALUE, ERROR_KIND, ERROR_MESSAGE, ERROR_DETAIL] = [0, 1, 2, 3];
const ERRORS = { ValueError, RuntimeError, MemoryError, IndexError, OverflowError };

export class Fatcat {
  private broken: unknown;

  constructor(private readonly module: FatcatModule) {}

  private output(index: number): string {
    const start = this.module._fc_output(index) >>> 0;
    return decodeUtf8(this.module.HEAPU8.slice(start, start + (this.module._fc_output_size(index) >>> 0)));
  }

  private call(name: FunctionName, args: CallArgs): string {
    if (this.broken !== undefined) throw this.broken;
    const data = args.finish();
    const pointer = allocate(this.module, data);
    if (pointer === 0) throw new MemoryError("std::bad_alloc");
    let status: number;
    try {
      status = this.module._fc_call(FUNCTIONS.indexOf(name), pointer, data.length);
    } catch (error) {
      // The module aborted (for example, a stack overflow) and must not be used again.
      this.broken = isMemoryError(error) ? new MemoryError(String(error)) : error;
      throw this.broken;
    }
    this.module._free(pointer);
    try {
      if (status === 0) return this.output(VALUE);
      const kind = this.output(ERROR_KIND);
      const message = this.output(ERROR_MESSAGE);
      if (kind === "ProjectValidationError") {
        const error = new ProjectValidationError(message);
        error.detail = pyJsonLoads(this.output(ERROR_DETAIL)) as Record<string, unknown>;
        throw error;
      }
      throw new ERRORS[kind as keyof typeof ERRORS](message);
    } finally {
      this.module._fc_clear();
    }
  }

  metadataTarget(slicerId: string): string {
    return this.call("metadata_target", new CallArgs().str(slicerId));
  }

  metadataResourceSpecs(slicerId: string): string {
    return this.call("metadata_resource_specs", new CallArgs().str(slicerId));
  }

  nativeProjectSourceCatalog(slicerId: string): string {
    return this.call("native_project_source_catalog", new CallArgs().str(slicerId));
  }

  /** Takes the request as JSON text; the Python function takes and returns dicts. */
  nativeProjectSource(requestJson: string): string {
    return this.call("native_project_source", new CallArgs().str(requestJson));
  }

  /** Returns JSON text; the Python function returns a dict. */
  listNativeFields(slicerId: string, applicationVersion = ""): string {
    return this.call("list_native_fields", new CallArgs().str(slicerId).str(applicationVersion));
  }

  /** `projectJson = null` selects a built-in source, like the one-argument Python overload. */
  composeProjectSettings(projectJson: string | null, requestJson: string): string {
    return this.call("compose_project_settings", new CallArgs().optional(projectJson).str(requestJson));
  }

  /** Takes and returns JSON text; the Python function uses dicts. */
  resolveProjectMaterials(requestJson: string): string {
    return this.call("resolve_project_materials", new CallArgs().str(requestJson));
  }

  composeModelMetadata(projectJson: string, requestJson: string): string {
    return this.call("compose_model_metadata", new CallArgs().str(projectJson).str(requestJson));
  }

  patchWipeTower(projectJson: string, settingsJson: string, dialectJson: string): string {
    return this.call("patch_wipe_tower", new CallArgs().str(projectJson).str(settingsJson).str(dialectJson));
  }

  readSourceMetadata(
    projectJson: string, modelSettingsXml: string, requestJson: string,
    sourceModelXml: string | null = null, sliceInfoXml: string | null = null, placementJson: string | null = null,
  ): string {
    return this.call("read_source_metadata", new CallArgs().str(projectJson).str(modelSettingsXml)
      .str(requestJson).optional(sourceModelXml).optional(sliceInfoXml).optional(placementJson));
  }

  readProjectLayout(projectJson: string, requestJson: string): string {
    return this.call("read_project_layout", new CallArgs().str(projectJson).str(requestJson));
  }

  readPlacementWarnings(placementJson: string | null): string {
    return this.call("read_placement_warnings", new CallArgs().optional(placementJson));
  }

  readModelObjectMetadata(modelXml: string): string {
    return this.call("read_model_object_metadata", new CallArgs().str(modelXml));
  }

  extractSourceMaterialSlots(projectJson: string, modelSettingsXml: string, requestJson: string): string {
    return this.call("extract_source_material_slots",
      new CallArgs().str(projectJson).str(modelSettingsXml).str(requestJson));
  }

  serializeLayerConfigRanges(dataJson: string, fineLayerHeightMm: number): string {
    return this.call("serialize_layer_config_ranges", new CallArgs().str(dataJson).f64(fineLayerHeightMm));
  }

  templateImportParts(requestJson: string): string {
    return this.call("template_import_parts", new CallArgs().str(requestJson));
  }

  resolveTemplateBuildPlate(
    requestJson: string, defaultBuildPlateUid: string, modelPlateValue: string | null,
    sidecarBedValue: string | null, projectBedValue: string | null,
  ): string {
    return this.call("resolve_template_build_plate", new CallArgs().str(requestJson).str(defaultBuildPlateUid)
      .optional(modelPlateValue).optional(sidecarBedValue).optional(projectBedValue));
  }

  detectTemplateSource(sourceModelXml: string | null, sliceInfoXml: string | null): string {
    return this.call("detect_template_source", new CallArgs().optional(sourceModelXml).optional(sliceInfoXml));
  }

  importTemplateMetadata(
    projectSettingsJson: string, sourceModelXml: string | null, sliceInfoXml: string | null,
    modelSettingsXml: string | null, plateSidecarJson: string | null, requestJson: string,
    explicitSlicerHint: boolean,
  ): string {
    return this.call("import_template_metadata", new CallArgs().str(projectSettingsJson)
      .optional(sourceModelXml).optional(sliceInfoXml).optional(modelSettingsXml).optional(plateSidecarJson)
      .str(requestJson).flag(explicitSlicerHint));
  }

  validateTemplateHardware(
    templateJson: string, expectedProjectJson: string, sourceSlicer: string, selectedSlicer: string,
  ): void {
    this.call("validate_template_hardware",
      new CallArgs().str(templateJson).str(expectedProjectJson).str(sourceSlicer).str(selectedSlicer));
  }
}

async function readDataPack(): Promise<Uint8Array> {
  if (typeof location === "undefined") {
    const { readFile } = await import("node:fs/promises");
    // A variable, so that Vite does not put a second copy into assets/.
    const path = "../../../build/wasm/fatcat/fatcat-data.bin";
    return new Uint8Array(await readFile(new URL(/* @vite-ignore */ path, import.meta.url)));
  }
  // The site publishes it next to fatcat.wasm, in the same versioned folder. A file that cannot be
  // loaded is a ResourceLoadError.
  return new Uint8Array(await (await fetchSiteFile("wasm/fatcat/fatcat-data.bin")).arrayBuffer());
}

/**
 * Check the complete pack before any file is visible. fatcat itself treats a missing preset
 * as "unavailable" and may choose another one, so partial data must never be used.
 */
export async function installFatcatData(module: FatcatModule, packed: Uint8Array): Promise<void> {
  let pack: Uint8Array<ArrayBuffer>;
  try {
    pack = gunzipSync(packed) as Uint8Array<ArrayBuffer>;
  } catch (error) {
    throw new RuntimeError(`Fat Cat data is damaged: ${(error as Error).message}`);
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", pack));
  const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const expected = module.UTF8ToString(module._fc_data_sha256());
  if (sha256 !== expected) {
    throw new RuntimeError(`Fat Cat data does not match this build: expected ${expected}, got ${sha256}`);
  }
  const indexSize = new DataView(pack.buffer, pack.byteOffset).getUint32(0, true);
  const index = JSON.parse(decodeUtf8(pack.subarray(4, 4 + indexSize))) as [path: string, size: number][];
  let offset = 4 + indexSize;
  const directories = new Set<string>();
  for (const [path, size] of index) {
    const full = `/fatcat/${path}`;
    const directory = full.slice(0, full.lastIndexOf("/"));
    if (!directories.has(directory)) {
      module.FS.mkdirTree(directory);
      directories.add(directory);
    }
    // The files are read-only views of the pack, so the data is kept only once.
    module.FS.createDataFile(full, null, pack.subarray(offset, offset + size), true, false, true);
    offset += size;
  }
  if (offset !== pack.length) throw new RuntimeError("Fat Cat data has an invalid index");
}

/** A separate instance, for example to start again after a crash. */
export async function createFatcat(packed?: Uint8Array): Promise<Fatcat> {
  const [module, data] = await Promise.all([
    loadWasm<FatcatModule>("fatcat", { fresh: true }), packed ?? readDataPack(),
  ]);
  await installFatcatData(module, data);
  return new Fatcat(module);
}

let loading: Promise<Fatcat> | null = null;
let current: Fatcat | null = null;

/** Load fatcat and its data once for this Worker. A failed load can be tried again. */
export function loadFatcat(): Promise<Fatcat> {
  loading ??= createFatcat().then((instance) => (current = instance)).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

/** The instance loaded by `loadFatcat()`. */
export function getFatcat(): Fatcat {
  if (!current) throw new RuntimeError("Fat Cat requires the installed Fat Cat C++ metadata package");
  return current;
}
