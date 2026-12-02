// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (_union_run_group_geometries,
// _concatenate_meshes_fast, VectorProcessor.build_mesh, _build_backing_cavity_slabs, _build_channel_runs,
// _extrude_spatial_geometry_group, _run_length_extrude, _materialize_vector_slabs,
// _add_double_sided_layers, _fix_coordinates, _build_face_up_coating_slabs, _centered_mm_to_vector_coords,
// _build_vector_fridge_magnet_outline, _build_vector_fridge_cavity_specs, _build_relief_meshes) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Block B of the vector flow: extrude an analysed SVG into one mesh per material.
 *
 * Ported: the single- and double-sided paths, 5-Color Extended face-up layers, the
 * uniform backing with fridge-magnet cavities, relief (colour and heightmap heights),
 * coating and the scene assembly.
 *
 * Differences from the original, none of which reaches the mesh:
 * - Process RSS is not available in browsers: the memory fields record 0.
 * - Diagnostic logs are left out. `progress_fn` was unused upstream and is not taken.
 * - The run counts of auxiliary slabs (`auxiliary_run_count`) and the
 *   `auxiliary_geometries` view are computed upstream but never read, so they are not.
 */

import { PyTypeError, ValueError } from "../../engine/errors.ts";
import type { TaskContext } from "../../engine/tasks.ts";
import { pyRoundInt } from "../../lib/py_builtins.ts";
import { Scene, Trimesh } from "../../lib/trimesh.ts";
import { concatenate } from "../../lib/trimesh_ops.ts";
import {
  BaseGeometry, type Geometry, type MaybeGeometry, Point, ShapelyError, box, difference, disjointSubsetUnionAll,
  getNumCoordinates, getPrecision, intersection, makeValidIfNeeded, unionAll,
} from "../../wasm/geos.ts";
import * as svgCore from "../../wasm/svg_core.ts";
import { LayeredCoordinateDomain } from "../layered_coordinate_domain.ts";
import type { ExportMaterial } from "../export_materials.ts";
import { loadAndProcess } from "../heightmap_loader.ts";
import { resolveCoatingHeightMm, resolveLayerHeightMm } from "../print_layers.ts";
import {
  PRINT_GRID_KEY, type PrintGridKernel, type PrintSlab, SvgCoordinateDomain, preparePrintSlabs,
  projectPrintRegions, shouldMirrorVectorExport,
} from "../svg_coordinate_domain.ts";
import {
  type VectorLayerGeometryPolicy, type VectorSlab, buildVectorLayeredVolume, resolveVectorWriterGridMm,
} from "../vector_layer_geometry.ts";
import { type MaterialMeshes, type MaterialSlabs, materializeMaterialMeshes } from "../vector_material_meshing.ts";
import { transformLayeredMesh } from "../vector_mesh_spill.ts";
import type { MatchedShape, VectorAnalysis } from "./analysis.ts";
import { extractPolygonal } from "./legacy_geometry.ts";
import { type VectorProcessor, VectorNotPortedError } from "./processor.ts";

export const BASE_COLOR_GAP_MM = 0.005;

/** The structure plan of vector_structure.py, which legacysvg ports; only what is read here. */
export interface StructurePlan {
  body: Geometry;
  envelope: Geometry;
  outline: Geometry;
  inUnits(geometry: Geometry, mmPerUnit: number): Geometry;
}
export type ResolveStructurePlan = (analysis: VectorAnalysis, outlineWidthMm: number) => StructurePlan;

/** Until legacysvg ports `vector_structure.resolve_structure_plan`. */
const resolveStructurePlanNotPorted: ResolveStructurePlan = () => {
  throw new VectorNotPortedError("vector_structure.resolve_structure_plan is not ported yet (legacysvg)");
};

export interface BuildMeshOptions {
  structureMode?: string;
  backingColorId?: unknown;
  enableRelief?: unknown;
  heightMode?: unknown;
  colorHeightMap?: Record<string, unknown> | null;
  heightmapPath?: string | null;
  heightmapMaxHeight?: unknown;
  /** lumina-svg-core functions for the print projection; by default the WebAssembly module, which must be initialized. */
  kernel?: PrintGridKernel;
  /** The running compute task, to build materials in parallel Workers. Without it they are built here. */
  context?: Pick<TaskContext, "threads" | "map" | "checkCancelled">;
  /** `vector_structure.resolve_structure_plan`. */
  resolveStructurePlan?: ResolveStructurePlan;
}

interface SlotSlabs extends MaterialSlabs {
  slabs: VectorSlab[];
}
type SlabsBySlot = Map<string, SlotSlabs>;

/** Union run-group geometries using the sparse-geometry fast path. */
export function unionRunGroupGeometries(geometries: readonly Geometry[]): Geometry {
  const precisions = new Set(geometries.map((geometry) => getPrecision(geometry)));
  const [first] = precisions;
  if (precisions.size === 1 && first! > 0) return unionAll(geometries, first);
  try {
    return disjointSubsetUnionAll(geometries);
  } catch (error) {
    // VECTOR_HANDLED_ERRORS: fall back to the plain union.
    if (!(error instanceof ShapelyError || error instanceof ValueError || error instanceof PyTypeError)) throw error;
  }
  return unionAll(geometries);
}

/** Concatenate meshes as one object without retaining legacy leaf ranges. */
export function concatenateMeshesFast(meshes: readonly (Trimesh | null)[]): Trimesh {
  const items = meshes.filter((mesh): mesh is Trimesh => mesh !== null);
  if (items.length === 0) return new Trimesh(new Float64Array(0), new Uint32Array(0));
  const joined = concatenate(items);
  return new Trimesh(joined.vertices, joined.faces);
}

