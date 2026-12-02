// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/bambu_3mf_writer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Native slicer 3MF writer. FatCat composes native project metadata; neroued_3mf writes
 * geometry and metadata in one pass. `outputPath` is only a name (its stem appears in the
 * metadata). The archive goes to a new storage file, and `export()` returns that file's path.
 */
import { getLogger } from "../api/structured_logging";
import {
  getViewingSurfaceSolidZRanges, normalizeBackingInfillDensityPercent,
  resolveEffectiveBackingInfillDensityPercent,
} from "../core/backing_infill.ts";
import { buildTemplateProjectRequest, loadTemplate } from "../core/custom_3mf_templates.ts";
import { CoatingLayerHeightError, ExternalSpoolSelectionError } from "../core/errors.ts";
import {
  type PreviewColors, type RGB, resolvePreviewColorForSlot,
} from "../core/export_materials.ts";
import { exportSeparateBackingProjects } from "../core/export_plates.ts";
import { buildLuminaProcessSettings, mergeLuminaProcessSettings } from "../core/machine_process_overlay.ts";
import {
  type BuildPlateProfile, type DeviceProfile, loadMachineRegistry,
} from "../core/machine_registry.ts";
import {
  type MeshExportPartRange, getMeshExportPartRanges, meshExportPartsAreConditional,
} from "../core/mesh_export_parts.ts";
import { prepareIndexedShellsForFloat32Export } from "../core/mesh_writer_domain.ts";
import { prepareTemplateForExport } from "../core/template_material_mapping.ts";
import { copyMeshArray } from "../core/vector_mesh_spill.ts";
import { Rect, type WipeTowerPlacementResult, solveWipeTowerPlacement } from "../core/wipe_tower_placement.ts";
import { normalizeSlicerSoftwareId } from "../config/printers.ts";
import {
  BadZipFile, JSONDecodeError, KeyError, OSError, PyTypeError, RuntimeError, UnicodeDecodeError, ValueError,
} from "../engine/errors.ts";
import { newTempPath, readFile, removeFile } from "../engine/storage";
import {
  deepcopyJson, formatGeneral, isClose, pyBool, pyFloatValue, pyGet, pyGetItem, pyIntNumber, pyLower, pyRepr,
  pyRound, pyRoundInt, pyStr, pyStrip,
} from "../lib/py_builtins.ts";
import { encodePng, type PillowImage } from "../lib/pillow_cover_ops.ts";
import { type JsonValue, isPyNumber, pyFloat, pyJsonLoads, toNumber } from "../lib/python_json.ts";
import { basenameWithoutExtension, pathStem } from "../lib/python_path.ts";
import { NAMESPACE_URL, uuid5Hex } from "../lib/python_uuid.ts";
import type { Bounds, FaceArray, Scene, Trimesh, VertexArray } from "../lib/trimesh.ts";
import { type ZipFile, ZipFileWriter, openZipFile } from "../lib/zip_file.ts";
import { loadFatcat } from "../wasm/fatcat.ts";
import { applyMetadataComponents, applyRootModelMetadata } from "../wasm/fatcat_neroued.ts";
import { type DocumentBuilder, IDENTITY, createDocumentBuilder, translation } from "../wasm/n3mf.ts";
import {
  type CoverPngBundle, type CoverSource, CoverThumbnailBuilder, buildPlateSmallPreview,
} from "./bambu_3mf_cover.ts";
import {
  type JsonObject, type MetadataTarget, type ProjectComposition, type ProjectLayout,
  buildBuiltinProjectSettingsRequest, buildModelMetadataRequest, composeBuiltinProjectSettings,
  composeModelMetadata, composeProjectSettings, detectTemplateSource, externalSpoolFilamentMap,
  metadataResourceSpecs, nativeProjectSourceCatalog, nativeSourceForTarget, patchWipeTower,
  processSettingAliases, readOptionalText, readPlacementWarnings, readProjectLayout,
  resolveTemplateBuildPlate, selectMetadataTarget, selectUserTemplateMetadataTarget,
  serializeLayerConfigRanges, templateImportParts, validateTemplateHardware,
} from "./fatcat_metadata.ts";
import {
  DEFAULT_EXPORT_SETTINGS, buildWipeTowerPatchSettings, buildWipeTowerPlacementMetadataPayload,
  buildWipeTowerPlacementRequest, resolveExportDevice,
} from "./slicer_3mf_support.ts";
import { publishFile, write3mfDocument } from "./threemf_io.ts";

const log = getLogger("utils.bambu_3mf_writer");

const LAYER_HEIGHT_GRID_MM = 0.02;
const MAX_LAYER_HEIGHT_NOZZLE_RATIO = 0.7;
const COATING_Z_TOLERANCE_MM = 1e-7;
const VALID_LAYER_CONFIG_FACES = new Set(["up", "down", "double"]);

export type LayerHeightRange = readonly [minZ: number, maxZ: number, height: number];
type LayerOptions = Record<string, number | boolean>;
type LayerOverride = [start: number, end: number, options: LayerOptions];
type MaterialPalette = [name: string, color: RGB][];

/** Python `min`/`max` of two floats: the first value wins ties and NaN comparisons. */
const pyMin = (first: number, ...rest: number[]): number =>
  rest.reduce((best, value) => (value < best ? value : best), first);
const pyMax = (first: number, ...rest: number[]): number =>
  rest.reduce((best, value) => (value > best ? value : best), first);

const optionalNumber = (value: unknown): number | null =>
  (value === null || value === undefined ? null : toNumber(value));

const colorHex = (color: readonly number[]): string =>
  `#${color.map((channel) => channel.toString(16).toUpperCase().padStart(2, "0")).join("")}`;

interface MeshExportEntry {
  readonly mesh: Trimesh;
  /** Unique object name stored in the 3MF object list. */
  readonly objectName: string;
  /** Shared material/slot name used for global filament tables. */
  readonly materialName: string;
  readonly colorRgb: RGB;
  /** One independently closed mesh leaf. */
  readonly partRange: MeshExportPartRange | null;
  /** Canonical shell ranges used only for bounded writer-domain contact separation. */
  readonly contactRepairRanges: readonly MeshExportPartRange[];
}

function indicesAreWithin(values: FaceArray, start: number, stop: number, minimum: number, maximum: number): boolean {
  for (let index = start; index < stop; index += 1) {
    const value = values[index]!;
    if (value < minimum || value >= maximum) return false;
  }
  return true;
}

function allFinite(values: VertexArray): boolean {
  for (let index = 0; index < values.length; index += 1) {
    if (!Number.isFinite(values[index]!)) return false;
  }
  return true;
}

/** Expose independently closed leaves without copying parent vertices. */
function expandMeshExportEntries(
  mesh: Trimesh, objectName: string, materialName: string, colorRgb: RGB,
): MeshExportEntry[] {
  const entry = { mesh, objectName, materialName, colorRgb, partRange: null, contactRepairRanges: [] };
  const partRanges = getMeshExportPartRanges(mesh);
  if (partRanges.length === 0) return [entry];
  if (meshExportPartsAreConditional(mesh)) return [{ ...entry, contactRepairRanges: partRanges }];
  return partRanges.map((part, index) => {
    if (!indicesAreWithin(mesh.faces, part.faceStart * 3, part.faceStop * 3, part.vertexStart, part.vertexStop)) {
      throw new ValueError("3MF mesh part references vertices outside its range");
    }
    return {
      ...entry,
      objectName: partRanges.length === 1 ? objectName : `${objectName}__part_${index + 1}`,
      partRange: part,
    };
  });
}

/**
 * Create and validate the exact arrays consumed by the 3MF writer. They can be views of the
 * source mesh, so treat them as read-only. `checked` remembers meshes that were validated.
 */
export function materializeN3mfMeshViewArrays(
  mesh: Trimesh,
  options: {
    partRange?: MeshExportPartRange | null;
    contactRepairRanges?: readonly MeshExportPartRange[];
    checked?: WeakSet<Trimesh>;
  } = {},
): { vertices: Float32Array; faces: Uint32Array } {
  const { partRange = null, contactRepairRanges = [], checked } = options;
  const sourceVertices = mesh.vertices;
  const sourceFaces = mesh.faces;
  if (mesh.vertexCount === 0 || mesh.faceCount === 0) {
    throw new ValueError("3MF mesh arrays must be non-empty Nx3 arrays");
  }
  if (!checked?.has(mesh)) {
    if (!allFinite(sourceVertices)) throw new ValueError("3MF mesh vertices must be finite");
    if (!indicesAreWithin(sourceFaces, 0, sourceFaces.length, 0, mesh.vertexCount)) {
      throw new ValueError("3MF mesh face index is out of range");
    }
    if (mesh.vertexCount > 0xffffffff) throw new ValueError("3MF mesh exceeds uint32 vertex indices");
    checked?.add(mesh);
  }

  let exportVertices: VertexArray = sourceVertices;
  let exportFaces: FaceArray = sourceFaces;
  let offset = 0;
  if (partRange !== null && contactRepairRanges.length > 0) {
    throw new ValueError("3MF mesh cannot combine part slicing and contact repair");
  }
  if (partRange !== null) {
    const { vertexStart, vertexStop, faceStart, faceStop } = partRange;
    if (
      vertexStart < 0 || faceStart < 0 || vertexStop > mesh.vertexCount || faceStop > mesh.faceCount ||
      vertexStop <= vertexStart || faceStop <= faceStart
    ) {
      throw new ValueError("3MF mesh part range is out of bounds");
    }
    if (!indicesAreWithin(sourceFaces, faceStart * 3, faceStop * 3, vertexStart, vertexStop)) {
      throw new ValueError("3MF mesh part references vertices outside its range");
    }
    exportVertices = sourceVertices.subarray(vertexStart * 3, vertexStop * 3);
    exportFaces = sourceFaces.subarray(faceStart * 3, faceStop * 3);
    offset = vertexStart;
  } else if (contactRepairRanges.length > 0) {
    ({ vertices: exportVertices, faces: exportFaces } =
      prepareIndexedShellsForFloat32Export(mesh, contactRepairRanges));
  }

  const vertices = copyMeshArray(exportVertices, Float32Array);
  const faces = copyMeshArray(exportFaces, Uint32Array, { offset });
  if (!allFinite(vertices)) {
    throw new ValueError("3MF mesh vertices must remain finite after float32 conversion");
  }
  return { vertices, faces };
}

