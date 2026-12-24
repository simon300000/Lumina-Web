// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/pipeline.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Not ported: `preview_output` of the output library.
//
// Paths are storage paths (engine/storage.ts). Run in the engine or a compute Worker.

import { PyTypeError, ValueError } from "../../engine/errors.ts";
import { readFile } from "../../engine/storage.ts";
import { PrinterConfig } from "../../config/printer_config.ts";
import { pyBool, pyFloatValue, pyIntNumber } from "../../lib/py_builtins.ts";
import { Scene, Trimesh } from "../../lib/trimesh.ts";
import { concatenate, extrudePolygon, faceNormals } from "../../lib/trimesh_ops.ts";
import { initEarcut } from "../../wasm/earcut.ts";
import { type Geometry, Polygon, unionAll } from "../../wasm/geos.ts";
import { initGeos } from "../../wasm/geos.ts";
import { initManifold } from "../../wasm/manifold.ts";
import { buildImageModelContext } from "../converter.ts";
import { type ExportMaterial, type PreviewColors, resolveCoatingMaterial } from "../export_materials.ts";
import {
  LayeredCoordinateDomain, certifyLayeredPatternScene, readLayeredCoordinateDomain,
} from "../layered_coordinate_domain.ts";
import type { NdArray } from "../layered_meshing.ts";
import { validateLayerZEdges } from "../layered_z.ts";
import type { PipelineContext, PipelineEnvironment } from "../pipeline/coordinator.ts";
import { resolveMaterialPreview } from "../pipeline/preview_color_utils.ts";
import { transformMesh } from "../pipeline/s07_mesh_generation.ts";
import { resolveCoatingHeightMm } from "../print_layers.ts";
import { resolveVectorWriterGridMm } from "../vector_layer_geometry.ts";
import {
  MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY, MODEL_SURFACE_DISPLAY_Z_BOUNDS_KEY, MODEL_SURFACE_LOGICAL_XY_BOUNDS_KEY,
  MODEL_SURFACE_PROJECT_SLOT_NAMES_KEY, type OverlaySceneResult, PreparedSurfacePattern,
  applyModelTransformToOverlayScene, buildEmbeddedOverlayScene, orientOverlaySceneForPrint,
} from "./assembly.ts";
import { polygonComponents } from "./footprint.ts";
import { loadModelSurfaceMesh } from "./loader.ts";
import { buildPrintableFootprintFromVoxels, buildSlotSurfaceSceneFromVoxels } from "./slot_meshing.ts";
import {
  MODEL_SURFACE_ARTWORK_NO_OVERLAP, ModelSurfaceError, type SurfaceFootprint, isModelSurfaceFatalError,
} from "./types.ts";
import { prepareSurfaceBaseForExport } from "./validation.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SurfaceOverlayOptions {
  modelPath: string;
  artworkImagePath: string;
  lutPath: string;
  converterParams: Record<string, any>;
  footprint: SurfaceFootprint;
  pocketDepthMm: number;
  modelTransform?: Record<string, unknown> | null;
}

