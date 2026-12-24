// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (_union_run_group_geometries,
// relief_frame_bands, _frame_slabs, _join_cleaned_frame, _coalesce_unmerged_slabs, _concatenate_meshes_fast, VectorProcessor.build_mesh, _build_backing_cavity_slabs, _build_channel_runs,
// _extrude_spatial_geometry_group, _run_length_extrude, _materialize_vector_slabs,
// _add_double_sided_layers, _fix_coordinates, _build_face_up_coating_slabs, _centered_mm_to_vector_coords,
// _build_vector_fridge_magnet_outline, _build_vector_fridge_cavity_specs, _build_relief_meshes,
// prepare_relief_runs) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Block B of the vector flow: extrude an analysed SVG into one mesh per material.
 *
 * Ported: the single- and double-sided paths, face-up layers, the uniform backing with
 * fridge-magnet cavities, the outline frame, relief (colour and heightmap heights),
 * coating and the scene assembly.
 *
 * Differences from the original, none of which reaches the mesh:
 * - Process RSS is not available in browsers: the memory fields record 0.
 * - Diagnostic logs are left out. `progress_fn` was unused upstream and is not taken.
 * - The run counts of auxiliary slabs (`auxiliary_run_count`) and the
 *   `auxiliary_geometries` view are computed upstream but never read, so they are not.
 *
 * Upstream first tries one C++ call for all materials (`_materialize_native_layer_meshes`), which
 * cuts the same solids into other triangles. Only its Python fallback is ported.
 */

import { PyTypeError, ValueError } from "../../engine/errors.ts";
import type { TaskContext } from "../../engine/tasks.ts";
import { pyRoundInt } from "../../lib/py_builtins.ts";
import { Scene, Trimesh } from "../../lib/trimesh.ts";
import { concatenate } from "../../lib/trimesh_ops.ts";
import {
  BaseGeometry, type Geometry, type MaybeGeometry, Point, ShapelyError, box, difference, getNumCoordinates,
  getPrecision, intersection, makeValidIfNeeded, setPrecision, unionAll,
} from "../../wasm/geos.ts";
import * as svgCore from "../../wasm/svg_core.ts";
import { LayeredCoordinateDomain, attachLayeredCoordinateDomain } from "../layered_coordinate_domain.ts";
import type { ExportMaterial } from "../export_materials.ts";
import type { ImageArray } from "../../lib/types.ts";
import { loadOpenCV } from "../../wasm/opencv.ts";
import { isFiveColorExtendedMode } from "../color_modes.ts";
import { loadAndProcess, mapGrayscaleToHeight, resizeToTarget } from "../heightmap_loader.ts";
import { type FrameBand, type FrameOwner, planFrameLayers } from "../outline_backing_policy.ts";
import {
  type PrintFace, backingLayers, magnetLayerCounts, reliefLayerCounts, resolveCoatingHeightMm, resolveLayerHeightMm,
  resolvePrintStructure,
} from "../print_layers.ts";
import {
  PRINT_GRID_KEY, type PrintGridKernel, type PrintSlab, SvgCoordinateDomain, preparePrintSlabs,
  projectPrintRegions,
} from "../svg_coordinate_domain.ts";
import {
  type VectorLayerGeometryPolicy, type VectorSlab, buildVectorLayeredVolume, resolveVectorWriterGridMm,
} from "../vector_layer_geometry.ts";
import { type MaterialMeshes, type MaterialSlabs, materializeMaterialMeshes } from "../vector_material_meshing.ts";
import { transformLayeredMesh } from "../vector_mesh_spill.ts";
import { resolveStructurePlan as resolveVectorStructurePlan, safeUnionGeometries } from "../vector_structure.ts";
import { type MatchedShape, type VectorAnalysis, flatPrintLayers, flatRecipeDepth } from "./analysis.ts";
import { extractPolygonal } from "./legacy_geometry.ts";
import type { VectorProcessor } from "./processor.ts";

export const BASE_COLOR_GAP_MM = 0.005;

/** The parts of vector_structure.VectorStructurePlan read here. */
export interface StructurePlan {
  body: Geometry;
  envelope: Geometry;
  outline: Geometry;
  inUnits(geometry: Geometry, mmPerUnit: number): Geometry;
}
export type ResolveStructurePlan = (
  analysis: VectorAnalysis, outlineWidthMm: number, innerOutlineWidthMm: number | null,
) => StructurePlan;