/** Return a safe coarse height that ends exactly at the backing boundary. */
export function resolveCompatibleBaseLayerHeightMm(options: {
  baseHeightMm: number;
  nozzleMm: number;
  fineLayerHeightMm: number;
  fixedFirstLayerHeightMm?: number;
  minLayerHeightMm?: number | null;
  maxLayerHeightMm?: number | null;
}): number | null {
  const baseHeight = options.baseHeightMm;
  const nozzle = options.nozzleMm;
  const fineLayerHeight = options.fineLayerHeightMm;
  const fixedFirstLayerHeight = options.fixedFirstLayerHeightMm ?? 0.0;
  if (![baseHeight, nozzle, fineLayerHeight, fixedFirstLayerHeight].every(Number.isFinite)) return null;
  if (
    baseHeight <= 0 || nozzle <= 0 || fineLayerHeight < 0 || fixedFirstLayerHeight < 0 ||
    fixedFirstLayerHeight >= baseHeight
  ) {
    return null;
  }

  const baseTicks = pyRoundInt(baseHeight / LAYER_HEIGHT_GRID_MM);
  const fixedFirstLayerTicks = pyRoundInt(fixedFirstLayerHeight / LAYER_HEIGHT_GRID_MM);
  if (baseTicks <= 0) return null;
  if (Math.abs(baseHeight - baseTicks * LAYER_HEIGHT_GRID_MM) > 1e-9) return null;
  if (Math.abs(fixedFirstLayerHeight - fixedFirstLayerTicks * LAYER_HEIGHT_GRID_MM) > 1e-9) return null;

  const adjustableTicks = baseTicks - fixedFirstLayerTicks;
  const minimumAdjustableLayers = fixedFirstLayerTicks ? 1 : 2;

  let lowerBound = fineLayerHeight;
  if (options.minLayerHeightMm != null) {
    const minimum = options.minLayerHeightMm;
    if (!Number.isFinite(minimum) || minimum <= 0) return null;
    lowerBound = pyMax(lowerBound, minimum - 1e-9);
  }
  let upperBound = nozzle * MAX_LAYER_HEIGHT_NOZZLE_RATIO;
  if (options.maxLayerHeightMm != null) {
    const maximum = options.maxLayerHeightMm;
    if (!Number.isFinite(maximum) || maximum <= 0) return null;
    upperBound = pyMin(upperBound, maximum);
  }
  if (upperBound <= fineLayerHeight) return null;

  const nominalTicks = nozzle * 0.5 / LAYER_HEIGHT_GRID_MM;
  let selectedTicks: number | null = null;
  let selectedDistance = Infinity;
  const last = Math.floor(adjustableTicks / minimumAdjustableLayers);
  for (let ticks = 1; ticks <= last; ticks += 1) {
    if (adjustableTicks % ticks) continue;
    const candidate = ticks * LAYER_HEIGHT_GRID_MM;
    if (candidate <= fineLayerHeight + 1e-9) continue;
    if (candidate < lowerBound - 1e-9 || candidate > upperBound + 1e-9) continue;
    // Equal distances keep the smaller number of ticks.
    const distance = Math.abs(ticks - nominalTicks);
    if (selectedTicks === null || distance < selectedDistance) {
      selectedTicks = ticks;
      selectedDistance = distance;
    }
  }
  return selectedTicks === null ? null : selectedTicks * LAYER_HEIGHT_GRID_MM;
}

export interface LayerConfigRangesOptions {
  baseHeightMm: number;
  colorHeightMm: number;
  nozzleMm: number;
  face: string;
  fineLayerHeightMm?: number;
  /** Required when the backing starts at the build plate. */
  initialLayerHeightMm?: number | null;
  minLayerHeightMm?: number | null;
  maxLayerHeightMm?: number | null;
  objectId?: number;
  enableBaseLayerHeightModifier?: boolean;
  backingInfillDensityPercent?: number;
  solidDepthMm?: number | null;
  coatingLayerRanges?: readonly LayerHeightRange[];
}

/** Calculate object-height process overrides without choosing XML fields. */
export function buildLayerConfigRangesData(options: LayerConfigRangesOptions): JsonObject | null {
  const {
    baseHeightMm: baseHeight, colorHeightMm: colorHeight, nozzleMm: nozzle,
    fineLayerHeightMm: fineLayerHeight = 0.08, objectId = 1,
    enableBaseLayerHeightModifier = true, backingInfillDensityPercent = 100,
    coatingLayerRanges = [],
  } = options;
  const initialLayerHeight = options.initialLayerHeightMm ?? null;
  const solidDepthMm = options.solidDepthMm ?? null;
  const face = pyLower(pyStrip(options.face));

  if (baseHeight <= 0 && coatingLayerRanges.length === 0) return null;
  if (colorHeight < 0 || nozzle <= 0) return null;
  if (!VALID_LAYER_CONFIG_FACES.has(face)) return null;

  const overrides: LayerOverride[] = [];
  if (baseHeight > 0 && enableBaseLayerHeightModifier && face !== "double") {
    const coarseMinZ = face === "up" ? 0.0 : colorHeight;
    const coarseMaxZ = coarseMinZ + baseHeight;
    const hasValidInitialLayer =
      initialLayerHeight !== null && Number.isFinite(initialLayerHeight) && initialLayerHeight > 0;
    if (coarseMinZ > 0 || hasValidInitialLayer) {
      const firstLayerOverlap = hasValidInitialLayer
        ? pyMax(0.0, pyMin(initialLayerHeight, coarseMaxZ) - coarseMinZ)
        : 0.0;
      const coarse = resolveCompatibleBaseLayerHeightMm({
        baseHeightMm: baseHeight,
        nozzleMm: nozzle,
        fineLayerHeightMm: fineLayerHeight,
        fixedFirstLayerHeightMm: firstLayerOverlap,
        minLayerHeightMm: options.minLayerHeightMm,
        maxLayerHeightMm: options.maxLayerHeightMm,
      });
      if (coarse !== null) {
        overrides.push([coarseMinZ, coarseMaxZ, { use_default_extruder: true, layer_height_mm: coarse }]);
      }
    }
  }

  const effectiveDensity = resolveEffectiveBackingInfillDensityPercent(backingInfillDensityPercent, {
    baseHeightMm: baseHeight, face, solidDepthMm,
  });
  if (effectiveDensity < 100) {
    for (const [minZ, maxZ] of getViewingSurfaceSolidZRanges({
      baseHeightMm: baseHeight, colorHeightMm: colorHeight, face, solidDepthMm,
    })) {
      overrides.push([minZ, maxZ, { infill_density_percent: 100 }]);
    }
  }
  for (const [minZ, maxZ, height] of coatingLayerRanges) {
    overrides.push([minZ, maxZ, { layer_height_mm: height }]);
  }

  const segments = splitLayerConfigOverrides(overrides);
  if (segments.length === 0) return null;
  return {
    model_index: Math.trunc(objectId),
    ranges: segments.map(([minZ, maxZ, fields]) => {
      const range: JsonObject = { min_z: pyFloat(minZ), max_z: pyFloat(maxZ), ...fields };
      if ("layer_height_mm" in fields) range["layer_height_mm"] = pyFloat(fields["layer_height_mm"] as number);
      return range;
    }),
  };
}

/** Serialize shared layer-range geometry through Fat Cat. */
export function buildLayerConfigRangesXml(
  options: Omit<LayerConfigRangesOptions, "coatingLayerRanges">,
): Uint8Array | null {
  const data = buildLayerConfigRangesData(options);
  if (data === null) return null;
  return new TextEncoder().encode(serializeLayerConfigRanges(data, options.fineLayerHeightMm ?? 0.08));
}

function sameOptions(left: LayerOptions, right: LayerOptions): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && left[key] === right[key]);
}