/** Build a model-surface overlay scene by reusing the image converter. */
export async function buildSurfaceOverlayScene(
  { modelPath, artworkImagePath, lutPath, converterParams, footprint, pocketDepthMm, modelTransform = null }:
    SurfaceOverlayOptions,
  env: PipelineEnvironment = {},
): Promise<OverlaySceneResult> {
  await Promise.all([initGeos(), initManifold(), initEarcut()]);
  const file = await readFile(modelPath);
  const loaded = loadModelSurfaceMesh(modelPath, file === null ? null : new Uint8Array(await file.arrayBuffer()));
  const surfaceConverterParams: PipelineContext = { ...converterParams, structure_mode: "Single-sided" };
  const ctx = await buildImageModelContext(
    { ...surfaceConverterParams, image_path: artworkImagePath, lut_path: lutPath }, "S08", env,
  );
  if (ctx.error) throw new ModelSurfaceError(String(ctx.error));
  const faceOrientation = String(ctx.bambu_face_orientation || "down");
  let baseColor: readonly [number, number, number] = [245, 245, 245];
  const projectMaterials = new Map<string, readonly [number, number, number]>();
  let projectSlotNames: string[] = [];
  if (ctx.material_source === "material_archive") {
    projectSlotNames = [...ctx.slot_names];
    let backingIndex = ctx.material_backing_material_index;
    if (backingIndex === null || backingIndex === undefined) backingIndex = ctx.material_base_channel_idx ?? 0;
    const styles = (ctx.slot_names as unknown[]).map((_, index) => resolveMaterialPreview({
      materialId: index, slotNames: ctx.slot_names, previewColors: ctx.preview_colors, colorConf: ctx.color_conf,
    }));
    const baseStyle = styles.at(pyIntNumber(backingIndex))!;
    if (!baseStyle.isResolved) throw new ModelSurfaceError("Converter did not resolve the surface backing material.");
    loaded.mesh.metadata.bambu_material_name = baseStyle.material_name;
    baseColor = [baseStyle.rgba![0]!, baseStyle.rgba![1]!, baseStyle.rgba![2]!];
    for (const style of styles) {
      if (style.isResolved) projectMaterials.set(style.material_name!, [style.rgba![0]!, style.rgba![1]!, style.rgba![2]!]);
    }
  }
  let patternScene = buildPatternScene(ctx, { takeVectorSceneOwnership: true });
  if (pyBool(converterParams.enable_coating)) patternScene = addSurfaceCoatingPattern(patternScene, ctx, converterParams);
  const materialTypes = materialTypesOf(ctx);
  materialTypes.set("surface_base", "PLA Basic");
  // This context is private to the model-surface request; drop converter state before the boolean stage.
  for (const key of Object.keys(ctx)) delete ctx[key];
  if (patternScene.geometry.size === 0) throw new ModelSurfaceError("Converter did not produce an overlay pattern scene.");
  const overlay = buildEmbeddedOverlayScene({
    baseMesh: loaded.mesh,
    patternScene,
    footprint,
    pocketDepthMm,
    baseSlotName: "surface_base",
    baseColor,
    takePatternOwnership: true,
  });
  overlay.scene.metadata.material_types = materialTypes;
  if (projectSlotNames.length > 0) {
    overlay.scene.metadata[MODEL_SURFACE_PROJECT_SLOT_NAMES_KEY] = projectSlotNames;
    for (const [name, rgb] of projectMaterials) overlay.previewColors.set(name, rgb);
  }
  const transformed = applyModelTransformToOverlayScene(overlay, modelTransform, { copyScene: false });
  const printOverlay = orientOverlaySceneForPrint(transformed, faceOrientation, { copyScene: false });
  printOverlay.scene.geometry.set("surface_base", prepareSurfaceBaseForExport(printOverlay.scene.geometry.get("surface_base")!));
  return printOverlay;
}

function buildPatternScene(ctx: PipelineContext, { takeVectorSceneOwnership = false } = {}): PreparedSurfacePattern {
  if (ctx.is_svg_vector) return buildVectorPatternScene(ctx, { takeSceneOwnership: takeVectorSceneOwnership });

  const { full_matrix: fullMatrix, slot_names: slotNames, preview_colors: previewColors } = ctx;
  const { target_h: targetH, pixel_scale: pixelScale } = ctx;
  if (fullMatrix != null && slotNames != null && previewColors != null && targetH != null && pixelScale != null) {
    const [patternMatrix, layerHeightsMm] = resolveSurfaceDisplayStack(ctx, fullMatrix as NdArray);
    const scene = buildSlotSurfaceSceneFromVoxels({
      fullMatrix: patternMatrix,
      slotNames,
      previewColors,
      targetH: pyIntNumber(targetH),
      pixelScale: pyFloatValue(pixelScale),
      layerHeightsMm,
    });
    const domain = LayeredCoordinateDomain.fromCanvasAndLayers({
      widthMm: patternMatrix.shape[2]! * pyFloatValue(pixelScale),
      heightMm: pyIntNumber(targetH) * pyFloatValue(pixelScale),
      xyGridMm: pyFloatValue(pixelScale),
      layerHeightsMm,
    });
    certifySurfacePatternScene(scene, domain);
    const printableFootprint = buildPrintableFootprintFromVoxels({
      fullMatrix: patternMatrix,
      materialCount: slotNames.length,
      targetH: pyIntNumber(targetH),
      pixelScale: pyFloatValue(pixelScale),
    });
    return new PreparedSurfacePattern(scene, printableFootprint);
  }
  throw new ModelSurfaceError("Converter did not produce a display voxel stack.");
}

