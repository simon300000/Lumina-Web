// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/merged_bambu_3mf_writer.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Merge source geometry with Fat Cat metadata and one neroued package write.
 *
 * Output paths are only names here. The merged archive is written to a new storage file and
 * its path is returned. Model XML is parsed while it is decompressed: one mesh at a time is
 * kept in typed arrays until it has been copied into the writer.
 */
import {
  formatNativeNozzleSize, getPrinterProfile, listPrinterProfiles, normalizeSlicerSoftwareId,
} from "../config/printers.ts";
import { disableBambuMixedColorSublayer } from "../core/machine_process_overlay.ts";
import { loadMachineRegistry, registryPrinterSlug } from "../core/machine_registry.ts";
import { checkTaskCancelled } from "../core/task_cancellation";
import {
  Rect, type WipeTowerPlacementResult, placeModelAroundFixedTower, solveWipeTowerPlacement,
} from "../core/wipe_tower_placement.ts";
import {
  BadZipFile, FileNotFoundError, IndexError, KeyError, OSError, ParseError, PyTypeError, ValueError, registerError,
} from "../engine/errors.ts";
import { newTempPath, readFile } from "../engine/storage";
import {
  formatGeneral, isPySpace, pyBool, pyCasefold, pyFloatFromString, pyFloatValue, pyGet, pyGetItem, pyInt, pyRepr,
  pyRound, pyStr, pyStrip, pyTypeName,
} from "../lib/py_builtins.ts";
import { compareCodePoints, pyFloat, pyJsonLoads, toNumber } from "../lib/python_json.ts";
import { bytesFromHex } from "../lib/pillow_exif.ts";
import { pathName } from "../lib/python_path.ts";
import {
  type XmlAttributes, type XmlElement, type XmlHandler, XmlStreamParser, XmlTreeBuilder, parseXml, xmlToString,
} from "../lib/xml_stream.ts";
import { type ZipFile, openZipFile } from "../lib/zip_file.ts";
import { decodeUtf8 } from "../wasm/call.ts";
import { loadFatcat } from "../wasm/fatcat.ts";
import { applyMetadataComponents, applyRootModelMetadata } from "../wasm/fatcat_neroued.ts";
import { type DocumentBuilder, createDocumentBuilder } from "../wasm/n3mf.ts";
import {
  CoverThumbnailBuilder, PlatePreviewRenderer, buildEmptyPlatePreview, buildPlateSmallPreview,
} from "./bambu_3mf_cover.ts";
import {
  COATING_ALIGNMENT_METADATA_PATH, attachCoatingAlignmentMetadataPart, mergeCoatingAlignmentMetadataPayloads,
} from "./bambu_3mf_writer.ts";
import {
  type JsonObject, type MergeSourceSlot, type MetadataTarget, type ModelComposition, type ProjectComposition,
  type ProjectLayout, applyP3cHotendMapping, buildMergedModelMetadataRequest, buildMergedProjectSettingsRequest,
  composeModelMetadata, composeProjectSettings, externalSpoolFilamentMap, hasMachineLayerMinimum,
  metadataResourceSpecs, patchWipeTower, readModelObjectMetadata, readProjectLayout, readSourceMetadataParts,
  registerMachineLayerMinimum, sameJson, selectMetadataTarget,
} from "./fatcat_metadata.ts";
import { PUZZLE_CLEARANCE_MM, checkedPuzzleLayout, separatePlateMetadata, xmlDocument } from "./puzzle_plates.ts";
import { completeNativeMetadata } from "./slicer_3mf_metadata.ts";
import {
  DEFAULT_EXPORT_SETTINGS, buildWipeTowerPatchSettings, buildWipeTowerPlacementMetadataPayload,
  buildWipeTowerPlacementRequest, completeAnycubicPurgeVolumes, resolveExportDevice,
} from "./slicer_3mf_support.ts";
import { write3mfDocument } from "./threemf_io.ts";

/** An object cannot be composed, an archive cannot be packed, or storage fails. */
export class MergedWriteError extends Error {}
registerError("MergedWriteError", MergedWriteError);

/** Material slot identity inside {@link MergedItem}. */
export interface MaterialSlot extends MergeSourceSlot {
  /** 0-based slot index in the slicer, unique within one item. */
  slotId: number;
  slotName: string;
  /** For example `#101010`. */
  previewColor: string;
  /** Material archive identity, used to detect conflicting assignments to one slot. */
  materialId: string;
  /** Index in the source project's filament arrays, if it differs from the position in `slots`. */
  sourceSlotIndex?: number | null;
}

/** One object input. Its exported 3MF is the only source of geometry and materials. */
export interface MergedItem {
  /** Original upload name, used as the object name. */
  sourceFilename: string;
  /** Storage path or contents of the exported 3MF. */
  source3mfPath: string | Blob;
  slots: readonly MaterialSlot[];
  /** Where the minimum corner of the object's XY bounds goes, in mm. */
  txMm: number;
  tyMm: number;
}

type Vector = readonly number[];

// ---------------------------------------------------------------------------
// Reading source 3MFs
// ---------------------------------------------------------------------------

const LAYER_RANGES_PATH = "Metadata/layer_config_ranges.xml";

const NS_CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const NS_PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";
const core = (tag: string): string => `{${NS_CORE}}${tag}`;
const prod = (attribute: string): string => `{${NS_PROD}}${attribute}`;

const OBJECT = core("object");
const MESH = core("mesh");
const VERTICES = core("vertices");
const VERTEX = core("vertex");
const TRIANGLES = core("triangles");
const TRIANGLE = core("triangle");

interface SourceMesh {
  /** `<object id>` of the source, or 0 if it is not a number. */
  originalId: number | bigint;
  objectId: string;
  metadata: readonly JsonObject[];
}

interface SourceAssembly {
  /** In the order of the source components. */
  meshes: SourceMesh[];
  sourceMeshPath: string;
  sourceAssemblyId: number | bigint;
  sourceAssemblyUuid: string;
  sourceBuildItemUuid: string;
  /** Bounds of all meshes with their component transforms, in mm. */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  componentTransforms: string[];
  componentUuids: string[];
  baseMaterialGroups: XmlElement[];
  metadataParts: Map<string, Uint8Array>;
  projectSettings: JsonObject;
  rootMetadata: JsonObject;
  sourceMetadata: JsonObject;
  sourceBuildTransform: number[];
  sourceModelIndex: number;
}

/** Python `min(values)` or `max(values)`: the first value wins unless another one is better. */
function pyMin(values: readonly number[]): number {
  return values.reduce((best, value) => (value < best ? value : best));
}

function pyMax(values: readonly number[]): number {
  return values.reduce((best, value) => (value > best ? value : best));
}

const element = (values: Vector, index: number): number => {
  if (index >= values.length) throw new IndexError("list index out of range");
  return values[index]!;
};

function toPyInt(value: string): number | bigint {
  const result = pyInt(value);
  return Number.isSafeInteger(Number(result)) ? Number(result) : result;
}