export interface BuildMeshOptions {
  structureMode?: string;
  backingColorId?: unknown;
  enableRelief?: unknown;
  heightMode?: unknown;
  colorHeightMap?: Record<string, unknown> | null;
  heightmapPath?: string | null;
  heightmapMaxHeight?: unknown;
  /** The backing is an object of its own. */
  separateBacking?: boolean;
  /** With `separateBacking`: the outline goes through the backing, instead of only around the colour layers. */
  outlineThroughBacking?: boolean;
  /** The backing goes to a file of its own: supports of short recipes stay with the model. */
  splitBacking?: boolean;
  /** Relief tiles: the frame bands of the whole model. The shapes were then prepared by `prepareReliefRuns`. */
  frameBands?: readonly FrameBand[] | null;
  /** lumina-svg-core functions for the print projection; by default the WebAssembly module, which must be initialized. */
  kernel?: PrintGridKernel;
  /** The running compute task, to build materials in parallel Workers. Without it they are built here. */
  context?: Pick<TaskContext, "threads" | "map" | "checkCancelled">;
  /** `vector_structure.resolve_structure_plan`; replaceable for tests. */
  resolveStructurePlan?: ResolveStructurePlan;
}

interface SlotSlabs extends MaterialSlabs {
  slabs: VectorSlab[];
}
type SlabsBySlot = Map<string, SlotSlabs>;

/** Union run-group geometries using the sparse-geometry fast path. */
export function unionRunGroupGeometries(geometries: Iterable<MaybeGeometry>): Geometry {
  return safeUnionGeometries(geometries, {
    context: "run_group", allowDisjointFastPath: true, respectUniformPrecision: true, polygonalOnly: true,
  });
}

/** A matched shape after `prepareReliefRuns`. */
export interface ReliefShape extends MatchedShape {
  /** Total height in layers. */
  relief_layers: number;
  relief_runs: Map<number, [number, number][]>;
  relief_backing_layers: number;
}

/** Frame ownership of a relief from the optical runs of all its shapes. */
export function reliefFrameBands(
  records: Iterable<ReliefShape>, slotCount: number, { through }: { through: boolean },
): readonly FrameBand[] {
  const faces: [number, number][] = [];
  let total = 0;
  for (const item of records) {
    const top = item.relief_layers;
    total = Math.max(total, item.relief_backing_layers);
    for (const [channel, runs] of item.relief_runs) {
      if (channel >= slotCount) continue;
      for (const [first, last] of runs) {
        faces.push([top - last - 1, top - first]);
        total = Math.max(total, top - first);
      }
    }
  }
  return planFrameLayers(total, faces, { through });
}

function frameSlabs(ring: Geometry, bands: readonly FrameBand[], owner: FrameOwner, layerH: number): VectorSlab[] {
  return bands.filter((band) => band.owner === owner)
    .map((band) => ({ geometry: ring, z_offset: band.start * layerH, height: (band.stop - band.start) * layerH }));
}

/** Bridge only the cleanup margin touching the inner edge of the ring. */
export function joinCleanedFrame(ring: Geometry, body: Geometry, painted: MaybeGeometry, margin: number): Geometry {
  if (painted === null || painted.isEmpty || margin <= 0) return ring;
  const grid = getPrecision(painted);
  const snappedBody = grid ? setPrecision(body, grid) : body;
  const snappedRing = grid ? setPrecision(ring, grid) : ring;
  const cleaned = difference(snappedBody, painted, grid);
  const edge = snappedRing.buffer(margin + grid, { joinStyle: "mitre", mitreLimit: 2 });
  return unionAll([snappedRing, intersection(cleaned, edge, grid)], grid);
}