/** Split overlapping Z overrides into deterministic non-overlapping ranges. */
function splitLayerConfigOverrides(overrides: readonly LayerOverride[]): LayerOverride[] {
  const valid = overrides.filter(([start, end, options]) => end > start + 1e-9 && Object.keys(options).length > 0);
  if (valid.length === 0) return [];
  const boundaries = [...new Set(valid.flatMap(([start, end]) => [start, end]))].sort((a, b) => a - b);
  const segments: LayerOverride[] = [];
  for (let index = 0; index + 1 < boundaries.length; index += 1) {
    const start = boundaries[index]!;
    const end = boundaries[index + 1]!;
    if (end <= start + 1e-9) continue;
    const active: LayerOptions = {};
    for (const [overrideStart, overrideEnd, options] of valid) {
      if (start >= overrideStart - 1e-9 && end <= overrideEnd + 1e-9) Object.assign(active, options);
    }
    if (Object.keys(active).length === 0) continue;
    const previous = segments.at(-1);
    if (previous && Math.abs(previous[1] - start) <= 1e-9 && sameOptions(previous[2], active)) previous[1] = end;
    else segments.push([start, end, active]);
  }
  return segments;
}

function parseProjectSettings(composed: JsonObject, missing: string, invalid: string): JsonObject {
  const projectJson: unknown = pyGet(composed, "project_settings_json");
  if (typeof projectJson !== "string") throw new RuntimeError(missing);
  try {
    return pyJsonLoads(projectJson) as JsonObject;
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new RuntimeError(invalid, { cause: error });
    throw error;
  }
}

const parseBuiltinSettings = (composed: JsonObject): JsonObject => parseProjectSettings(
  composed,
  "Fat Cat did not return built-in project settings JSON",
  "Fat Cat returned invalid built-in project settings JSON",
);

const DEFAULT_MATERIAL = { name: "PLA", colour: "#808080", material_type: "PLA" };

/** Resolve export settings from FatCat or a saved user project. */
export async function loadExportProjectSettings(
  printerId: string,
  slicer = "BambuStudio",
  nozzleSize: string | number | null = null,
  deviceProfileId: string | null = null,
  options: { custom3mfTemplateId?: string | null } = {},
): Promise<JsonObject> {
  await loadFatcat();
  let selectedNozzleSize = nozzleSize;
  if (selectedNozzleSize === null && deviceProfileId) {
    selectedNozzleSize = loadMachineRegistry().getDeviceProfile(deviceProfileId).nozzleSize;
  }
  selectedNozzleSize ??= "0.4";

  const target = selectMetadataTarget({
    slicer, printerId, nozzleSize: selectedNozzleSize, deviceProfileId, buildPlateId: null,
  });
  const source = nativeSourceForTarget(target);
  if (options.custom3mfTemplateId) {
    const template: JsonObject = { ...(await loadTemplate(options.custom3mfTemplateId)) };
    const sourceSlicer = pyGetItem(template, "_lumina_template_slicer") as string;
    delete template["_lumina_template_slicer"];
    const hardware: unknown = pyGet(source, "hardware_settings");
    let expected: JsonObject = pyBool(hardware) ? { ...(hardware as JsonObject) } : {};
    if (target.slicerId === "PrusaSlicer") {
      // Native structured hardware is validated by FatCat against its exact config,
      // rather than a flattened nozzle/bed summary.
      const native = composeBuiltinProjectSettings(
        buildBuiltinProjectSettingsRequest({}, [DEFAULT_MATERIAL], { target }),
      );
      expected = pyJsonLoads(pyGetItem(native, "project_settings_json")) as JsonObject;
    }
    if (Object.keys(expected).length === 0) {
      throw new ValueError("Fat Cat source has no hardware facts for template validation");
    }
    validateTemplateHardware(template, expected, sourceSlicer, normalizeSlicerSoftwareId(slicer));
    return prepareTemplateForExport(template, { target });
  }
  return parseBuiltinSettings(composeBuiltinProjectSettings(
    buildBuiltinProjectSettingsRequest({}, [DEFAULT_MATERIAL], { target }),
  ));
}

interface QueuedMeshes {
  readonly objectIds: number[];
  readonly materialIndexes: number[];
}

/** One composed project and its final geometry placement. */
interface SingleExportProject {
  readonly settings: JsonObject;
  readonly composition: ProjectComposition;
  readonly layout: ProjectLayout;
  readonly placement: WipeTowerPlacementResult | null;
  readonly buildTranslation: readonly [number, number, number];
  readonly coatingLayers: CoatingLayerPlan | null;
}

export interface CoatingRegions {
  readonly thicknessMm: number;
  readonly onBuildPlate: boolean;
  readonly topIntervalsMm: readonly (readonly [number, number])[];
}

interface CoatingLayerPlan {
  readonly ranges: readonly LayerHeightRange[];
  readonly finestLayerHeightMm: number;
}

/** `np.round(value, 7)`. */
const numpyRound7 = (value: number): number => pyRoundInt(value * 1e7) / 1e7;

/** Read each local film roof from the upward-facing horizontal mesh facets. */
export function describeCoatingRegions(scene: Scene, thicknessMm: number, faceName: string): CoatingRegions | null {
  const coating = thicknessMm > 0 ? scene.geometry.get("Coating") : undefined;
  if (coating === undefined) return null;
  const face = pyLower(pyStrip(faceName));
  const coatingBounds = coating.bounds;
  if (coatingBounds === null) throw new PyTypeError("'NoneType' object is not subscriptable");
  const origin = scene.bounds![2];
  const bottom = (face === "down" || face === "double") &&
    Math.abs(coatingBounds[2] - origin) < COATING_Z_TOLERANCE_MM;
  const roofTops = new Set<number>();
  if (face === "up" || face === "double") {
    const { vertices, faces } = coating;
    for (let index = 0; index < faces.length; index += 3) {
      const a = faces[index]! * 3;
      const b = faces[index + 1]! * 3;
      const c = faces[index + 2]! * 3;
      const az = vertices[a + 2]!;
      const bz = vertices[b + 2]!;
      const cz = vertices[c + 2]!;
      if (!(Math.max(az, bz, cz) - Math.min(az, bz, cz) < COATING_Z_TOLERANCE_MM)) continue;
      const firstX = vertices[b]! - vertices[a]!;
      const firstY = vertices[b + 1]! - vertices[a + 1]!;
      const secondX = vertices[c]! - vertices[a]!;
      const secondY = vertices[c + 1]! - vertices[a + 1]!;
      if (firstX * secondY > firstY * secondX) roofTops.add(numpyRound7(az - origin));
    }
  }
  const topIntervals = [...roofTops].sort((a, b) => a - b)
    .filter((top) => !bottom || top > thicknessMm + COATING_Z_TOLERANCE_MM)
    .map((top) => [pyRound(top - thicknessMm, 7), top] as const);
  return bottom || topIntervals.length > 0
    ? { thicknessMm, onBuildPlate: bottom, topIntervalsMm: topIntervals }
    : null;
}

/** Use whole preferred layers where possible; otherwise fit a printable subdivision. */
export function fitCoatingLayerHeight(
  span: number, minimum: number, maximum: number, preferred: number,
): number | null {
  const tolerance = COATING_Z_TOLERANCE_MM;
  if (span + tolerance < minimum) return null;
  if (
    minimum <= preferred && preferred <= maximum + tolerance &&
    isClose(span, pyRoundInt(span / preferred) * preferred, tolerance)
  ) {
    return preferred;
  }
  const count = Math.max(1, Math.ceil((span - tolerance) / maximum));
  const height = pyRound(span / count, 9);
  return height >= minimum - tolerance ? height : null;
}

export function planTopCoatingRanges(
  intervals: readonly (readonly [number, number])[],
  options: { main: number; minimum: number; maximum: number; topLayer: number },
): LayerHeightRange[] {
  if (intervals.length === 0) return [];
  const { main, minimum, maximum, topLayer } = options;
  const origin = intervals[0]![0];
  const [topStart, topEnd] = intervals.at(-1)!;
  const tolerance = COATING_Z_TOLERANCE_MM;
  const ranges: LayerHeightRange[] = [];
  for (const [, end] of intervals.slice(0, -1)) {
    if (end >= topStart - tolerance) break;
    // Each film starts on an authored body plane. Split the body layer containing the
    // film's end and resume the original grid immediately.
    const layerIndex = Math.floor((end - origin + tolerance) / main);
    const lower = pyRound(origin + layerIndex * main, 7);
    const upper = pyRound(lower + main, 7);
    const before = fitCoatingLayerHeight(end - lower, minimum, maximum, main);
    const after = fitCoatingLayerHeight(upper - end, minimum, maximum, main);
    if (before !== null && after !== null) ranges.push([lower, end, before], [end, upper, after]);
  }

  // Above the last body plane, only film endpoints determine the divisions. A pair of
  // endpoints closer than the minimum cannot both be cut exactly. Keep a printable span
  // through that roof and preserve the highest endpoint.
  let start = topStart;
  let remainingLayer = topLayer;
  for (const [, end] of intervals.slice(0, -1)) {
    const height = fitCoatingLayerHeight(end - start, minimum, maximum, topLayer);
    const tail = fitCoatingLayerHeight(topEnd - end, minimum, maximum, topLayer);
    if (height !== null && tail !== null) {
      ranges.push([start, end, height]);
      start = end;
      remainingLayer = tail;
    }
  }
  ranges.push([start, topEnd, remainingLayer]);
  return ranges;
}