/** Build contiguous layer runs grouped by channel: channel -> [start, end] (inclusive). */
export function buildChannelRuns(
  recipe: readonly number[], layersToUse: number, numChannels: number,
): Map<number, [number, number][]> {
  const runsByChannel = new Map<number, [number, number][]>();
  if (layersToUse <= 0) return runsByChannel;
  let runStart = 0;
  let runChannel: number | null = Math.trunc(recipe[0]!);
  for (let z = 1; z <= layersToUse; z += 1) {
    const currentChannel = z < layersToUse ? Math.trunc(recipe[z]!) : null;
    if (currentChannel !== runChannel) {
      if (runChannel !== null && runChannel >= 0 && runChannel < numChannels) {
        let runs = runsByChannel.get(runChannel);
        if (runs === undefined) runsByChannel.set(runChannel, (runs = []));
        runs.push([runStart, z - 1]);
      }
      runStart = z;
      runChannel = currentChannel;
    }
  }
  return runsByChannel;
}

export interface BackingSlab extends PrintSlab {
  z_offset: number;
  height: number;
  kind: "full" | "outer_shell" | "cavity_band" | "inner_backing";
}

export interface CavitySpec {
  geometry?: MaybeGeometry;
  depth_mm?: number | null;
}

/** Python `round(value, 6)` for the cut positions. */
function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  // toFixed rounds half away from zero on the decimal text; Python rounds the exact
  // binary value, which agrees except for exact ties, which the cut sums do not produce.
  return rounded === 0 ? 0 : rounded;
}

/** Split backing into full-shell, cavity and inner slabs without mesh booleans. */
export function buildBackingCavitySlabs(
  backingSil: MaybeGeometry, backingZStart: number, backingHeight: number, cavitySpecs: readonly CavitySpec[] | null,
  outerSide: "high" | "low" = "high", shellThicknessMm = 0.4,
): BackingSlab[] {
  if (backingSil === null || backingSil.isEmpty || backingHeight <= 0) return [];
  const full = (): BackingSlab[] =>
    [{ geometry: backingSil, z_offset: backingZStart, height: backingHeight, kind: "full" }];
  if (shellThicknessMm <= 0 || shellThicknessMm >= backingHeight) return full();

  const depth = (spec: CavitySpec): number => Number(spec.depth_mm ?? 0.0) || 0.0;
  const validSpecs = (cavitySpecs ?? []).filter((spec) =>
    spec.geometry !== null && spec.geometry !== undefined && !spec.geometry.isEmpty
    && depth(spec) > 0.0 && depth(spec) + shellThicknessMm <= backingHeight + 1e-9);
  if (validSpecs.length === 0) return full();

  const cuts = [0.0, shellThicknessMm, backingHeight];
  for (const spec of validSpecs) cuts.push(Math.min(backingHeight, shellThicknessMm + depth(spec)));
  const cutPositions = [...new Set(cuts.map(round6))].sort((a, b) => a - b);

  const slabs: BackingSlab[] = [];
  for (let index = 0; index + 1 < cutPositions.length; index += 1) {
    const inwardStart = cutPositions[index]!;
    const inwardEnd = cutPositions[index + 1]!;
    const bandHeight = inwardEnd - inwardStart;
    if (bandHeight <= 1e-9) continue;

    let bandGeom: Geometry;
    let bandKind: BackingSlab["kind"];
    if (inwardStart < shellThicknessMm - 1e-9) {
      bandGeom = backingSil;
      bandKind = "outer_shell";
    } else {
      const activeGeoms = validSpecs
        .filter((spec) => shellThicknessMm + depth(spec) > inwardStart + 1e-9)
        .map((spec) => spec.geometry!);
      let band: Geometry | null;
      if (activeGeoms.length > 0) {
        const cavityUnion = extractPolygonal(makeValidIfNeeded(unionAll(activeGeoms)));
        band = cavityUnion !== null ? difference(backingSil, cavityUnion, getPrecision(backingSil)) : backingSil;
        bandKind = "cavity_band";
      } else {
        band = backingSil;
        bandKind = "inner_backing";
      }
      band = extractPolygonal(makeValidIfNeeded(band));
      if (band === null || band.isEmpty) continue;
      bandGeom = band;
    }
    const zOffset = outerSide === "high"
      ? backingZStart + (backingHeight - inwardEnd)
      : backingZStart + inwardStart;
    slabs.push({ geometry: bandGeom, z_offset: zOffset, height: bandHeight, kind: bandKind });
  }
  // Python's sort is stable, as is Array.prototype.sort.
  slabs.sort((a, b) => a.z_offset - b.z_offset);
  return slabs;
}

/** Build one auxiliary mesh leaf through canonical spatial groups. */
export function extrudeSpatialGeometryGroup(
  geometry: Geometry,
  options: { height: number; zOffset: number; scale: number; geometryPolicy?: VectorLayerGeometryPolicy | null },
): Trimesh {
  const mesh = buildVectorLayeredVolume(
    [{ geometry, height: options.height, z_offset: options.zOffset }],
    { scaleMmPerSvgUnit: options.scale, policy: options.geometryPolicy ?? null },
  );
  if (mesh === null) throw new ValueError("Vector auxiliary geometry produced no printable group");
  return mesh;
}

interface RunLengthOptions {
  matchedShapes: readonly MatchedShape[];
  numLayers: number;
  layerH: number;
  numChannels: number;
  slotNames: readonly string[];
  faceUp?: boolean;
  opticalZBase?: number;
}

/**
 * `_run_length_extrude` with `defer_materialization=True`, the only form build_mesh
 * uses: collect each material's runs as slabs, keyed by slot name in insertion order.
 */