/** Extract native vector color layers for model-surface assembly. */
function buildVectorPatternScene(ctx: PipelineContext, { takeSceneOwnership = false } = {}): PreparedSurfacePattern {
  let sourceScene: unknown;
  let analysis: any;
  if (takeSceneOwnership) {
    sourceScene = ctx.scene ?? null;
    analysis = ctx.vector_analysis ?? null;
    delete ctx.scene;
    delete ctx.vector_analysis;
  } else {
    sourceScene = ctx.scene;
    analysis = ctx.vector_analysis;
  }
  if (!(sourceScene instanceof Scene) || analysis === null || analysis === undefined) {
    throw new ModelSurfaceError("Converter did not produce a native vector pattern scene.");
  }

  const patternScene = new Scene();
  for (const rawName of analysis.slot_names ?? []) {
    const name = String(rawName);
    const mesh = sourceScene.geometry.get(name);
    if (!(mesh instanceof Trimesh) || mesh.faceCount === 0) continue;
    patternScene.addGeometry(takeSceneOwnership ? mesh : mesh.copy(), name, name);
  }
  if (patternScene.geometry.size === 0) throw new ModelSurfaceError("Converter did not produce native vector color layers.");

  let bbox: number[];
  let scaleFactor: number;
  let layerCount: number;
  let layerHeightMm: number;
  try {
    bbox = Array.from(analysis.bbox as ArrayLike<unknown>, (value) => pyFloatValue(value));
    scaleFactor = pyFloatValue(analysis.scale_factor);
    layerCount = pyIntNumber(analysis.num_layers);
    layerHeightMm = pyFloatValue(ctx.layer_height_mm || PrinterConfig.LAYER_HEIGHT);
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    throw new ModelSurfaceError("Converter produced invalid native vector pattern metadata.");
  }
  if (bbox.length < 4 || !bbox.slice(0, 4).every(Number.isFinite) || !Number.isFinite(scaleFactor) || scaleFactor <= 0.0 ||
    layerCount <= 0 || !Number.isFinite(layerHeightMm) || layerHeightMm <= 0.0) {
    throw new ModelSurfaceError("Converter produced invalid native vector pattern metadata.");
  }

  let coordinateDomain = analysis.coordinate_domain ?? null;
  if (coordinateDomain !== null && !(coordinateDomain instanceof LayeredCoordinateDomain)) {
    throw new ModelSurfaceError("Converter produced invalid native vector coordinate metadata.");
  }
  if (coordinateDomain === null) {
    try {
      coordinateDomain = readLayeredCoordinateDomain(sourceScene);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      throw new ModelSurfaceError("Converter produced invalid native vector coordinate metadata.");
    }
  }
  if (coordinateDomain === null) {
    const logicalWidthMm = bbox[2]! * scaleFactor;
    const logicalHeightMm = bbox[3]! * scaleFactor;
    if (logicalWidthMm <= 0.0 || logicalHeightMm <= 0.0) {
      throw new ModelSurfaceError("Converter produced an invalid native vector canvas.");
    }
    const vectorGridMm = resolveVectorWriterGridMm(Math.max(Math.abs(logicalWidthMm), Math.abs(logicalHeightMm)));
    coordinateDomain = LayeredCoordinateDomain.fromCanvasAndLayers({
      widthMm: logicalWidthMm,
      heightMm: logicalHeightMm,
      xyGridMm: vectorGridMm,
      layerHeightsMm: new Array<number>(layerCount).fill(layerHeightMm),
    });
  }
  const domain = coordinateDomain as LayeredCoordinateDomain;
  if (domain.layerHeightsMm.length !== layerCount) {
    throw new ModelSurfaceError("Converter vector layer schedule does not match its coordinate domain.");
  }
  const logicalBounds = domain.writerCanvasBoundsMm;

  let patternBounds = patternScene.bounds!;
  const faceOrientation = String(ctx.bambu_face_orientation || "down").toLowerCase();
  let normalize: number[];
  if (faceOrientation === "down") {
    // The native vector engine prepared its single-sided scene for direct face-down export. Normalize it
    // back to a face-up local pattern before embedding; the assembled model receives the final rigid
    // face-down rotation as one unit.
    normalize = [
      -1.0, 0.0, 0.0, 0.0,
      0.0, 1.0, 0.0, logicalBounds[3]!,
      0.0, 0.0, -1.0, patternBounds[2] + patternBounds[5],
      0.0, 0.0, 0.0, 1.0,
    ];
  } else if (faceOrientation === "up") {
    // Up-facing vector scenes still use the translation-free SVG Y flip.
    normalize = [1, 0, 0, 0, 0, 1, 0, logicalBounds[3]!, 0, 0, 1, -patternBounds[2], 0, 0, 0, 1];
  } else {
    throw new ModelSurfaceError("Model-surface overlay requires a single display face.");
  }
  for (const [name, geometry] of patternScene.geometry) patternScene.geometry.set(name, transformMesh(geometry, normalize));
  patternBounds = patternScene.bounds!;
  void patternBounds;

  certifySurfacePatternScene(patternScene, domain);
  return new PreparedSurfacePattern(patternScene, buildScenePrintableFootprint(patternScene));
}

