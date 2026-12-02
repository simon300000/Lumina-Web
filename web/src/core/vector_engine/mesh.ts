// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (_union_run_group_geometries,
// _concatenate_meshes_fast, VectorProcessor.build_mesh, _build_backing_cavity_slabs, _build_channel_runs,
// _extrude_spatial_geometry_group, _run_length_extrude, _materialize_vector_slabs,
// _add_double_sided_layers, _fix_coordinates) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Block B of the vector flow: extrude an analysed SVG into one mesh per material.
 *
 * Ported: the single- and double-sided paths and 5-Color Extended face-up layers,
 * the uniform backing and the scene assembly. Relief, coating and fridge-magnet
 * cavities are not ported yet and raise {@link VectorNotPortedError}.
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
  BaseGeometry, type Geometry, type MaybeGeometry, ShapelyError, difference, disjointSubsetUnionAll, getNumCoordinates,
  getPrecision, makeValid, unionAll,
} from "../../wasm/geos.ts";
import * as svgCore from "../../wasm/svg_core.ts";
import { LayeredCoordinateDomain } from "../layered_coordinate_domain.ts";
import { resolveLayerHeightMm } from "../print_layers.ts";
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
  colorHeightMap?: Record<string, number> | null;
  heightmapPath?: string | null;
  heightmapMaxHeight?: number | null;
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
        const cavityUnion = extractPolygonal(makeValid(unionAll(activeGeoms)));
        band = cavityUnion !== null ? difference(backingSil, cavityUnion, getPrecision(backingSil)) : backingSil;
        bandKind = "cavity_band";
      } else {
        band = backingSil;
        bandKind = "inner_backing";
      }
      band = extractPolygonal(makeValid(band));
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
  if (reliefReplacesUniformBacking) throw new VectorNotPortedError("Vector relief (_build_relief_meshes) is not ported yet");
  if (enableCoating) throw new VectorNotPortedError("Vector coating is not ported yet");
  if (enableFridgeMagnet && thicknessMm > 0) {
    throw new VectorNotPortedError("Vector fridge-magnet cavities are not ported yet");
  }
  void fridgeMagnets;
  const mirror = shouldMirrorVectorExport(structureModeValue, processor.color_mode, { enableRelief: Boolean(enableRelief) });
  const backingLayerCount = Math.max(1, Math.trunc(pyRoundInt(thicknessMm / layerH)));
  let backingHeight = backingLayerCount * layerH;

  let start = performance.now();
  const runOptions = { matchedShapes, numLayers, layerH, numChannels, slotNames };
  const slabsBySlot = is5Color
    ? runLengthSlabs({ ...runOptions, faceUp: true, opticalZBase: backingHeight })
    : runLengthSlabs(runOptions);
  stageTimings.extrude_bottom_s = seconds(start);
  stageTimings.vector_mesh_rss_after_extrude_bottom_bytes = 0;

  // === Stage 6: Backing layer from silhouette ===
  start = performance.now();
  const structure = resolveStructurePlan(analysis, enableOutline ? Number(outlineWidthMm) : 0.0);
  // Extrusion and cavity helpers still consume SVG units.
  const silhouette = structure.inUnits(structure.body, scaleFactor);
  const backingZStart = is5Color ? 0 : numLayers * layerH;
  if (thicknessMm > 0 && silhouette !== null && !silhouette.isEmpty) {
    backingHeight = backingLayerCount * layerH;
    // Coated parts share one exact Z partition with the optical shells.
    const gapOffset = is5Color || enableCoating ? 0.0 : BASE_COLOR_GAP_MM;
    const backingSlabs = buildBackingCavitySlabs(
      silhouette, backingZStart, backingHeight, [], is5Color ? "low" : "high",
    );
    // Clamp the backing material slot to a valid index; fall back to 0.
    const slotCount = slotNames.length;
    let resolvedBackingMatId = 0;
    if (slotCount > 0) {
      const candidate = pyInt(backingColorId);
      if (candidate >= 0 && candidate < slotCount) resolvedBackingMatId = candidate;
    }
    const backingName = mergeBackingIntoMaterial && slotCount > 0 ? slotNames[resolvedBackingMatId]! : "Board";
    let backingEntry = slabsBySlot.get(backingName);
    if (backingEntry === undefined) slabsBySlot.set(backingName, (backingEntry = { slabs: [], mat_id: resolvedBackingMatId }));
    for (const slab of backingSlabs) {
      backingEntry.slabs.push({ geometry: slab.geometry, height: slab.height, z_offset: slab.z_offset + gapOffset });
    }
  }
  stageTimings.backing_s = seconds(start);
  stageTimings.vector_mesh_rss_after_backing_bytes = 0;
  stageTimings.coating_s = 0;
  stageTimings.vector_mesh_rss_after_coating_bytes = 0;

  // === Stage 7: Double-sided structure ===
  start = performance.now();
  if (isDoubleSided) {
    addDoubleSidedLayers({ ...runOptions, topZStart: backingZStart + backingLayerCount * layerH }, slabsBySlot);
  }
  stageTimings.extrude_top_s = seconds(start);
  stageTimings.vector_mesh_rss_after_extrude_top_bytes = 0;

  const materializeStart = performance.now();
  if (hasSvgDomain) {
    preparePrintSlabs([...slabsBySlot.values()].flatMap((data) => data.slabs) as PrintSlab[], {
      kernel, mmPerUnit: scaleFactor, gridMm: geometryGridMm,
    });
  }
  const meshesBySlot: Map<string, MaterialMeshes> = await materializeMaterialMeshes(slabsBySlot, {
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