export function runLengthSlabs(options: RunLengthOptions): SlabsBySlot {
  const { matchedShapes, numLayers, layerH, numChannels, slotNames, faceUp = false, opticalZBase = 0.0 } = options;
  // Group shapes by (channel, run) before canonical preparation.
  const runGroups = new Map<string, { channel: number; start: number; end: number; geometries: Geometry[] }>();
  const printGridShape = matchedShapes.find((item) => PRINT_GRID_KEY in item);
  const printGridMm = printGridShape === undefined ? null : Number(printGridShape[PRINT_GRID_KEY]);

  for (const item of matchedShapes) {
    const geom = ("print_geometry" in item ? item.print_geometry : item.geometry) as MaybeGeometry | undefined;
    const { recipe } = item;
    if (geom === null || geom === undefined || geom.isEmpty) continue;
    const layersToUse = Math.min(numLayers, recipe.length);
    for (const [channel, runs] of buildChannelRuns(recipe, layersToUse, numChannels)) {
      if (channel >= slotNames.length) continue; // dropped by the slot guard
      for (const [start, end] of runs) {
        const key = `${channel},${start},${end}`;
        let group = runGroups.get(key);
        if (group === undefined) runGroups.set(key, (group = { channel, start, end, geometries: [] }));
        group.geometries.push(geom);
      }
    }
  }

  const slabsBySlot: SlabsBySlot = new Map();
  for (const { channel, start, end, geometries } of runGroups.values()) {
    const slotName = slotNames[channel]!;
    let entry = slabsBySlot.get(slotName);
    if (entry === undefined) slabsBySlot.set(slotName, (entry = { slabs: [], mat_id: channel }));

    const sources = geometries.filter((geometry) => geometry !== null && !geometry.isEmpty);
    const runGeometry = unionRunGroupGeometries(sources);
    if (runGeometry === null || runGeometry.isEmpty) continue;

    let zBottom: number;
    let height: number;
    if (faceUp) {
      const invStart = (numLayers - 1) - end;
      const invEnd = (numLayers - 1) - start;
      zBottom = opticalZBase + invStart * layerH;
      height = (invEnd - invStart + 1) * layerH;
    } else {
      zBottom = start * layerH;
      height = (end - start + 1) * layerH;
    }
    entry.slabs.push({
      geometry: runGeometry,
      z_offset: zBottom,
      height,
      ...(printGridMm !== null ? { [PRINT_GRID_KEY]: printGridMm } : {}),
    });
  }
  return slabsBySlot;
}

/** Mirror colour layers above the backing for double-sided mode (deferred slabs). */
export function addDoubleSidedLayers(
  options: Omit<RunLengthOptions, "faceUp" | "opticalZBase"> & { topZStart: number }, slabsBySlot: SlabsBySlot,
): void {
  const top = runLengthSlabs({ ...options, faceUp: true, opticalZBase: options.topZStart });
  for (const [slotName, data] of top) {
    let target = slabsBySlot.get(slotName);
    if (target === undefined) slabsBySlot.set(slotName, (target = { slabs: [], mat_id: data.mat_id }));
    target.slabs.push(...data.slabs);
  }
}

/** Python `float(value)` for the numeric inputs of the relief and magnet helpers; null when it would raise. */
function pyFloat(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string") {
    const text = value.trim();
    if (/^[+-]?(nan|inf(inity)?)$/i.test(text)) return /nan/i.test(text) ? NaN : text.startsWith("-") ? -Infinity : Infinity;
    if (/^[+-]?(\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(e[+-]?\d+)?$/i.test(text) && !/__|_\.|\._|^_|_$/.test(text)) {
      return Number(text.replaceAll("_", ""));
    }
  }
  return null;
}

/** `float(x or 0.0)` of the fridge-magnet fields. */
const magnetNumber = (value: unknown): number => {
  if (value === null || value === undefined || value === 0 || value === "" || value === false) return 0.0;
  const number = pyFloat(value);
  if (number === null) throw new ValueError(`could not convert string to float: ${JSON.stringify(value)}`);
  return number;
};

/** Convert centred preview-space mm into normalized vector coordinates. */
export function centeredMmToVectorCoords(
  centerXMm: unknown, centerYMm: unknown, bbox: readonly number[], scaleFactor: number,
): [number, number] {
  if (scaleFactor <= 0) throw new ValueError("scale_factor must be positive");
  const [minX, minY, width, height] = bbox as [number, number, number, number];
  return [
    minX + width / 2.0 + magnetNumber(centerXMm) / scaleFactor,
    minY + height / 2.0 - magnetNumber(centerYMm) / scaleFactor,
  ];
}

export type FridgeMagnet = Record<string, unknown>;

/** Build one fridge-magnet footprint in normalized vector polygon space. */
export function buildVectorFridgeMagnetOutline(
  magnet: FridgeMagnet, bbox: readonly number[], scaleFactor: number,
): Geometry | null {
  const [centerX, centerY] = centeredMmToVectorCoords(magnet.center_x_mm ?? 0.0, magnet.center_y_mm ?? 0.0, bbox, scaleFactor);
  const shape = String(magnet.shape || "").toLowerCase();
  if (shape === "round") {
    const diameterMm = magnetNumber(magnet.diameter_mm);
    if (diameterMm <= 0) return null;
    return new Point(centerX, centerY).buffer((diameterMm / 2.0) / scaleFactor, { quadSegs: 32 });
  }
  if (shape === "rect") {
    const widthMm = magnetNumber(magnet.width_mm);
    const heightMm = magnetNumber(magnet.height_mm);
    if (widthMm <= 0 || heightMm <= 0) return null;
    const halfWidth = (widthMm / 2.0) / scaleFactor;
    const halfHeight = (heightMm / 2.0) / scaleFactor;
    return box(centerX - halfWidth, centerY - halfHeight, centerX + halfWidth, centerY + halfHeight);
  }
  return null;
}