/** `dict(ctx.get("material_types") or {})`: S01 gives a Map, the material archive a plain object. */
function materialTypesOf(ctx: PipelineContext): Map<string, string | null> {
  const types = ctx.material_types;
  return new Map(types instanceof Map ? types : Object.entries(types || {}) as [string, string | null][]);
}

/**
 * Place a flush transparent film on the outward side of the local pattern, so that it touches the print bed once the
 * pattern is embedded.
 */
export function addSurfaceCoatingPattern(
  pattern: PreparedSurfacePattern, ctx: PipelineContext, converterParams: Record<string, any>,
): PreparedSurfacePattern {
  const coatingHeightMm = resolveCoatingHeightMm(
    Object.hasOwn(converterParams, "coating_height_mm") ? converterParams.coating_height_mm : ctx.coating_height_mm,
  );
  let material = (ctx.resolved_coating_material ?? null) as ExportMaterial | null;
  if (material === null) {
    const materialTypes = materialTypesOf(ctx);
    const colors = ctx.preview_colors ?? {};
    material = resolveCoatingMaterial(converterParams.coating_material, {
      slotNames: ctx.slot_names ?? [],
      previewColors: (colors instanceof Map ? colors : new Map(Object.entries(colors))) as PreviewColors,
      materialTypes,
    });
    ctx.resolved_coating_material = material;
    ctx.material_types = materialTypes.set(material.name, material.materialType);
  }

  const { scene, printableFootprint } = pattern;
  const colorTopZ = scene.bounds![5];
  const mesh = transformMesh(
    extrudeCoatingFootprint(printableFootprint, coatingHeightMm), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, colorTopZ, 0, 0, 0, 1],
  );
  mesh.visual.faceColors = [...material.rgb, 255];
  mesh.metadata.name = material.name;
  mesh.metadata.bambu_material_name = material.name;
  scene.addGeometry(mesh, material.name, material.name);

  const domain = readLayeredCoordinateDomain(scene, { requireCertified: true });
  if (domain === null) throw new ModelSurfaceError("Overlay pattern coordinate-domain metadata is invalid.");
  const { canvasMinUnits, canvasMaxUnits, xyGridMm } = domain;
  certifySurfacePatternScene(scene, LayeredCoordinateDomain.fromCanvasAndLayers({
    widthMm: (canvasMaxUnits[0] - canvasMinUnits[0]) * xyGridMm,
    heightMm: (canvasMaxUnits[1] - canvasMinUnits[1]) * xyGridMm,
    xyGridMm,
    layerHeightsMm: [...domain.layerHeightsMm, coatingHeightMm],
  }));
  return new PreparedSurfacePattern(scene, printableFootprint);
}