/** Union the slabs of each slot that share (z_offset, height). */
function coalesceUnmergedSlabs(slabsBySlot: SlabsBySlot): SlabsBySlot {
  const result: SlabsBySlot = new Map();
  for (const [name, data] of slabsBySlot) {
    const grouped = new Map<string, VectorSlab[]>();
    for (const slab of data.slabs) {
      const key = `${Number(slab.z_offset)},${Number(slab.height)}`;
      const group = grouped.get(key);
      if (group === undefined) grouped.set(key, [slab]);
      else group.push(slab);
    }
    if (grouped.size === data.slabs.length) {
      result.set(name, data);
      continue;
    }
    const slabs: VectorSlab[] = [];
    for (const group of grouped.values()) {
      if (group.length === 1) {
        slabs.push(group[0]!);
        continue;
      }
      const geometry = unionRunGroupGeometries(group.map((slab) => slab.geometry as Geometry));
      if (geometry.isEmpty) continue;
      const [first] = group as [VectorSlab];
      slabs.push({
        geometry, z_offset: first.z_offset, height: first.height,
        ...(PRINT_GRID_KEY in first ? { [PRINT_GRID_KEY]: first[PRINT_GRID_KEY] } : {}),
      });
    }
    result.set(name, { ...data, slabs });
  }
  return result;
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
        const cavityUnion = extractPolygonal(makeValidIfNeeded(safeUnionGeometries(activeGeoms, {
          context: "fridge_magnet_cavity", polygonalOnly: true,
        })));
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
    if (sources.length === 0) continue;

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
    if (printGridMm !== null) {
      // coalesceUnmergedSlabs unions them.
      for (const geometry of sources) {
        entry.slabs.push({ geometry, z_offset: zBottom, height, [PRINT_GRID_KEY]: printGridMm });
      }
    } else {
      const geometry = unionRunGroupGeometries(sources);
      if (!geometry.isEmpty) entry.slabs.push({ geometry, z_offset: zBottom, height });
    }
  }
  return slabsBySlot;
}