/** Build clipped cavity footprint geometries with per-magnet depths. */
export function buildVectorFridgeCavitySpecs(
  backingSil: MaybeGeometry, fridgeMagnets: readonly unknown[], bbox: readonly number[], scaleFactor: number,
  backingHeight: number, shellThicknessMm = 0.4,
): CavitySpec[] {
  if (fridgeMagnets.length === 0 || backingSil === null || backingSil.isEmpty) return [];
  const [x0, y0, x1, y1] = backingSil.bounds;
  const backingBbox = [x0, y0, x1 - x0, y1 - y0];
  const specs: CavitySpec[] = [];
  for (const magnet of fridgeMagnets as FridgeMagnet[]) {
    const depthMm = magnetNumber(magnet.thickness_mm);
    if (depthMm <= 0 || depthMm + shellThicknessMm > backingHeight + 1e-9) continue;
    const footprint = buildVectorFridgeMagnetOutline(magnet, backingBbox, scaleFactor);
    if (footprint === null || footprint.isEmpty) continue;
    let clipped: Geometry | null;
    try {
      clipped = intersection(backingSil, footprint, getPrecision(backingSil));
    } catch (error) {
      if (!isHandledError(error)) throw error;
      clipped = footprint;
    }
    clipped = extractPolygonal(makeValidIfNeeded(clipped));
    if (clipped === null || clipped.isEmpty) continue;
    specs.push({ geometry: clipped, depth_mm: depthMm });
  }
  return specs;
}

/** VECTOR_HANDLED_ERRORS as far as GEOS and the helpers here raise them. */
const isHandledError = (error: unknown): boolean =>
  error instanceof ShapelyError || error instanceof ValueError || error instanceof PyTypeError;

/** Cover each part of the artwork at its highest occupied layer. */
export function buildFaceUpCoatingSlabs(
  surfaceSlabs: readonly VectorSlab[], structure: StructurePlan,
  options: {
    layerHeightMm: number; coatingHeightMm: number; outlineTopMm: number; scaleFactor: number;
    printGridMm: number | null; kernel: PrintGridKernel;
  },
): VectorSlab[] {
  const { layerHeightMm, coatingHeightMm, outlineTopMm, scaleFactor, printGridMm, kernel } = options;
  const envelope: PrintSlab = { geometry: structure.inUnits(structure.envelope, scaleFactor) };
  const bodySlabs: VectorSlab[] = [...surfaceSlabs];
  if (!structure.outline.isEmpty) {
    bodySlabs.push({ geometry: structure.inUnits(structure.outline, scaleFactor), z_offset: 0.0, height: outlineTopMm });
  }
  if (printGridMm !== null) {
    preparePrintSlabs([envelope, ...bodySlabs] as PrintSlab[], { kernel, mmPerUnit: scaleFactor, gridMm: printGridMm });
  }

  const roofLayers = new Map<number, Geometry[]>();
  for (const slab of bodySlabs) {
    const geometry = slab.geometry!;
    if (geometry.isEmpty) continue;
    const roofLayer = pyRoundInt((Number(slab.z_offset) + Number(slab.height)) / layerHeightMm);
    let list = roofLayers.get(roofLayer);
    if (list === undefined) roofLayers.set(roofLayer, (list = []));
    list.push(geometry);
  }

  const coatingSlabs: VectorSlab[] = [];
  let remaining = envelope.geometry;
  const precision = getPrecision(remaining);
  for (const roofLayer of [...roofLayers.keys()].sort((a, b) => b - a)) {
    const roof = unionRunGroupGeometries(roofLayers.get(roofLayer)!);
    const covered = extractPolygonal(intersection(remaining, roof, precision));
    if (covered === null) continue;
    coatingSlabs.push({
      geometry: covered,
      z_offset: roofLayer * layerHeightMm,
      height: coatingHeightMm,
      ...(printGridMm !== null ? { [PRINT_GRID_KEY]: printGridMm } : {}),
    });
    remaining = difference(remaining, covered, precision);
    if (remaining.isEmpty) break;
  }
  return coatingSlabs;
}

/** Normalized colour-height keys of the relief: `#rrggbb` to a positive finite height. */
function normalizedHeights(colorHeightMap: Record<string, unknown> | null): Map<string, number> {
  const heights = new Map<string, number>();
  for (const [rawKey, rawHeight] of Object.entries(colorHeightMap ?? {})) {
    let key = String(rawKey).trim().toLowerCase();
    if (!key.startsWith("#")) key = `#${key}`;
    const height = pyFloat(rawHeight);
    if (height === null) continue;
    if (Number.isFinite(height) && height > 0) heights.set(key, height);
  }
  return heights;
}

const hexColor = (rgb: unknown): string => {
  try {
    const values = rgb as ArrayLike<unknown>;
    const parts = [0, 1, 2].map((index) => {
      const value = values[index];
      if (typeof value !== "number" || !Number.isFinite(value)) throw new PyTypeError("not a number");
      const int = Math.trunc(value);
      return int < 0 ? `-${(-int).toString(16).padStart(2, "0")}` : int.toString(16).padStart(2, "0");
    });
    return `#${parts.join("")}`;
  } catch {
    return "";
  }
};

/** The first truthy colour of a matched shape, as `item.get(a) or item.get(b) or ...` upstream. */
const heightColor = (item: Record<string, unknown>): unknown => {
  for (const key of ["height_identity_rgb", "matched_rgb", "color"]) {
    const value = item[key] as ArrayLike<unknown> | undefined | null;
    if (value !== undefined && value !== null && value.length > 0) return value;
  }
  return [];
};

interface ReliefOptions extends RunLengthOptions {
  scaleFactor: number;
  backingColorId: unknown;
  defaultHeightMm: number;
  heightMode: unknown;
  colorHeightMap: Record<string, unknown> | null;
  heightmapPath: string | null;
  heightmapMaxHeight: unknown;
  bbox: readonly number[];
  enableFridgeMagnet: boolean;
  fridgeMagnets: readonly unknown[];
  mergeBackingIntoMaterial: boolean;
  geometryPolicy: VectorLayerGeometryPolicy;
  surfaceSlabs: VectorSlab[] | null;
  kernel: PrintGridKernel;
  context?: BuildMeshOptions["context"];
}