/** Author a native layer schedule while keeping the requested film geometry. Changes `project`. */
export function alignProjectCoatingLayers(
  project: JsonObject,
  layout: ProjectLayout,
  coating: CoatingRegions,
  options: { slicerId: string; nozzleMm: number },
): CoatingLayerPlan {
  const { slicerId, nozzleMm } = options;
  const main = toNumber(pyGetItem(layout, "layer_height"));
  const thickness = coating.thicknessMm;
  const nativeMaximum = optionalNumber(pyGetItem(layout, "max_layer_height"));
  const maxHeight = pyMin(nozzleMm * MAX_LAYER_HEIGHT_NOZZLE_RATIO, nativeMaximum || Infinity);
  const minimum = pyMin(0.04, main, optionalNumber(pyGetItem(layout, "min_layer_height")) || 0.04);
  const layerHeight = fitCoatingLayerHeight(thickness, minimum, maxHeight, main);
  if (layerHeight === null) {
    throw new CoatingLayerHeightError(
      "当前喷嘴无法按请求的厚度切出镀层，请调整喷嘴或镀层厚度。 / " +
        "The selected nozzle cannot slice this coating thickness. Change the nozzle or coating thickness.",
    );
  }

  let nativeSettings = project;
  if (slicerId === "PrusaSlicer" && pyBool(pyGet(project, "config_containers"))) {
    nativeSettings = project["config_containers"][0]["configuration"]["print_settings"];
  }
  const ranges = planTopCoatingRanges(coating.topIntervalsMm, {
    main, minimum, maximum: maxHeight, topLayer: layerHeight,
  });
  if (coating.onBuildPlate) {
    const firstKey = processSettingAliases(slicerId)["initial_layer_height"] ?? "initial_layer_height";
    nativeSettings[firstKey] = nativeSettings !== project
      ? { is_percent: false, value: pyFloat(layerHeight) }
      : formatGeneral(layerHeight);
    // The project already fixes the first film layer. Only subsequent non-default layers
    // in that same film need an object range.
    if (thickness > layerHeight + COATING_Z_TOLERANCE_MM && !isClose(layerHeight, main)) {
      ranges.unshift([0.0, thickness, layerHeight]);
    }
  }

  const rangeMinimum = ranges.length > 0 ? pyMin(ranges[0]![2], ...ranges.slice(1).map((range) => range[2])) : main;
  if (rangeMinimum < main) {
    // Bambu/Orca use half the project minimum as their layer-range lookup offset. If it is
    // larger than the film layer, that lookup can skip the entire film. Opt into the
    // requested minimum in this project only.
    const nativeMinima: unknown = pyGet(nativeSettings, "min_layer_height");
    if (Array.isArray(nativeMinima)) {
      nativeSettings["min_layer_height"] = nativeMinima.map((value: unknown) => {
        try {
          const number = pyFloatValue(value);
          return 0 < number && number <= rangeMinimum ? value : formatGeneral(rangeMinimum);
        } catch (error) {
          // Preserve unknown template values for the native reader.
          if (error instanceof PyTypeError || error instanceof ValueError) return value;
          throw error;
        }
      });
    } else if (typeof nativeMinima === "boolean" || isPyNumber(nativeMinima)) {
      const keep = pyBool(nativeMinima) && !(rangeMinimum < Number(nativeMinima));
      nativeSettings["min_layer_height"] = keep ? nativeMinima : pyFloat(rangeMinimum);
    } else if (nativeMinima === null && (slicerId === "BambuStudio" || slicerId === "OrcaSlicer")) {
      nativeSettings["min_layer_height"] = (pyGetItem(layout, "nozzle_diameters") as JsonValue[])
        .map(() => formatGeneral(rangeMinimum));
    }
  }
  const finest = coating.onBuildPlate ? pyMin(rangeMinimum, layerHeight) : rangeMinimum;
  return { ranges, finestLayerHeightMm: finest };
}

/** The preview colors and source slots of the whole project. */
export type SourceSlotIndices = ReadonlyMap<string, number>;

export interface Slicer3MFWriterOptions {
  /** Output name, such as `model.3mf`. Only its name and stem are used. */
  outputPath: string;
  settings?: Readonly<Record<string, unknown>> | null;
  colorMode?: string;
  printerId?: string;
  slicer?: string;
  nozzleSize?: string | number | null;
  /** L1 watermark text; an empty string disables it. */
  watermark?: string;
  enableBaseLayerHeightModifier?: boolean;
  enableWipeTowerAutoPlacement?: boolean;
  enableRelief?: boolean;
  baseHeightMm?: number;
  colorHeightMm?: number;
  faceOrientation?: string;
  backingInfillDensityPercent?: number;
  /** A storage path, encoded bytes, a decoded image, or null for the silent placeholder. */
  coverSource?: CoverSource;
  deviceProfileId?: string | null;
  buildPlateId?: string | null;
  preserveTemplateFilamentSlots?: boolean | null;
  custom3mfTemplateId?: string | null;
  materialTypes?: ReadonlyMap<string, string | null> | null;
  nativeFilamentProfiles?: ReadonlyMap<string, string> | null;
  externalSpoolMaterial?: string | null;
  coatingRegions?: CoatingRegions | null;
  /** Where to store the archive; the default is a new temporary path. */
  storagePath?: string;
  /** `uuid.uuid4`, replaceable for reproducible tests. */
  uuid4?: () => string;
}

let previewPlaceholderPng: Uint8Array | null = null;

/** A valid 2x2 opaque grey PNG for plate previews that are not rendered. */
function buildPreviewPlaceholderPngBytes(): Uint8Array {
  if (previewPlaceholderPng === null) {
    const image: PillowImage = {
      mode: "RGBA", width: 2, height: 2, info: {},
      data: Uint8Array.from({ length: 16 }, (_, index) => (index % 4 === 3 ? 255 : 128)),
    };
    previewPlaceholderPng = encodePng(image, { optimize: true });
  }
  return previewPlaceholderPng;
}

const withoutTemplateMetadata = (template: JsonObject): JsonObject => Object.fromEntries(
  Object.entries(template).filter(([key]) => !key.startsWith("_lumina_template_")),
);

/** Write geometry with FatCat's selected native slicer metadata. */
export class Slicer3MFWriter {
  readonly outputPath: string;
  readonly objects: MeshExportEntry[] = [];
  readonly colorMode: string;
  readonly printerId: string;
  readonly slicer: string;
  readonly settings: Record<string, unknown>;
  readonly nozzleSize: string;
  readonly deviceProfileId: string | null;
  readonly buildPlateId: string | null;
  readonly watermark: string;
  readonly enableRelief: boolean;
  readonly enableBaseLayerHeightModifier: boolean;
  readonly enableWipeTowerAutoPlacement: boolean;
  readonly baseHeightMm: number;
  readonly colorHeightMm: number;
  readonly faceOrientation: string;
  readonly requestedBackingInfillDensityPercent: number;
  readonly effectiveBackingInfillDensityPercent: number;
  readonly coatingRegions: CoatingRegions | null;
  readonly externalSpoolMaterial: string | null;
  readonly preserveTemplateFilamentSlots: boolean | null;
  coverBundle: CoverPngBundle | null = null;
  private readonly coverSource: CoverSource;
  private readonly materialTypes: ReadonlyMap<string, string | null>;
  private readonly nativeFilamentProfiles: ReadonlyMap<string, string>;
  private readonly registryDeviceProfile: DeviceProfile | null;
  readonly registryBuildPlate: BuildPlateProfile | null;
  private readonly customTemplate: JsonObject | null;
  private readonly storagePath: string | undefined;
  private readonly uuid4: () => string;
  private projectSlotNames: string[] = [];
  private projectPreviewColors: PreviewColors | null = null;
  private sourceSlotIndices: SourceSlotIndices = new Map();
  private templateBuildPlate: Record<string, string> | null = null;
  private placementCache: WipeTowerPlacementResult | null = null;

  /** Load FatCat and the selected template, then create the writer. */
  static async create(options: Slicer3MFWriterOptions): Promise<Slicer3MFWriter> {
    await loadFatcat();
    const prepared = new Slicer3MFWriter(options, null);
    if (!options.custom3mfTemplateId) return prepared;
    const template = await loadExportProjectSettings(
      prepared.printerId, prepared.slicer, prepared.nozzleSize, prepared.deviceProfileId,
      { custom3mfTemplateId: options.custom3mfTemplateId },
    );
    return new Slicer3MFWriter(options, template);
  }