function extrudeCoatingFootprint(footprint: Geometry, coatingHeightMm: number): Trimesh {
  const components = polygonComponents(footprint);
  if (components.length === 0) throw new ModelSurfaceError("Overlay pattern printable footprint is empty.");
  const meshes = components.map((component) => extrudePolygon(component, coatingHeightMm));
  const mesh = meshes.length === 1 ? meshes[0]! : concatenate(meshes);
  if (mesh.faceCount === 0) throw new ModelSurfaceError("Transparent coating mesh is empty.");
  return mesh;
}

/** Publish compatibility metadata and certify one canonical pattern. */
function certifySurfacePatternScene(patternScene: Scene, domain: LayeredCoordinateDomain): void {
  if (patternScene.geometry.size === 0) throw new ModelSurfaceError(MODEL_SURFACE_ARTWORK_NO_OVERLAP);
  patternScene.metadata[MODEL_SURFACE_DISPLAY_Z_BOUNDS_KEY] = [...domain.writerZBoundsMm];
  patternScene.metadata[MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY] = [...domain.layerHeightsMm];
  patternScene.metadata[MODEL_SURFACE_LOGICAL_XY_BOUNDS_KEY] = [...domain.writerCanvasBoundsMm];
  try {
    certifyLayeredPatternScene(patternScene, domain);
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new ModelSurfaceError(error.message);
  }
}

/** Project the final printable vector meshes into an exact XY footprint. */
function buildScenePrintableFootprint(patternScene: Scene): Geometry {
  const slotFootprints: Geometry[] = [];
  let footprint: Geometry;
  try {
    for (const mesh of patternScene.geometry.values()) {
      if (mesh.faceCount === 0) continue;
      const normals = faceNormals(mesh);
      const polygons: Polygon[] = [];
      for (let face = 0; face < mesh.faceCount; face += 1) {
        if (!(normals[3 * face + 2]! > 1.0 - 1e-7)) continue;
        const corner = (index: number): [number, number] => {
          const vertex = mesh.faces[3 * face + index]!;
          return [mesh.vertices[3 * vertex]!, mesh.vertices[3 * vertex + 1]!];
        };
        const [a, b, c] = [corner(0), corner(1), corner(2)];
        const edgeA = [b[0] - a[0], b[1] - a[1]];
        const edgeB = [c[0] - a[0], c[1] - a[1]];
        const twiceArea = edgeA[0]! * edgeB[1]! - edgeA[1]! * edgeB[0]!;
        if (!(Math.abs(twiceArea) > 1e-12)) continue;
        polygons.push(new Polygon([a, b, c]));
      }
      if (polygons.length === 0) continue;
      const slotFootprint = unionAll(polygons);
      if (!slotFootprint.isEmpty) slotFootprints.push(slotFootprint);
    }
    footprint = unionAll(slotFootprints);
  } catch (error) {
    if (isModelSurfaceFatalError(error) || !(error instanceof Error) || error.constructor === Error ||
      error instanceof TypeError || error instanceof RangeError) throw error;
    throw new ModelSurfaceError("Converter produced an invalid native vector footprint.");
  }
  if (slotFootprints.length === 0 || footprint.isEmpty || !Number.isFinite(footprint.area) || footprint.area <= 0.0) {
    throw new ModelSurfaceError("Converter did not produce a printable native vector footprint.");
  }
  return footprint;
}