/**
 * Extrude existing SVG regions at configured heights. Relief only changes each
 * region's backing depth and optical Z offset; it never rasterizes the colour geometry.
 */
export async function buildReliefMeshes(options: ReliefOptions): Promise<Map<string, MaterialMeshes>> {
  const { matchedShapes, numLayers, layerH, numChannels, slotNames, scaleFactor, bbox, geometryPolicy } = options;
  const printGridShape = matchedShapes.find((item) => PRINT_GRID_KEY in item);
  const printGridMm = printGridShape === undefined ? null : Number(printGridShape[PRINT_GRID_KEY]);
  const geometryScale = printGridMm !== null ? printGridMm : scaleFactor;
  const geometryBbox = bbox.map((value) => value * scaleFactor / geometryScale);
  const heights = normalizedHeights(options.colorHeightMap);

  const resolvedHeightMode = String(options.heightMode || "color").toLowerCase();
  let sampled: { matrix: Float32Array; width: number; height: number } | null = null;
  if (resolvedHeightMode === "heightmap") {
    if (!options.heightmapPath) throw new ValueError("Native SVG heightmap relief requires heightmap_path");
    const bboxWidth = bbox[2]!;
    const bboxHeight = bbox[3]!;
    if (bboxWidth <= 0 || bboxHeight <= 0) throw new ValueError("Native SVG relief requires a positive SVG bounding box");
    const sampleWidth = Math.max(2, Math.min(1600, pyRoundInt(bboxWidth * scaleFactor * 4.0)));
    const sampleHeight = Math.max(2, Math.min(1600, pyRoundInt(sampleWidth * bboxHeight / bboxWidth)));
    const maximum = options.heightmapMaxHeight ? pyFloat(options.heightmapMaxHeight) : options.defaultHeightMm;
    if (maximum === null) throw new ValueError(`could not convert string to float: ${JSON.stringify(options.heightmapMaxHeight)}`);
    const result = await loadAndProcess({
      heightmapPath: String(options.heightmapPath), targetW: sampleWidth, targetH: sampleHeight,
      maxReliefHeight: maximum, baseThickness: options.defaultHeightMm,
    });
    if (!result.success) throw new ValueError(String(result.error || "Heightmap processing failed"));
    sampled = { matrix: result.height_matrix!, width: sampleWidth, height: sampleHeight };
  } else if (resolvedHeightMode !== "color") {
    throw new ValueError(`Unsupported native SVG relief height mode: ${pyStr(options.heightMode)}`);
  }

  const minimumTotalLayers = Math.max(1, Math.trunc(numLayers)) + 1;
  const defaultBackingLayers = Math.max(1, pyRoundInt(Math.max(options.defaultHeightMm, layerH) / layerH));
  const defaultTotalLayers = Math.max(minimumTotalLayers, defaultBackingLayers + Math.trunc(numLayers));
  const opticalGroups = new Map<string, { key: [number, number, number, number]; geometries: Geometry[] }>();
  const backingGroups = new Map<number, Geometry[]>();

  for (const item of matchedShapes) {
    const sourceGeometry = item.geometry as MaybeGeometry;
    const geometry = ("print_geometry" in item ? item.print_geometry : sourceGeometry) as MaybeGeometry | undefined;
    const recipe = (item.recipe ?? []).map((value) => Math.trunc(value));
    if (geometry === null || geometry === undefined || geometry.isEmpty || recipe.length === 0) continue;
    const colorKey = hexColor(heightColor(item));
    let requestedHeight: number | undefined;
    if (sampled !== null) {
      const point = sourceGeometry!.representativePoint();
      const [px, py] = point.coords[0]!;
      const xRatio = (px - bbox[0]!) / bbox[2]!;
      const yRatio = (py - bbox[1]!) / bbox[3]!;
      const clip = (value: number, size: number) => Math.min(Math.max(pyRoundInt(value * (size - 1)), 0), size - 1);
      const sampleX = clip(xRatio, sampled.width);
      const sampleY = clip(yRatio, sampled.height);
      requestedHeight = sampled.matrix[sampleY * sampled.width + sampleX]!;
    } else {
      requestedHeight = heights.get(colorKey);
    }
    const totalLayers = requestedHeight === undefined
      ? defaultTotalLayers
      : Math.max(minimumTotalLayers, Math.ceil(requestedHeight / layerH));

    const backingLayers = totalLayers - Math.trunc(numLayers);
    let backing = backingGroups.get(backingLayers);
    if (backing === undefined) backingGroups.set(backingLayers, (backing = []));
    backing.push(geometry);
    const layersToUse = Math.min(Math.trunc(numLayers), recipe.length);
    for (const [channel, runs] of buildChannelRuns(recipe, layersToUse, Math.trunc(numChannels))) {
      if (channel >= slotNames.length) continue;
      for (const [runStart, runEnd] of runs) {
        const id = `${totalLayers},${channel},${runStart},${runEnd}`;
        let group = opticalGroups.get(id);
        if (group === undefined) opticalGroups.set(id, (group = { key: [totalLayers, channel, runStart, runEnd], geometries: [] }));
        group.geometries.push(geometry);
      }
    }
  }

  const layers = Math.trunc(numLayers);
  const slabsBySlot: SlabsBySlot = new Map();
  for (const { key: [totalLayers, channel, runStart, runEnd], geometries } of opticalGroups.values()) {
    const invertedStart = (layers - 1) - runEnd;
    const invertedEnd = (layers - 1) - runStart;
    const slotName = slotNames[channel]!;
    let entry = slabsBySlot.get(slotName);
    if (entry === undefined) slabsBySlot.set(slotName, (entry = { slabs: [], mat_id: channel }));
    const merged = unionRunGroupGeometries(geometries);
    if (merged === null || merged.isEmpty) continue;
    entry.slabs.push({
      geometry: merged,
      height: (invertedEnd - invertedStart + 1) * layerH,
      z_offset: (totalLayers - layers + invertedStart) * layerH,
      ...(printGridMm !== null ? { [PRINT_GRID_KEY]: printGridMm } : {}),
    });
  }

  let resolvedBackingMatId = 0;
  const backingCandidate = pyInt(options.backingColorId);
  if (backingCandidate >= 0 && backingCandidate < slotNames.length) resolvedBackingMatId = backingCandidate;
  const backingName = options.mergeBackingIntoMaterial && slotNames.length > 0 ? slotNames[resolvedBackingMatId]! : "Board";
  const backingVolumeSlabs: BackingSlab[] = [];
  const fullBackingSil = unionRunGroupGeometries([...backingGroups.values()].flat());
  let cavitySpecs: CavitySpec[] = [];
  if (options.enableFridgeMagnet && !fullBackingSil.isEmpty) {
    const maximumBackingHeight = Math.max(0, ...backingGroups.keys()) * layerH;
    cavitySpecs = buildVectorFridgeCavitySpecs(
      fullBackingSil, options.fridgeMagnets, geometryBbox, geometryScale, maximumBackingHeight,
    );
  }
  for (const [backingLayers, geometries] of backingGroups) {
    const merged = unionRunGroupGeometries(geometries);
    const groupCavitySpecs: CavitySpec[] = [];
    for (const spec of cavitySpecs) {
      const overlap = intersection(merged, spec.geometry!, getPrecision(merged));
      const clipped = extractPolygonal(getPrecision(merged) > 0 ? overlap : makeValidIfNeeded(overlap));
      if (clipped !== null && !clipped.isEmpty) groupCavitySpecs.push({ geometry: clipped, depth_mm: spec.depth_mm });
    }
    backingVolumeSlabs.push(...buildBackingCavitySlabs(
      merged, 0.0, backingLayers * layerH, groupCavitySpecs, "low",
    ));
  }
  if (printGridMm !== null) {
    preparePrintSlabs(backingVolumeSlabs, { kernel: options.kernel, mmPerUnit: geometryScale, gridMm: printGridMm });
  }
  if (options.surfaceSlabs !== null) {
    // The materializer empties its input lists. Keep the geometry for the coating plan.
    options.surfaceSlabs.push(...[...slabsBySlot.values()].flatMap((entry) => entry.slabs), ...backingVolumeSlabs);
  }
  const meshesBySlot = await materializeMaterialMeshes(slabsBySlot, {
    scaleFactor, geometryPolicy, context: options.context,
  });
  const boardMesh = buildVectorLayeredVolume(backingVolumeSlabs, { scaleMmPerSvgUnit: geometryScale, policy: geometryPolicy });
  if (boardMesh !== null && boardMesh.faceCount > 0) {
    let boardEntry = meshesBySlot.get(backingName);
    if (boardEntry === undefined) {
      meshesBySlot.set(backingName, (boardEntry = { meshes: [] as unknown as [Trimesh], mat_id: resolvedBackingMatId }));
    }
    (boardEntry.meshes as Trimesh[]).push(boardMesh);
    if (boardEntry.meshes.length > 1) boardEntry.meshes = [concatenateMeshesFast(boardEntry.meshes)];
  }
  return meshesBySlot;
}