  private constructor(options: Slicer3MFWriterOptions, customTemplate: JsonObject | null) {
    this.outputPath = options.outputPath;
    this.colorMode = options.colorMode ?? "4-Color";
    this.printerId = options.printerId ?? "bambu-h2d";
    this.slicer = normalizeSlicerSoftwareId(options.slicer ?? "BambuStudio");
    const defaults: Record<string, unknown> = { ...DEFAULT_EXPORT_SETTINGS };
    if (this.slicer === "PrusaSlicer") defaults["brim_type"] = "outer_only";
    const aliases = processSettingAliases(this.slicer);
    let settings: Record<string, unknown> = mergeLuminaProcessSettings(defaults, options.settings, { aliases });
    this.materialTypes = new Map(options.materialTypes ?? []);
    this.externalSpoolMaterial = options.externalSpoolMaterial ?? null;
    this.nativeFilamentProfiles = new Map(options.nativeFilamentProfiles ?? []);
    this.deviceProfileId = pyStrip(options.deviceProfileId || "") || null;
    this.buildPlateId = pyStrip(options.buildPlateId || "") || null;
    [this.nozzleSize, this.registryDeviceProfile, this.registryBuildPlate] = resolveExportDevice({
      printerId: this.printerId,
      slicer: this.slicer,
      nozzleSize: options.nozzleSize ?? null,
      deviceProfileId: this.deviceProfileId,
      buildPlateId: this.buildPlateId,
    });
    this.watermark = options.watermark ?? "LuminaStudio";
    this.enableRelief = options.enableRelief ?? false;
    this.coatingRegions = options.coatingRegions ?? null;
    this.enableBaseLayerHeightModifier = (options.enableBaseLayerHeightModifier ?? true) && !this.enableRelief;
    this.enableWipeTowerAutoPlacement = options.enableWipeTowerAutoPlacement ?? true;
    this.baseHeightMm = options.baseHeightMm ?? 0.0;
    this.colorHeightMm = options.colorHeightMm ?? 0.0;
    const face = pyLower(pyStrip(options.faceOrientation ?? "down"));
    this.faceOrientation = VALID_LAYER_CONFIG_FACES.has(face) ? face : "down";
    this.requestedBackingInfillDensityPercent =
      normalizeBackingInfillDensityPercent(options.backingInfillDensityPercent ?? 100);
    if (this.enableRelief && this.requestedBackingInfillDensityPercent < 100) {
      throw new ValueError("Sparse backing infill is not supported for variable-height relief exports.");
    }
    this.effectiveBackingInfillDensityPercent = resolveEffectiveBackingInfillDensityPercent(
      this.requestedBackingInfillDensityPercent,
      { baseHeightMm: this.baseHeightMm, face: this.faceOrientation },
    );
    // The dedicated backing-density parameter owns this geometry setting.
    settings = mergeLuminaProcessSettings(
      settings, { sparse_infill_density: `${this.effectiveBackingInfillDensityPercent}%` }, { aliases },
    );
    if (this.effectiveBackingInfillDensityPercent < 100) {
      // A zero-layer top shell leaves the non-viewing face as exposed sparse infill even
      // when the template carries a thickness value. Keep the template thickness contract
      // and require one top skin.
      const topField = aliases["top_shell_layers"] ?? "top_shell_layers";
      const topValues = new Set<string>();
      for (const [key, value] of Object.entries(settings)) {
        const field = Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : key;
        if (field === topField && value !== null && value !== undefined) topValues.add(pyStr(value));
      }
      // Keep conflicting explicit aliases intact for SDK validation.
      if (topValues.size <= 1) {
        const topLayers = Math.max(1, pyIntNumber([...topValues][0] ?? "0"));
        settings = mergeLuminaProcessSettings(settings, { top_shell_layers: String(topLayers) }, { aliases });
      }
    }
    this.settings = settings;
    this.coverSource = options.coverSource ?? null;
    this.preserveTemplateFilamentSlots = options.preserveTemplateFilamentSlots ?? null;
    this.storagePath = options.storagePath;
    this.uuid4 = options.uuid4 ?? (() => crypto.randomUUID());
    this.customTemplate = customTemplate;
    this.resolveCustomTemplateBuildPlate();
  }

  /** Keep a native single-plate override unless the caller reselects it. */
  private resolveCustomTemplateBuildPlate(): void {
    const template = this.customTemplate;
    if (template === null || this.buildPlateId !== null) return;
    const target = this.selectMetadataTarget();
    this.templateBuildPlate = resolveTemplateBuildPlate({
      slicerId: target.slicerId,
      defaultBuildPlateUid: target.buildPlateUid,
      modelPlateValue: pyGet(template, "_lumina_template_plate_value"),
      sidecarBedValue: pyGet(template, "_lumina_template_sidecar_bed"),
      projectBedValue: pyGetItem(readProjectLayout(template, { slicerId: this.slicer }), "bed_type"),
    });
  }

  /** Add a mesh object to the scene. */
  addMesh(mesh: Trimesh | null | undefined, name: string, colorRgb: readonly number[]): void {
    if (!mesh) throw new ValueError(`[BAMBU_3MF] Cannot add mesh '${name}': mesh is None`);
    if (mesh.vertexCount === 0 || mesh.faceCount === 0) {
      throw new ValueError(
        `[BAMBU_3MF] Cannot add mesh '${name}': empty geometry (v=${mesh.vertexCount}, f=${mesh.faceCount})`,
      );
    }
    const material = mesh.metadata["bambu_material_name"];
    const color = colorRgb.slice(0, 3).map((channel) => Math.trunc(channel)) as RGB;
    this.objects.push(...expandMeshExportEntries(mesh, name, pyBool(material) ? pyStr(material) : name, color));
    this.placementCache = null;
  }

  /** Configure the project-wide palette used for exported metadata. */
  setProjectPalette(
    slotNames: readonly string[], previewColors: PreviewColors | null | undefined,
    sourceSlotIndices: SourceSlotIndices | null = null,
  ): void {
    this.projectSlotNames = slotNames.filter((name) => name);
    this.projectPreviewColors = new Map(previewColors ?? []);
    this.sourceSlotIndices = new Map(sourceSlotIndices ?? []);
    this.placementCache = null;
  }

  /** The shared export palette for meshes and project metadata, and the index of each name. */
  buildMaterialPalette(): [MaterialPalette, Map<string, number>] {
    const palette: MaterialPalette = [];
    const indices = new Map<string, number>();
    const previewColors: PreviewColors = this.projectPreviewColors ?? new Map();
    this.projectSlotNames.forEach((slotName, slotIndex) => {
      if (indices.has(slotName)) {
        if (slotName === this.externalSpoolMaterial) {
          throw new ExternalSpoolSelectionError(
            `External spool material ${pyRepr(slotName)} matches multiple exported slots.`,
          );
        }
        return;
      }
      const [color] = resolvePreviewColorForSlot(slotName, slotIndex, previewColors, {
        paletteIndexIsAuthoritative: true,
      });
      indices.set(slotName, palette.length);
      palette.push([slotName, color]);
    });
    // Without a project palette, this is the compact palette of the queued meshes.
    for (const { materialName, colorRgb } of this.objects) {
      if (indices.has(materialName)) continue;
      indices.set(materialName, palette.length);
      palette.push([materialName, colorRgb]);
    }
    return [palette, indices];
  }

  /** Select the shared Fat Cat route once for this export. */
  private selectMetadataTarget(): MetadataTarget {
    const target = this.customTemplate !== null
      ? selectUserTemplateMetadataTarget({ slicer: this.slicer, buildPlateId: this.buildPlateId })
      : selectMetadataTarget({
          slicer: this.slicer,
          printerId: this.printerId,
          nozzleSize: this.nozzleSize,
          deviceProfileId: this.deviceProfileId,
          buildPlateId: this.buildPlateId,
        });
    if (this.templateBuildPlate === null) return target;
    return { ...target, buildPlateUid: pyGetItem(this.templateBuildPlate, "build_plate_uid") };
  }

  /** Pass the selected source facts to Fat Cat's project policy. */
  private buildFatcatProjectRequest(palette: MaterialPalette, target: MetadataTarget): JsonObject {
    const sourceSlotColours = Object.fromEntries(
      palette.map(([, color], index) => [String(index), colorHex(color)]),
    );
    let slotMode = this.preserveTemplateFilamentSlots === null
      ? "auto"
      : this.preserveTemplateFilamentSlots ? "preserve" : "compact";
    // Only Prusa's aggregate catalog owns a native-capacity slot policy. Other catalogs
    // resolve every machine's profiles; an export must not depend on files belonging to
    // unrelated printers.
    if (
      target.slicerId === "PrusaSlicer" &&
      pyGet(nativeProjectSourceCatalog(target.slicerId), "filament_slot_policy") === "preserve_native_capacity"
    ) {
      slotMode = "preserve";
    }
    if (this.customTemplate !== null) {
      const profile = this.registryDeviceProfile;
      return buildTemplateProjectRequest(
        this.customTemplate,
        palette.map(([name], index) => ({
          name,
          colour: sourceSlotColours[String(index)],
          material_type: this.materialTypes.get(name) ?? null,
        })),
        {
          target,
          filamentSlotMode: slotMode,
          sourceSlotIndices: Object.fromEntries(this.sourceSlotIndices),
          processSettings: this.settings,
          sourceProfile: {
            registry: profile !== null,
            brand: profile?.brand ?? "",
            display_name: profile?.displayName ?? "",
            slicer_id: this.slicer,
          },
          overrideBuildPlate: this.buildPlateId !== null || this.templateBuildPlate !== null,
        },
      );
    }

    const request = buildBuiltinProjectSettingsRequest(
      buildLuminaProcessSettings(this.settings, {
        nozzleSize: this.nozzleSize, slicerId: this.slicer, aliases: processSettingAliases(this.slicer),
      }),
      palette.map(([name, color]) => ({
        name,
        colour: colorHex(color),
        material_type: this.materialTypes.get(name) ?? null,
        native_filament_profile_name: this.nativeFilamentProfiles.get(name) ?? null,
      })),
      { target, filamentSlotMode: slotMode, sourceSlotColours },
    );
    if (this.buildPlateId !== null) request["build_plate_uid"] = target.buildPlateUid;
    return request;
  }

