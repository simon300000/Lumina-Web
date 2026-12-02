// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s08_auxiliary_meshes.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** S08 — Auxiliary meshes: backing, cloisonné wire, free colors, keychain loop, coating and outline. */

import { getLogger } from "../../api/structured_logging.ts";
import {
  AttributeError, IndexError, KeyError, OSError, OverflowError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors.ts";
import { interp } from "../../lib/np_math.ts";
import { roundDecimals } from "../../lib/np_round.ts";
import { union1d, unique } from "../../lib/np_sort.ts";
import { pyInt, pyIntNumber, pyLower, pyRoundInt, pyStr } from "../../lib/py_builtins.ts";
import { compareCodePoints } from "../../lib/python_json.ts";
import type { ReserveMemory } from "../../lib/reserve.ts";
import { Trimesh } from "../../lib/trimesh.ts";
import type { ImageArray } from "../../lib/types.ts";
import { Cv2Error } from "../../wasm/opencv.ts";
import { initEarcut } from "../../wasm/earcut.ts";
import { type Geometry, initGeos, translate } from "../../wasm/geos.ts";
import { createKeychainLoop } from "../geometry_utils.ts";
import { buildMaterialPreviewWarningExtra, resolveMaterialPreview } from "./preview_color_utils.ts";
import { MeshArrays, type NdArray, type SurfaceMesh, buildLabeledSurfaceMesh } from "../layered_meshing.ts";
import { copyMeshExportPartRanges, setConcatenatedMeshExportPartRanges } from "../mesh_export_parts.ts";
import { type BaseMesher, VoxelMesher, rasterizeBoundaryGeometry } from "../mesh_generators.ts";
import { resolveCoatingHeightMm, resolveLayerHeightMm } from "../print_layers.ts";
import type { BackingMetadata, Mask } from "./s06_voxel_building.ts";
import { type MeshContext, applyDiagonalTransform, toTrimesh } from "./s07_mesh_generation.ts";

const log = getLogger("core.pipeline.s08_auxiliary_meshes");

/** The errors that S08 logs and skips. */
const HANDLED_ERRORS = [
  ValueError, PyTypeError, KeyError, IndexError, AttributeError, OSError, RuntimeError, Cv2Error,
] as const;
const isHandled = (error: unknown): error is Error => HANDLED_ERRORS.some((type) => error instanceof type);

type Rgba = readonly number[];
type PreviewColors = Map<number | string, Rgba> | Record<string, Rgba>;

/** The S08 keys of the pipeline context. Keys and defaults are those of upstream. */
export interface AuxiliaryContext extends Omit<MeshContext, "preview_colors"> {
  mask_solid: Mask;
  matched_rgb: ImageArray;
  target_w?: number;
  total_layers: number;
  backing_metadata: Pick<BackingMetadata, "is_cloisonne">;
  preview_colors: PreviewColors;
  separate_backing?: boolean;
  separate_backing_color_id?: unknown;
  backing_color_id?: unknown;
  enable_cloisonne?: boolean;
  enable_coating?: boolean;
  coating_height_mm?: unknown;
  enable_outline?: boolean;
  outline_width?: number;
  structure_mode?: unknown;
  free_color_set?: Iterable<string> | null;
  add_loop?: boolean;
  loop_info?: Record<string, unknown> | null;
  bambu_face_orientation?: string | null;
  material_base_channel_idx?: unknown;
  resolved_coating_material?: { rgb: readonly number[]; name: string };
  batch_preview?: boolean;
  color_conf?: unknown;
  // Results
  loop_added?: boolean;
  outline_added?: boolean;
  preview_outline_mesh?: Trimesh;
}

export interface AuxiliaryOptions {
  /** Registers the arrays of the new meshes, which the caller releases. */
  reserve?: ReserveMemory;
}

// ---------------------------------------------------------------- helpers

/** Parse an outline color slot such as "Slot 2" to a material index, clamped to the valid range. */
export function parseOutlineSlot(slot: unknown, materialCount: number): number {
  if (typeof slot !== "string") return 0; // AttributeError of replace()
  try {
    const index = pyIntNumber(slot.replaceAll("Slot ", "")) - 1;
    return Math.max(0, Math.min(index, materialCount - 1));
  } catch (error) {
    if (error instanceof ValueError) return 0;
    throw error;
  }
}

/** `int(round(value))` for a Python float. */
function roundToInt(value: number): number {
  if (Number.isNaN(value)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(value)) throw new OverflowError("cannot convert float infinity to integer");
  return pyRoundInt(value);
}

/** Dilate a mask without clipping at the image border. Returns the padded mask and the padding. */
export function dilateMaskWithOutlinePadding(
  mask: Uint8Array, height: number, width: number, outlineWidthPx: number,
): { mask: Uint8Array; height: number; width: number; pad: number } {
  const pad = outlineWidthPx + 1;
  const paddedHeight = height + 2 * pad;
  const paddedWidth = width + 2 * pad;
  // cv2.dilate() with a 3x3 kernel, `outlineWidthPx` times: every cell within that Chebyshev distance.
  const rows = new Uint8Array(paddedHeight * paddedWidth);
  for (let y = 0; y < height; y++) {
    let last = -Infinity;
    const next = new Int32Array(width + 1).fill(2 ** 30);
    for (let x = width - 1; x >= 0; x--) next[x] = mask[y * width + x] !== 0 ? x : next[x + 1];
    for (let x = -outlineWidthPx; x < width + outlineWidthPx; x++) {
      if (x >= 0 && x < width && mask[y * width + x] !== 0) last = x;
      const ahead = next[Math.max(0, x)];
      if (x - last <= outlineWidthPx || ahead - x <= outlineWidthPx) rows[(y + pad) * paddedWidth + x + pad] = 1;
    }
  }
  const dilated = new Uint8Array(rows.length);
  for (let x = 0; x < paddedWidth; x++) {
    let last = -Infinity;
    const next = new Int32Array(paddedHeight + 1).fill(2 ** 30);
    for (let y = paddedHeight - 1; y >= 0; y--) next[y] = rows[y * paddedWidth + x] !== 0 ? y : next[y + 1];
    for (let y = 0; y < paddedHeight; y++) {
      if (rows[y * paddedWidth + x] !== 0) last = y;
      if (y - last <= outlineWidthPx || next[y] - y <= outlineWidthPx) dilated[y * paddedWidth + x] = 1;
    }
  }
  return { mask: dilated, height: paddedHeight, width: paddedWidth, pad };
}

function padMask(mask: Uint8Array, height: number, width: number, pad: number): Uint8Array {
  const out = new Uint8Array((height + 2 * pad) * (width + 2 * pad));
  for (let y = 0; y < height; y++) out.set(mask.subarray(y * width, (y + 1) * width), (y + pad) * (width + 2 * pad) + pad);
  return out;
}

/** A volume of `layers` equal planes. */
function repeatPlane(plane: Uint8Array, layers: number): Uint8Array {
  const data = new Uint8Array(plane.length * layers);
  for (let z = 0; z < layers; z++) data.set(plane, z * plane.length);
  return data;
}

/** A ring around the outer contour of the model, as thick as `outlineThicknessMm`. */
export function generateOutlineMesh(
  mask: Mask, pixelScale: number, outlineWidthMm: number, outlineThicknessMm: number, layerHeightMm: number,
  reserve?: ReserveMemory,
): SurfaceMesh | null {
  const [height, width] = mask.shape;
  const outlineWidthPx = Math.max(1, roundToInt(outlineWidthMm / pixelScale));
  const outlineLayers = Math.max(1, roundToInt(outlineThicknessMm / layerHeightMm));
  log.debug(`Width: ${outlineWidthMm}mm = ${outlineWidthPx}px, Thickness: ${outlineThicknessMm}mm = ${outlineLayers} layers`);
  const dilated = dilateMaskWithOutlinePadding(mask.data, height, width, outlineWidthPx);
  const original = padMask(mask.data, height, width, dilated.pad);
  const ring = dilated.mask.map((value, index) => value & (original[index] ^ 1));
  if (!ring.includes(1)) {
    log.debug("Ring mask is empty, skipping");
    return null;
  }
  const mesh = buildLabeledSurfaceMesh(
    { data: repeatPlane(ring, outlineLayers), shape: [outlineLayers, dilated.height, dilated.width], dtype: "bool" },
    { materialId: true, heightPx: dilated.height, reserve },
  );
  if (mesh === null) return null;
  const offset = -dilated.pad * pixelScale;
  applyDiagonalTransform(mesh.vertices, [pixelScale, pixelScale, layerHeightMm], [offset, offset, 0]);
  return mesh;
}

/** An exact fill mesh from a polygonal boundary. */
export function generateBoundaryFillMesh(
  mesher: BaseMesher, boundaryGeometry: Geometry | null, targetH: number, targetW: number, layers: number,
  padPixels = 0, reserve?: ReserveMemory,
): SurfaceMesh | null {
  if (boundaryGeometry === null || layers <= 0) return null;
  const pad = Math.max(0, Math.trunc(padPixels));
  const height = targetH + 2 * pad;
  const width = targetW + 2 * pad;
  const shifted = pad > 0 ? translate(boundaryGeometry, pad, pad) : boundaryGeometry;
  if (mesher instanceof VoxelMesher) {
    throw new PyTypeError("VoxelMesher.generate_mesh() got an unexpected keyword argument 'boundary_geometry'");
  }
  const fill = { data: new Int8Array(layers * height * width), shape: [layers, height, width], dtype: "int64" };
  const mesh = mesher.generateMesh(fill, 0, height, {
    boundaryGeometry: shifted, disableMaterialDilation: true, reserve,
  });
  if (mesh !== null && pad > 0) applyDiagonalTransform(mesh.vertices, [1, 1, 1], [-pad, -pad, 0]);
  return mesh;
}

/** Cover the highest occupied layer of each column with one coating thickness. */
export function generateFaceUpCoatingMesh(
  volume: NdArray, zEdges: BigInt64Array | null, mask: Mask, totalLayers: number, pixelScale: number,
  options: {
    layerHeightMm: number; coatingHeightMm: number; outlineWidthPx: number;
    boundaryGeometry: Geometry | null; boundaryOutlineGeometry: Geometry | null; reserve?: ReserveMemory;
  },
): SurfaceMesh | null {
  const [layers, rows, columns] = volume.shape;
  let [height, width] = [rows, columns];
  let roof = new Int32Array(height * width);
  for (let z = 0; z < layers; z++) {
    const top = zEdges === null ? z + 1 : Number(BigInt.asIntN(32, zEdges[z + 1]));
    for (let cell = 0, at = z * roof.length; cell < roof.length; cell++, at++) {
      if (Number(volume.data[at]) !== -1) roof[cell] = top;
    }
  }
  let pad = 0;
  const { boundaryGeometry, boundaryOutlineGeometry, outlineWidthPx } = options;
  const padRoof = (by: number): void => {
    const padded = new Int32Array((height + 2 * by) * (width + 2 * by));
    for (let y = 0; y < height; y++) padded.set(roof.subarray(y * width, (y + 1) * width), (y + by) * (width + 2 * by) + by);
    roof = padded;
    height += 2 * by;
    width += 2 * by;
  };
  if (boundaryGeometry !== null) {
    const body = rasterizeBoundaryGeometry(boundaryGeometry, { heightPx: height, widthPx: width });
    for (let cell = 0; cell < roof.length; cell++) if (body[cell] === 0) roof[cell] = 0;
    if (boundaryOutlineGeometry !== null) {
      pad = outlineWidthPx + 1;
      padRoof(pad);
      const outline = rasterizeBoundaryGeometry(
        translate(boundaryOutlineGeometry, pad, pad), { heightPx: height, widthPx: width },
      );
      for (let cell = 0; cell < roof.length; cell++) if (outline[cell] !== 0) roof[cell] = totalLayers;
    }
  } else {
    for (let cell = 0; cell < roof.length; cell++) if (mask.data[cell] === 0) roof[cell] = 0;
    if (outlineWidthPx > 0) {
      const dilated = dilateMaskWithOutlinePadding(mask.data, rows, columns, outlineWidthPx);
      pad = dilated.pad;
      padRoof(pad);
      const original = padMask(mask.data, rows, columns, pad);
      for (let cell = 0; cell < roof.length; cell++) {
        if (dilated.mask[cell] !== 0 && original[cell] === 0) roof[cell] = totalLayers;
      }
    }
  }

  // Keep the main stack on its own lattice. Coincident transitions must collapse even when float
  // multiplication and addition differ by a ULP.
  const { layerHeightMm, coatingHeightMm } = options;
  const roofMm = roundDecimals(Float64Array.from(roof, (value) => value * layerHeightMm), 12);
  const coatEndMm = roundDecimals(roofMm.map((value) => value + coatingHeightMm), 12);
  for (let cell = 0; cell < roof.length; cell++) if (roof[cell] === 0) coatEndMm[cell] = 0;
  const roofTops = unique(roofMm).values.filter((value) => value > 0);
  if (roofTops.length === 0) return null;
  const transitions = union1d(roofTops, roundDecimals(roofTops.map((value) => value + coatingHeightMm), 12));
  const planes = transitions.length - 1;
  const coating = new Uint8Array(planes * roof.length);
  for (let plane = 0; plane < planes; plane++) {
    const bottom = transitions[plane];
    for (let cell = 0; cell < roof.length; cell++) {
      coating[plane * roof.length + cell] = roofMm[cell] <= bottom && bottom < coatEndMm[cell] ? 1 : 0;
    }
  }
  const mesh = buildLabeledSurfaceMesh(
    { data: coating, shape: [planes, height, width], dtype: "bool" },
    { materialId: true, heightPx: height, reserve: options.reserve },
  );
  if (mesh === null) return null;
  // The walls are in interval-index space, with integer or half-integer vertices.
  const z = new Float64Array(mesh.vertices.length / 3);
  for (let vertex = 0; vertex < z.length; vertex++) z[vertex] = mesh.vertices[vertex * 3 + 2];
  const mapped = interp(z, Float64Array.from({ length: transitions.length }, (_, index) => index), transitions);
  for (let vertex = 0; vertex < z.length; vertex++) mesh.vertices[vertex * 3 + 2] = mapped[vertex];
  applyDiagonalTransform(mesh.vertices, [pixelScale, pixelScale, 1], [-pad * pixelScale, -pad * pixelScale, 0]);
  return mesh;
}

/** `_coerce_preview_rgba`: RGB or RGBA as integers, or white. */
export function coercePreviewRgba(color: unknown): number[] {
  const isSequence = Array.isArray(color) || (ArrayBuffer.isView(color) && !(color instanceof DataView));
  const values = color as ArrayLike<unknown>;
  if (isSequence && values.length >= 3) {
    try {
      const alpha = values.length >= 4 ? pyIntNumber(values[3]) : 255;
      return [pyIntNumber(values[0]), pyIntNumber(values[1]), pyIntNumber(values[2]), alpha];
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
  }
  return [255, 255, 255, 255];
}

function getColor(colors: PreviewColors, key: number | string): Rgba | undefined {
  if (colors instanceof Map) return colors.get(key);
  return Object.hasOwn(colors, key) ? colors[key] : undefined;
}

function setColor(colors: PreviewColors, key: string, color: Rgba): void {
  if (colors instanceof Map) colors.set(key, color);
  else colors[key] = color;
}

function deleteColor(colors: PreviewColors, key: string): void {
  if (colors instanceof Map) colors.delete(key);
  else delete colors[key];
}

/**
 * `_resolve_loop_material_style`: the colour and material name of the loop. A colour and name carried by
 * `loopInfo` are kept when they agree with `slot_names`; otherwise they are resolved again and written to
 * `loopInfo`. Throws ValueError when the material or its colour is unknown.
 */
export function resolveLoopMaterialStyle(
  ctx: Pick<AuxiliaryContext, "slot_names" | "color_conf" | "preview_colors" | "material_source">,
  loopInfo: Record<string, unknown>,
): [color: number[], materialName: string] {
  const materialId = loopInfo.color_id;
  const slotNames = ctx.slot_names;
  const colorConf = (ctx.color_conf || {}) as Record<string, unknown>;
  const carriedRgba = loopInfo.color_rgba;
  const carriedName = loopInfo.material_name;
  if (carriedRgba !== undefined && carriedRgba !== null && carriedName !== undefined && carriedName !== null) {
    const carried = resolveMaterialPreview({
      materialId, slotNames, previewColors: new Map([[materialId, carriedRgba]]), colorConf: {},
    });
    if (carried.isResolved && carried.material_name === pyStr(carriedName)) {
      return [[...carried.rgba!], carried.material_name!];
    }
  }
  const previewColors = ctx.preview_colors;
  const resolution = resolveMaterialPreview({ materialId, slotNames, previewColors, colorConf });
  if (!resolution.isResolved) {
    log.warning("Loop material preview metadata is unresolved", buildMaterialPreviewWarningExtra(resolution, {
      slotNames, previewColors, colorConf, materialSource: ctx.material_source ?? "lut",
    }));
    throw new ValueError("Loop material identity or preview color is unavailable");
  }
  loopInfo.material_name = resolution.material_name;
  loopInfo.color_rgba = [...resolution.rgba!];
  loopInfo.color_source = resolution.source;
  return [[...resolution.rgba!], resolution.material_name!];
}

/** `int(value)` with a default for TypeError and ValueError. */
function intOr(value: unknown, fallback: number): number {
  try {
    return pyIntNumber(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback;
    throw error;
  }
}

/** The color and material name of the backing and outline. */
export function resolveMaterialArchiveBaseAuxStyle(
  ctx: Pick<AuxiliaryContext, "material_source" | "material_base_channel_idx" | "slot_names">, colors: PreviewColors,
): [color: number[], materialName: string | null] {
  if (pyStr(ctx.material_source || "lut") !== "material_archive") {
    const first = getColor(colors, 0);
    return [coercePreviewRgba(first !== undefined && first.length > 0 ? first : getColor(colors, "0")), null];
  }
  const index = intOr(ctx.material_base_channel_idx ?? 0, 0);
  const color = getColor(colors, index) ?? getColor(colors, String(index));
  const slotNames = ctx.slot_names ?? [];
  return [coercePreviewRgba(color), index >= 0 && index < slotNames.length ? pyStr(slotNames[index]) : null];
}

/** `copy.deepcopy()` of mesh metadata, which only holds plain values. */
const copyMetadata = (metadata: Record<string, unknown>): Record<string, unknown> => structuredClone(metadata);

/** `mesh.copy()`, with its face colours but without export parts. */
function copyMesh(mesh: Trimesh): Trimesh {
  const copy = new Trimesh(
    Float64Array.from(mesh.vertices), Uint32Array.from(mesh.faces), copyMetadata(mesh.metadata),
  );
  copy.visual.copyFrom(mesh.visual);
  return copy;
}

/** `trimesh.util.concatenate()` of meshes with float64 vertices. The face colours are replaced later. */
function concatenateMeshes(meshes: readonly Trimesh[]): Trimesh {
  const vertices = new Float64Array(meshes.reduce((total, mesh) => total + mesh.vertices.length, 0));
  const faces = new Uint32Array(meshes.reduce((total, mesh) => total + mesh.faces.length, 0));
  const metadata: Record<string, unknown> = {};
  let vertexAt = 0;
  let faceAt = 0;
  for (const mesh of meshes) {
    vertices.set(mesh.vertices, vertexAt);
    const offset = vertexAt / 3;
    for (let index = 0; index < mesh.faces.length; index++) faces[faceAt + index] = mesh.faces[index] + offset;
    Object.assign(metadata, copyMetadata(mesh.metadata));
    vertexAt += mesh.vertices.length;
    faceAt += mesh.faces.length;
  }
  return new Trimesh(vertices, faces, metadata);
}

/** The reserved bytes of a mesh in the scene: its vertices and faces. */
const meshBytes = (mesh: Trimesh): number => mesh.vertices.byteLength + mesh.faces.byteLength;

// ---------------------------------------------------------------- stage

/**
 * Add the auxiliary meshes to the scene of S07. A part that fails with one of upstream's handled errors is
 * logged and skipped. The caller releases the arrays of the new meshes, as for S07.
 */
export async function run(ctx: AuxiliaryContext, options: AuxiliaryOptions = {}): Promise<AuxiliaryContext> {
  const start = performance.now();
  const { reserve } = options;
  const scene = ctx.scene!;
  const validSlotNames = ctx.valid_slot_names!;
  const volume = ctx.full_matrix;
  const zEdges = ctx.voxel_z_edges ?? null;
  const mask = ctx.mask_solid;
  const rgb = ctx.matched_rgb;
  const targetH = ctx.target_h;
  const targetW = ctx.target_w ?? mask.shape[1];
  const pixelScale = ctx.pixel_scale;
  const layerHeightMm = resolveLayerHeightMm(ctx);
  const totalLayers = ctx.total_layers;
  const colors = ctx.preview_colors;
  const transform = ctx.transform!;
  const mesher = ctx.mesher!;
  const separateBacking = ctx.separate_backing ?? false;
  const separateBackingColorId = "separate_backing_color_id" in ctx
    ? ctx.separate_backing_color_id : (ctx.backing_color_id ?? 0);
  const enableOutline = ctx.enable_outline ?? false;
  const outlineWidth = ctx.outline_width ?? 2.0;
  const structureMode = pyStr(ctx.structure_mode || "");
  const isDoubleSided = structureMode.includes("双面") || structureMode.includes("Double");
  const boundary = ctx.boundary_geometry ?? null;

  let boundaryCoatingGeometry = boundary;
  let boundaryOutlineGeometry: Geometry | null = null;
  let boundaryOutlineWidthPx = 0;
  let boundaryPadPixels = 0;
  if (boundary !== null && enableOutline) {
    boundaryOutlineWidthPx = Math.max(1, roundToInt(outlineWidth / Math.max(pixelScale, 1e-9)));
    boundaryCoatingGeometry = boundary.buffer(boundaryOutlineWidthPx);
    boundaryOutlineGeometry = boundaryCoatingGeometry.difference(boundary);
    boundaryPadPixels = boundaryOutlineWidthPx + 1;
  }

  const [scales, offsets] = diagonalOf(transform);
  const meshOptions = { zEdges, reserve };
  const added: Trimesh[] = [];
  /** Run one part. Only meshes that are added to the scene stay registered. */
  const part = (name: string, build: () => SurfaceMesh | null, add: (mesh: Trimesh) => void): void => {
    let surface: SurfaceMesh | null = null;
    let mesh: Trimesh | null = null;
    try {
      surface = build();
      if (surface !== null && surface.vertices.length > 0) {
        mesh = toTrimesh(surface);
        reserve?.(-surface.exportPartRanges.byteLength); // the contract of the mesh keeps the ranges
        surface = null;
        add(mesh);
      }
    } catch (error) {
      if (!isHandled(error)) throw error;
      log.error(`${name} generation failed: ${error.message}`, { error });
    } finally {
      if (surface !== null) reserve?.(-(surface.vertices.byteLength + surface.faces.byteLength + surface.exportPartRanges.byteLength));
      if (mesh !== null && !added.includes(mesh)) reserve?.(-meshBytes(mesh));
    }
  };
  const addToScene = (mesh: Trimesh, name: string, color: Rgba): void => {
    mesh.visual.faceColors = color;
    mesh.metadata.name = name;
    scene.addGeometry(mesh, name, name);
    added.push(mesh);
    validSlotNames.push(name);
  };

  try {
    let [baseColor, baseMaterialName] = resolveMaterialArchiveBaseAuxStyle(ctx, colors);
    const hasExplicitBackingColor = "separate_backing_color_id" in ctx &&
      ctx.separate_backing_color_id !== (ctx.material_base_channel_idx ?? null);
    if (separateBacking && (pyStr(ctx.material_source || "lut") !== "material_archive" || hasExplicitBackingColor)) {
      const index = intOr(separateBackingColorId, 0);
      const color = getColor(colors, index) ?? getColor(colors, String(index));
      if (color !== undefined) baseColor = coercePreviewRgba(color);
      const slotNames = ctx.slot_names ?? [];
      if (index >= 0 && index < slotNames.length) baseMaterialName = pyStr(slotNames[index]);
    }

    if (separateBacking) {
      part("Backing", () => mesher.generateMesh(volume, -2, targetH, meshOptions), (mesh) => {
        applyDiagonalTransform(mesh.vertices, scales, offsets);
        mesh.metadata.lumina_print_role = "backing";
        if (baseMaterialName) mesh.metadata.bambu_material_name = baseMaterialName;
        setColor(colors, "Backing", baseColor);
        addToScene(mesh, "Backing", baseColor);
      });
    }

    if (ctx.enable_cloisonne && ctx.backing_metadata.is_cloisonne) {
      part("Wire", () => mesher.generateMesh(volume, -3, targetH, meshOptions), (mesh) => {
        applyDiagonalTransform(mesh.vertices, scales, offsets);
        addToScene(mesh, "Wire", [218, 165, 32, 255]);
      });
    }

    if (ctx.free_color_set) {
      const freeColors = [...new Set([...ctx.free_color_set].filter(Boolean).map(pyLower))].sort(compareCodePoints);
      for (const hex of freeColors) {
        let color: number[] = [];
        part(`Free color ${hex}`, () => {
          const points = Array.from(hex);
          const [red, green, blue] = [1, 3, 5].map((at) => Number(pyInt(points.slice(at, at + 2).join(""), 16)));
          color = [red, green, blue, 255];
          const layerSize = rgb.height * rgb.width;
          const colorMask = new Uint8Array(layerSize);
          let isUsed = false;
          for (let cell = 0; cell < layerSize; cell++) {
            const at = cell * rgb.channels;
            if (rgb.data[at] === red && rgb.data[at + 1] === green && rgb.data[at + 2] === blue && mask.data[cell] !== 0) {
              colorMask[cell] = 1;
              isUsed = true;
            }
          }
          if (!isUsed) return null;
          const data = new Int8Array(volume.data.length);
          for (let at = 0; at < data.length; at++) {
            data[at] = colorMask[at % layerSize] !== 0 && Number(volume.data[at]) >= 0 ? 0 : -1;
          }
          return mesher.generateMesh({ data, shape: volume.shape, dtype: "int64" }, 0, targetH, meshOptions);
        }, (mesh) => {
          applyDiagonalTransform(mesh.vertices, scales, offsets);
          addToScene(mesh, `Free_${Array.from(hex).slice(1).join("")}`, color);
        });
      }
    }

    let loopAdded = false;
    if (ctx.add_loop && ctx.loop_info) {
      // Not caught: an unresolved material stops the pipeline, as in upstream.
      const [loopColor, loopMaterialName] = resolveLoopMaterialStyle(ctx, ctx.loop_info);
      const loopInfo = ctx.loop_info;
      let colorAdded = false;
      try {
        await Promise.all([initGeos(), initEarcut()]);
        const value = (key: string, fallback?: number): number => {
          const item = key in loopInfo ? loopInfo[key] : fallback;
          if (item === undefined) throw new KeyError(key);
          if (typeof item !== "number") throw new PyTypeError(`unsupported operand type for ${key}`);
          return item;
        };
        const mesh = createKeychainLoop(
          value("width_mm"), value("length_mm"), value("hole_dia_mm"), totalLayers * layerHeightMm,
          value("attach_x_mm"), value("attach_y_mm"), value("angle_deg", 0.0),
        );
        if (mesh.vertices.length === 0) throw new RuntimeError("Keychain loop geometry is empty");
        mesh.metadata.name = "Keychain_Loop"; // before the material, in upstream's key order
        mesh.metadata.bambu_material_name = loopMaterialName;
        if (getColor(colors, "Keychain_Loop") === undefined) {
          setColor(colors, "Keychain_Loop", [...loopColor]);
          colorAdded = true;
        }
        reserve?.(meshBytes(mesh));
        addToScene(mesh, "Keychain_Loop", loopColor);
        loopAdded = true;
        log.debug("Loop added successfully");
      } catch (error) {
        if (!isHandled(error)) throw error;
        if (colorAdded) deleteColor(colors, "Keychain_Loop");
        log.warning("Loop creation failed; continuing without loop", {
          event: "s08_keychain_loop_creation_failed",
          error_type: error.name,
          error_message: error.message,
          material_id: loopInfo.color_id ?? -1,
        });
      }
    }

    if (ctx.enable_coating) {
      let coatingOrientation = "";
      let coatingHeight = 0;
      part("Coating", () => {
        const coatingHeightMm = resolveCoatingHeightMm(ctx.coating_height_mm);
        const orientation = ctx.bambu_face_orientation || (isDoubleSided ? "double" : "down");
        const isFaceUp = orientation === "up";
        let coatingPad = 0;
        let mesh: SurfaceMesh | null;
        if (isFaceUp) {
          let outlineWidthPx = boundaryOutlineWidthPx;
          if (boundary === null && enableOutline) outlineWidthPx = Math.max(1, roundToInt(outlineWidth / pixelScale));
          mesh = generateFaceUpCoatingMesh(volume, zEdges, mask, totalLayers, pixelScale, {
            layerHeightMm, coatingHeightMm, outlineWidthPx, boundaryGeometry: boundary, boundaryOutlineGeometry, reserve,
          });
        } else if (boundary !== null) {
          mesh = generateBoundaryFillMesh(mesher, boundaryCoatingGeometry, targetH, targetW, 1, boundaryPadPixels, reserve);
        } else {
          let [coating, height, width] = [mask.data, mask.shape[0], mask.shape[1]];
          if (enableOutline) {
            const dilated = dilateMaskWithOutlinePadding(mask.data, height, width, Math.max(1, roundToInt(outlineWidth / pixelScale)));
            [coating, height, width, coatingPad] = [dilated.mask, dilated.height, dilated.width, dilated.pad];
          }
          const data = Int8Array.from(coating, (value) => (value !== 0 ? 0 : -1));
          mesh = mesher.generateMesh({ data, shape: [1, height, width], dtype: "int64" }, 0, height, { reserve });
        }
        if (mesh === null || mesh.vertices.length === 0) return mesh;
        if (!isFaceUp) {
          const offset = -coatingPad * pixelScale;
          applyDiagonalTransform(mesh.vertices, [pixelScale, pixelScale, coatingHeightMm], [offset, offset, -coatingHeightMm]);
        }
        coatingOrientation = orientation;
        coatingHeight = coatingHeightMm;
        return mesh;
      }, (mesh) => {
        // Upstream reads it after the concatenation, which has no other effect.
        const material = ctx.resolved_coating_material;
        if (material === undefined) throw new KeyError("resolved_coating_material");
        let coating = mesh;
        if (coatingOrientation === "double") {
          const top = copyMesh(mesh);
          copyMeshExportPartRanges(mesh, top);
          applyDiagonalTransform(top.vertices as Float64Array, [1, 1, 1], [0, 0, totalLayers * layerHeightMm + coatingHeight]);
          coating = concatenateMeshes([mesh, top]);
          setConcatenatedMeshExportPartRanges(coating, [mesh, top]);
          reserve?.(meshBytes(coating)); // the first mesh is released when the part ends
        }
        coating.metadata.bambu_material_name = material.name;
        addToScene(coating, "Coating", [...material.rgb, 255]);
      });
    }

    let outlineAdded = false;
    if (enableOutline) {
      part("Outline", () => {
        if (boundary === null) {
          return generateOutlineMesh(mask, pixelScale, outlineWidth, totalLayers * layerHeightMm, layerHeightMm, reserve);
        }
        const mesh = generateBoundaryFillMesh(
          mesher, boundaryOutlineGeometry, targetH, targetW, totalLayers, boundaryPadPixels, reserve,
        );
        if (mesh !== null) applyDiagonalTransform(mesh.vertices, [pixelScale, pixelScale, layerHeightMm], [0, 0, 0]);
        return mesh;
      }, (mesh) => {
        if (baseMaterialName) mesh.metadata.bambu_material_name = baseMaterialName;
        setColor(colors, "Outline", baseColor);
        addToScene(mesh, "Outline", baseColor);
        // A copy in image space before S09 moves the scene. It is not registered.
        if (ctx.batch_preview) ctx.preview_outline_mesh = copyMesh(mesh);
        outlineAdded = true;
      });
    }

    ctx.loop_added = loopAdded;
    ctx.outline_added = outlineAdded;
  } catch (error) {
    for (const mesh of added) reserve?.(-meshBytes(mesh));
    throw error;
  }
  const seconds = (performance.now() - start) / 1000;
  log.debug(`aux_meshes done: ${seconds.toFixed(3)}s`);
  (ctx._hifi_timings ??= {}).aux_meshes_s = seconds;
  return ctx;
}

/** The diagonal and translation of S07's transform, which has no other terms. */
function diagonalOf(matrix: Float64Array): [[number, number, number], [number, number, number]] {
  for (const at of [1, 2, 4, 6, 8, 9, 12, 13, 14]) {
    if (matrix[at] !== 0) throw new Error("S08 only supports S07's scaling transform");
  }
  return [[matrix[0], matrix[5], matrix[10]], [matrix[3], matrix[7], matrix[11]]];
}