/** Fill the inward side of shorter recipes without changing the exposed colour. */
function flatSupportSlabs(
  shapes: readonly MatchedShape[], depth: number, channels: number, pitch: number, backingHeight: number, face: PrintFace,
): VectorSlab[] {
  const slabs: VectorSlab[] = [];
  for (const item of shapes) {
    const local = flatRecipeDepth(item, depth, channels);
    if (!(0 < local && local < depth)) continue;
    const starts = [face === "up" ? backingHeight : local * pitch];
    if (face === "double") starts.push(depth * pitch + backingHeight);
    for (const start of starts) {
      slabs.push({
        geometry: ("print_geometry" in item ? item.print_geometry : item.geometry) as Geometry,
        height: (depth - local) * pitch,
        z_offset: start,
        ...(PRINT_GRID_KEY in item ? { [PRINT_GRID_KEY]: item[PRINT_GRID_KEY] } : {}),
      });
    }
  }
  return slabs;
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

/**
 * Build clipped cavity footprint geometries with per-magnet depths. The magnets are placed on and clipped to
 * `anchorSil`, by default the backing itself. `layerHeightMm` rounds the depths up to whole layers.
 */
export function buildVectorFridgeCavitySpecs(
  backingSil: MaybeGeometry, fridgeMagnets: readonly unknown[], bbox: readonly number[], scaleFactor: number,
  backingHeight: number, shellThicknessMm = 0.4, layerHeightMm: number | null = null,
  { anchorSil = null }: { anchorSil?: MaybeGeometry } = {},
): CavitySpec[] {
  if (fridgeMagnets.length === 0 || backingSil === null || backingSil.isEmpty) return [];
  const anchor = anchorSil !== null && !anchorSil.isEmpty ? anchorSil : backingSil;
  const [x0, y0, x1, y1] = anchor.bounds;
  const backingBbox = [x0, y0, x1 - x0, y1 - y0];
  const specs: CavitySpec[] = [];
  for (const magnet of fridgeMagnets as FridgeMagnet[]) {
    let depthMm = magnetNumber(magnet.thickness_mm);
    if (depthMm > 0 && layerHeightMm !== null) depthMm = magnetLayerCounts(depthMm, layerHeightMm)[1] * layerHeightMm;
    if (depthMm <= 0 || depthMm + shellThicknessMm > backingHeight + 1e-9) continue;
    const footprint = buildVectorFridgeMagnetOutline(magnet, backingBbox, scaleFactor);
    if (footprint === null || footprint.isEmpty) continue;
    let clipped: Geometry | null;
    try {
      clipped = intersection(anchor, footprint, getPrecision(anchor));
    } catch (error) {
      if (!isHandledError(error)) throw error;
      throw new ValueError("Failed to clip the magnet to the original backing");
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
    layerHeightMm: number; coatingHeightMm: number; scaleFactor: number; printGridMm: number | null;
    kernel: PrintGridKernel;
  },
): VectorSlab[] {
  const { layerHeightMm, coatingHeightMm, scaleFactor, printGridMm, kernel } = options;
  const envelope: PrintSlab = { geometry: structure.inUnits(structure.envelope, scaleFactor) };
  if (printGridMm !== null) {
    preparePrintSlabs([envelope, ...surfaceSlabs] as PrintSlab[], { kernel, mmPerUnit: scaleFactor, gridMm: printGridMm });
  }

  const roofLayers = new Map<number, Geometry[]>();
  for (const slab of surfaceSlabs) {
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

export interface PrepareReliefOptions {
  numLayers: number;
  layerH: number;
  numChannels: number;
  scaleFactor: number;
  defaultHeightMm: number;
  heightMode?: unknown;
  colorHeightMap?: Record<string, unknown> | null;
  heightmapPath?: string | null;
  heightmapMaxHeight?: unknown;
  bbox: readonly number[];
  /** A decoded uint8 heightmap, used instead of the file. */
  heightmapGray?: ImageArray | null;
}

/**
 * `prepare_relief_runs`: the height, optical runs and backing depth of each visible shape. Heights are sampled
 * from the source geometry, so this runs before the shapes are clipped into tiles.
 */
export async function prepareReliefRuns(
  matchedShapes: Iterable<MatchedShape>, options: PrepareReliefOptions,
): Promise<ReliefShape[]> {
  const { layerH, scaleFactor, defaultHeightMm, bbox, heightmapPath = null, heightmapGray = null } = options;
  const numLayers = Math.trunc(options.numLayers);
  const heights = normalizedHeights(options.colorHeightMap ?? null);

  const resolvedHeightMode = String(options.heightMode || "color").toLowerCase();
  let sampled: { matrix: Float32Array; width: number; height: number } | null = null;
  if (resolvedHeightMode === "heightmap") {
    if (!heightmapPath && heightmapGray === null) {
      throw new ValueError("Native SVG heightmap relief requires heightmap_path");
    }
    const bboxWidth = bbox[2]!;
    const bboxHeight = bbox[3]!;
    if (bboxWidth <= 0 || bboxHeight <= 0) throw new ValueError("Native SVG relief requires a positive SVG bounding box");
    const width = Math.max(2, Math.min(1600, pyRoundInt(bboxWidth * scaleFactor * 4.0)));
    const height = Math.max(2, Math.min(1600, pyRoundInt(width * bboxHeight / bboxWidth)));
    const maximum = options.heightmapMaxHeight ? pyFloat(options.heightmapMaxHeight) : defaultHeightMm;
    if (maximum === null) throw new ValueError(`could not convert string to float: ${JSON.stringify(options.heightmapMaxHeight)}`);
    if (heightmapGray !== null) {
      const gray = resizeToTarget(await loadOpenCV(), heightmapGray, width, height);
      sampled = { matrix: mapGrayscaleToHeight(gray.data, Math.max(defaultHeightMm, maximum), defaultHeightMm), width, height };
    } else {
      const result = await loadAndProcess({
        heightmapPath: String(heightmapPath), targetW: width, targetH: height,
        maxReliefHeight: maximum, baseThickness: defaultHeightMm,
      });
      if (!result.success) throw new ValueError(String(result.error || "Heightmap processing failed"));
      sampled = { matrix: result.height_matrix!, width, height };
    }
  } else if (resolvedHeightMode !== "color") {
    throw new ValueError(`Unsupported native SVG relief height mode: ${pyStr(options.heightMode)}`);
  }

  const defaultBackingLayers = Math.max(1, pyRoundInt(defaultHeightMm / layerH));
  const prepared: ReliefShape[] = [];
  for (const item of matchedShapes) {
    const sourceGeometry = item.geometry as MaybeGeometry;
    const geometry = ("print_geometry" in item ? item.print_geometry : sourceGeometry) as MaybeGeometry | undefined;
    const recipe = (item.recipe ?? []).map((value) => Math.trunc(value));
    if (geometry === null || geometry === undefined || geometry.isEmpty || recipe.length === 0) continue;
    // Heightmap samples keep their float32 precision, colour heights float64.
    let requested: Float32Array | Float64Array | null = null;
    if (sampled !== null) {
      const [px, py] = sourceGeometry!.representativePoint().coords[0]!;
      const xRatio = (px - bbox[0]!) / bbox[2]!;
      const yRatio = (py - bbox[1]!) / bbox[3]!;
      const clip = (value: number, size: number) => Math.min(Math.max(pyRoundInt(value * (size - 1)), 0), size - 1);
      const index = clip(yRatio, sampled.height) * sampled.width + clip(xRatio, sampled.width);
      requested = sampled.matrix.slice(index, index + 1);
    } else {
      const height = heights.get(hexColor(heightColor(item)));
      if (height !== undefined) requested = Float64Array.of(height);
    }
    const runs = buildChannelRuns(recipe, Math.min(numLayers, recipe.length), Math.trunc(options.numChannels));
    // A LUT can advertise more layers than this recipe actually prints.
    // Fill up to the lowest real optical run to keep the interface supported.
    let depth = 0;
    for (const group of runs.values()) for (const [, last] of group) depth = Math.max(depth, last + 1);
    const totalLayers = requested === null
      ? defaultBackingLayers + depth
      : Math.max(depth + 1, reliefLayerCounts(requested, layerH)[0]!);
    prepared.push({
      ...item, relief_layers: totalLayers, relief_runs: runs, relief_backing_layers: totalLayers - depth,
    });
  }
  return prepared;
}

interface ReliefOptions extends Omit<PrepareReliefOptions, "heightmapGray"> {
  matchedShapes: readonly MatchedShape[];
  slotNames: readonly string[];
  backingColorId: unknown;
  enableFridgeMagnet: boolean;
  fridgeMagnets: readonly unknown[];
  mergeBackingIntoMaterial: boolean;
  through: boolean;
  /** Given: the shapes are already prepared (tiles). */
  frameBands: readonly FrameBand[] | null;
  cleanupMm: number;
  /** null without an outline. */
  structure: StructurePlan | null;
  kernel: PrintGridKernel;
}

/**
 * `_build_relief_meshes` with `defer_materialization=True`: the slabs of existing SVG regions at configured
 * heights. Relief only changes each region's backing depth and optical Z offset; it never rasterizes the
 * colour geometry.
 */
export async function reliefSlabs(options: ReliefOptions): Promise<SlabsBySlot> {
  const { layerH, numChannels, slotNames, scaleFactor, bbox, structure, kernel } = options;
  const printGridShape = options.matchedShapes.find((item) => PRINT_GRID_KEY in item);
  const printGridMm = printGridShape === undefined ? null : Number(printGridShape[PRINT_GRID_KEY]);
  const geometryScale = printGridMm !== null ? printGridMm : scaleFactor;
  const geometryBbox = bbox.map((value) => value * scaleFactor / geometryScale);
  const shapes = options.frameBands === null
    ? await prepareReliefRuns(options.matchedShapes, options)
    : options.matchedShapes as readonly ReliefShape[];

  const opticalGroups = new Map<string, { key: [number, number, number, number]; geometries: Geometry[] }>();
  const backingGroups = new Map<number, Geometry[]>();
  for (const item of shapes) {
    const geometry = ("print_geometry" in item ? item.print_geometry : item.geometry) as MaybeGeometry | undefined;
    if (geometry === null || geometry === undefined || geometry.isEmpty) continue;
    const top = item.relief_layers;
    let backing = backingGroups.get(item.relief_backing_layers);
    if (backing === undefined) backingGroups.set(item.relief_backing_layers, (backing = []));
    backing.push(geometry);
    for (const [channel, runs] of item.relief_runs) {
      if (channel >= slotNames.length) continue;
      for (const [first, last] of runs) {
        const id = `${top},${channel},${first},${last}`;
        let group = opticalGroups.get(id);
        if (group === undefined) opticalGroups.set(id, (group = { key: [top, channel, first, last], geometries: [] }));
        group.geometries.push(geometry);
      }
    }
  }

  const slabsBySlot: SlabsBySlot = new Map();
  for (const { key: [totalLayers, channel, runStart, runEnd], geometries } of opticalGroups.values()) {
    const slotName = slotNames[channel]!;
    let entry = slabsBySlot.get(slotName);
    if (entry === undefined) slabsBySlot.set(slotName, (entry = { slabs: [], mat_id: channel }));
    const merged = unionRunGroupGeometries(geometries);
    if (merged.isEmpty) continue;
    entry.slabs.push({
      geometry: merged,
      height: (runEnd - runStart + 1) * layerH,
      z_offset: (totalLayers - runEnd - 1) * layerH,
      ...(printGridMm !== null ? { [PRINT_GRID_KEY]: printGridMm } : {}),
    });
  }

  let resolvedBackingMatId = 0;
  const backingCandidate = pyInt(options.backingColorId);
  if (backingCandidate >= 0 && backingCandidate < slotNames.length) resolvedBackingMatId = backingCandidate;
  const backingName = options.mergeBackingIntoMaterial && slotNames.length > 0 ? slotNames[resolvedBackingMatId]! : "Board";
  const backingVolumeSlabs: VectorSlab[] = [];
  const fullBackingSil = unionRunGroupGeometries([...backingGroups.values()].flat());
  const shellHeight = magnetLayerCounts(0, layerH)[0] * layerH;
  let cavitySpecs: CavitySpec[] = [];
  if (options.enableFridgeMagnet && !fullBackingSil.isEmpty) {
    const maximumBackingHeight = Math.max(0, ...backingGroups.keys()) * layerH;
    cavitySpecs = buildVectorFridgeCavitySpecs(
      fullBackingSil, options.fridgeMagnets, geometryBbox, geometryScale, maximumBackingHeight, shellHeight, layerH,
    );
  }
  for (const [layers, geometries] of backingGroups) {
    const merged = unionRunGroupGeometries(geometries);
    const groupCavitySpecs: CavitySpec[] = [];
    for (const spec of cavitySpecs) {
      const overlap = intersection(merged, spec.geometry!, getPrecision(merged));
      const clipped = extractPolygonal(getPrecision(merged) > 0 ? overlap : makeValidIfNeeded(overlap));
      if (clipped !== null && !clipped.isEmpty) groupCavitySpecs.push({ geometry: clipped, depth_mm: spec.depth_mm });
    }
    backingVolumeSlabs.push(...buildBackingCavitySlabs(merged, 0.0, layers * layerH, groupCavitySpecs, "low", shellHeight));
  }
  const prepare = (slabs: VectorSlab[]): void => {
    if (printGridMm !== null) {
      preparePrintSlabs(slabs as PrintSlab[], { kernel, mmPerUnit: geometryScale, gridMm: printGridMm });
    }
  };
  if (structure !== null && !structure.outline.isEmpty) {
    const bands = options.frameBands ?? reliefFrameBands(shapes, slotNames.length, { through: options.through });
    const ring = joinCleanedFrame(
      structure.inUnits(structure.outline, geometryScale), structure.inUnits(structure.body, geometryScale),
      fullBackingSil, .15 * options.cleanupMm / geometryScale,
    );
    backingVolumeSlabs.push(...frameSlabs(ring, bands, "backing", layerH));
    const outlineSlabs = frameSlabs(ring, bands, "outline", layerH);
    prepare(outlineSlabs);
    slabsBySlot.set("Outline", { slabs: outlineSlabs, mat_id: numChannels + 1 });
  }
  prepare(backingVolumeSlabs);
  if (backingVolumeSlabs.length > 0) {
    let board = slabsBySlot.get(backingName);
    if (board === undefined) slabsBySlot.set(backingName, (board = { slabs: [], mat_id: resolvedBackingMatId }));
    board.slabs.push(...backingVolumeSlabs);
  }
  return slabsBySlot;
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
    separateBacking = false, outlineThroughBacking = false, splitBacking = false, frameBands = null,
    kernel = svgCore, context, resolveStructurePlan = resolveVectorStructurePlan,
  } = options;
  const stageTimings: Record<string, unknown> = { ...analysis.stage_timings };
  const totalStart = performance.now();
  const seconds = (start: number): number => (performance.now() - start) / 1000;

  let matchedShapes = analysis.matched_shapes;
  const scaleFactor = analysis.scale_factor;
  const { bbox } = analysis;
  const slotNames = analysis.slot_names;
  const numChannels = analysis.num_channels;
  if (!enableRelief) analysis.num_layers = analysis.flat_tile_layers || flatPrintLayers(analysis);
  const numLayers = analysis.num_layers;
  const previewColors = analysis.preview_colors;
  const enableFridgeMagnet = Boolean(processor.enable_fridge_magnet);
  const fridgeMagnets = [...(processor.fridge_magnets ?? [])];
  const enableCoating = Boolean(processor.enable_coating);
  const enableOutline = Boolean(processor.enable_outline);
  const mergeBackingIntoMaterial = Boolean(processor._merge_backing_into_material ?? false);
  const is5Color = isFiveColorExtendedMode(processor.color_mode, processor.material_source);
  const { mode, face } = resolvePrintStructure(structureMode, processor.color_mode, processor.material_source, {
    relief: Boolean(enableRelief), faceOrientation: processor.face_orientation, fridgeMagnet: enableFridgeMagnet,
  });
  const isDoubleSided = mode.includes("双面") || mode.includes("Double");
  const isSingleSided = mode.includes("单面") || mode.includes("Single");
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
  const mirror = face === "down" && isSingleSided;
  const backingLayerCount = backingLayers(thicknessMm, layerH);
  const backingHeight = backingLayerCount * layerH;
  const through = !separateBacking || outlineThroughBacking;
  const sourceUnitsPerUnit = analysis.svg_coordinate_domain?.sourceUnitsPerUnit ?? 1;
  const structure = resolveStructurePlan(
    analysis, enableOutline ? Number(processor.outline_width_mm ?? 0.0) : 0.0,
    enableOutline ? processor.inner_outline_width_mm ?? null : 0.0,
  );

  let start = performance.now();
  const runOptions = { matchedShapes, numLayers, layerH, numChannels, slotNames };
  let slabsBySlot: SlabsBySlot;
  if (enableRelief) {
    slabsBySlot = await reliefSlabs({
      ...runOptions, scaleFactor, backingColorId, defaultHeightMm: thicknessMm,
      heightMode: options.heightMode, colorHeightMap: options.colorHeightMap ?? null,
      heightmapPath: options.heightmapPath ?? null, heightmapMaxHeight: options.heightmapMaxHeight ?? null, bbox,
      enableFridgeMagnet, fridgeMagnets, mergeBackingIntoMaterial, through, frameBands,
      cleanupMm: scaleFactor / sourceUnitsPerUnit, structure: enableOutline ? structure : null, kernel,
    });
  } else {
    slabsBySlot = runLengthSlabs(face === "up" ? { ...runOptions, faceUp: true, opticalZBase: backingHeight } : runOptions);
  }
  stageTimings.extrude_bottom_s = seconds(start);
  stageTimings.vector_mesh_rss_after_extrude_bottom_bytes = 0;

  // === Stage 6: Backing layer from silhouette ===
  start = performance.now();
  // Extrusion and cavity helpers still consume SVG units.
  const silhouette = structure.inUnits(structure.body, scaleFactor);
  const backingZStart = face === "up" ? 0 : numLayers * layerH;
  if (enableOutline && !enableRelief && !structure.outline.isEmpty) {
    const total = backingLayerCount + numLayers * (isDoubleSided ? 2 : 1);
    const first = face === "up" ? backingLayerCount : 0;
    const intervals: [number, number][] = [[first, first + numLayers]];
    if (isDoubleSided) intervals.push([total - numLayers, total]);
    const bands = planFrameLayers(total, intervals, { through });
    let ring = structure.inUnits(structure.outline, scaleFactor);
    if (!through) {
      const painted = unionRunGroupGeometries(matchedShapes.map((item) => item.geometry));
      ring = joinCleanedFrame(ring, silhouette, painted, .15 / sourceUnitsPerUnit);
    }
    slabsBySlot.set("Outline", { slabs: frameSlabs(ring, bands, "outline", layerH), mat_id: numChannels + 1 });
  }
  const backingSil = enableOutline && !through ? structure.inUnits(structure.envelope, scaleFactor) : silhouette;
  if (!enableRelief && thicknessMm > 0 && !backingSil.isEmpty) {
    // Coated parts share one exact Z partition with the optical shells.
    const gapOffset = face === "up" || enableCoating || (separateBacking && enableOutline) ? 0.0 : BASE_COLOR_GAP_MM;
    const shellHeight = magnetLayerCounts(0, layerH)[0] * layerH;
    const cavitySpecs = enableFridgeMagnet
      ? buildVectorFridgeCavitySpecs(
        silhouette, fridgeMagnets, bbox, scaleFactor, backingHeight, shellHeight, layerH, { anchorSil: silhouette })
      : [];
    const backingSlabs = buildBackingCavitySlabs(
      backingSil, backingZStart, backingHeight, cavitySpecs, face === "up" ? "low" : "high", shellHeight,
    );
    // Clamp the backing material slot to a valid index; fall back to 0.
    const slotCount = slotNames.length;
    let resolvedBackingMatId = 0;
    const candidate = pyInt(backingColorId);
    if (candidate >= 0 && candidate < slotCount) resolvedBackingMatId = candidate;
    const entryOf = (name: string): SlotSlabs => {
      let entry = slabsBySlot.get(name);
      if (entry === undefined) slabsBySlot.set(name, (entry = { slabs: [], mat_id: resolvedBackingMatId }));
      return entry;
    };
    const backingEntry = entryOf(mergeBackingIntoMaterial && slotCount > 0 ? slotNames[resolvedBackingMatId]! : "Board");
    for (const slab of backingSlabs) backingEntry.slabs.push({ ...slab, z_offset: slab.z_offset + gapOffset });
    const supports = flatSupportSlabs(
      matchedShapes, numLayers, Math.min(numChannels, slotCount), layerH, backingHeight, face,
    );
    if (supports.length > 0) {
      // In a ZIP the local supports must travel with the model, not the other plate.
      const supportEntry = splitBacking ? entryOf(slotNames[resolvedBackingMatId]!) : backingEntry;
      supportEntry.slabs.push(...supports);
    }
  }
  stageTimings.backing_s = seconds(start);
  stageTimings.vector_mesh_rss_after_backing_bytes = 0;

  start = performance.now();
  if (enableCoating && !structure.envelope.isEmpty) {
    const coatingHeight = resolveCoatingHeightMm(processor.coating_height_mm);
    const coatingName = "Coating";
    let coatingSlabs: VectorSlab[];
    if (face === "up") {
      coatingSlabs = buildFaceUpCoatingSlabs([...slabsBySlot.values()].flatMap((entry) => entry.slabs), structure, {
        layerHeightMm: layerH, coatingHeightMm: coatingHeight, scaleFactor,
        printGridMm: hasSvgDomain ? geometryGridMm : [...preparedGrids][0] ?? null, kernel,
      });
    } else {
      const coatingSil = structure.inUnits(structure.envelope, scaleFactor);
      const zOffsets = [-coatingHeight];
      if (isDoubleSided) zOffsets.push((2 * numLayers + backingLayerCount) * layerH);
      coatingSlabs = zOffsets.map((zOffset) => ({ geometry: coatingSil, height: coatingHeight, z_offset: zOffset }));
    }
    const coatingMaterial = (processor.coating_material ?? null) as ExportMaterial | null;
    slabsBySlot.set(coatingName, {
      slabs: coatingSlabs, mat_id: Math.max(numChannels, slotNames.length), export_material: coatingMaterial,
    });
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

  // Sorted by name, for the error message below.
  const expectedParts = ["Board", "Coating", "Outline"].filter((name) => (slabsBySlot.get(name)?.slabs.length ?? 0) > 0);
  const materializeStart = performance.now();
  if (hasSvgDomain) {
    preparePrintSlabs([...slabsBySlot.values()].flatMap((data) => data.slabs) as PrintSlab[], {
      kernel, mmPerUnit: scaleFactor, gridMm: geometryGridMm,
    });
  }
  const meshesBySlot = await materializeMaterialMeshes(coalesceUnmergedSlabs(slabsBySlot), {
    scaleFactor, geometryPolicy, context, timings: stageTimings,
  });
  stageTimings.materialize_s = seconds(materializeStart);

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
    if (name === "Board") combined.metadata.lumina_print_role = "backing";
    scene.addGeometry(combined, name);
  }
  const missing = expectedParts.filter((name) => !scene.geometry.has(name));
  if (missing.length > 0) {
    throw new ValueError(`Failed to build vector parts: [${missing.map((name) => `'${name}'`).join(", ")}]`);
  }
  stageTimings.assemble_s = seconds(start);
  attachLayeredCoordinateDomain(scene, coordinateDomain);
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