/** Parse a row-vector affine matrix. A missing or blank transform means identity. */
function parseTransformMatrix(transform: string): number[] {
  if (!pyStrip(transform)) return [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  const parts = splitSpaces(transform);
  if (parts.length !== 12) throw new MergedWriteError("Source component transform must contain 12 numbers");
  let values: number[];
  try {
    values = parts.map(pyFloatFromString);
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new MergedWriteError("Source component transform contains a non-numeric value", { cause: error });
  }
  if (!values.every(Number.isFinite)) {
    throw new MergedWriteError("Source component transform must contain finite values");
  }
  return values;
}

/** `text.split()`. */
function splitSpaces(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  for (const char of text) {
    if (!isPySpace(char)) part += char;
    else if (part) {
      parts.push(part);
      part = "";
    }
  }
  if (part) parts.push(part);
  return parts;
}

function isMaterialSlot(value: unknown): value is MaterialSlot {
  return typeof value === "object" && value !== null && "slotId" in value;
}

/** Require slots with unique IDs. */
function validateSlots(slots: readonly MaterialSlot[]): void {
  if (slots.length < 1) throw new MergedWriteError("MergedItem.slots must contain at least one slot");
  const seen = new Set<number>();
  for (const slot of slots) {
    if (!isMaterialSlot(slot)) {
      throw new MergedWriteError(`MergedItem.slots entries must be MaterialSlot; got ${pyTypeName(slot)}`);
    }
    if (seen.has(slot.slotId)) {
      throw new MergedWriteError(`duplicate MaterialSlot.slot_id=${slot.slotId} within a single MergedItem`);
    }
    seen.add(slot.slotId);
  }
}

// `zipfile` checks the CRC together with the last of the 16 KiB blocks read by `iterparse`.
const READ_BLOCK = 16 * 1024;

/** Parse a package member while it is decompressed. */
async function parseMember(source: ZipFile, path: string, handler: XmlHandler): Promise<void> {
  const size = source.entries.findLast((entry) => entry.name === path)?.size ?? 0;
  let available = size === 0 ? 0 : Math.floor((size - 1) / READ_BLOCK) * READ_BLOCK;
  const lastBlock: Uint8Array[] = [];
  const parser = new XmlStreamParser(handler);
  for await (const chunk of source.stream(path)) {
    checkTaskCancelled();
    const count = Math.min(available, chunk.length);
    available -= count;
    if (count > 0) parser.feed(chunk.subarray(0, count));
    if (count < chunk.length) lastBlock.push(chunk.slice(count));
  }
  for (const chunk of lastBlock) parser.feed(chunk);
  parser.close();
}

const SPLITTER = 2 ** 27 + 1;
const fmaBits = new DataView(new ArrayBuffer(8));

/** `a * b + c` with one rounding. */
function fusedMultiplyAdd(a: number, b: number, c: number): number {
  const product = a * b;
  const aBig = a * SPLITTER;
  const aHigh = aBig - (aBig - a);
  const aLow = a - aHigh;
  const bBig = b * SPLITTER;
  const bHigh = bBig - (bBig - b);
  const bLow = b - bHigh;
  const productError = ((aHigh * bHigh - product) + aHigh * bLow + aLow * bHigh) + aLow * bLow;
  if (!Number.isFinite(productError) || !Number.isFinite(product + c)) return product + c;
  // Boldo and Melquiond, "Emulation of a FMA and correctly rounded sums" (2008).
  const low = c + productError;
  const lowPart = low - c;
  const lowError = (c - (low - lowPart)) + (productError - lowPart);
  const high = product + low;
  const highPart = high - product;
  const highError = (product - (high - highPart)) + (low - highPart);
  let sum = lowError + highError;
  const sumPart = sum - lowError;
  const sumError = (lowError - (sum - sumPart)) + (highError - sumPart);
  if (sumError !== 0) {
    // Round to odd.
    fmaBits.setFloat64(0, sum);
    const bits = fmaBits.getBigInt64(0);
    if ((bits & 1n) === 0n) {
      fmaBits.setBigInt64(0, bits + (sumError > 0 === sum > 0 ? 1n : -1n));
      sum = fmaBits.getFloat64(0);
    }
  }
  return high + sum;
}

/**
 * One axis of `points @ matrix[:9].reshape((3, 3)) + matrix[9:]`. NumPy uses Apple's BLAS, which
 * adds the products in this order with fused multiply-add.
 */
function transformAxis(x: number, y: number, z: number, matrix: Vector, axis: number): number {
  const [a, b, c] = [matrix[axis]!, matrix[axis + 3]!, matrix[axis + 6]!];
  return fusedMultiplyAdd(z, c, fusedMultiplyAdd(y, b, x * a)) + matrix[axis + 9]!;
}

const isUnscaled = (matrix: Vector): boolean =>
  matrix.slice(0, 9).every((value, index) => value === (index % 4 === 0 ? 1 : 0));

const VERTEX_BLOCK = 4096;

/** Keeps a model's structure without vertices and triangles, and measures transformed vertices. */
class ModelStructureReader implements XmlHandler {
  readonly bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  private readonly tree = new XmlTreeBuilder();
  private readonly coordinates = new Float64Array(VERTEX_BLOCK * 3);
  private count = 0;
  private matrices: readonly Vector[] = [];
  private depth = 0;
  /** Depth of the vertex or triangle that is being left out, or -1. */
  private skipping = -1;
  private failure: unknown = null;

  constructor(private readonly transforms: ReadonlyMap<string, readonly Vector[]>) {}

  start(tag: string, attributes: XmlAttributes): void {
    const isVertex = tag === VERTEX;
    if (tag === OBJECT) this.matrices = this.transforms.get(attributes.get("id") ?? "") ?? [];
    else if (isVertex && this.matrices.length > 0) this.addVertex(attributes);
    if (this.skipping < 0) {
      if (isVertex || tag === TRIANGLE) {
        this.tree.skip();
        this.skipping = this.depth;
      } else this.tree.start(tag, attributes);
    }
    this.depth += 1;
  }

  end(tag: string): void {
    this.depth -= 1;
    const isVertex = tag === VERTEX;
    if (isVertex || tag === TRIANGLE) {
      if (isVertex) {
        // Python converts the numbers when the element ends.
        if (this.failure !== null) throw this.failure;
        if (this.count === VERTEX_BLOCK) this.flush();
      }
      if (this.depth === 0) throw new IndexError("list index out of range");
    } else if (tag === OBJECT) {
      this.flush();
      this.matrices = [];
    }
    if (this.skipping < 0) this.tree.end();
    else if (this.skipping === this.depth) this.skipping = -1;
  }

  text(data: string): void {
    this.tree.text(data);
  }

  close(): XmlElement {
    return this.tree.close();
  }

  private addVertex(attributes: XmlAttributes): void {
    const x = attributes.indexOf("x");
    const y = attributes.indexOf("y");
    if (x < 0 || y < 0 || this.failure !== null) return;
    const z = attributes.indexOf("z");
    const offset = this.count * 3;
    try {
      this.coordinates[offset] = attributes.float(x);
      this.coordinates[offset + 1] = attributes.float(y);
      this.coordinates[offset + 2] = z < 0 ? 0 : attributes.float(z);
      this.count += 1;
    } catch (error) {
      this.failure = error;
    }
  }

  private flush(): void {
    if (this.count === 0) return;
    const points = this.coordinates.subarray(0, this.count * 3);
    if (!points.every(Number.isFinite)) {
      throw new MergedWriteError("Source model has non-finite vertex coordinates");
    }
    for (const matrix of this.matrices) {
      const unscaled = isUnscaled(matrix);
      for (let axis = 0; axis < 3; axis += 1) {
        let lower = Infinity;
        let upper = -Infinity;
        const offset = matrix[axis + 9]!;
        for (let index = 0; index < points.length; index += 3) {
          const value = unscaled
            ? points[index + axis]! + offset
            : transformAxis(points[index]!, points[index + 1]!, points[index + 2]!, matrix, axis);
          lower = Math.min(lower, value);
          upper = Math.max(upper, value);
        }
        this.bounds[axis] = pyMin([this.bounds[axis]!, lower]);
        this.bounds[axis + 3] = pyMax([this.bounds[axis + 3]!, upper]);
      }
    }
    this.count = 0;
  }
}

async function readModelStructure(
  source: ZipFile, path: string, transforms: ReadonlyMap<string, readonly Vector[]> = new Map(),
): Promise<[root: XmlElement, bounds: number[]]> {
  const reader = new ModelStructureReader(transforms);
  await parseMember(source, path, reader);
  return [reader.close(), reader.bounds];
}

async function openSource(source: string | Blob): Promise<ZipFile> {
  const blob = typeof source === "string" ? await readFile(source) : source;
  if (blob === null) throw new FileNotFoundError(2, "No such file or directory", source as string);
  return openZipFile(blob);
}

/** Read bounds and metadata without keeping mesh rows. Component order, transforms and UUIDs are kept. */
async function parseSourceAssembly(
  index: number, item: MergedItem, metadataTarget: MetadataTarget | null,
): Promise<SourceAssembly> {
  const label = `MergedItem[${index}]`;
  const path = item.source3mfPath;
  if (typeof path === "string" && await readFile(path) === null) {
    throw new MergedWriteError(`${label}.source_3mf_path does not exist: ${path}`);
  }
  try {
    return await readSourceAssembly(label, await openSource(path), metadataTarget);
  } catch (error) {
    if (error instanceof MergedWriteError) throw error;
    const problem = error instanceof BadZipFile ? "could not be opened as zip"
      : error instanceof ParseError ? "has invalid XML"
      : error instanceof ValueError ? "has invalid geometry" : null;
    if (problem === null) throw error;
    throw new MergedWriteError(
      `${label}.source_3mf_path ${problem}: ${(error as Error).message}`, { cause: error },
    );
  }
}

async function readSourceAssembly(
  label: string, source: ZipFile, metadataTarget: MetadataTarget | null,
): Promise<SourceAssembly> {
  const modelPath = "3D/3dmodel.model";
  if (!source.has(modelPath)) throw new MergedWriteError(`${label}.source_3mf_path missing ${modelPath}`);
  const [mainRoot] = await readModelStructure(source, modelPath);
  const [sourceMetadata, sourceParts] = await readSourceMetadataParts(source, {
    target: metadataTarget, sourceModelXml: xmlToString(mainRoot),
  });
  const rootMetadata = pyGetItem(sourceMetadata, "source_root_metadata") as JsonObject;

  // Identify the build target object id.
  const build = mainRoot.find(core("build"));
  if (build === null) throw new MergedWriteError(`${label}.source_3mf_path missing <build>`);
  const buildItems = build.findAll(core("item"));
  if (buildItems.length !== 1) {
    throw new MergedWriteError(
      `${label} must contain exactly one build assembly; found ${buildItems.length}. ` +
        "Export each source as a single object project.",
    );
  }
  const buildItem = buildItems[0]!;
  const sourceBuildTransform = parseTransformMatrix(buildItem.get("transform") ?? "");
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  if (!identity.every((value, position) => Math.abs(sourceBuildTransform[position]! - value) <= 1e-9)) {
    throw new MergedWriteError(
      `${label} has a rotated or scaled build assembly; ` +
        "apply its rotation and scale to the source geometry before merging.",
    );
  }
  const targetObjectId = buildItem.get("objectid");
  if (targetObjectId === undefined) {
    throw new MergedWriteError(`${label}.source_3mf_path build item missing objectid`);
  }

  // Find the assembly object element with that id.
  const resources = mainRoot.find(core("resources"));
  if (resources === null) throw new MergedWriteError(`${label}.source_3mf_path missing <resources>`);
  const assembly = resources.findAll(OBJECT).find((object) => object.get("id") === targetObjectId);
  if (assembly === undefined) {
    throw new MergedWriteError(`${label}.source_3mf_path has no <object id=${pyRepr(targetObjectId)}>`);
  }

  // The components tell which model file holds the mesh objects, and their ids.
  const components = assembly.find(core("components"));
  if (components === null) {
    throw new MergedWriteError(
      `${label}.source_3mf_path build object lacks <components>; ` +
        "merge writer requires component-style assembly objects",
    );
  }
  const referenced = components.findAll(core("component")).map((component) => {
    const objectId = component.get("objectid");
    if (!objectId) {
      throw new MergedWriteError(`${label}.source_3mf_path has <component> without objectid`);
    }
    return {
      path: component.get(prod("path")) || "/3D/3dmodel.model",
      objectId,
      transform: component.get("transform") ?? "",
      uuid: component.get(prod("UUID")) ?? "",
    };
  });

  // All components must point to the same per-item .model file.
  const distinctPaths = [...new Set(referenced.map((component) => component.path))];
  if (distinctPaths.length !== 1) {
    throw new MergedWriteError(
      `${label}.source_3mf_path components reference multiple per-item .model files: ` +
        `${pyRepr(distinctPaths.sort(compareCodePoints))}; merge writer requires a single per-item .model file`,
    );
  }
  const meshPath = distinctPaths[0]!.replace(/^\/+/, "");
  const transforms = new Map<string, number[][]>();
  for (const { objectId, transform } of referenced) {
    const matrix = parseTransformMatrix(transform);
    if (transforms.has(objectId)) transforms.get(objectId)!.push(matrix);
    else transforms.set(objectId, [matrix]);
  }
  const model = `${label} per-item model ${pyRepr(meshPath)}`;
  let meshRoot: XmlElement;
  let bounds: number[];
  try {
    [meshRoot, bounds] = await readModelStructure(source, meshPath, transforms);
  } catch (error) {
    if (!(error instanceof KeyError)) throw error;
    throw new MergedWriteError(
      `${label}.source_3mf_path missing per-item model ${pyRepr(meshPath)}`, { cause: error },
    );
  }

  const objectMetadata = new Map<string, JsonObject[]>(
    readModelObjectMetadata(xmlToString(meshRoot)).map((object) => [
      pyGetItem(object, "id") as string, pyGetItem(object, "metadata") as JsonObject[],
    ]),
  );
  const meshResources = meshRoot.find(core("resources"));
  if (meshResources === null) throw new MergedWriteError(`${model} missing <resources>`);
  const objectIds = new Set(meshResources.findAll(OBJECT).map((object) => object.get("id")));
  for (const { objectId } of referenced) {
    if (!objectIds.has(objectId)) {
      throw new MergedWriteError(
        `${model} missing <object id=${pyRepr(objectId)}> referenced by 3D/3dmodel.model`,
      );
    }
  }

  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds as [number, number, number, number, number, number];
  if (
    ![minX, minY, maxX, maxY, minZ, maxZ].every(Number.isFinite) || maxX <= minX || maxY <= minY ||
    !Number.isFinite(maxX - minX) || !Number.isFinite(maxY - minY)
  ) {
    throw new MergedWriteError(`${label}.source_3mf_path has no finite positive XY footprint`);
  }

  const metadataParts = new Map([["Metadata/model_settings.config", pyGetItem(sourceParts, "model_settings")]]);
  if ("slice_info" in sourceParts) metadataParts.set("Metadata/slice_info.config", sourceParts["slice_info"]);
  for (const path of [LAYER_RANGES_PATH, COATING_ALIGNMENT_METADATA_PATH]) {
    if (source.has(path)) metadataParts.set(path, await source.read(path));
  }

  return {
    meshes: referenced.map(({ objectId }) => ({
      originalId: /^\p{Nd}+$/u.test(objectId) ? toPyInt(objectId) : 0,
      objectId,
      metadata: objectMetadata.get(objectId) ?? [],
    })),
    sourceMeshPath: meshPath,
    sourceAssemblyId: toPyInt(targetObjectId),
    sourceModelIndex: 1,
    sourceBuildTransform,
    sourceAssemblyUuid: assembly.get(prod("UUID")) ?? "",
    sourceBuildItemUuid: buildItem.get(prod("UUID")) ?? "",
    minX, minY, maxX, maxY, minZ, maxZ,
    componentTransforms: referenced.map(({ transform }) => transform),
    componentUuids: referenced.map(({ uuid }) => uuid),
    baseMaterialGroups: meshResources.findAll(core("basematerials")),
    metadataParts,
    projectSettings: pyGetItem(sourceMetadata, "project_settings") as JsonObject,
    rootMetadata,
    sourceMetadata,
  };
}

/** A typed array that grows when needed. */
class Growable<T extends Float32Array | Uint32Array> {
  length = 0;

  constructor(private data: T) {}

  /** Make room for `count` values and return the position of the first one. */
  reserve(count: number): number {
    const start = this.length;
    this.length += count;
    if (this.length > this.data.length) {
      const next = new (this.data.constructor as new (length: number) => T)(
        Math.max(this.length, this.data.length * 2),
      );
      next.set(this.data);
      this.data = next;
    }
    return start;
  }

  set(index: number, value: number): void {
    this.data[index] = value;
  }

  /** The used part, without a copy. */
  get values(): T {
    return this.data.subarray(0, this.length) as T;
  }
}

const PROPERTY_NAMES = ["pid", "p1", "p2", "p3"] as const;

/**
 * One `<object>` with its mesh. Like the original, the arrays have a row for each child of the first
 * `<vertices>` and `<triangles>`, and triangle properties come from every `<triangle>` of the object.
 */
class SourceObject {
  readonly attributes: ReadonlyMap<string, string>;
  private readonly vertexRows = new Growable(new Float32Array(3 * 1024));
  private readonly faceRows = new Growable(new Uint32Array(3 * 1024));
  private vertexError: unknown = null;
  private faceError: unknown = null;
  /** `PROPERTY_NAMES` of each triangle as indexes into `texts`; 0 is a missing attribute. */
  private propertyRows: Growable<Uint32Array> | null = null;
  private triangleCount = 0;
  private readonly texts: (string | undefined)[] = [undefined];
  private readonly textIndexes = new Map<string, number>();

  constructor(attributes: XmlAttributes) {
    this.attributes = new Map(attributes.entries());
  }

  addVertex(attributes: XmlAttributes): void {
    if (this.vertexError !== null) return;
    const start = this.vertexRows.reserve(3);
    try {
      for (const [offset, name] of AXES) {
        const index = attributes.indexOf(name);
        this.vertexRows.set(start + offset, index < 0 ? 0 : attributes.float(index));
      }
    } catch (error) {
      this.vertexError = error;
    }
  }

  addFace(attributes: XmlAttributes): void {
    if (this.faceError !== null) return;
    const start = this.faceRows.reserve(3);
    try {
      for (const [offset, name] of CORNERS) {
        const index = attributes.indexOf(name);
        this.faceRows.set(start + offset, index < 0 ? 0 : attributes.uint32(index));
      }
    } catch (error) {
      this.faceError = error;
    }
  }

  addTriangleProperties(attributes: XmlAttributes): void {
    const row = this.triangleCount;
    this.triangleCount += 1;
    for (const [offset, name] of PROPERTY_NAMES.entries()) {
      const index = attributes.indexOf(name);
      if (index < 0) continue;
      const text = attributes.value(index);
      let textIndex = this.textIndexes.get(text);
      if (textIndex === undefined) {
        textIndex = this.texts.length;
        this.texts.push(text);
        this.textIndexes.set(text, textIndex);
      }
      this.propertyRows ??= new Growable(new Uint32Array(4 * 1024));
      this.propertyRows.reserve(Math.max(0, (row + 1) * 4 - this.propertyRows.length));
      this.propertyRows.set(row * 4 + offset, textIndex);
    }
  }

  get vertices(): Float32Array {
    if (this.vertexError !== null) throw this.vertexError;
    return this.vertexRows.values;
  }

  get faces(): Uint32Array {
    if (this.faceError !== null) throw this.faceError;
    return this.faceRows.values;
  }

  /** `pid, p1, p2, p3` of every triangle, or null if no triangle has properties. */
  triangleProperties(
    resolve: (pid: string | undefined, values: (string | undefined)[]) => number[],
  ): Uint32Array | null {
    if (this.propertyRows === null) return null;
    this.propertyRows.reserve(this.triangleCount * 4 - this.propertyRows.length);
    const rows = this.propertyRows.values;
    const result = new Uint32Array(rows.length);
    let previous: number[] = [];
    for (let start = 0; start < rows.length; start += 4) {
      // Neighbouring triangles usually have the same properties.
      const same = start > 0 && PROPERTY_NAMES.every((_, offset) => rows[start + offset] === rows[start + offset - 4]);
      if (!same) {
        const [pid, ...values] = PROPERTY_NAMES.map((_, offset) => this.texts[rows[start + offset]!]);
        previous = resolve(pid, values);
      }
      result.set(previous, start);
    }
    return result;
  }
}

const AXES = [[0, "x"], [1, "y"], [2, "z"]] as const;
const CORNERS = [[0, "v1"], [1, "v2"], [2, "v3"]] as const;

const enum Role { Other, Object, FirstMesh, Mesh, Vertices, Faces, Triangles }

/** Collects the selected objects one at a time. */
class MeshReader implements XmlHandler {
  private readonly roles: Role[] = [];
  /** The open objects, and which of their first children were already found. */
  private readonly objects: {
    object: SourceObject | null; id: string; mesh: boolean; vertices: boolean; triangles: boolean;
  }[] = [];
  private selected = false;

  constructor(
    private readonly ids: ReadonlySet<string>,
    private readonly visit: (id: string, object: SourceObject | null) => void,
  ) {}

  start(tag: string, attributes: XmlAttributes): void {
    const parent = this.roles.length === 0 ? Role.Other : this.roles[this.roles.length - 1]!;
    const current = this.objects[this.objects.length - 1];
    let role = Role.Other;
    if (parent === Role.Vertices || parent === Role.Faces || parent === Role.Triangles) {
      const object = current!.object;
      // After a nested object, vertices and triangles of the outer one are not kept.
      if (object !== null && (this.selected || (tag !== VERTEX && tag !== TRIANGLE))) {
        if (parent === Role.Vertices) object.addVertex(attributes);
        else {
          if (parent === Role.Faces) object.addFace(attributes);
          if (tag === TRIANGLE) object.addTriangleProperties(attributes);
        }
      }
    } else if (parent === Role.Object) {
      if (tag === MESH) {
        role = current!.mesh ? Role.Mesh : Role.FirstMesh;
        current!.mesh = true;
      }
    } else if (parent === Role.FirstMesh || parent === Role.Mesh) {
      if (tag === TRIANGLES) {
        role = parent === Role.FirstMesh && !current!.triangles ? Role.Faces : Role.Triangles;
        if (parent === Role.FirstMesh) current!.triangles = true;
      } else if (tag === VERTICES && parent === Role.FirstMesh && !current!.vertices) {
        role = Role.Vertices;
        current!.vertices = true;
      }
    }
    if (tag === OBJECT) {
      role = Role.Object;
      const id = attributes.get("id") ?? "";
      this.selected = this.ids.has(id);
      this.objects.push({
        object: this.selected ? new SourceObject(attributes) : null, id, mesh: false, vertices: false, triangles: false,
      });
    }
    this.roles.push(role);
  }

  end(tag: string): void {
    this.roles.pop();
    if (tag !== OBJECT) return;
    const { object, id } = this.objects.pop()!;
    this.visit(id, object);
    if (this.roles.length === 0) throw new IndexError("list index out of range");
    this.selected = false;
  }
}

/** Load one referenced mesh at a time, and release it when `visit` returns. */
async function visitSourceMeshes(
  item: MergedItem, assembly: SourceAssembly,
  visit: (index: number, mesh: SourceMesh, object: SourceObject) => void,
): Promise<void> {
  const byId = new Map<string, [number, SourceMesh][]>();
  assembly.meshes.forEach((mesh, index) => {
    if (byId.has(mesh.objectId)) byId.get(mesh.objectId)!.push([index, mesh]);
    else byId.set(mesh.objectId, [[index, mesh]]);
  });
  const seen = new Set<string>();
  const source = await openSource(item.source3mfPath);
  await parseMember(source, assembly.sourceMeshPath, new MeshReader(new Set(byId.keys()), (id, object) => {
    for (const [index, mesh] of byId.get(id) ?? []) visit(index, mesh, object!);
    seen.add(id);
  }));
  if ([...byId.keys()].some((id) => !seen.has(id))) {
    throw new MergedWriteError("Source model changed while merging; referenced mesh is missing");
  }
}

/**
 * Read the batch footprint and material slots of a merge source. All components count with their
 * transforms; the original build placement does not, because merging replaces it.
 */
export async function readMergeSourceInfo(
  source3mfPath: string | Blob,
  options: { metadataTarget?: MetadataTarget | null; useBaseMaterialNames?: boolean } = {},
): Promise<[footprint: [width: number, depth: number], slots: JsonObject[]]> {
  await loadFatcat();
  const assembly = await parseSourceAssembly(0, {
    sourceFilename: typeof source3mfPath === "string" ? pathName(source3mfPath) : "",
    source3mfPath, slots: [], txMm: 0, tyMm: 0,
  }, options.metadataTarget ?? null);
  let slots = pyGetItem(assembly.sourceMetadata, "slots") as JsonObject[];
  if (options.useBaseMaterialNames) {
    // Lumina single exports register one full palette, even when some slots have no mesh.
    // Native part names can instead identify backing or outlines.
    if (assembly.baseMaterialGroups.length !== 1) {
      throw new MergedWriteError(
        "The generated 3MF must have one material palette for external spool assignment.",
      );
    }
    const palette = assembly.baseMaterialGroups[0]!.findAll(core("base"));
    if (palette.length !== slots.length || palette.some((row) => !row.get("name"))) {
      throw new MergedWriteError("The generated material palette does not match the filament slots.");
    }
    slots = slots.map((slot) => {
      const row = palette.at(toNumber(pyGetItem(slot, "slot_id")));
      if (row === undefined) throw new IndexError("list index out of range");
      return { ...slot, slot_name: row.get("name") };
    });
  }
  return [[assembly.maxX - assembly.minX, assembly.maxY - assembly.minY], slots];
}

/** `neroued_3mf.Color.from_hex`. */
function colorFromHex(hex: string): [number, number, number, number] {
  if (!/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) return [255, 255, 255, 255];
  const channel = (start: number): number => parseInt(hex.slice(start, start + 2), 16);
  return [channel(1), channel(3), channel(5), hex.length === 9 ? channel(7) : 255];
}

function mapBaseMaterialId(sourceId: string | undefined, idsBySource: ReadonlyMap<string, number>): number | null {
  if (sourceId === undefined) return null;
  const mapped = idsBySource.get(sourceId);
  if (mapped === undefined) throw new MergedWriteError(`Source material resource ${sourceId} is missing`);
  return mapped;
}

function transformedAssemblyBbox(assembly: SourceAssembly, transform: Vector): number[] {
  const corners: [number, number][] = [];
  for (const x of [assembly.minX, assembly.maxX]) {
    for (const y of [assembly.minY, assembly.maxY]) {
      for (const z of [assembly.minZ, assembly.maxZ]) {
        corners.push([transformAxis(x, y, z, transform, 0), transformAxis(x, y, z, transform, 1)]);
      }
    }
  }
  const [xs, ys] = [corners.map(([x]) => x), corners.map(([, y]) => y)];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Resolve a Lumina printer only from an exact registry identity. */
function inferPrinterIdFromSettings(
  settings: JsonObject, options: { slicer: string; nozzleSize: unknown },
): string {
  const { slicer } = options;
  const printerName: unknown = pyGet(settings, "printer_settings_id");
  const sourceName = pyStrip(pyBool(printerName) ? pyStr(printerName) : "");
  const nozzle = formatNativeNozzleSize(options.nozzleSize);
  if (!sourceName || !nozzle) {
    throw new MergedWriteError(
      "Merged export needs an explicit printer selection because its source " +
        "project has no exact machine/nozzle identity",
    );
  }
  const devices = [...loadMachineRegistry().devicesById.values()].filter((profile) =>
    profile.supported && profile.slicerId === slicer && profile.nozzleSize === nozzle &&
    profile.sourceProfileName === sourceName);
  const identity = (profile: { displayName: string; brand: string }): string =>
    JSON.stringify([pyCasefold(profile.displayName), pyCasefold(profile.brand)]);
  const identities = new Set(devices.map(identity));
  // The config resolver also knows SDK catalog devices that are not in the static product
  // list. Only exact registry identities are resolved, never a guessed name.
  const matches = new Set([
    ...listPrinterProfiles(),
    ...devices.map((device) => getPrinterProfile(registryPrinterSlug(device.displayName))),
  ].filter((profile) => identities.has(identity(profile)) && profile.supportedNozzleSizes.includes(nozzle))
    .map((profile) => profile.id));
  if (matches.size !== 1) {
    throw new MergedWriteError(
      "Merged export could not map native machine identity exactly: " +
        `${slicer}/${sourceName}/${nozzle} (Lumina matches: ${matches.size})`,
    );
  }
  return [...matches][0]!;
}

/** Pack each grid row using actual piece bounds and a six-millimeter print gap. */
function spacePuzzlePieces(
  items: readonly MergedItem[], assemblies: readonly SourceAssembly[], transforms: readonly Vector[],
): number[][] {
  const rows = new Map<string, number[]>();
  items.forEach((item, index) => {
    const row = item.sourceFilename.replace(/[0-9]+$/, "");
    if (rows.has(row)) rows.get(row)!.push(index);
    else rows.set(row, [index]);
  });
  const result = transforms.map((transform) => [...transform]);
  const offset = (index: number, axis: number): number => element(transforms[index]!, axis);
  const startX = pyMin(assemblies.map((piece, index) => piece.minX + offset(index, 9)));
  let y = pyMin(assemblies.map((piece, index) => piece.minY + offset(index, 10)));
  const rowY = (indexes: readonly number[]): number => pyMin(indexes.map((index) => offset(index, 10)));
  for (const indexes of [...rows.values()].sort((a, b) => rowY(a) - rowY(b))) {
    let x = startX;
    for (const index of [...indexes].sort((a, b) => offset(a, 9) - offset(b, 9))) {
      const piece = assemblies[index]!;
      result[index]!.splice(9, 2, x - piece.minX, y - piece.minY);
      x += piece.maxX - piece.minX + PUZZLE_CLEARANCE_MM;
    }
    y += pyMax(indexes.map((index) => assemblies[index]!.maxY - assemblies[index]!.minY)) + PUZZLE_CLEARANCE_MM;
  }
  return result;
}

/** Solve one tower layout around the complete merged model group. */
function resolveMergedWipeTowerPlacement(
  items: readonly MergedItem[],
  assemblies: readonly SourceAssembly[],
  layout: ProjectLayout,
  options: {
    enableWipeTowerAutoPlacement: boolean;
    printerId: string;
    slicer: string;
    nozzleSize: string;
    buildTransforms: readonly Vector[] | null;
    /** Keep the tower of the project and move only the model group. */
    fixedTower: boolean;
  },
): [placement: WipeTowerPlacementResult | null, translation: readonly [number, number]] {
  const { buildTransforms } = options;
  if (!options.enableWipeTowerAutoPlacement) return [null, [0, 0]];
  let modelBounds: Rect;
  let modelHeight: number;
  if (buildTransforms === null) {
    modelBounds = new Rect(
      pyMin(items.map((item) => item.txMm)),
      pyMin(items.map((item) => item.tyMm)),
      pyMax(items.map((item, index) => item.txMm + assemblies[index]!.maxX - assemblies[index]!.minX)),
      pyMax(items.map((item, index) => item.tyMm + assemblies[index]!.maxY - assemblies[index]!.minY)),
    );
    modelHeight = pyMax(assemblies.map((assembly) => assembly.maxZ - assembly.minZ));
  } else {
    const offset = (index: number, axis: number): number => element(buildTransforms[index]!, 9 + axis);
    modelBounds = new Rect(
      pyMin(assemblies.map((assembly, index) => assembly.minX + offset(index, 0))),
      pyMin(assemblies.map((assembly, index) => assembly.minY + offset(index, 1))),
      pyMax(assemblies.map((assembly, index) => assembly.maxX + offset(index, 0))),
      pyMax(assemblies.map((assembly, index) => assembly.maxY + offset(index, 1))),
    );
    modelHeight = pyMax(assemblies.map((assembly) => assembly.maxZ)) -
      pyMin(assemblies.map((assembly) => assembly.minZ));
  }
  let coatingLayerHeight: number | null = null;
  if (buildTransforms !== null && items.some((item) => item.slots.some((slot) => slot.slotName === "Coating"))) {
    const layerHeights = [toNumber(pyGetItem(layout, "layer_height"))];
    const initial: unknown = pyGetItem(layout, "initial_layer_height");
    if (initial !== null) layerHeights.push(toNumber(initial));
    for (const assembly of assemblies) {
      const layerRanges = assembly.metadataParts.get(LAYER_RANGES_PATH);
      if (layerRanges === undefined) continue;
      for (const option of parseXml(layerRanges).descendants()) {
        if (option.tag === "option" && option.get("opt_key") === "layer_height" && option.text) {
          layerHeights.push(pyFloatFromString(option.text));
        }
      }
    }
    coatingLayerHeight = pyMin(layerHeights);
  }
  const usedSlots = new Set<number>();
  items.forEach((item, itemIndex) => {
    const metadata = assemblies[itemIndex]!.sourceMetadata;
    const used = "used_slot_indices" in metadata ? (metadata["used_slot_indices"] as unknown[]).map(toNumber) : null;
    item.slots.forEach((slot, index) => {
      if (used === null || used.includes(slot.sourceSlotIndex ?? index)) usedSlots.add(slot.slotId);
    });
  });
  const request = buildWipeTowerPlacementRequest(layout, {
    modelBounds,
    modelHeight,
    materialCount: usedSlots.size,
    printerId: options.printerId,
    slicer: options.slicer,
    nozzleSize: options.nozzleSize,
    coatingLayerHeightMm: coatingLayerHeight,
  });
  if (request === null) return [null, [0, 0]];
  const solve = options.fixedTower ? placeModelAroundFixedTower : solveWipeTowerPlacement;
  const placement = solve({ ...request, modelTranslationLocked: buildTransforms === null });
  return [placement, placement.placementAvailable ? placement.modelTranslation : [0, 0]];
}

type LayerRange = readonly [start: number, end: number, height: number];

/** Compare Z and layer height independently of object IDs and infill settings. */
function objectLayerRanges(piece: SourceAssembly): LayerRange[] {
  const xml = piece.metadataParts.get(LAYER_RANGES_PATH);
  if (xml === undefined || xml.length === 0) return [];
  const layout = pyGetItem(piece.sourceMetadata, "layout") as JsonObject;
  const defaultHeight = pyRound(toNumber(pyGetItem(layout, "layer_height")), 7);
  const edge = (span: XmlElement, name: string): number => {
    const value = span.get(name);
    if (value === undefined) throw new KeyError(name);
    return pyRound(pyFloatFromString(value), 7);
  };
  const ranges: LayerRange[] = [];
  for (const span of parseXml(xml).findAll("object").flatMap((object) => object.findAll("range"))) {
    const option = span.findAll("option").find((entry) => entry.get("opt_key") === "layer_height");
    if (option === undefined) continue;
    const height = pyRound(pyFloatFromString(option.text ?? ""), 7);
    if (height !== defaultHeight) ranges.push([edge(span, "min_z"), edge(span, "max_z"), height]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  // Infill-only boundaries may split a continuous run of the same layer height.
  const result: LayerRange[] = [];
  for (const [first, end, height] of ranges) {
    const last = result.at(-1);
    const continues = last !== undefined && last[1] === first && last[2] === height;
    if (continues) result.pop();
    result.push([continues ? last[0] : first, end, height]);
  }
  return result;
}

function checkSharedPlateLayerRanges(assemblies: readonly SourceAssembly[]): void {
  if (assemblies.length < 2) return;
  const [first, ...others] = assemblies.map((piece) => JSON.stringify(objectLayerRanges(piece)));
  if (others.some((ranges) => ranges !== first)) {
    throw new MergedWriteError(
      "同一擦料塔盘上的所有对象必须使用相同的变层高区间。请统一层高区间或分盘切片。 / " +
        "All objects sharing a prime tower must use the same layer height ranges. " +
        "Match their ranges or slice them on separate plates.",
    );
  }
}

/** Align only the authored machine minimum before the SDK compares source settings. */
function mergeSourceLayerLimits(assemblies: readonly SourceAssembly[], slicerId: string): JsonObject[] {
  const projects = assemblies.map((piece) => piece.projectSettings);
  if (!projects.some((project) => hasMachineLayerMinimum(project, { slicerId }))) return projects;

  const first = projects[0]!;
  const nozzles: unknown = pyGet(first, "nozzle_diameter");
  if (!Array.isArray(nozzles) || nozzles.length === 0) return projects;
  const limits: unknown[][] = [];
  for (const project of projects) {
    const values: unknown = pyGet(project, "min_layer_height");
    if (
      !sameJson(pyGet(project, "printer_settings_id"), pyGet(first, "printer_settings_id")) ||
      !sameJson(pyGet(project, "nozzle_diameter"), nozzles) ||
      !Array.isArray(values) || values.length !== nozzles.length
    ) return projects;
    limits.push(values);
  }

  // Compatible objects can originate from profiles with different machine limits.
  let numbers: number[][];
  try {
    numbers = limits.map((values) => values.map(pyFloatValue));
  } catch (error) {
    // Preserve the SDK's native validation for malformed profiles.
    if (error instanceof PyTypeError || error instanceof ValueError) return projects;
    throw error;
  }
  if (!numbers.flat().every((value) => value > 0 && value < Infinity)) return projects;
  const minimum = nozzles.map((_, nozzle) => {
    const smallest = pyMin(numbers.map((values) => values[nozzle]!));
    return limits[numbers.findIndex((values) => values[nozzle] === smallest)]![nozzle];
  });
  return projects.map((project) => {
    const normalized = { ...project, min_layer_height: minimum };
    registerMachineLayerMinimum(normalized, { slicerId });
    return normalized;
  });
}

// ---------------------------------------------------------------------------
// MergedSlicer3MFWriter: multi-object merged 3MF writer
// ---------------------------------------------------------------------------

/** The composed project and the final, possibly translated, source placements. */
interface MergedExportProject {
  settings: JsonObject;
  composition: ProjectComposition;
  layout: ProjectLayout;
  items: readonly MergedItem[];
  buildTransforms: readonly Vector[] | null;
  placement: WipeTowerPlacementResult | null;
  printerId: string;
  slicer: string;
  sourceSlotMappings: Map<string, Map<number, number>>;
  coreLayout: boolean;
  /** The XY origin of each native plate if every source has its own plate, otherwise empty. */
  plateOrigins: readonly (readonly [x: number, y: number])[];
}

/** One source's base material groups and, for a selected palette, the new index of each material. */
class BaseMaterialMapping {
  constructor(
    readonly groupIds: ReadonlyMap<string, number>,
    private readonly indexes: ReadonlyMap<string, ReadonlyMap<number, number>> | null,
    private readonly sourceNames: ReadonlyMap<string, readonly string[]>,
  ) {}

  propertyIndex(groupId: string | undefined, value: string | number): number {
    const index = Number(pyInt(value));
    if (this.indexes === null) return index;
    const mapped = groupId === undefined ? undefined : this.indexes.get(groupId)?.get(index);
    if (mapped === undefined) {
      const name = this.sourceNames.get(groupId ?? "")?.[index] ?? null;
      const detail = groupId === undefined && name === null ? ""
        : ` (group_id=${pyRepr(groupId ?? null)}, index=${index}, name=${pyRepr(name)})`;
      throw new MergedWriteError(`Source base material is absent from the selected palette${detail}`, {
        cause: new KeyError(groupId === undefined || !this.indexes.has(groupId) ? groupId : index),
      });
    }
    return mapped;
  }
}

/** How to draw one source in the plate previews. */
interface SourcePreview {
  renderer: PlatePreviewRenderer | null;
  /** The build transform relative to the source's plate. */
  transform: Vector;
  /** The ID in the picking image. */
  identifyId: number;
  /** The output color of each source slot. */
  slotColors: ReadonlyMap<number, string>;
}

/** The index of each name that occurs once: exact, and without outer spaces and case. */
function uniqueNameIndexes(names: readonly string[]): [exact: Map<string, number>, normalized: Map<string, number>] {
  const unique = (values: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return new Map(values.flatMap((value, index): [string, number][] => (counts.get(value) === 1 ? [[value, index]] : [])));
  };
  const normalized = unique(names.map((name) => pyCasefold(pyStrip(name))));
  normalized.delete("");
  return [unique(names), normalized];
}

function printableArea(layout: ProjectLayout): number[][] {
  return ((pyGet(layout, "printable_area") ?? []) as unknown[][]).map((point) => point.map(toNumber));
}

/** `tuple(bytes.fromhex(color.lstrip("#"))[:3])`. */
function previewColor(color: string): [number, number, number] {
  const [red, green, blue] = bytesFromHex(color.replace(/^#+/, ""));
  if (blue === undefined) throw new PyTypeError(`Preview color ${pyRepr(color)} has fewer than 3 channels`);
  return [red!, green!, blue];
}

/** The row-vector affine transform that applies `first` and then `second`. */
function combineTransforms(first: Vector, second: Vector): number[] {
  return Array.from({ length: 12 }, (_, position) => {
    const [row, axis] = [Math.floor(position / 3) * 3, position % 3];
    return first[row]! * second[axis]! + first[row + 1]! * second[axis + 3]! + first[row + 2]! * second[axis + 6]! +
      (row === 9 ? second[axis + 9]! : 0);
  });
}

/** Queued source assemblies and the matching Fat Cat model descriptions. */
interface MergedGeometry {
  models: JsonObject[];
  summaryObjects: { model_index: number; name: string; bbox: number[] }[];
  assemblyIds: Map<number, number>;
}

/** One ordered entry of a full palette. */
export type SourceMaterial = Readonly<Record<string, unknown>>;

const isUint32 = (value: number): boolean => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

// What nanobind reports for an index that is not a uint32.
const TRIANGLE_PROPERTY_ERROR = "__init__(): incompatible function arguments. " +
  "The following argument types are supported:\n" +
  "    1. __init__(self, pid: int = 0, p1: int = 0, p2: int = 0, p3: int = 0) -> None\n\n" +
  "Invoked with types: neroued_3mf._neroued_3mf.TriangleProperty, int, int, int, int";
const ARRAY = (type: string): string =>
  `numpy.ndarray[dtype=${type}, shape=(*, 3), order='C', device='cpu', writable=False]`;
const meshObjectError = (hasPid: boolean): string => {
  const ids = "pid: int | None = None, pindex: int | None = None) -> int";
  const mesh = "neroued_3mf._neroued_3mf.Mesh";
  return "add_mesh_object(): incompatible function arguments. The following argument types are supported:\n" +
    `    1. add_mesh_object(self, name: str, mesh: ${mesh}, ${ids}\n` +
    `    2. add_mesh_object(self, name: str, vertices: ${ARRAY("float32")}, triangles: ${ARRAY("uint32")}, ${ids}\n` +
    `    3. add_mesh_object(self, name: str, vertices: ${ARRAY("float32")}, triangles: ${ARRAY("int32")}, ${ids}\n` +
    `    4. add_mesh_object(self, name: str, vertices: numpy.ndarray[], triangles: numpy.ndarray[], ${ids}\n\n` +
    `Invoked with types: neroued_3mf._neroued_3mf.DocumentBuilder, str, ${mesh}, ` +
    `kwargs = { pid: ${hasPid ? "int" : "NoneType"}, pindex: int }`;
};

export interface MergedWriteOptions {
  metadataTarget?: MetadataTarget | null;
  printerId?: string | null;
  nozzleSize?: string | null;
  deviceProfileId?: string | null;
  buildPlateId?: string | null;
  externalSpoolMaterial?: string | null;
  /** Solve and apply one wipe-tower layout for the full group. Default: true. */
  enableWipeTowerAutoPlacement?: boolean;
  /** Compatibility inputs; native hardware comes from the source project. */
  plateWidthMm: number;
  plateDepthMm: number;
  /** Where to store the archive; the default is a new temporary path. */
  storagePath?: string;
  /** `uuid.uuid4`, replaceable for reproducible tests. */
  uuid4?: () => string;
  /** The day in the package metadata; the default is today. */
  metadataDate?: string | null;
}

export interface PuzzleWriteOptions {
  /** One row-vector transform with 12 values per piece, computed by Lumina. */
  buildTransforms: readonly Vector[];
  /** Combined puzzle overview image. */
  overviewPngBytes: Uint8Array | null;
  metadataTarget: MetadataTarget;
  printerId: string;
  nozzleSize: string;
  deviceProfileId: string | null;
  buildPlateId: string | null;
  enableWipeTowerAutoPlacement: boolean;
  /** Ordered full palette for sparse sources. */
  sourceMaterials?: readonly SourceMaterial[] | null;
  externalSpoolMaterial?: string | null;
  /**
   * Lay the pieces out with print clearance, on several native plates if needed, and keep `buildTransforms`
   * for the assembly view. Throws `PuzzleLayoutError` if the pieces do not fit. Default: false.
   */
  separatePrintPositions?: boolean;
  storagePath?: string;
  uuid4?: () => string;
  metadataDate?: string | null;
}

interface DocumentOptions {
  enableWipeTowerAutoPlacement: boolean;
  metadataTarget: MetadataTarget;
  printerId: string | null;
  nozzleSize: string | null;
  deviceProfileId: string | null;
  buildPlateId: string | null;
  buildTransforms: readonly Vector[] | null;
  /** The placement in the assembly view. Set only if the pieces have separate print positions. */
  assemblyTransforms: readonly Vector[] | null;
  resourceOverrides: ReadonlyMap<string, Uint8Array> | null;
  sourceMaterials: readonly SourceMaterial[];
  externalSpoolMaterial: string | null;
  storagePath: string;
  uuid4: () => string;
  metadataDate: string | null;
}

const randomUuid = (): string => crypto.randomUUID();

/**
 * Merge source geometry and tuning into one native slicer project. Fat Cat merges metadata,
 * material identities and object settings. This writer reuses source meshes and transforms,
 * follows Fat Cat's core/Production layout policy, and asks neroued to write one archive.
 */
export class MergedSlicer3MFWriter {
  /**
   * Write the merged 3MF and return its storage path. `outputPath` is only a name.
   * Throws {@link MergedWriteError} for empty items, invalid slots and unreadable sources.
   */
  async write(items: readonly MergedItem[], outputPath: string, options: MergedWriteOptions): Promise<string> {
    if (items.length === 0) throw new MergedWriteError("items must not be empty");
    items.forEach((item, index) => {
      try {
        validateSlots(item.slots);
      } catch (error) {
        if (!(error instanceof MergedWriteError)) throw error;
        throw new MergedWriteError(
          `MergedItem[${index}] slots validation failed: ${error.message}`, { cause: error },
        );
      }
    });

    await loadFatcat();
    const printerId = options.printerId ?? null;
    const nozzleSize = options.nozzleSize ?? null;
    const deviceProfileId = options.deviceProfileId ?? null;
    const buildPlateId = options.buildPlateId ?? null;
    let metadataTarget = options.metadataTarget ?? null;
    const assemblies: SourceAssembly[] = [];
    for (const [index, item] of items.entries()) {
      assemblies.push(await parseSourceAssembly(index, item, metadataTarget));
    }

    if (metadataTarget === null) {
      const sourceMetadata = assemblies[0]!.sourceMetadata;
      const sourceLayout = pyGetItem(sourceMetadata, "layout") as JsonObject;
      const sourceNozzle = selectNozzle(nozzleSize, sourceLayout);
      const sourceSlicer = (pyGetItem(sourceMetadata, "source_slicer") as string | null) || "BambuStudio";
      metadataTarget = selectMetadataTarget({
        slicer: sourceSlicer,
        printerId: printerId ||
          inferPrinterIdFromSettings(sourceLayout, { slicer: sourceSlicer, nozzleSize: sourceNozzle }),
        nozzleSize: sourceNozzle,
        deviceProfileId,
        buildPlateId,
      });
      if (buildPlateId === null) metadataTarget = { ...metadataTarget, buildPlateUid: "" };
    }
    try {
      return await this.writeFatcatOpc(items, assemblies, outputPath, {
        enableWipeTowerAutoPlacement: options.enableWipeTowerAutoPlacement ?? true,
        metadataTarget, printerId, nozzleSize, deviceProfileId, buildPlateId,
        buildTransforms: null,
        assemblyTransforms: null,
        resourceOverrides: null,
        sourceMaterials: [],
        externalSpoolMaterial: options.externalSpoolMaterial ?? null,
        storagePath: options.storagePath ?? newTempPath(".3mf"),
        uuid4: options.uuid4 ?? randomUuid,
        metadataDate: options.metadataDate ?? null,
      });
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ParseError)) throw error;
      throw new MergedWriteError(
        `Failed to write merged 3MF to ${outputPath}: ${error.message}`, { cause: error },
      );
    }
  }

  /** Write puzzle pieces with the given transforms and return the storage path. */
  async writePuzzle(items: readonly MergedItem[], outputPath: string, options: PuzzleWriteOptions): Promise<string> {
    if (items.length === 0) throw new MergedWriteError("items must not be empty");
    if (items.length !== options.buildTransforms.length) {
      throw new MergedWriteError("Puzzle items and build transforms must have equal length");
    }
    await loadFatcat();
    const assemblies: SourceAssembly[] = [];
    for (const [index, item] of items.entries()) {
      validateSlots(item.slots);
      assemblies.push(await parseSourceAssembly(index, item, options.metadataTarget));
    }
    let { buildTransforms } = options;
    let assemblyTransforms: Vector[] | null = null;
    if (options.separatePrintPositions) {
      assemblyTransforms = items.map((item, index) =>
        this.sourceBuildTransform(item, assemblies[index]!, buildTransforms[index]!));
      // Keep the grid order and reserve clearance around the actual printed bounds, including
      // tabs. The tower solver positions this whole group.
      buildTransforms = spacePuzzlePieces(items, assemblies, buildTransforms);
    }
    const overview = options.overviewPngBytes;
    return this.writeFatcatOpc(items, assemblies, outputPath, {
      ...options,
      buildTransforms,
      assemblyTransforms,
      resourceOverrides: overview === null ? null : new Map([
        ["plate_main", overview], ["plate_no_light", overview],
      ]),
      sourceMaterials: options.sourceMaterials ?? [],
      externalSpoolMaterial: options.externalSpoolMaterial ?? null,
      storagePath: options.storagePath ?? newTempPath(".3mf"),
      uuid4: options.uuid4 ?? randomUuid,
      metadataDate: options.metadataDate ?? null,
    });
  }

  private async writeFatcatOpc(
    items: readonly MergedItem[], assemblies: readonly SourceAssembly[], outputPath: string, options: DocumentOptions,
  ): Promise<string> {
    const { metadataTarget, sourceMaterials, uuid4 } = options;
    const project = this.prepareExportProject(items, assemblies, options);
    const builder = await createDocumentBuilder();
    try {
      builder.setLanguage("en-US");
      if (!project.coreLayout) {
        builder.enableProduction();
        builder.setProductionBuildUuid(uuid4());
      }
      const renderer = this.createPlatePreviewRenderer(metadataTarget, project.layout);
      const plateRenderers = project.plateOrigins.map(() => new PlatePreviewRenderer(printableArea(project.layout)));
      const geometry = await this.queueMergedGeometry(
        builder, assemblies, project, sourceMaterials, uuid4, renderer, plateRenderers,
      );
      const request = this.buildMergedMetadataRequest(
        metadataTarget, assemblies, outputPath, project, geometry, options.enableWipeTowerAutoPlacement,
      );
      if (options.externalSpoolMaterial !== null) {
        const slots = project.composition.merged_slots!;
        request["plate"]["filament_maps"] = externalSpoolFilamentMap(
          options.externalSpoolMaterial, slots.map((slot) => slot.slot_name),
          { slicerId: metadataTarget.slicerId, machineUid: metadataTarget.machineUid },
        );
      }
      const resources = await this.buildResourceBytes(metadataTarget, options.resourceOverrides, renderer);
      request["resource_roles"] = [...resources.keys()];
      applyP3cHotendMapping(request, project.settings);
      const metadata = composeModelMetadata(project.settings, request);
      completeNativeMetadata(metadata, request, Object.fromEntries(resources), {
        outputPath, metadataDate: options.metadataDate,
      });
      if (options.assemblyTransforms !== null) {
        this.applyAssemblyTransforms(metadata, geometry, options.assemblyTransforms);
      }
      if (plateRenderers.length > 0) {
        const previews: Map<string, Uint8Array>[] = [];
        for (const plate of plateRenderers) previews.push(await this.buildResourceBytes(metadataTarget, null, plate));
        separatePlateMetadata(metadata, previews, resources);
      }
      const coatingPayloads = assemblies.flatMap(({ metadataParts }) =>
        metadataParts.get(COATING_ALIGNMENT_METADATA_PATH) ?? []);
      const mergedCoatingPayload = mergeCoatingAlignmentMetadataPayloads(coatingPayloads);
      if (mergedCoatingPayload !== null) attachCoatingAlignmentMetadataPart(metadata, mergedCoatingPayload);
      applyRootModelMetadata(builder, pyGetItem(metadata, "root_model"));
      applyMetadataComponents(builder, metadata, resources);
      this.addBuildItems(builder, metadata, geometry, assemblies, project.coreLayout, uuid4);
      // Merged files have no L1 watermark. neroued always adds its L2 marker.
      return await write3mfDocument(builder, { vertexPrecision: 9, compactXml: true }, options.storagePath);
    } finally {
      builder.dispose();
    }
  }

  /** The renderer of the top and picking previews, or null if they are not used or the bed is unknown. */
  private createPlatePreviewRenderer(target: MetadataTarget, layout: ProjectLayout): PlatePreviewRenderer | null {
    if (!("top_preview" in metadataResourceSpecs(target.slicerId))) return null;
    try {
      return new PlatePreviewRenderer(printableArea(layout));
    } catch (error) {
      // Preserve export without inventing a bed for picking coordinates.
      if (error instanceof ValueError || error instanceof PyTypeError) return null;
      throw error;
    }
  }

  /** Keep the original artwork coordinates in the slicer's assembly view. Changes `metadata`. */
  private applyAssemblyTransforms(
    metadata: ModelComposition, geometry: MergedGeometry, transforms: readonly Vector[],
  ): void {
    const byId = new Map(transforms.map((transform, index) => [
      pyStr(geometry.assemblyIds.get(index + 1)), transform,
    ]));
    const text = (values: Vector): string => values.map((value) => formatGeneral(value, 17)).join(" ");
    for (const part of (metadata as JsonObject)["parts"] as JsonObject[]) {
      if (part["role"] !== "model_settings") continue;
      const root = parseXml(part["content"]);
      for (const entry of root.findAll("assemble").flatMap((assemble) => assemble.findAll("assemble_item"))) {
        const transform = byId.get(entry.get("object_id") ?? "");
        if (transform === undefined) throw new KeyError(entry.get("object_id") ?? "object_id");
        entry.attrib.set("transform", text(transform));
        entry.attrib.set("offset", text(transform.slice(9, 12)));
      }
      part["content"] = xmlDocument(root);
    }
  }

  /** Compose the actual source projects and their material selections once. */
  private composeProject(
    items: readonly MergedItem[], assemblies: readonly SourceAssembly[],
    metadataTarget: MetadataTarget, sourceMaterials: readonly SourceMaterial[],
  ): ProjectComposition {
    const projects = mergeSourceLayerLimits(assemblies, metadataTarget.slicerId);
    const request = buildMergedProjectSettingsRequest({
      target: metadataTarget,
      sources: projects.map((project, index) => [String(index), project, items[index]!.slots] as const),
      sourceMetadata: Object.fromEntries(
        assemblies.map((assembly, index) => [String(index), assembly.sourceMetadata]),
      ),
    });
    if (sourceMaterials.length > 0) {
      Object.assign(request, {
        source_materials: sourceMaterials.map((material) => ({ ...material })),
        machine_uid: metadataTarget.machineUid,
        nozzle_uid: metadataTarget.nozzleUid,
      });
    }
    return composeProjectSettings(projects[0]!, request);
  }

  /** Resolve hardware and apply one layout to the composed source project. */
  private prepareExportProject(
    initialItems: readonly MergedItem[], assemblies: readonly SourceAssembly[], options: DocumentOptions,
  ): MergedExportProject {
    const { metadataTarget, enableWipeTowerAutoPlacement } = options;
    const separatePrintPositions = options.assemblyTransforms !== null;
    // The merged process requests a prime tower even with automatic placement off.
    if (!separatePrintPositions) checkSharedPlateLayerRanges(assemblies);
    const composition = this.composeProject(initialItems, assemblies, metadataTarget, options.sourceMaterials);
    let settings = pyJsonLoads(pyGetItem(composition, "project_settings_json")) as JsonObject;
    const slicer = normalizeSlicerSoftwareId(metadataTarget.slicerId);
    disableBambuMixedColorSublayer(settings, slicer);
    completeAnycubicPurgeVolumes(settings, slicer);
    const layoutSettings: JsonObject = { ...DEFAULT_EXPORT_SETTINGS, ...settings };
    if (options.buildTransforms !== null && slicer === "OrcaSlicer" && !("prime_volume" in layoutSettings)) {
      // Orca's native default matters for the assembled tower footprint.
      layoutSettings["prime_volume"] = "45";
    }
    let layout = readProjectLayout(layoutSettings, { slicerId: slicer });
    const minimumOf = (value: JsonObject): number | null => {
      const minimum: unknown = pyGetItem(value, "min_layer_height");
      return minimum === null ? null : toNumber(minimum);
    };
    const pieceMinimum = (piece: SourceAssembly): number | null =>
      minimumOf(pyGetItem(piece.sourceMetadata, "layout"));
    let finestPiece = assemblies[0]!;
    for (const piece of assemblies) {
      if ((pieceMinimum(piece) || Infinity) < (pieceMinimum(finestPiece) || Infinity)) finestPiece = piece;
    }
    const finestMinimum = pieceMinimum(finestPiece);
    const lowerMinimum = finestMinimum !== null && 0 < finestMinimum &&
      finestMinimum < (minimumOf(layout) || Infinity) && "min_layer_height" in finestPiece.projectSettings;
    if (lowerMinimum) {
      // Keep the native value shape (one setting per nozzle in Bambu/Orca).
      const nativeMinimum: unknown = finestPiece.projectSettings["min_layer_height"];
      settings["min_layer_height"] = nativeMinimum;
      layoutSettings["min_layer_height"] = nativeMinimum;
      layout = readProjectLayout(layoutSettings, { slicerId: slicer });
    }
    // Batch and puzzle use one machine profile for all source objects.
    if (lowerMinimum || assemblies.some((piece) => pieceMinimum(piece) === finestMinimum &&
      hasMachineLayerMinimum(piece.projectSettings, { slicerId: slicer }))) {
      registerMachineLayerMinimum(settings, { slicerId: slicer });
    }
    const sourceLayout = pyGetItem(assemblies[0]!.sourceMetadata, "layout") as JsonObject;
    const sourceNozzle = selectNozzle(options.nozzleSize, sourceLayout);
    const printerId = options.printerId ||
      inferPrinterIdFromSettings(sourceLayout, { slicer, nozzleSize: sourceNozzle });
    const [nozzleSize] = resolveExportDevice({
      printerId, slicer,
      nozzleSize: sourceNozzle,
      deviceProfileId: pyStrip(options.deviceProfileId || "") || null,
      buildPlateId: pyStrip(options.buildPlateId || "") || null,
    });
    const solve = (transforms: readonly Vector[] | null): ReturnType<typeof resolveMergedWipeTowerPlacement> =>
      resolveMergedWipeTowerPlacement(initialItems, assemblies, layout, {
        enableWipeTowerAutoPlacement: enableWipeTowerAutoPlacement || separatePrintPositions,
        printerId, slicer, nozzleSize, buildTransforms: transforms,
        fixedTower: separatePrintPositions && !enableWipeTowerAutoPlacement,
      });
    let items = initialItems;
    let { buildTransforms } = options;
    let placement: WipeTowerPlacementResult | null;
    let plateOrigins: MergedExportProject["plateOrigins"] = [];
    if (separatePrintPositions) {
      ({ transforms: buildTransforms, placement, plateOrigins } = checkedPuzzleLayout(
        assemblies, buildTransforms!, layout, printerId, slicer, solve,
      ));
      // The puzzle layout fits on a single shared plate.
      if (plateOrigins.length === 0) checkSharedPlateLayerRanges(assemblies);
    } else {
      const [groupPlacement, translation] = solve(buildTransforms);
      placement = groupPlacement;
      [items, buildTransforms] = this.translateSources(items, buildTransforms, translation);
    }
    const towerChanges = enableWipeTowerAutoPlacement ? buildWipeTowerPatchSettings(placement) : {};
    if (Object.keys(towerChanges).length > 0) {
      settings = patchWipeTower(settings, towerChanges, pyGetItem(composition, "wipe_tower_dialect"), {
        slicerId: slicer,
      });
    }
    if (plateOrigins.length > 0) {
      // Both native dialects store one local tower origin per physical plate.
      for (const key of ["wipe_tower_x", "wipe_tower_y"]) {
        settings[key] = plateOrigins.map(() => pyGetItem(settings, key)[0]);
      }
    }
    const mappings = pyGetItem(composition, "source_slot_mappings") as
      NonNullable<ProjectComposition["source_slot_mappings"]>;
    return {
      settings, composition, layout, items, buildTransforms, placement, printerId, slicer, plateOrigins,
      sourceSlotMappings: new Map(mappings.map((mapping) => [
        mapping.source_id,
        new Map(mapping.slots.map((slot) => [slot.source_slot_index, slot.output_slot_index])),
      ])),
      coreLayout: pyGet(pyGetItem(composition, "metadata_defaults"), "geometry_layout") === "core",
    };
  }

  /** Translate either batch minima or explicit puzzle transforms, without changing the inputs. */
  private translateSources(
    items: readonly MergedItem[], buildTransforms: readonly Vector[] | null, [dx, dy]: readonly [number, number],
  ): [readonly MergedItem[], readonly Vector[] | null] {
    if (dx === 0 && dy === 0) return [items, buildTransforms];
    if (buildTransforms === null) {
      return [items.map((item) => ({ ...item, txMm: item.txMm + dx, tyMm: item.tyMm + dy })), null];
    }
    return [items, buildTransforms.map((transform) => {
      const values = [...transform];
      values[9] = element(values, 9) + dx;
      values[10] = element(values, 10) + dy;
      return values;
    })];
  }

  /** Queue source geometry and keep its IDs paired with model descriptions. */
  private async queueMergedGeometry(
    builder: DocumentBuilder, assemblies: readonly SourceAssembly[], project: MergedExportProject,
    sourceMaterials: readonly SourceMaterial[], uuid4: () => string,
    renderer: PlatePreviewRenderer | null, plateRenderers: readonly PlatePreviewRenderer[],
  ): Promise<MergedGeometry> {
    const materialMappings = this.queueMaterialGroups(
      builder, assemblies, sourceMaterials, project.sourceSlotMappings,
    );
    const geometry: MergedGeometry = { models: [], summaryObjects: [], assemblyIds: new Map() };
    const mergedSlots = project.composition.merged_slots!;
    for (const [index, assembly] of assemblies.entries()) {
      const modelIndex = index + 1;
      const item = project.items[index]!;
      const slotMapping = project.sourceSlotMappings.get(String(index))!;
      const buildTransform = this.sourceBuildTransform(item, assembly, project.buildTransforms?.[index] ?? null);
      const [originX, originY] = project.plateOrigins[index] ?? [0, 0];
      const previewTransform = [...buildTransform];
      previewTransform[9]! -= originX;
      previewTransform[10]! -= originY;
      const [meshIds, faceCount] = await this.queueSourceMeshes(
        builder, item, assembly, materialMappings[index]!, project.coreLayout, uuid4,
        {
          renderer: plateRenderers[index] ?? renderer,
          transform: previewTransform,
          identifyId: modelIndex,
          slotColors: new Map(Array.from(slotMapping, ([source, target]) => [
            source, pyStr(mergedSlots[target]!.preview_color),
          ])),
        },
      );
      const name = item.sourceFilename || `object_${modelIndex}`;
      const groupId = project.coreLayout
        ? builder.addComponentObject(name, meshIds.map((objectId, meshIndex) => ({
          objectId, transform: parseTransformMatrix(assembly.componentTransforms[meshIndex]!),
        })))
        : builder.addProductionGroup(name, meshIds, assembly.sourceAssemblyUuid || uuid4());
      geometry.assemblyIds.set(modelIndex, groupId);
      geometry.models.push(this.buildSourceModelInput(
        item, assembly, modelIndex, groupId, meshIds, faceCount, buildTransform,
        slotMapping, mergedSlots.length,
      ));
      geometry.summaryObjects.push({
        model_index: modelIndex, name, bbox: transformedAssemblyBbox(assembly, buildTransform),
      });
    }
    return geometry;
  }

  /** Map each source base-material group onto the selected output palette. */
  private queueMaterialGroups(
    builder: DocumentBuilder, assemblies: readonly SourceAssembly[], sourceMaterials: readonly SourceMaterial[],
    sourceSlotMappings: ReadonlyMap<string, ReadonlyMap<number, number>>,
  ): BaseMaterialMapping[] {
    const paletteNames = sourceMaterials.map((material) => pyStr(pyGetItem(material, "name")));
    const [exactPalette, normalizedPalette] = uniqueNameIndexes(paletteNames);
    const globalGroup = sourceMaterials.length === 0 ? null : builder.addBaseMaterialGroup(
      sourceMaterials.map((material, index) => ({
        name: paletteNames[index]!, color: colorFromHex(pyStr(pyGetItem(material, "colour"))),
      })),
    );
    return assemblies.map((assembly, assemblyIndex) => {
      const idsBySource = new Map<string, number>();
      const indexesBySource = new Map<string, Map<number, number>>();
      const namesBySource = new Map<string, readonly string[]>();
      const explicitSlots = sourceSlotMappings.get(String(assemblyIndex));
      for (const group of assembly.baseMaterialGroups) {
        const sourceId = group.get("id");
        const materials = group.findAll(core("base")).map((material) => ({
          name: material.get("name") || "", color: colorFromHex(material.get("displaycolor") || "#FFFFFFFF"),
        }));
        const targetId = globalGroup ?? builder.addBaseMaterialGroup(materials);
        if (sourceId === undefined) continue;
        idsBySource.set(sourceId, targetId);
        const names = materials.map(({ name }) => name);
        namesBySource.set(sourceId, names);
        if (globalGroup === null) continue;
        const [exactSource, normalizedSource] = uniqueNameIndexes(names);
        const resolved = new Map<number, number>();
        names.forEach((name, index) => {
          let target: number | undefined;
          if (explicitSlots?.has(index)) {
            target = explicitSlots.get(index)!;
            if (!Number.isInteger(target) || target < 0 || target >= paletteNames.length) {
              throw new MergedWriteError(
                `Invalid source slot mapping for base material (group_id=${pyRepr(sourceId)}, index=${index}, ` +
                  `name=${pyRepr(name)}, target=${pyRepr(target)}, palette_size=${paletteNames.length})`,
              );
            }
          } else {
            if (exactSource.has(name)) target = exactPalette.get(name);
            const normalized = pyCasefold(pyStrip(name));
            if (target === undefined && normalizedSource.has(normalized)) target = normalizedPalette.get(normalized);
          }
          if (target !== undefined) resolved.set(index, target);
        });
        indexesBySource.set(sourceId, resolved);
      }
      return new BaseMaterialMapping(idsBySource, globalGroup === null ? null : indexesBySource, namesBySource);
    });
  }

  /** Preserve one source's meshes, material properties and component identity. */
  private async queueSourceMeshes(
    builder: DocumentBuilder, item: MergedItem, assembly: SourceAssembly,
    materials: BaseMaterialMapping, coreLayout: boolean, uuid4: () => string, preview: SourcePreview,
  ): Promise<[meshIds: number[], faceCount: number]> {
    const meshIds: number[] = new Array<number>(assembly.meshes.length).fill(0);
    let faceCount = 0;
    await visitSourceMeshes(item, assembly, (index, mesh, object) => {
      const { vertices, faces } = object;
      faceCount += faces.length / 3;
      const sourcePid = object.attributes.get("pid");
      const sourcePindex = object.attributes.get("pindex");
      if (preview.renderer !== null) {
        const component = parseTransformMatrix(assembly.componentTransforms[index]!);
        const colorHex = preview.slotColors.get(Number(pyInt(sourcePindex || "0"))) ?? "#808080";
        preview.renderer.addMesh(
          vertices, faces, previewColor(colorHex), preview.identifyId, combineTransforms(component, preview.transform),
        );
      }
      const pid = mapBaseMaterialId(sourcePid, materials.groupIds);
      let defaultIndex: number | null = null;
      const triangleProperties = object.triangleProperties((ownPid, values) => {
        defaultIndex ??= Number(pyInt(sourcePindex || "0"));
        const trianglePid = ownPid || sourcePid;
        const result = [
          mapBaseMaterialId(trianglePid, materials.groupIds) || 0,
          ...values.map((value) => materials.propertyIndex(trianglePid, value || defaultIndex!)),
        ];
        if (!result.every(isUint32)) throw new PyTypeError(TRIANGLE_PROPERTY_ERROR);
        return result;
      });

      let name = object.attributes.get("name");
      if (!name && index < item.slots.length) name = item.slots[index]!.slotName;
      const pindex = sourcePindex === undefined ? null : materials.propertyIndex(sourcePid, sourcePindex);
      if (pindex !== null && !isUint32(pindex)) throw new PyTypeError(meshObjectError(pid !== null));
      // `Mesh.from_arrays` returns an empty mesh if either array is empty.
      const empty = vertices.length === 0 || faces.length === 0;
      const meshId = builder.addMeshObject(
        name || `mesh_${index}`, empty ? new Float32Array(0) : vertices, empty ? new Uint32Array(0) : faces,
        { pid, pindex, triangleProperties },
      );
      meshIds[index] = meshId;
      const partNumber = object.attributes.get("partnumber");
      if (partNumber) builder.setPartNumber(meshId, partNumber);
      for (const metadata of mesh.metadata) {
        builder.addObjectMetadata(
          meshId, pyGetItem(metadata, "name"), pyGetItem(metadata, "value"), pyGetItem(metadata, "type"),
        );
      }
      if (coreLayout) return;
      const objectUuid = object.attributes.get(prod("UUID"));
      if (objectUuid) builder.setObjectUuid(meshId, objectUuid);
      builder.setComponentTransform(meshId, parseTransformMatrix(assembly.componentTransforms[index]!));
      builder.setComponentUuid(meshId, assembly.componentUuids[index]! || uuid4());
    });
    return [meshIds, faceCount];
  }

  /** Place a piece on the same Z datum that its source layer ranges use. */
  private sourceBuildTransform(
    item: MergedItem, assembly: SourceAssembly, sourceTransform: Vector | null,
  ): number[] {
    const dz = assembly.sourceBuildTransform[11]!;
    if (sourceTransform !== null) {
      const transform = [...sourceTransform];
      // Lift film below the plate, and keep the logical height of backing-only pieces
      // whose optical cells start higher up.
      transform[11] = element(transform, 11) + (dz > 0 ? dz : 0);
      return transform;
    }
    return [1, 0, 0, 0, 1, 0, 0, 0, 1, item.txMm - assembly.minX, item.tyMm - assembly.minY, dz];
  }

  /** Describe source identities, slot projection and local Z ranges for Fat Cat. */
  private buildSourceModelInput(
    item: MergedItem, assembly: SourceAssembly, modelIndex: number, groupId: number,
    meshIds: readonly number[], faceCount: number, buildTransform: readonly number[],
    sourceMapping: ReadonlyMap<number, number>, outputSlotCount: number,
  ): JsonObject {
    const sourceSlotCount = toNumber(pyGetItem(assembly.sourceMetadata, "project_filament_count"));
    const request: JsonObject = {
      model_index: modelIndex,
      assembly_id: groupId,
      instance_id: "0",
      identify_id: String(modelIndex),
      source_assembly_id: assembly.sourceAssemblyId,
      source_model_index: assembly.sourceModelIndex,
      source_model_settings_xml: decodeUtf8(assembly.metadataParts.get("Metadata/model_settings.config")!),
      face_count: faceCount,
      parts: meshIds.map((meshId, index) => ({
        part_id: meshId, source_part_id: assembly.meshes[index]!.originalId,
      })),
      source_slot_output_indexes: Array.from(
        { length: sourceSlotCount }, (_, index) => sourceMapping.get(index) ?? outputSlotCount,
      ),
      output_slot_count: outputSlotCount,
    };
    if (sourceMapping.size === 0) throw new ValueError("min() iterable argument is empty");
    Object.assign(request, {
      default_slot_output_index: sourceMapping.get(0) ?? Math.min(...sourceMapping.values()),
      source_slots: item.slots.map((slot) => ({
        slot_id: slot.slotId,
        slot_name: slot.slotName,
        preview_color: slot.previewColor,
        material_id: slot.materialId,
      })),
      source_root_metadata: assembly.rootMetadata,
      transform: buildTransform.map(pyFloat),
      offset_mm: buildTransform.slice(9, 12).map(pyFloat),
    });
    const layerRanges = assembly.metadataParts.get(LAYER_RANGES_PATH);
    if (layerRanges !== undefined) request["source_layer_config_ranges_xml"] = decodeUtf8(layerRanges);
    return request;
  }

  /** Provide the final assembly and placement facts to the metadata composer. */
  private buildMergedMetadataRequest(
    metadataTarget: MetadataTarget, assemblies: readonly SourceAssembly[], outputPath: string,
    project: MergedExportProject, geometry: MergedGeometry, enableWipeTowerAutoPlacement: boolean,
  ): JsonObject {
    const wipeTowerPlacement = buildWipeTowerPlacementMetadataPayload(project.placement, {
      enabled: enableWipeTowerAutoPlacement, outputPath, printerId: project.printerId, slicer: project.slicer,
    });
    const defaults = pyGetItem(project.composition, "metadata_defaults") as JsonObject;
    const sliceInfo = assemblies[0]!.metadataParts.get("Metadata/slice_info.config");
    const request = buildMergedModelMetadataRequest({
      target: metadataTarget,
      objects: geometry.models,
      bedType: pyGetItem(defaults, "plate_value"),
      wipeTowerPlacement,
      sourceSliceInfoXml: sliceInfo === undefined ? null : decodeUtf8(sliceInfo),
    });
    request["output_options"] = { emit_lumina_merged_slots_json: true };
    if (pyBool(pyGetItem(defaults, "plate_summary"))) {
      const objects = geometry.summaryObjects;
      const edge = (index: number): number[] => objects.map((object) => object.bbox[index]!);
      const nozzles = pyGetItem(project.layout, "nozzle_diameters") as unknown[];
      if (nozzles.length === 0) throw new IndexError("list index out of range");
      request["component_inputs"]["plate_summary"] = {
        bbox_all: [pyMin(edge(0)), pyMin(edge(1)), pyMax(edge(2)), pyMax(edge(3))].map(pyFloat),
        objects: objects.map((object) => ({ ...object, bbox: object.bbox.map(pyFloat) })),
        filament_colors: project.composition.merged_slots!.map((slot) => slot.preview_color),
        layer_height: pyGetItem(project.layout, "layer_height"),
        nozzle_diameter: nozzles[0],
        bed_type: pyGetItem(defaults, "sidecar_bed_value"),
      };
    }
    return request;
  }

  /** Build previews of the final geometry. Source previews show their old layout, even for one input. */
  private async buildResourceBytes(
    metadataTarget: MetadataTarget, overrides: ReadonlyMap<string, Uint8Array> | null,
    renderer: PlatePreviewRenderer | null,
  ): Promise<Map<string, Uint8Array>> {
    const resources = new Map<string, Uint8Array>();
    if (renderer !== null) {
      const [top, pick] = renderer.pngBytes();
      resources.set("plate_main", top).set("plate_no_light", top).set("top_preview", top).set("pick_preview", pick);
    } else if ("top_preview" in metadataResourceSpecs(metadataTarget.slicerId)) {
      const cover = await new CoverThumbnailBuilder().build(null);
      const empty = buildEmptyPlatePreview();
      resources.set("plate_main", cover.plateMain).set("plate_no_light", cover.plateNoLight)
        .set("top_preview", empty).set("pick_preview", empty);
    }
    for (const [role, data] of overrides ?? []) resources.set(role, data);
    const plateMain = resources.get("plate_main");
    if (plateMain !== undefined) {
      const cover = await new CoverThumbnailBuilder().build(plateMain);
      resources.set("thumbnail_package", cover.thumbnail3mf);
      resources.set("thumbnail_middle", cover.thumbnailMiddle);
      resources.set("thumbnail_small", cover.thumbnailSmall);
      if ("plate_small" in metadataResourceSpecs(metadataTarget.slicerId)) {
        resources.set("plate_small", buildPlateSmallPreview(plateMain));
      }
    }
    return resources;
  }

  /** Apply Fat Cat's final build transforms to the queued assemblies. */
  private addBuildItems(
    builder: DocumentBuilder, metadata: ModelComposition, geometry: MergedGeometry,
    assemblies: readonly SourceAssembly[], coreLayout: boolean, uuid4: () => string,
  ): void {
    for (const buildItem of pyGetItem(metadata, "build_items") as NonNullable<ModelComposition["build_items"]>) {
      const modelIndex = buildItem.model_index;
      builder.addBuildItem(geometry.assemblyIds.get(modelIndex)!, {
        transform: splitSpaces(buildItem.transform).map(pyFloatFromString),
        uuid: coreLayout ? "" : assemblies[modelIndex - 1]!.sourceBuildItemUuid || uuid4(),
        attributes: buildItem.properties,
      });
    }
  }
}

/** `nozzle_size or (nozzle_diameters[0] if nozzle_diameters else None)`. */
function selectNozzle(nozzleSize: string | null, layout: JsonObject): unknown {
  if (nozzleSize) return nozzleSize;
  const nozzles = pyGetItem(layout, "nozzle_diameters") as unknown[] | null;
  return nozzles && nozzles.length > 0 ? nozzles[0] : null;
}

export const MergedBambu3MFWriter = MergedSlicer3MFWriter;