  /** Export all meshes as a native 3MF project. Returns the storage path of the archive. */
  async export(): Promise<string> {
    if (this.objects.length === 0) {
      throw new ValueError("[BAMBU_3MF] Refusing to export 3MF: no mesh objects were added");
    }
    log.debug("Exporting Bambu 3MF", {
      event: "bambu_3mf_export_started", path: this.outputPath, object_count: this.objects.length,
      color_mode: this.colorMode, printer_id: this.printerId, slicer: this.slicer, nozzle_size: this.nozzleSize,
    });
    const started = performance.now();

    const [palette, materialIndices] = this.buildMaterialPalette();
    const target = this.selectMetadataTarget();
    const projectRequest = this.buildFatcatProjectRequest(palette, target);
    const baseProject = this.customTemplate === null ? null : this.getBaseConfigTemplate();

    const builder = await createDocumentBuilder();
    let storagePath: string;
    try {
      builder.setLanguage("en-US");
      const geometry = this.queueMeshes(builder, palette, materialIndices);
      const project = this.prepareExportProject(baseProject, projectRequest);
      const assemblyId = this.addGeometryLayout(builder, geometry.objectIds, project);
      const modelRequest = await this.buildExportModelRequest(target, assemblyId, geometry, palette, project);
      const resources = await this.buildResourceBytes();
      modelRequest["resource_roles"] = [...resources.keys()];
      const modelMetadata = composeModelMetadata(project.settings, modelRequest);
      const rootModel: unknown = pyGet(modelMetadata, "root_model");
      if (rootModel === null || typeof rootModel !== "object" || Array.isArray(rootModel)) {
        throw new RuntimeError("Fat Cat C++ model composer returned no root model metadata");
      }
      applyRootModelMetadata(builder, rootModel as JsonObject);
      applyMetadataComponents(builder, modelMetadata, resources);
      storagePath = await this.writeDocument(builder);
    } finally {
      builder.dispose();
    }

    log.debug("Bambu 3MF export completed", {
      event: "bambu_3mf_export_completed", path: this.outputPath, object_count: this.objects.length,
      duration_ms: pyRound(performance.now() - started, 3),
    });
    return storagePath;
  }

  /** Register one shared palette and copy the queued geometry into the writer. */
  private queueMeshes(
    builder: DocumentBuilder, palette: MaterialPalette, materialIndices: ReadonlyMap<string, number>,
  ): QueuedMeshes {
    const group = builder.addBaseMaterialGroup(palette.map(([name, color]) => ({ name, color })));
    const objectIds: number[] = [];
    const materialIndexes: number[] = [];
    const checked = new WeakSet<Trimesh>();
    for (const entry of this.objects) {
      const materialIndex = materialIndices.get(entry.materialName)!;
      const { vertices, faces } = materializeN3mfMeshViewArrays(entry.mesh, {
        partRange: entry.partRange, contactRepairRanges: entry.contactRepairRanges, checked,
      });
      objectIds.push(builder.addMeshObject(entry.objectName, vertices, faces, { pid: group, pindex: materialIndex }));
      materialIndexes.push(materialIndex);
    }
    return { objectIds, materialIndexes };
  }

  /** Compose once and apply the calculated placement to that project. */
  private prepareExportProject(baseProject: JsonObject | null, projectRequest: JsonObject): SingleExportProject {
    const composition = baseProject !== null
      ? composeProjectSettings(baseProject, projectRequest)
      : composeBuiltinProjectSettings(projectRequest);
    let finalProject = parseProjectSettings(
      composition,
      "Fat Cat C++ project composer returned no project settings JSON",
      "Fat Cat C++ project composer returned invalid project JSON",
    );

    // Layout consumes the exact project produced by the one C++ compose call. The
    // placement result is then patched through Fat Cat's existing explicit tower-field
    // API instead of composing the whole project a second time.
    let layout = readProjectLayout(finalProject, { slicerId: this.slicer });
    let coatingLayers: CoatingLayerPlan | null = null;
    if (this.coatingRegions !== null) {
      coatingLayers = alignProjectCoatingLayers(finalProject, layout, this.coatingRegions, {
        slicerId: this.slicer, nozzleMm: pyFloatValue(this.nozzleSize),
      });
      layout = readProjectLayout(finalProject, { slicerId: this.slicer });
    }
    const effectiveSettings = pyGetItem(composition, "effective_settings") as JsonObject;
    const placement = this.getWipeTowerPlacement({
      effectiveSettings, projectLayout: layout, coatingLayerHeightMm: coatingLayers?.finestLayerHeightMm ?? null,
    });
    // Patching tower fields preserves the bed and layer facts reused below.
    const towerChanges = this.enableWipeTowerAutoPlacement ? buildWipeTowerPatchSettings(placement) : {};
    if (Object.keys(towerChanges).length > 0) {
      finalProject = patchWipeTower(finalProject, towerChanges, pyGetItem(composition, "wipe_tower_dialect"));
    }
    const properties: unknown = pyGet(composition, "build_item_properties");
    if (
      properties === null || typeof properties !== "object" || Array.isArray(properties) ||
      Object.values(properties).some((value) => typeof value !== "string")
    ) {
      throw new RuntimeError("Fat Cat C++ project composer returned invalid build-item properties");
    }
    return {
      settings: finalProject,
      composition,
      layout,
      placement,
      buildTranslation: this.getBuildItemTranslation(placement, layout),
      coatingLayers,
    };
  }

  /** Create the FatCat-selected core or Production assembly. */
  private addGeometryLayout(
    builder: DocumentBuilder, objectIds: readonly number[], project: SingleExportProject,
  ): number {
    const defaults = pyGetItem(project.composition, "metadata_defaults") as JsonObject;
    const attributes = project.composition.build_item_properties;
    const transform = translation(...project.buildTranslation);
    if (pyGet(defaults, "geometry_layout") === "core") {
      const assemblyId = builder.addComponentObject(
        pathStem(this.outputPath), objectIds.map((objectId) => ({ objectId, transform: IDENTITY })),
      );
      builder.addBuildItem(assemblyId, { transform, attributes });
      return assemblyId;
    }
    for (const objectId of objectIds) {
      builder.setObjectUuid(objectId, this.uuid4());
      builder.setComponentUuid(objectId, this.uuid4());
      builder.setComponentTransform(objectId, IDENTITY);
    }
    builder.enableProduction(transform);
    builder.setProductionMergeObjects(true);
    builder.setProductionBuildUuid(this.uuid4());
    builder.setProductionAssemblyUuid(this.uuid4());
    objectIds.forEach((objectId, index) => {
      builder.addBuildItem(objectId, { uuid: index === 0 ? this.uuid4() : "", attributes });
    });
    const { assemblyId, externalObjectIds } = builder.planProductionLayout();
    if (
      externalObjectIds.length !== objectIds.length ||
      externalObjectIds.some((objectId, index) => objectId !== objectIds[index])
    ) {
      throw new RuntimeError("Fat Cat writer layout plan does not match queued object IDs");
    }
    return assemblyId;
  }

  /** Describe queued geometry and the product-owned component inputs. */
  private async buildExportModelRequest(
    target: MetadataTarget, assemblyId: number, geometry: QueuedMeshes,
    palette: MaterialPalette, project: SingleExportProject,
  ): Promise<JsonObject> {
    const defaults = project.composition.metadata_defaults;
    const request = buildModelMetadataRequest({
      target,
      assemblyId,
      objectIds: geometry.objectIds,
      entries: this.objects,
      materialIndexByObject: geometry.materialIndexes,
      outputPath: this.outputPath,
      bedType: pyStr(pyGetItem(defaults, "plate_value")),
    });
    request["active_material_count"] = palette.length;
    if (this.externalSpoolMaterial !== null) {
      request["plate"]["filament_maps"] = externalSpoolFilamentMap(
        this.externalSpoolMaterial,
        palette.map(([name]) => name),
        {
          slicerId: target.slicerId, machineUid: target.machineUid, sourceSlotIndices: this.sourceSlotIndices,
        },
      );
    }
    request["identify_id"] = pyGetItem(defaults, "identify_id");
    const seedPrefix = pyGet(defaults, "slice_uuid_seed_prefix") as string | null;
    if (seedPrefix) {
      const seed = [
        seedPrefix, this.printerId, this.nozzleSize, ...this.objects.map((entry) => entry.objectName),
      ].join(":");
      request["slice_uuid"] = await uuid5Hex(NAMESPACE_URL, seed);
    }
    request["component_inputs"] = this.buildComponentInputs(project, palette);
    return request;
  }