/** Return display voxels with embedded Z order and standard print orientation. */
function resolveSurfaceDisplayStack(ctx: PipelineContext, fullMatrix: NdArray): [NdArray, number[]] {
  if (fullMatrix.shape.length !== 3) throw new ModelSurfaceError("Converter produced an invalid voxel matrix.");
  const [depth, height, width] = fullMatrix.shape as [number, number, number];

  const materialMatrix = ctx.material_matrix as NdArray | undefined;
  let displayLayerCount: number;
  if (materialMatrix && typeof materialMatrix === "object" && "shape" in materialMatrix && materialMatrix.shape.length === 3) {
    displayLayerCount = materialMatrix.shape[2]!;
  } else {
    try {
      displayLayerCount = pyIntNumber(ctx.color_layers ?? null);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      throw new ModelSurfaceError("Converter did not report display layer count.");
    }
  }
  if (displayLayerCount <= 0 || displayLayerCount > depth) {
    throw new ModelSurfaceError("Converter produced an invalid display layer count.");
  }

  let canonicalHeights: number[];
  const canonicalRaw = ctx.display_layer_heights_mm;
  if (canonicalRaw === null || canonicalRaw === undefined) {
    let uniformRaw = ctx.layer_height_mm;
    if (uniformRaw === null || uniformRaw === undefined) uniformRaw = PrinterConfig.LAYER_HEIGHT;
    let uniform: number;
    try {
      uniform = pyFloatValue(uniformRaw);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      throw new ModelSurfaceError("Converter produced an invalid display layer height.");
    }
    canonicalHeights = new Array<number>(displayLayerCount).fill(uniform);
  } else {
    try {
      canonicalHeights = Array.from(canonicalRaw as ArrayLike<unknown>, (value) => pyFloatValue(value));
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      throw new ModelSurfaceError("Converter produced invalid display layer heights.");
    }
  }
  if (canonicalHeights.length !== displayLayerCount) {
    throw new ModelSurfaceError("Converter display layer heights do not match its layer count.");
  }
  if (!canonicalHeights.every((value) => Number.isFinite(value) && value > 0.0)) {
    throw new ModelSurfaceError("Converter display layer heights must be positive and finite.");
  }

  const faceOrientation = String(ctx.bambu_face_orientation || "down").toLowerCase();
  if (ctx.voxel_z_edges !== null && ctx.voxel_z_edges !== undefined) {
    const edges = validateLayerZEdges(ctx.voxel_z_edges, depth);
    const widths = Array.from({ length: depth }, (_, index) => edges[index + 1]! - edges[index]!);
    const displayWidths = faceOrientation === "down" ? widths.slice(0, displayLayerCount) : widths.slice(-displayLayerCount);
    if (displayWidths.some((value) => value !== 1n)) {
      throw new ModelSurfaceError("Converter display layers must retain their individual Z intervals.");
    }
  }
  let layers: number[];
  if (faceOrientation === "down") {
    // Reverse only the display stack so its viewing layer faces outward while the pattern is embedded.
    // The final rigid rotation of the assembled model supplies the print-time X mirror.
    layers = Array.from({ length: displayLayerCount }, (_, index) => displayLayerCount - 1 - index);
  } else if (faceOrientation === "up") {
    layers = Array.from({ length: displayLayerCount }, (_, index) => depth - displayLayerCount + index);
  } else {
    throw new ModelSurfaceError("Model-surface overlay requires a single display face.");
  }
  // np.ascontiguousarray of the selected planes, in the same dtype.
  const plane = height * width;
  const source = fullMatrix.data;
  const out = new (source.constructor as new (length: number) => typeof source)(displayLayerCount * plane);
  layers.forEach((layer, index) => out.set(source.subarray(layer * plane, (layer + 1) * plane) as never, index * plane));
  return [{ data: out, shape: [displayLayerCount, height, width], dtype: fullMatrix.dtype }, [...canonicalHeights].reverse()];
}