/** Python `str()` of the height mode in the error message. */
const pyStr = (value: unknown): string => (value === null || value === undefined ? "None" : String(value));

/** Flip SVG's Y axis without translating writer-domain vertices. Use the returned mesh. */
export function fixCoordinates(mesh: Trimesh): Trimesh {
  return transformLayeredMesh(mesh, [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

const isEmptyGeometry = (geometry: unknown): boolean =>
  !(geometry instanceof BaseGeometry) || geometry.isEmpty;

/** `VectorProcessor.build_mesh`: extrude analysed vector shapes into one mesh per material slot. */
export async function buildMesh(
  processor: VectorProcessor, analysis: VectorAnalysis, thicknessMm: number, options: BuildMeshOptions = {},
): Promise<Scene> {
  const {
    structureMode = "Single-sided", backingColorId = 0, enableRelief = false,
    kernel = svgCore, context, resolveStructurePlan = resolveStructurePlanNotPorted,
  } = options;
  const stageTimings: Record<string, unknown> = { ...analysis.stage_timings };
  const totalStart = performance.now();
  const seconds = (start: number): number => (performance.now() - start) / 1000;

  let matchedShapes = analysis.matched_shapes;
  const scaleFactor = analysis.scale_factor;
  const { bbox } = analysis;
  const slotNames = analysis.slot_names;
  const numChannels = analysis.num_channels;
  const numLayers = analysis.num_layers;
  const previewColors = analysis.preview_colors;
  const enableFridgeMagnet = Boolean(processor.enable_fridge_magnet);
  const fridgeMagnets = [...(processor.fridge_magnets ?? [])];
  const enableCoating = Boolean(processor.enable_coating);
  const enableOutline = Boolean(processor.enable_outline);
  const outlineWidthMm = processor.outline_width_mm ?? 0.0;
  const mergeBackingIntoMaterial = Boolean(processor._merge_backing_into_material ?? false);
  const structureModeValue = String(structureMode);
  const isDoubleSided = structureModeValue.includes("双面") || structureModeValue.includes("Double");
  const is5Color = processor.color_mode.includes("5-Color Extended");
  const isSingleSided = structureModeValue.includes("单面") || structureModeValue.includes("Single");
  const layerH = resolveLayerHeightMm({ layer_height_mm: processor.layer_height_mm ?? null });

  const displayLayerCount = Math.trunc(numLayers);
  if (displayLayerCount <= 0) throw new ValueError("Vector display layer count must be positive");
  const canvasWidthMm = bbox[2] * scaleFactor;
  const canvasHeightMm = bbox[3] * scaleFactor;
  let geometryGridMm = resolveVectorWriterGridMm(Math.max(Math.abs(canvasWidthMm), Math.abs(canvasHeightMm)));
  const preparedGrids = new Set(matchedShapes.filter((item) => PRINT_GRID_KEY in item)
    .map((item) => Number(item[PRINT_GRID_KEY])));
  if (preparedGrids.size > 0) {
    if (preparedGrids.size !== 1 || matchedShapes.some((item) => !("print_geometry" in item))) {
      throw new ValueError("Vector analysis contains mixed print coordinate domains");
    }
    geometryGridMm = [...preparedGrids][0]!;
  }
  const coordinateDomain = LayeredCoordinateDomain.fromCanvasAndLayers({
    widthMm: canvasWidthMm,
    heightMm: canvasHeightMm,
    xyGridMm: geometryGridMm,
    layerHeightsMm: Array.from({ length: displayLayerCount }, () => layerH),
  });
  const geometryPolicy: VectorLayerGeometryPolicy = { gridMm: coordinateDomain.xyGridMm };
  analysis.coordinate_domain = coordinateDomain;
  const hasSvgDomain = analysis.svg_coordinate_domain instanceof SvgCoordinateDomain;
  if (hasSvgDomain && preparedGrids.size === 0) {
    const projectionStart = performance.now();
    const projected = projectPrintRegions(matchedShapes.map((item) => item.geometry), {
      kernel, mmPerUnit: scaleFactor, gridMm: geometryGridMm, metrics: stageTimings,
    });
    stageTimings.print_projection_s = seconds(projectionStart);
    matchedShapes = matchedShapes.map((item, index) =>
      ({ ...item, print_geometry: projected[index]!, [PRINT_GRID_KEY]: geometryGridMm }));
  }

  const shapeCount = matchedShapes.filter((item) => !isEmptyGeometry(item.geometry)).length;
  let coordinateCount = 0;
  for (const item of matchedShapes) {
    if (item.geometry instanceof BaseGeometry) coordinateCount += getNumCoordinates(item.geometry);
  }
  // Browsers expose no process RSS; the original records 0 when it is unavailable.
  processor.last_vector_mesh_memory_profile = {
    stage: "preflight", shape_count: shapeCount, coordinate_count: coordinateCount, current_rss_bytes: 0,
  };
  Object.assign(stageTimings, {
    vector_mesh_shape_count: shapeCount,
    vector_mesh_coordinate_count: coordinateCount,
    vector_mesh_rss_preflight_bytes: 0,
  });

  // === Stage 5: Run-length extrude per channel ===
  if (enableRelief && (is5Color || !isSingleSided)) {
    throw new ValueError("Native SVG relief supports only single-sided, non-5-Color Extended models.");
  }
  const reliefReplacesUniformBacking = Boolean(enableRelief) && isSingleSided && !is5Color;
  const mirror = shouldMirrorVectorExport(structureModeValue, processor.color_mode, { enableRelief: Boolean(enableRelief) });
  const backingLayerCount = Math.max(1, Math.trunc(pyRoundInt(thicknessMm / layerH)));
  let backingHeight = backingLayerCount * layerH;
  let deferredVectorSlabs = false;
  const reliefSurfaceSlabs: VectorSlab[] | null = enableCoating && reliefReplacesUniformBacking ? [] : null;

  let start = performance.now();
  const runOptions = { matchedShapes, numLayers, layerH, numChannels, slotNames };
  let slabsBySlot: SlabsBySlot = new Map();
  let meshesBySlot = new Map<string, MaterialMeshes>();
  if (reliefReplacesUniformBacking) {
    meshesBySlot = await buildReliefMeshes({
      ...runOptions, scaleFactor, backingColorId, defaultHeightMm: thicknessMm,
      heightMode: options.heightMode, colorHeightMap: options.colorHeightMap ?? null,
      heightmapPath: options.heightmapPath ?? null, heightmapMaxHeight: options.heightmapMaxHeight ?? null, bbox,
      enableFridgeMagnet, fridgeMagnets, mergeBackingIntoMaterial, geometryPolicy,
      surfaceSlabs: reliefSurfaceSlabs, kernel, context,
    });
  } else {
    slabsBySlot = is5Color
      ? runLengthSlabs({ ...runOptions, faceUp: true, opticalZBase: backingHeight })
      : runLengthSlabs(runOptions);
    deferredVectorSlabs = true;
  }
  stageTimings.extrude_bottom_s = seconds(start);
  stageTimings.vector_mesh_rss_after_extrude_bottom_bytes = 0;

  // === Stage 6: Backing layer from silhouette ===
  start = performance.now();
  const structure = resolveStructurePlan(analysis, enableOutline ? Number(outlineWidthMm) : 0.0);
  // Extrusion and cavity helpers still consume SVG units.
  const silhouette = structure.inUnits(structure.body, scaleFactor);
  const backingZStart = is5Color ? 0 : numLayers * layerH;
  if (!reliefReplacesUniformBacking && thicknessMm > 0 && silhouette !== null && !silhouette.isEmpty) {
    backingHeight = backingLayerCount * layerH;
    // Coated parts share one exact Z partition with the optical shells.
    const gapOffset = is5Color || enableCoating ? 0.0 : BASE_COLOR_GAP_MM;
    const cavitySpecs = enableFridgeMagnet
      ? buildVectorFridgeCavitySpecs(silhouette, fridgeMagnets, bbox, scaleFactor, backingHeight)
      : [];
    const backingSlabs = buildBackingCavitySlabs(
      silhouette, backingZStart, backingHeight, cavitySpecs, is5Color ? "low" : "high",
    );
    // Clamp the backing material slot to a valid index; fall back to 0.
    const slotCount = slotNames.length;
    let resolvedBackingMatId = 0;
    if (slotCount > 0) {
      const candidate = pyInt(backingColorId);
      if (candidate >= 0 && candidate < slotCount) resolvedBackingMatId = candidate;
    }
    const backingName = mergeBackingIntoMaterial && slotCount > 0 ? slotNames[resolvedBackingMatId]! : "Board";
    // build_mesh always defers here: relief never reaches this branch.
    let backingEntry = slabsBySlot.get(backingName);
    if (backingEntry === undefined) slabsBySlot.set(backingName, (backingEntry = { slabs: [], mat_id: resolvedBackingMatId }));
    for (const slab of backingSlabs) {
      backingEntry.slabs.push({ geometry: slab.geometry, height: slab.height, z_offset: slab.z_offset + gapOffset });
    }
  }
  stageTimings.backing_s = seconds(start);
  stageTimings.vector_mesh_rss_after_backing_bytes = 0;

  start = performance.now();
  if (enableCoating && silhouette !== null && !silhouette.isEmpty) {
    const coatingHeight = resolveCoatingHeightMm(processor.coating_height_mm);
    const coatingName = "Coating";
    let coatingSlabs: VectorSlab[];
    if (is5Color || reliefSurfaceSlabs !== null) {
      const printGridMm = hasSvgDomain ? geometryGridMm : [...preparedGrids][0] ?? null;
      const surfaceSlabs = reliefSurfaceSlabs ?? [...slabsBySlot.values()].flatMap((entry) => entry.slabs);
      coatingSlabs = buildFaceUpCoatingSlabs(surfaceSlabs, structure, {
        layerHeightMm: layerH, coatingHeightMm: coatingHeight, outlineTopMm: backingHeight + numLayers * layerH,
        scaleFactor, printGridMm, kernel,
      });
    } else {
      const coatingSil = structure.inUnits(structure.envelope, scaleFactor);
      const zOffsets = [-coatingHeight];
      if (isDoubleSided) zOffsets.push((2 * numLayers + backingLayerCount) * layerH);
      coatingSlabs = zOffsets.map((zOffset) => ({ geometry: coatingSil, height: coatingHeight, z_offset: zOffset }));
    }
    const coatingMaterial = (processor.coating_material ?? null) as ExportMaterial | null;
    const matId = Math.max(numChannels, slotNames.length);
    if (deferredVectorSlabs) {
      slabsBySlot.set(coatingName, { slabs: coatingSlabs, mat_id: matId, export_material: coatingMaterial });
    } else {
      const coatingMesh = buildVectorLayeredVolume(coatingSlabs, { scaleMmPerSvgUnit: scaleFactor, policy: geometryPolicy });
      meshesBySlot.set(coatingName, {
        meshes: (coatingMesh !== null ? [coatingMesh] : []) as [Trimesh], mat_id: matId, export_material: coatingMaterial,
      });
    }
    previewColors.set(coatingName, coatingMaterial ? [...coatingMaterial.rgb, 255] : [200, 200, 200, 80]);
  }
  stageTimings.coating_s = seconds(start);
  stageTimings.vector_mesh_rss_after_coating_bytes = 0;

  // === Stage 7: Double-sided structure ===
  start = performance.now();
  if (isDoubleSided) {
    addDoubleSidedLayers({ ...runOptions, topZStart: backingZStart + backingLayerCount * layerH }, slabsBySlot);
  }
  stageTimings.extrude_top_s = seconds(start);
  stageTimings.vector_mesh_rss_after_extrude_top_bytes = 0;

  if (deferredVectorSlabs) {
    const materializeStart = performance.now();
    if (hasSvgDomain) {
      preparePrintSlabs([...slabsBySlot.values()].flatMap((data) => data.slabs) as PrintSlab[], {
        kernel, mmPerUnit: scaleFactor, gridMm: geometryGridMm,
      });
    }
    meshesBySlot = await materializeMaterialMeshes(slabsBySlot, {
      scaleFactor, geometryPolicy, context, timings: stageTimings,
    });
    stageTimings.materialize_s = seconds(materializeStart);
  }

  // === Stage 8: Assemble scene (sorted by material ID) ===
  start = performance.now();
  const scene = new Scene();
  const sortedItems = [...meshesBySlot].sort((a, b) => a[1].mat_id - b[1].mat_id);
  for (const [name, data] of sortedItems) {
    const meshList: Trimesh[] = data.meshes;
    const matId = data.mat_id;
    if (meshList.length === 0) continue;
    let combined = meshList.length === 1 ? meshList[0]! : concatenateMeshesFast(meshList);
    meshList.length = 0;
    // Independent prisms must remain independently indexed closed shells.
    combined = fixCoordinates(combined);
    if (mirror) combined = transformLayeredMesh(combined, [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const exportMaterial = data.export_material as { rgb: number[]; name: string } | undefined;
    const colorValue = exportMaterial
      ? [...exportMaterial.rgb, 255]
      : previewColors.get(matId) ?? previewColors.get(name) ?? [255, 255, 255, 255];
    combined.visual.faceColors = colorValue;
    combined.metadata.name = name;
    if (exportMaterial) combined.metadata.bambu_material_name = exportMaterial.name;
    scene.addGeometry(combined, name);
  }
  stageTimings.assemble_s = seconds(start);
  // scene.metadata[LAYERED_COORDINATE_DOMAIN_KEY]: lib/trimesh.ts Scene has no metadata yet (threemf).
  // Only model-surface embedding reads it; until then it is analysis.coordinate_domain.
  stageTimings.vector_mesh_rss_after_assemble_bytes = 0;
  stageTimings.total_s = seconds(totalStart);
  processor.last_stage_timings = stageTimings;
  return scene;
}

/** Python `int(value)` with the ValueError/TypeError fallback to 0 of build_mesh. */
function pyInt(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) return Number.parseInt(value, 10);
  return 0;
}