  /** Provide placement, plate bounds and source-local layer ranges. */
  private buildComponentInputs(project: SingleExportProject, palette: MaterialPalette): JsonObject {
    const { layout, coatingLayers } = project;
    const defaults = project.composition.metadata_defaults;
    const inputs: JsonObject = {
      wipe_tower_placement: buildWipeTowerPlacementMetadataPayload(project.placement, {
        enabled: this.enableWipeTowerAutoPlacement,
        outputPath: this.outputPath,
        printerId: this.printerId,
        slicer: this.slicer,
      }),
    };
    if (pyBool(pyGetItem(defaults, "plate_summary"))) {
      inputs["plate_summary"] = this.buildPlateSummaryInput(
        palette, project.buildTranslation, pyGetItem(defaults, "sidecar_bed_value"),
      );
    }
    const coatingRanges = coatingLayers?.ranges ?? [];
    if (
      coatingRanges.length > 0 ||
      (!this.enableRelief &&
        (this.enableBaseLayerHeightModifier || this.effectiveBackingInfillDensityPercent < 100))
    ) {
      const ranges = buildLayerConfigRangesData({
        baseHeightMm: this.baseHeightMm,
        colorHeightMm: this.colorHeightMm,
        nozzleMm: pyFloatValue(this.nozzleSize),
        face: this.faceOrientation,
        fineLayerHeightMm: toNumber(pyGetItem(layout, "layer_height")),
        initialLayerHeightMm: optionalNumber(pyGetItem(layout, "initial_layer_height")),
        minLayerHeightMm: optionalNumber(pyGetItem(layout, "min_layer_height")),
        maxLayerHeightMm: optionalNumber(pyGetItem(layout, "max_layer_height")),
        objectId: 1,
        enableBaseLayerHeightModifier: this.enableBaseLayerHeightModifier,
        backingInfillDensityPercent: this.enableRelief ? 100 : this.effectiveBackingInfillDensityPercent,
        coatingLayerRanges: coatingRanges,
      });
      if (ranges !== null) inputs["layer_config_ranges"] = ranges;
    }
    return inputs;
  }

  /** Build this scene's cover and preview resources. */
  private async buildResourceBytes(): Promise<Map<string, Uint8Array>> {
    const cover = await this.ensureCoverBundle();
    const placeholder = buildPreviewPlaceholderPngBytes();
    const resources = new Map<string, Uint8Array>([
      ["plate_main", cover.plateMain],
      ["plate_no_light", cover.plateNoLight],
      ["top_preview", placeholder],
      ["pick_preview", placeholder],
      ["thumbnail_package", cover.thumbnail3mf],
      ["thumbnail_middle", cover.thumbnailMiddle],
      ["thumbnail_small", cover.thumbnailSmall],
    ]);
    if ("plate_small" in metadataResourceSpecs(this.slicer)) {
      resources.set("plate_small", buildPlateSmallPreview(cover.plateMain));
    }
    return resources;
  }

  /** Write once while preserving geometry precision and topology. */
  private writeDocument(builder: DocumentBuilder): Promise<string> {
    return write3mfDocument(builder, {
      // Nine significant digits are needed to round-trip every float32 value.
      vertexPrecision: 9,
      compactXml: true,
      // Removing a face from a closed indexed shell would create an open mesh.
      filterDegenerate: false,
      watermark: this.watermark ? new TextEncoder().encode(this.watermark) : undefined,
    }, this.storagePath ?? newTempPath(".3mf"));
  }

  /** Resolve and cache the joint model/tower placement. */
  getWipeTowerPlacement(options: {
    effectiveSettings?: JsonObject | null;
    projectLayout?: ProjectLayout | null;
    coatingLayerHeightMm?: number | null;
  } = {}): WipeTowerPlacementResult | null {
    if (!this.enableWipeTowerAutoPlacement) return null;
    if (this.placementCache !== null) return this.placementCache;
    if (this.objects.length === 0) return null;

    const template = options.effectiveSettings ?? this.getBaseConfigTemplate();
    const layout = options.projectLayout ?? readProjectLayout(template, { slicerId: this.slicer });
    const processLayout = options.effectiveSettings
      ? layout
      : readProjectLayout({ ...template, ...this.settings }, { slicerId: this.slicer });
    const bounds = this.getMeshBounds();
    const request = buildWipeTowerPlacementRequest(layout, {
      modelBounds: new Rect(bounds[0], bounds[1], bounds[3], bounds[4]),
      modelHeight: bounds[5] - bounds[2],
      materialCount: this.buildMaterialPalette()[0].length,
      printerId: this.printerId,
      slicer: this.slicer,
      nozzleSize: this.nozzleSize,
      processLayout,
      coatingLayerHeightMm: options.coatingLayerHeightMm ?? null,
    });
    if (request === null) return null;

    const placement = solveWipeTowerPlacement(request);
    this.placementCache = placement;
    if (placement.requiresManualAdjustment) {
      log.warning("Automatic layout could not verify a safe model and wipe-tower placement", {
        event: "wipe_tower_manual_adjustment_required",
        error_type: "WipeTowerPlacementUnavailable",
        error_message: "Generated without scaling the model or disabling the wipe tower; " +
          "manual slicer adjustment is required.",
        path: this.outputPath,
        printer_id: this.printerId,
        slicer: this.slicer,
        model_width_mm: pyRound(request.modelBounds.width, 3),
        model_depth_mm: pyRound(request.modelBounds.height, 3),
        layout_reason: placement.reason,
        placement_available: placement.placementAvailable,
      });
    } else {
      log.debug("Resolved model and wipe-tower placement", {
        event: "wipe_tower_placement_resolved",
        path: this.outputPath,
        printer_id: this.printerId,
        slicer: this.slicer,
        adapted: placement.adapted,
        tower_width_mm: pyRound(placement.towerWidth, 3),
        tower_rotation_deg: pyRound(placement.towerRotation, 3),
      });
    }
    return placement;
  }

