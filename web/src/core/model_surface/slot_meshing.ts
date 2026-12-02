// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/slot_meshing.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { OverflowError, ValueError } from "../../engine/errors.ts";
import { pyIntNumber } from "../../lib/py_builtins.ts";
import { Scene } from "../../lib/trimesh.ts";
import { type Geometry, GeometryCollection, box, unionAll } from "../../wasm/geos.ts";
import { type NdArray, buildLabeledSurfaceMesh, mergeBooleanRectangles } from "../layered_meshing.ts";
import { diagonalMatrix, toTrimesh, transformMesh } from "../pipeline/s07_mesh_generation.ts";

/** `preview_colors`: material id to colour, as a Map or a plain object. Missing ids use the default grey. */
export type SlotPreviewColors = ReadonlyMap<number, unknown> | Readonly<Record<number, unknown>>;

export interface PrintableFootprintOptions {
  fullMatrix: NdArray;
  materialCount: number;
  targetH: number;
  pixelScale: number;
}

/**
 * Build the exact XY footprint occupied by printable material voxels.
 *
 * A pixel belongs to the footprint only when at least one displayed layer references a valid material slot.
 * The pixel-corner coordinates and Y-axis flip match {@link buildSlotSurfaceSceneFromVoxels}. Needs `initGeos()`.
 */
export function buildPrintableFootprintFromVoxels(
  { fullMatrix, materialCount, targetH, pixelScale }: PrintableFootprintOptions,
): Geometry {
  if (fullMatrix.shape.length !== 3) throw new ValueError("full_matrix must be a 3D voxel matrix.");
  if (materialCount <= 0) throw new ValueError("material_count must be positive.");
  if (targetH <= 0 || pixelScale <= 0) throw new ValueError("target_h and pixel_scale must be positive.");

  const [depth, height, width] = fullMatrix.shape as [number, number, number];
  const count = pyIntNumber(materialCount);
  const plane = height * width;
  const printable = new Uint8Array(plane);
  const data = fullMatrix.data as ArrayLike<number | bigint>;
  for (let z = 0; z < depth; z += 1) {
    const offset = z * plane;
    for (let index = 0; index < plane; index += 1) {
      const value = data[offset + index]!;
      if (value >= 0 && value < count) printable[index] = 1;
    }
  }
  const rectangles = mergeBooleanRectangles({ data: printable, shape: [height, width], dtype: "bool" });
  if (rectangles.length === 0) return new GeometryCollection();

  const scale = pixelScale;
  const boxes = [];
  for (let row = 0; row < rectangles.length; row += 4) {
    const x0 = rectangles[row]!;
    const y0 = rectangles[row + 1]!;
    const x1 = rectangles[row + 2]!;
    const y1 = rectangles[row + 3]!;
    const worldY0 = targetH - y1;
    const worldY1 = targetH - y0;
    boxes.push(box(x0 * scale, worldY0 * scale, x1 * scale, worldY1 * scale));
  }
  return unionAll(boxes);
}

export interface SlotSurfaceSceneOptions {
  fullMatrix: NdArray;
  slotNames: readonly string[];
  previewColors: SlotPreviewColors;
  targetH: number;
  pixelScale: number;
  layerHeightsMm: ArrayLike<number>;
}

/**
 * Build a model-surface slot scene with the shared indexed core.
 *
 * The common surface builder removes internal voxel interfaces and shares final boundary indices. Its integer
 * or half-integer Z levels are then mapped once onto the supplied physical layer-height schedule.
 */
export function buildSlotSurfaceSceneFromVoxels(
  { fullMatrix, slotNames, previewColors, targetH, pixelScale, layerHeightsMm }: SlotSurfaceSceneOptions,
): Scene {
  if (fullMatrix.shape.length !== 3) throw new ValueError("full_matrix must be a 3D voxel matrix.");
  if (targetH <= 0 || pixelScale <= 0) throw new ValueError("target_h and pixel_scale must be positive.");
  const layerHeights = Float64Array.from(layerHeightsMm);
  if (layerHeights.length !== fullMatrix.shape[0]) {
    throw new ValueError("layer_heights_mm must match the voxel matrix Z depth.");
  }
  if (!layerHeights.every((value) => Number.isFinite(value) && value > 0)) {
    throw new ValueError("layer_heights_mm must contain positive finite values.");
  }
  // np.concatenate(([0.0], np.cumsum(layer_heights))): a running sum, in order.
  const boundaries = new Float64Array(layerHeights.length + 1);
  for (let index = 0; index < layerHeights.length; index += 1) {
    boundaries[index + 1] = boundaries[index]! + layerHeights[index]!;
  }
  const maximumDoubledLayer = 2 * (boundaries.length - 1);

  const scene = new Scene();
  const transform = diagonalMatrix([pixelScale, pixelScale, 1]);

  slotNames.forEach((slotName, materialId) => {
    const surface = buildLabeledSurfaceMesh(fullMatrix, { materialId, heightPx: targetH });
    if (surface === null) return;
    const vertices = surface.vertices.slice();
    for (let index = 2; index < vertices.length; index += 3) {
      if (!Number.isFinite(vertices[index]!)) {
        throw new ValueError("Shared surface mesh left the model layer lattice.");
      }
    }
    for (let index = 2; index < vertices.length; index += 3) {
      const doubled = vertices[index]! * 2.0;
      const position = roundHalfEven(doubled);
      if (position < 0 || position > maximumDoubledLayer || !(Math.abs(doubled - position) <= 1e-9)) {
        throw new ValueError("Shared surface mesh left the model layer lattice.");
      }
    }
    for (let index = 2; index < vertices.length; index += 3) {
      const position = roundHalfEven(vertices[index]! * 2.0);
      const lower = Math.floor(position / 2);
      vertices[index] = position % 2 === 1
        ? 0.5 * (boundaries[lower]! + boundaries[lower + 1]!)
        : boundaries[lower]!;
    }
    const mesh = transformMesh(toTrimesh({ ...surface, vertices }), transform);
    mesh.visual.faceColors = coerceRgba(previewColorOf(previewColors, materialId));
    mesh.metadata.name = String(slotName);
    mesh.metadata.model_surface_physical_z_schedule = true;
    scene.addGeometry(mesh, String(slotName), String(slotName));
  });

  return scene;
}

/** `np.rint`: rounds half to even. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference < 0.5) return floor;
  if (difference > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** `preview_colors.get(mat_id)`. */
function previewColorOf(colors: SlotPreviewColors, materialId: number): unknown {
  if (colors instanceof Map) return colors.get(materialId);
  return Object.prototype.hasOwnProperty.call(colors, materialId)
    ? (colors as Readonly<Record<number, unknown>>)[materialId]
    : undefined;
}

/** `_coerce_rgba`: up to four channels as uint8, alpha 255 when only RGB is given. */
function coerceRgba(value: unknown): Uint8Array {
  let raw: unknown[];
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) raw = Array.from(value as unknown as ArrayLike<unknown>);
  else if (Array.isArray(value)) raw = [...value];
  else raw = [200, 200, 200, 255];
  if (raw.length < 4) raw = [...raw.slice(0, 3), 255];
  return Uint8Array.from(raw.slice(0, 4), (channel) => {
    const integer = pyIntNumber(channel);
    // np.asarray([...], dtype=np.uint8) rejects Python integers out of range (NumPy 2).
    if (integer < 0 || integer > 255) throw new OverflowError(`Python integer ${integer} out of bounds for uint8`);
    return integer;
  });
}