  private getMeshBounds(): Bounds {
    const result: [number, number, number, number, number, number] =
      [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    let found = false;
    for (const { mesh } of this.objects) {
      const bounds = mesh.bounds;
      if (bounds === null) continue;
      found = true;
      for (let axis = 0; axis < 3; axis += 1) {
        result[axis] = Math.min(result[axis]!, bounds[axis]!);
        result[axis + 3] = Math.max(result[axis + 3]!, bounds[axis + 3]!);
      }
    }
    return found ? result : [0, 0, 0, 0, 0, 0];
  }

  private getBuildItemTranslation(
    placement: WipeTowerPlacementResult | null, layout: ProjectLayout,
  ): readonly [number, number, number] {
    const bounds = this.getMeshBounds();
    const translateZ = -bounds[2];
    if (placement !== null && placement.placementAvailable) {
      return [placement.modelTranslation[0], placement.modelTranslation[1], translateZ];
    }
    const points = (pyGetItem(layout, "printable_area") as JsonValue[][])
      .map((point) => [toNumber(point[0]), toNumber(point[1])] as const);
    if (points.length < 2) return [0.0, 0.0, translateZ];
    const center = (axis: 0 | 1): number => {
      const values = points.map((point) => point[axis]);
      return (pyMin(values[0]!, ...values.slice(1)) + pyMax(values[0]!, ...values.slice(1))) / 2.0 -
        (bounds[axis] + bounds[axis + 3]!) / 2.0;
    };
    return [center(0), center(1), translateZ];
  }

  /** Build the cover once and log at most one warning. */
  private async ensureCoverBundle(): Promise<CoverPngBundle> {
    if (this.coverBundle !== null) return this.coverBundle;
    const source = this.coverSource;
    const path = this.outputPath.slice(0, 1024);
    const file = typeof source === "string" ? await readFile(source).catch(() => null) : null;
    log.debug("Bambu 3MF cover source received", {
      event: "bambu_3mf_cover_source_received",
      path,
      cover_source_kind: source === null ? "none"
        : typeof source === "string" ? "path" : source instanceof Uint8Array ? "bytes" : "Image",
      cover_source_path: typeof source === "string" ? source.slice(0, 1024) : "",
      cover_source_exists: typeof source === "string" ? file !== null : source !== null,
      cover_source_size_bytes: source === null ? 0
        : typeof source === "string" ? file?.size ?? 0 : source instanceof Uint8Array ? source.length : -1,
    });

    const bundle = await new CoverThumbnailBuilder().build(source);
    this.coverBundle = bundle;
    log.debug("Bambu 3MF cover bundle built", {
      event: "bambu_3mf_cover_bundle_built",
      path,
      is_placeholder: bundle.isPlaceholder,
      thumbnail_3mf_bytes: bundle.thumbnail3mf.length,
      thumbnail_middle_bytes: bundle.thumbnailMiddle.length,
      thumbnail_small_bytes: bundle.thumbnailSmall.length,
      plate_main_bytes: bundle.plateMain.length,
      plate_no_light_bytes: bundle.plateNoLight.length,
      warning_error_type: bundle.warning?.error_type ?? "",
    });
    if (bundle.warning !== null) {
      log.warning("Bambu 3MF cover thumbnail generation failed; wrote placeholder", {
        event: "bambu_3mf_cover_thumbnail_failed",
        path,
        error_type: bundle.warning.error_type,
        error_message: bundle.warning.error_message,
        fallback_action: bundle.warning.fallback_action,
      });
    }
    return bundle;
  }

  /** Provide final geometry and palette values for the native plate part. */
  private buildPlateSummaryInput(
    palette: MaterialPalette, buildTranslation: readonly [number, number, number], sidecarBedType: unknown,
  ): JsonObject {
    const [translateX, translateY] = buildTranslation;
    const bounds = this.objects.map((entry) => entry.mesh.bounds!);
    const values = (index: 0 | 1 | 3 | 4, offset: number): number[] => bounds.map((box) => box[index] + offset);
    const minimum = ([first, ...rest]: number[]): number => pyMin(first!, ...rest);
    const maximum = ([first, ...rest]: number[]): number => pyMax(first!, ...rest);
    return {
      bbox_all: [
        pyFloat(minimum(values(0, translateX))),
        pyFloat(minimum(values(1, translateY))),
        pyFloat(maximum(values(3, translateX))),
        pyFloat(maximum(values(4, translateY))),
      ],
      filament_colors: palette.map(([, color]) => colorHex(color)),
      layer_height: pyFloat(pyFloatValue(
        "layer_height" in this.settings ? this.settings["layer_height"] : "0.08",
      )),
      name: basenameWithoutExtension(this.outputPath),
      nozzle_diameter: pyFloat(pyFloatValue(this.nozzleSize)),
      bed_type: sidecarBedType,
    };
  }

  /** The current user project, or a Fat Cat composed native project. */
  private getBaseConfigTemplate(): JsonObject {
    if (this.customTemplate !== null) return deepcopyJson(withoutTemplateMetadata(this.customTemplate));
    if (this.objects.length === 0) {
      throw new ValueError("A built-in project needs at least one selected material");
    }
    const target = this.selectMetadataTarget();
    return parseBuiltinSettings(composeBuiltinProjectSettings(
      this.buildFatcatProjectRequest(this.buildMaterialPalette()[0], target),
    ));
  }
}

// ======================================================================
// Scene export entry and generated placement warnings.
// ======================================================================

export const BambuStudio3MFWriter = Slicer3MFWriter;

async function packageWarnings(source: ZipFile): Promise<string[]> {
  const common = templateImportParts("BambuStudio");
  const identity = detectTemplateSource(
    await readOptionalText(source, pyGetItem(common, "source_model")),
    await readOptionalText(source, pyGetItem(common, "slice_info")),
  );
  const slicer = (pyGetItem(identity, "source_slicer") as string | null) || "BambuStudio";
  const text = await readOptionalText(
    source, pyGetItem(templateImportParts(slicer), "wipe_tower_placement"),
  );
  return text === null ? [] : readPlacementWarnings(text);
}

/**
 * Read stable wipe-tower warning codes embedded in a generated 3MF, or in a ZIP of 3MFs.
 * Old files and files without warnings return an empty list.
 */
export async function readWipeTowerPlacementWarnings(threemf: string | Blob): Promise<string[]> {
  await loadFatcat();
  try {
    const blob = typeof threemf === "string" ? await readFile(threemf) : threemf;
    if (blob === null) return [];
    const source = await openZipFile(blob);
    const warnings = await packageWarnings(source);
    // Independent plate downloads carry complete native 3MF projects. Surface warnings
    // from each project through the same API contract.
    for (const name of source.names) {
      if (!name.toLowerCase().endsWith(".3mf")) continue;
      warnings.push(...await packageWarnings(await openZipFile(new Blob([await source.read(name)]))));
    }
    return [...new Set(warnings)];
  } catch (error) {
    if (
      error instanceof OSError || error instanceof BadZipFile || error instanceof KeyError ||
      error instanceof UnicodeDecodeError || error instanceof ValueError
    ) {
      return [];
    }
    throw error;
  }
}

export interface ExportSceneOptions extends Omit<
  Slicer3MFWriterOptions, "outputPath" | "colorMode" | "coatingRegions"
> {
  scene: Scene;
  outputPath: string;
  /** Actually used material names. */
  slotNames: readonly string[];
  previewColors: PreviewColors;
  colorMode?: string;
  /** Full selected source palette to preserve in the project metadata. */
  projectSlotNames?: readonly string[] | null;
  backingOutput?: string;
  sourceSlotIndices?: SourceSlotIndices | null;
  coatingHeightMm?: number;
}

/**
 * Export a scene as the selected slicer's native 3MF project (or a ZIP of two projects for
 * `backingOutput: "separate_project"`). Returns the storage path of the finished file.
 */
export async function exportSceneWithSlicerMetadata(options: ExportSceneOptions): Promise<string> {
  const {
    scene, outputPath, slotNames, previewColors, colorMode = "4-Color", projectSlotNames = null,
    backingOutput = "same_project", sourceSlotIndices = null, coatingHeightMm = 0.0, ...writerOptions
  } = options;
  if (!scene) throw new ValueError("[BAMBU_3MF] Scene is None");
  if (!slotNames || slotNames.length === 0) {
    throw new ValueError("[BAMBU_3MF] slot_names is empty - no exportable objects");
  }
  const materialNameOf = (mesh: Trimesh | undefined, name: string): string => {
    const value = mesh?.metadata["bambu_material_name"];
    return pyBool(value) ? pyStr(value) : name;
  };
  if (backingOutput === "separate_project") {
    const sourcePalette = [...new Set([
      ...(projectSlotNames ?? []),
      ...[...scene.geometry].map(([name, mesh]) => materialNameOf(mesh, name)),
    ])];
    const sourceIndices = new Map(sourcePalette.map((name, index) => [name, index]));
    for (const [name, index] of sourceSlotIndices ?? []) sourceIndices.set(name, index);
    const namedColors = new Map(previewColors);
    sourcePalette.forEach((name, index) => {
      namedColors.set(name, resolvePreviewColorForSlot(name, index, previewColors, {
        paletteIndexIsAuthoritative: Boolean(projectSlotNames?.length),
      })[0]);
    });
    const { storagePath = newTempPath(".zip"), ...shared } = writerOptions;
    const projects: string[] = [];
    try {
      await exportSeparateBackingProjects<string>(scene, outputPath, {
        projectSlotNames: sourcePalette,
        baseHeightMm: options.baseHeightMm ?? 0.0,
        colorHeightMm: options.colorHeightMm ?? 0.0,
        exporter: async (plate) => {
          const path = await exportSceneWithSlicerMetadata({
            ...shared, ...plate, colorMode, coatingHeightMm, previewColors: namedColors,
            sourceSlotIndices: sourceIndices,
          });
          projects.push(path);
          return path;
        },
        writeOuterZip: async (_target, entries, compression) => {
          await publishFile(storagePath, async (file) => {
            const zip = new ZipFileWriter((chunk) => file.write(chunk));
            for (const { name, data } of entries) {
              const project = await readFile(data);
              if (project === null) throw new OSError(`Could not read ${name}`);
              await zip.add(name, project, compression);
            }
            zip.finish();
          });
        },
      });
    } finally {
      for (const path of projects) await removeFile(path);
    }
    return storagePath;
  }
  if (backingOutput !== "same_project") throw new ValueError("Unknown backing output mode");

  const resolvedProjectSlotNames = (projectSlotNames ?? []).filter((name) => name);
  const paletteColorCount = resolvedProjectSlotNames.length || slotNames.length;
  const actualColorMode = paletteColorCount <= 2 ? "BW"
    : paletteColorCount <= 4 ? "4-Color"
    : paletteColorCount <= 6 ? "6-Color" : "8-Color";
  log.debug("Resolved Bambu 3MF color mode", {
    event: "bambu_3mf_color_mode_resolved", path: outputPath, input_color_mode: colorMode,
    palette_color_count: paletteColorCount, actual_color_mode: actualColorMode,
  });

  await loadFatcat();
  const writer = await Slicer3MFWriter.create({
    ...writerOptions,
    outputPath,
    colorMode: actualColorMode,
    coatingRegions: describeCoatingRegions(scene, coatingHeightMm, options.faceOrientation ?? "down"),
  });
  if (resolvedProjectSlotNames.length > 0) {
    writer.setProjectPalette(resolvedProjectSlotNames, previewColors, sourceSlotIndices);
  }

  const projectSlotIndices = new Map(resolvedProjectSlotNames.map((name, index) => [name, index]));
  const nameToColor = new Map<string, RGB>();
  const colorSources: Record<string, number> = {};
  slotNames.forEach((slotName, index) => {
    const materialName = materialNameOf(scene.geometry.get(slotName), slotName);
    const [color, source] = resolvePreviewColorForSlot(
      materialName, projectSlotIndices.get(materialName) ?? index, previewColors,
      { paletteIndexIsAuthoritative: projectSlotIndices.has(materialName) },
    );
    nameToColor.set(slotName, color);
    colorSources[source] = (colorSources[source] ?? 0) + 1;
    log.debug("Resolved Bambu 3MF slot color", {
      event: "bambu_3mf_slot_color_resolved", path: outputPath, slot_index: index, slot_name: slotName,
      color_rgb: color, source,
    });
  });

  const unmatched: string[] = [];
  let addedCount = 0;
  slotNames.forEach((slotName, index) => {
    const mesh = scene.geometry.get(slotName);
    if (mesh === undefined) {
      unmatched.push(slotName);
      log.debug("Slot mesh not found in scene", {
        event: "bambu_3mf_slot_mesh_missing", path: outputPath, slot_index: index, slot_name: slotName,
      });
      return;
    }
    const color = nameToColor.get(slotName) ?? [200, 200, 200];
    writer.addMesh(mesh, slotName, color);
    addedCount += 1;
    log.debug("Added slot mesh to Bambu 3MF", {
      event: "bambu_3mf_slot_mesh_added", path: outputPath, slot_index: index, slot_name: slotName,
      color_rgb: color,
    });
  });
  if (unmatched.length > 0) {
    throw new ValueError(`[BAMBU_3MF] Missing geometries for slot names: ${unmatched.join(", ")}`);
  }
  log.debug("Prepared Bambu 3MF scene", {
    event: "bambu_3mf_scene_prepared", path: outputPath, slot_count: slotNames.length,
    added_count: addedCount, color_source_counts: colorSources,
  });
  return writer.export();
}

export const exportSceneWithBambuMetadata = exportSceneWithSlicerMetadata;
