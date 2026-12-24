// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s06_voxel_building.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * S06 — Voxel matrix building (5 modes).
 *
 * In cloisonné mode, S07 takes the enamel and the wire from the vector design. The voxels only give it the backing.
 */

import { getLogger } from "../../api/structured_logging.ts";
import {
  ImportError, KeyError, MemoryError, OSError, OverflowError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors.ts";
import { searchsorted, union1d } from "../../lib/np_sort.ts";
import { pyFloatValue, pyInt, pyRoundInt } from "../../lib/py_builtins.ts";
import type { ReserveMemory } from "../../lib/reserve.ts";
import type { ImageArray, NumberArray, TypedArray } from "../../lib/types.ts";
import { type Geometry, affineTransform } from "../../wasm/geos.ts";
import { loadOpenCV } from "../../wasm/opencv.ts";
import type { CloisonneDesign, EnamelMode, WireSource } from "../cloisonne.ts";
import type { HeightmapStats } from "../heightmap_loader.ts";
import { parseHexColor } from "../color_similarity.ts";
import { CloisonneChamberError } from "../errors.ts";
import { MeshArrays, type NdArray, type PyInt, equalMasks } from "../layered_meshing.ts";
import type { RasterMask } from "../outline_geometry.ts";
import {
  DEFAULT_LAYER_HEIGHT, backingLayers, magnetLayerCounts, reliefLayerCounts, resolveExportPlan,
} from "../print_layers.ts";
import { checkTaskCancelled } from "../task_cancellation.ts";
import { loadPieceBoundary } from "./piece_boundary.ts";
import { toImage, toShaped } from "./pipeline_context.ts";
import { hexToRgbTuple } from "./pipeline_utils.ts";

const log = getLogger("core.pipeline.s06_voxel_building");

/** Signed labels in the smallest type that can hold them. Use `dtype` for upstream's type. */
export type LabelData = Int8Array | Int16Array | Int32Array | Float64Array;
export type LabelVolume = NdArray<LabelData>;
/** (H, W) masks with 0 and 1. Upstream also accepts other numbers as a backing mask. */
export type Mask = NdArray<Uint8Array>;

export interface FridgeMagnet {
  shape?: string | null;
  diameter_mm?: number | null;
  width_mm?: number | null;
  height_mm?: number | null;
  thickness_mm?: number | null;
  center_x_mm?: number | null;
  center_y_mm?: number | null;
}

export interface BackingMetadata {
  backing_color_id: number;
  backing_z_range: [start: number, end: number];
  backing_z_min_map: NdArray<Int32Array | Float64Array>;
  backing_z_max_map: NdArray<Int32Array | Float64Array>;
  /** Z+1 original layer boundaries of the stored planes. Missing for a dense volume. */
  voxel_z_edges?: BigInt64Array;
  is_relief?: true;
  max_height_mm?: number;
  is_cloisonne?: true;
  wire_layers?: number;
}

export interface VoxelResult {
  volume: LabelVolume;
  metadata: BackingMetadata;
}

/** A dict keeps its order; a plain object moves keys that look like integers to the front. */
export type ColorHeightMap = ReadonlyMap<string, number> | Readonly<Record<string, number>>;

/** What S06 needs of `LUTMetadata`. To do: use config.ts and get_source_kind() once they are in main. */
export interface LutSource {
  sourceKind: string;
  base_channel_idx?: number | null;
}

export interface VoxelContext {
  material_matrix: NdArray;
  /** Either array form (toShaped). Cloisonné mode removes the parts that are too small to print. */
  mask_solid: Mask | ImageArray;
  matched_rgb: ImageArray;
  pixel_scale: number;
  spacer_thick: number;
  layer_height_mm?: unknown;
  material_source?: unknown;
  material_layer_height_mm?: unknown;
  structure_mode?: string;
  backing_color_id?: number;
  backing_mask?: NdArray | ImageArray | null;
  color_mode?: string;
  enable_cloisonne?: boolean;
  wire_width_mm?: number;
  wire_height_mm?: number;
  nozzle_size?: string | number | null;
  quantize_colors?: number;
  cloisonne_wire_source?: string | null;
  cloisonne_enamel_mode?: string | null;
  cloisonne_fill_mode?: string;
  cloisonne_recipe_mask?: RasterMask | null;
  /** The artwork, which guides the wire. */
  image_path?: string | null;
  modeling_mode?: string | null;
  svg_pixels_per_mm?: number | null;
  target_width_mm?: number;
  cloisonne_wire_map_path?: string | null;
  cloisonne_wire_map_box?: readonly [number, number, number, number] | null;
  cloisonne_wire_map_invert?: boolean | null;
  piece_boundary_geometry_path?: string | null;
  target_w?: number;
  target_h?: number;
  enable_relief?: boolean;
  color_height_map?: ColorHeightMap | null;
  height_mode?: string;
  heightmap_path?: string | null;
  heightmap_max_height?: number | null;
  height_identity_rgb?: ImageArray | null;
  relief_global_max_height?: number | null;
  enable_fridge_magnet?: boolean;
  fridge_magnets?: readonly FridgeMagnet[] | null;
  lut_metadata?: LutSource | null;
  enable_coating?: boolean;
  coating_height_mm?: unknown;
  /** Colours that get their own material, as `#rrggbb`. */
  free_color_set?: ReadonlySet<string> | readonly string[] | null;
  /** Read and extended when a flat face-up stack has free colours. */
  slot_names?: readonly string[];
  preview_colors?: ReadonlyMap<number | string, unknown> | Record<string, unknown>;
  // Results
  /** The free colours already have their own labels in the volume, so S08 adds no meshes for them. */
  free_colors_in_optical_stack?: boolean;
  error?: string | null;
  /** Cloisonné mode only. */
  cloisonne_design?: CloisonneDesign;
  boundary_geometry?: Geometry | null;
  full_matrix?: LabelVolume;
  voxel_z_edges?: BigInt64Array | null;
  backing_metadata?: BackingMetadata;
  total_layers?: number;
  heightmap_stats?: HeightmapStats | null;
  bambu_base_height_mm?: number;
  bambu_color_height_mm?: number;
  bambu_face_orientation?: "up" | "down" | "double";
  enable_base_layer_height_modifier?: boolean;
  _hifi_timings?: Record<string, unknown>;
}

// ---------------------------------------------------------------- numbers and arrays

/** Layers of the raised wire: `max(1, int(round(thickness / layer height)))`. */
const wireLayerCount = (thicknessMm: number, layerHeightMm: number): number =>
  Math.max(1, pyRoundInt(thicknessMm / layerHeightMm));

const pyTuple = (shape: readonly number[]): string => `(${shape.join(", ")}${shape.length === 1 ? "," : ""})`;

/** Zero-based integers up to `largest`, in the smallest type that holds them. */
function createIntegers(largest: number, length: number, allocations: MeshArrays): Int32Array | Float64Array {
  return allocations.create<Int32Array | Float64Array>(largest < 2 ** 31 ? Int32Array : Float64Array, length);
}

/** Read labels as Numbers. They must be exact. */
function labelReader(matrix: NdArray): (index: number) => number {
  const { data } = matrix;
  if (!(data instanceof BigInt64Array || data instanceof BigUint64Array)) return (index) => data[index];
  return (index) => {
    const value = Number(data[index]);
    if (!Number.isSafeInteger(value)) throw new Error("Material IDs above 2**53 - 1 are not supported");
    return value;
  };
}

/** A volume of -1 that can hold the labels of the matrix and `extra`. */
function createVolume(
  material: NdArray, extra: readonly number[], shape: [number, number, number], dtype: string,
  allocations: MeshArrays,
): LabelVolume {
  const read = labelReader(material);
  let low = Math.min(-1, ...extra);
  let high = Math.max(-1, ...extra);
  for (let index = 0; index < material.data.length; index++) {
    const value = read(index);
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const type = low >= -(2 ** 7) && high < 2 ** 7 ? Int8Array
    : low >= -(2 ** 15) && high < 2 ** 15 ? Int16Array
    : low >= -(2 ** 31) && high < 2 ** 31 ? Int32Array : Float64Array;
  const data = allocations.create<LabelData>(type, shape[0] * shape[1] * shape[2]);
  return { data: data.fill(-1) as LabelData, shape, dtype };
}

/**
 * Preserve signed material labels, widening only for a larger backing ID:
 * np.promote_types(dtype, np.min_scalar_type(backing ID)).
 */
export function compactLabelDtype(dtype: string, backingColorId: PyInt): string {
  const value = BigInt(backingColorId);
  const bits = { int8: 8, int16: 16, int32: 32, int64: 64 }[dtype];
  if (bits === undefined) return "int64";
  const fits = (size: number): boolean => BigInt.asIntN(size, value) === value;
  if (fits(bits)) return dtype;
  if (value < 0n) return `int${[16, 32, 64].find((size) => size >= bits && fits(size))}`;
  // A signed type that also holds every value of the smallest unsigned type
  const unsignedBits = [8, 16, 32].find((size) => BigInt.asUintN(size, value) === value);
  return unsignedBits === undefined ? "float64" : `int${Math.max(bits, unsignedBits * 2)}`;
}

function checkGrid(material: NdArray, masks: readonly NdArray[]): [height: number, width: number, layers: number] {
  const [height, width, layers] = material.shape;
  for (const mask of masks) {
    // S02-S05 always create these arrays in one size. NumPy would report a broadcasting error.
    if (mask.shape.length !== 2 || mask.shape[0] !== height || mask.shape[1] !== width) {
      throw new Error("S06 arrays have different sizes");
    }
  }
  return [height, width, layers];
}

// ---------------------------------------------------------------- metadata

/** Populate Bambu base-layer modifier values from voxel-stage inputs. */
function updateBambuBaseLayerCtxFromVoxels(
  ctx: VoxelContext,
  options: {
    colorMode: string; structureMode: string; numLayers: number; thicknessMm: number;
    faceOrientationOverride: "up" | null;
  },
): void {
  Object.assign(ctx, resolveExportPlan({
    ...ctx, structure_mode: options.structureMode, color_mode: options.colorMode, color_layers: options.numLayers,
    spacer_thick: options.thicknessMm, bambu_face_orientation: options.faceOrientationOverride,
  }).meshMetadata());
}

const isDoubleSided = (mode: string): boolean => mode.includes("双面") || mode.includes("Double");

/** Normalize hex keys to `#rrggbb`. A repeated key keeps its first position and its last value. */
export function normalizeColorHeightMap(map: ColorHeightMap): Map<string, number> {
  const entries = map instanceof Map ? map.entries() : Object.entries(map as Record<string, number>);
  const normalized = new Map<string, number>();
  for (const [key, value] of entries) normalized.set(key.startsWith("#") ? key : `#${key}`, value);
  return normalized;
}

// ---------------------------------------------------------------- fridge magnets

/** Return solid silhouette bounds in model-space millimeters: min x, min y, max x, max y. */
function maskSolidBoundsMm(mask: Mask, pixelScale: number): [number, number, number, number] | null {
  const [height, width] = mask.shape;
  let minRow = Infinity;
  let maxRow = -1;
  let minColumn = Infinity;
  let maxColumn = -1;
  for (let row = 0, index = 0; row < height; row++) {
    for (let column = 0; column < width; column++, index++) {
      if (mask.data[index] === 0) continue;
      minRow = Math.min(minRow, row);
      maxRow = row;
      minColumn = Math.min(minColumn, column);
      maxColumn = Math.max(maxColumn, column);
    }
  }
  if (pixelScale <= 0 || maxRow < 0) return null;
  return [
    minColumn * pixelScale, (height - (maxRow + 1)) * pixelScale,
    (maxColumn + 1) * pixelScale, (height - minRow) * pixelScale,
  ];
}

/** Convert centered preview-space magnet coordinates to raw model-space mm. */
function convertCenteredFridgeCoordsToRawMm(
  mask: Mask, pixelScale: number, centerXMm: number, centerYMm: number,
): [number, number] {
  const bounds = maskSolidBoundsMm(mask, pixelScale);
  const [height, width] = mask.shape;
  const x = bounds === null ? (width / 2) * pixelScale : (bounds[0] + bounds[2]) / 2;
  const y = bounds === null ? (height / 2) * pixelScale : (bounds[1] + bounds[3]) / 2;
  return [x + centerXMm, y + centerYMm];
}

/** Build a 2D raster mask for a fridge-magnet cavity footprint. */
function buildFridgeMagnetFootprintMask(
  mask: Mask, pixelScale: number, magnet: FridgeMagnet, allocations: MeshArrays,
): Uint8Array {
  const [height, width] = mask.shape;
  const footprint = allocations.create(Uint8Array, height * width);
  if (pixelScale <= 0) return footprint;
  const [centerX, centerY] = convertCenteredFridgeCoordsToRawMm(
    mask, pixelScale, magnet.center_x_mm ?? 0, magnet.center_y_mm ?? 0,
  );
  const shape = (magnet.shape ?? "").toLowerCase();
  let contains: (dx: number, dy: number) => boolean;
  if (shape === "round") {
    const radius = (magnet.diameter_mm ?? 0) / 2;
    if (radius <= 0) return footprint;
    const limit = radius * radius + 1e-12;
    contains = (dx, dy) => dx * dx + dy * dy <= limit;
  } else if (shape === "rect") {
    const halfWidth = (magnet.width_mm ?? 0) / 2;
    const halfHeight = (magnet.height_mm ?? 0) / 2;
    if (halfWidth <= 0 || halfHeight <= 0) return footprint;
    contains = (dx, dy) => Math.abs(dx) <= halfWidth + 1e-9 && Math.abs(dy) <= halfHeight + 1e-9;
  } else {
    return footprint;
  }
  for (let row = 0, index = 0; row < height; row++) {
    const dy = (height - row - 0.5) * pixelScale - centerY;
    for (let column = 0; column < width; column++, index++) {
      const dx = (column + 0.5) * pixelScale - centerX;
      if (mask.data[index] !== 0 && contains(dx, dy)) footprint[index] = 1;
    }
  }
  return footprint;
}

/** Resolve the blind cavity Z range inside the backing block. */
export function resolveFridgeCavityZRange(
  [backingStart, backingEnd]: readonly [number, number], shellLayers: number, cavityLayers: number,
): [start: number, end: number] | null {
  if (cavityLayers <= 0 || shellLayers <= 0) return null;
  const available = backingEnd - backingStart + 1;
  if (available <= 0 || shellLayers + cavityLayers > available) return null;
  const start = backingStart === 0 ? backingStart + shellLayers : backingEnd - shellLayers - cavityLayers + 1;
  const end = start + cavityLayers - 1;
  return start < backingStart || end > backingEnd ? null : [start, end];
}

/** Copy the given planes into a new volume. */
function takePlanes(volume: LabelVolume, planes: ArrayLike<number>, allocations: MeshArrays): LabelVolume {
  const [, height, width] = volume.shape;
  const size = height * width;
  const data = allocations.create<LabelData>(
    volume.data.constructor as Int8ArrayConstructor, planes.length * size,
  );
  for (let plane = 0; plane < planes.length; plane++) {
    data.set(volume.data.subarray(planes[plane] * size, (planes[plane] + 1) * size), plane * size);
  }
  allocations.release(volume.data);
  return { data, shape: [planes.length, height, width], dtype: volume.dtype };
}

/** Cut backing at physical layer boundaries, including inside a compact slab. */
function carveFridgeMagnetCavities(
  volume: LabelVolume, mask: Mask, pixelScale: number, metadata: BackingMetadata, magnets: readonly FridgeMagnet[],
  layerHeightMm: number, allocations: MeshArrays,
): LabelVolume {
  const { backing_z_min_map: minMap, backing_z_max_map: maxMap } = metadata;
  const cuts: { start: number; stop: number; magnet: FridgeMagnet }[] = [];
  for (const magnet of magnets) {
    const [shellLayers, cavityLayers] = magnetLayerCounts(magnet.thickness_mm ?? 0, layerHeightMm);
    const range = resolveFridgeCavityZRange(metadata.backing_z_range, shellLayers, cavityLayers);
    if (range !== null) cuts.push({ start: range[0], stop: range[1] + 1, magnet });
  }

  let edges = metadata.voxel_z_edges;
  if (edges === undefined) {
    edges = BigInt64Array.from({ length: volume.shape[0] + 1 }, (_, z) => BigInt(z));
  } else if (cuts.length > 0) {
    // Variable-height relief is still dense here. Uniform backing needs a new boundary at each cavity
    // floor or roof inside its slab.
    const cutEdges = BigInt64Array.from(cuts.flatMap(({ start, stop }) => [BigInt(start), BigInt(stop)]));
    const splitEdges = union1d(edges, cutEdges);
    if (splitEdges.length !== edges.length) {
      const sources = searchsorted(edges, splitEdges.subarray(0, -1), "right").map((position) => position - 1);
      volume = takePlanes(volume, sources, allocations);
      edges = splitEdges;
      metadata.voxel_z_edges = edges;
    }
  }

  const planeSize = mask.data.length;
  for (const { start, stop, magnet } of cuts) {
    checkTaskCancelled();
    const footprint = buildFridgeMagnetFootprintMask(mask, pixelScale, magnet, allocations);
    const [first, pastLast] = searchsorted(edges, BigInt64Array.of(BigInt(start), BigInt(stop)));
    for (let plane = first; plane < pastLast; plane++) {
      const z = Number(edges[plane]);
      for (let index = 0; index < planeSize; index++) {
        // Where there is no backing, both maps are -1.
        if (footprint[index] !== 0 && minMap.data[index] >= 0 && minMap.data[index] <= z && z <= maxMap.data[index]) {
          volume.data[plane * planeSize + index] = -1;
        }
      }
    }
    allocations.release(footprint);
  }
  return volume;
}

/** Store one complete label plane per consecutive run after all cuts. */
export function coalesceCarvedPlanes(
  volume: LabelVolume, metadata: Pick<BackingMetadata, "voxel_z_edges">, allocations = new MeshArrays(),
): LabelVolume {
  const [depth, height, width] = volume.shape;
  const size = height * width;
  const plane = (z: number): LabelData => volume.data.subarray(z * size, (z + 1) * size);
  const starts = [0];
  for (let z = 1; z < depth; z++) {
    if (!equalMasks(plane(z) as ArrayLike<number> as Uint8Array, plane(z - 1) as ArrayLike<number> as Uint8Array)) {
      starts.push(z);
    }
  }
  if (starts.length === depth) return volume;
  const edges = metadata.voxel_z_edges;
  metadata.voxel_z_edges = BigInt64Array.from(
    [...starts, depth], (boundary) => edges === undefined ? BigInt(boundary) : edges[boundary],
  );
  return takePlanes(volume, starts, allocations);
}

/** Resolve the backing fill id for actual generation. */
function resolveGenerationBackingColorId(backingColorId: number, metadata: LutSource | null | undefined): number {
  // Negative labels reserve a separate mesh; its material is assigned at export.
  if (backingColorId < 0 || !metadata || metadata.sourceKind === "legacy_lookup") return Math.trunc(backingColorId);
  const baseChannel = Math.trunc(metadata.base_channel_idx ?? backingColorId);
  if (baseChannel >= 0) return baseChannel;
  log.warning(
    `Invalid metadata base_channel_idx=${baseChannel} for generation, falling back to backing_color_id=${backingColorId}`,
  );
  return Math.trunc(backingColorId);
}

// ---------------------------------------------------------------- builders

export interface BuildOptions {
  backingMask?: NdArray | null;
  compactBacking?: boolean;
  layerHeightMm?: number;
  allocations?: MeshArrays;
}

/** Use the physical backing footprint, falling back to the color mask. */
function resolveBackingMask(backingMask: NdArray | null | undefined, solid: Mask, allocations: MeshArrays): Mask {
  if (!backingMask) return solid;
  const { data, shape } = backingMask;
  if (shape.length !== solid.shape.length || shape.some((size, axis) => size !== solid.shape[axis])) {
    throw new ValueError(
      `backing_mask shape ${pyTuple(shape)} does not match mask_solid shape ${pyTuple(solid.shape)}`,
    );
  }
  const footprint = allocations.create(Uint8Array, data.length);
  for (let index = 0; index < data.length; index++) footprint[index] = data[index] == 0 ? 0 : 1;
  return { data: footprint, shape, dtype: "bool" };
}

/** Per-pixel backing Z bounds: -1 outside the footprint. */
function uniformMetadata(
  backingColorId: number, footprint: Mask, range: [number, number], allocations: MeshArrays,
): BackingMetadata {
  const map = (value: number): BackingMetadata["backing_z_min_map"] => {
    const data = createIntegers(range[1], footprint.data.length, allocations);
    for (let index = 0; index < data.length; index++) data[index] = footprint.data[index] !== 0 ? value : -1;
    return { data, shape: footprint.shape, dtype: "int64" };
  };
  return {
    backing_color_id: backingColorId,
    backing_z_range: range,
    backing_z_min_map: map(range[0]),
    backing_z_max_map: map(range[1]),
  };
}

/** Boundaries of planes with these widths. */
function edgesFromWidths(widths: readonly number[]): BigInt64Array {
  const edges = new BigInt64Array(widths.length + 1);
  widths.forEach((width, index) => {
    edges[index + 1] = edges[index] + BigInt(width);
  });
  return edges;
}

/** Copy one optical layer into a plane, only inside `solid` if it is given. */
function fillOptical(volume: LabelVolume, z: number, material: NdArray, layer: number, solid: Mask | null): void {
  checkTaskCancelled();
  const read = labelReader(material);
  const [height, width, layers] = material.shape;
  const size = height * width;
  for (let index = 0; index < size; index++) {
    if (solid === null || solid.data[index] !== 0) volume.data[z * size + index] = read(index * layers + layer);
  }
}

/** Fill the masked pixels of consecutive planes with one label. */
function fillPlanes(volume: LabelVolume, start: number, stop: number, mask: Uint8Array, value: number): void {
  for (let z = start, offset = start * mask.length; z < stop; z++, offset += mask.length) {
    checkTaskCancelled();
    for (let index = 0; index < mask.length; index++) {
      if (mask[index] !== 0) volume.data[offset + index] = value;
    }
  }
}

/**
 * Build the complete voxel matrix (Z, H, W) with its backing.
 *
 * With `compactBacking`, a uniform backing is stored as one label plane. The metadata then has
 * voxel_z_edges in original layer coordinates; backing_z_range and the per-pixel maps keep the
 * logical layer indices.
 */
export function buildVoxelMatrix(
  material: NdArray, solid: Mask, spacerThick: number, structureMode: string, backingColorId = 0,
  options: BuildOptions = {},
): VoxelResult {
  const { compactBacking = false, layerHeightMm = DEFAULT_LAYER_HEIGHT, allocations = new MeshArrays() } = options;
  if (material.shape.length !== 3) {
    throw new ValueError(`material_matrix must be 3D (H, W, N), got shape=${pyTuple(material.shape)}`);
  }
  const [height, width, opticalLayers] = checkGrid(material, [solid]);
  const footprint = resolveBackingMask(options.backingMask, solid, allocations);
  const spacerLayers = backingLayers(spacerThick, layerHeightMm);
  const storedSpacer = compactBacking ? 1 : spacerLayers;
  const isDouble = isDoubleSided(structureMode);
  const volume = createVolume(
    material, [backingColorId], [opticalLayers * (isDouble ? 2 : 1) + storedSpacer, height, width],
    compactBacking ? compactLabelDtype(material.dtype, backingColorId) : "int64", allocations,
  );
  for (let layer = 0; layer < opticalLayers; layer++) {
    fillOptical(volume, layer, material, layer, null);
    if (isDouble) fillOptical(volume, opticalLayers + storedSpacer + layer, material, opticalLayers - 1 - layer, null);
  }
  fillPlanes(volume, opticalLayers, opticalLayers + storedSpacer, footprint.data, backingColorId);

  const metadata = uniformMetadata(
    backingColorId, footprint, [opticalLayers, opticalLayers + spacerLayers - 1], allocations,
  );
  if (compactBacking) {
    const optical = new Array<number>(opticalLayers).fill(1);
    metadata.voxel_z_edges = edgesFromWidths([...optical, spacerLayers, ...(isDouble ? optical : [])]);
  }
  if (footprint !== solid) allocations.release(footprint.data);
  return { volume, metadata };
}

/**
 * Flat face-up voxel matrix: the backing is at the bottom (print-bed side) and the viewing surface at the top.
 *
 * Layer 0 of the material matrix is the viewing surface. For base 1024 stacks of 5-Color Extended mode it is -1
 * (air padding), so their viewing surface is 1 Z below the extended stacks, and each Z has at most 4 materials.
 */
export function buildVoxelMatrixFaceup(
  material: NdArray, solid: Mask, spacerThick: number, backingColorId = 0, options: BuildOptions = {},
): VoxelResult {
  const { compactBacking = false, layerHeightMm = DEFAULT_LAYER_HEIGHT, allocations = new MeshArrays() } = options;
  const [height, width, opticalLayers] = checkGrid(material, [solid]);
  const footprint = resolveBackingMask(options.backingMask, solid, allocations);
  const spacerLayers = backingLayers(spacerThick, layerHeightMm);
  const storedSpacer = compactBacking ? 1 : spacerLayers;
  const volume = createVolume(
    material, [backingColorId], [storedSpacer + opticalLayers, height, width],
    compactBacking ? compactLabelDtype(material.dtype, backingColorId) : "int64", allocations,
  );
  fillPlanes(volume, 0, storedSpacer, footprint.data, backingColorId);
  for (let layer = 0; layer < opticalLayers; layer++) {
    fillOptical(volume, storedSpacer + layer, material, opticalLayers - 1 - layer, solid);
  }
  const metadata = uniformMetadata(backingColorId, footprint, [0, spacerLayers - 1], allocations);
  if (compactBacking) {
    metadata.voxel_z_edges = edgesFromWidths([spacerLayers, ...new Array<number>(opticalLayers).fill(1)]);
  }
  if (footprint !== solid) allocations.release(footprint.data);
  return { volume, metadata };
}

export interface ReliefOptions {
  matchedRgb: ImageArray;
  material: NdArray;
  solid: Mask;
  colorHeightMap: ColorHeightMap;
  /** Height in mm for colors that are not in the map. */
  defaultHeight: number;
  backingColorId: number;
  /** Optional per-pixel heights. */
  heightMatrix?: Float32Array | null;
  /** Forces the maximum height, so that large-format tiles are consistent. */
  globalMaxHeight?: number | null;
  /** Source colors, used only to look up heights. Replacements must never change them. */
  heightIdentityRgb?: ImageArray | null;
  backingMask?: NdArray | null;
  /** Backing layers that every painted column keeps below its recipe. */
  minimumBackingLayers?: number;
  layerHeightMm?: number;
  allocations?: MeshArrays;
}

export interface ReliefColumns {
  /** The first optical layer of each column. */
  opticalStart: Int32Array | Float64Array;
  /** First and last backing layer of each column, or -1. */
  backingZMin: Int32Array | Float64Array;
  backingZMax: Int32Array | Float64Array;
  maxZLayers: number;
  maxHeightMm: number;
  /** maxHeightMm is an np.float32 upstream. */
  isFloat32: boolean;
}

/** Quantize the column heights once, without a three-dimensional volume. The caller releases the maps. */
export function reliefColumns(options: Omit<ReliefOptions, "backingColorId">): ReliefColumns {
  const {
    matchedRgb, material, solid, defaultHeight, heightMatrix = null, globalMaxHeight = null, minimumBackingLayers = 0,
    layerHeightMm = DEFAULT_LAYER_HEIGHT, allocations = new MeshArrays(),
  } = options;
  const colorHeightMap = normalizeColorHeightMap(options.colorHeightMap);
  const [height, width, opticalLayers] = checkGrid(material, [solid]);
  const size = height * width;
  const footprint = resolveBackingMask(options.backingMask, solid, allocations);
  const lookup = options.heightIdentityRgb ?? matchedRgb;
  if (lookup.height !== height || lookup.width !== width || lookup.channels !== 3) {
    throw new ValueError("height_identity_rgb shape must match the material matrix grid");
  }
  if (opticalLayers <= 0) throw new ValueError("material_matrix must contain at least one optical layer");

  // Step 1: per-pixel heights in float32. NumPy converts Python scalars to the type of the array.
  const heights = allocations.create(Float32Array, size);
  if (heightMatrix !== null) {
    if (heightMatrix.length !== size) throw new Error("S06 arrays have different sizes");
    const opticalThickness = Math.fround(opticalLayers * layerHeightMm);
    for (let index = 0; index < size; index++) {
      const value = heightMatrix[index];
      heights[index] = solid.data[index] !== 0 && value < opticalThickness ? opticalThickness : value;
    }
  } else {
    heights.fill(defaultHeight);
    for (const [color, colorHeight] of colorHeightMap) {
      checkTaskCancelled();
      const hex = [...color.replace(/^#+/, "")];
      const [r, g, b] = [0, 2, 4].map((at) => Number(pyInt(hex.slice(at, at + 2).join(""), 16)));
      const code = r * 65536 + g * 256 + b;
      for (let index = 0; index < size; index++) {
        if (solid.data[index] === 0) continue;
        const at = index * 3;
        if (lookup.data[at] * 65536 + lookup.data[at + 1] * 256 + lookup.data[at + 2] === code) {
          heights[index] = colorHeight;
        }
      }
    }
  }

  // Step 2: the number of layers. The largest array value is float32, and is divided in float32.
  const hasBackingMask = Boolean(options.backingMask);
  let maxHeightMm = globalMaxHeight ?? defaultHeight;
  let isFloat32 = false;
  if (globalMaxHeight === null) {
    for (let index = 0; index < size; index++) {
      if (solid.data[index] === 0 && !(hasBackingMask && footprint.data[index] !== 0)) continue;
      maxHeightMm = isFloat32 ? Math.max(maxHeightMm, heights[index]) : heights[index]; // NaN stays NaN
      isFloat32 = true;
    }
  }
  const MAX_LAYERS = 2 ** 31 - 1;
  if (maxHeightMm / layerHeightMm > MAX_LAYERS) {
    // NumPy would have to create this int64 array. It refuses sizes from 2**63 bytes, and cannot allocate smaller ones.
    const bytes = (maxHeightMm / layerHeightMm) * size * 8;
    if (bytes < 2 ** 63) throw new MemoryError("The relief has too many layers for the available memory");
    throw new ValueError("array is too big; `arr.size * arr.dtype.itemsize` is larger than the maximum possible size.");
  }
  let maxZLayers = Math.max(
    opticalLayers + 1, reliefLayerCounts(isFloat32 ? Float32Array.of(maxHeightMm) : [maxHeightMm], layerHeightMm)[0],
  );

  // Painted columns reserve space for the optical recipe above their backing. A backing-only column has
  // no recipe to subtract from its physical height. Heights above the maximum are clipped below.
  const highest = (maxZLayers + 1) * layerHeightMm;
  for (let index = 0; index < size; index++) {
    heights[index] = Math.min(Math.max(Math.fround(layerHeightMm), heights[index]), highest);
  }
  const requested = allocations.track(reliefLayerCounts(heights, layerHeightMm));
  allocations.release(heights);
  const bareLayers = hasBackingMask && heightMatrix === null ? backingLayers(defaultHeight, layerHeightMm) : 0;
  const largestZ = Math.max(maxZLayers, bareLayers);
  const opticalStart = createIntegers(largestZ, size, allocations);
  const maxMap = createIntegers(largestZ, size, allocations);
  const minMap = createIntegers(largestZ, size, allocations);
  let lastBackingZ = -1;
  for (let index = 0; index < size; index++) {
    const layers = Math.min(requested[index], maxZLayers);
    opticalStart[index] = Math.max(layers, opticalLayers + minimumBackingLayers) - opticalLayers;
    let top = footprint.data[index] !== 0 ? opticalStart[index] - 1 : -1;
    if (hasBackingMask && footprint.data[index] !== 0 && solid.data[index] === 0) {
      top = (heightMatrix === null ? bareLayers : layers) - 1;
    }
    maxMap[index] = top;
    minMap[index] = top >= 0 ? 0 : -1;
    lastBackingZ = Math.max(lastBackingZ, top);
  }
  allocations.release(requested);
  if (footprint !== solid) allocations.release(footprint.data);
  maxZLayers = Math.max(maxZLayers, lastBackingZ + 1);
  return { opticalStart, backingZMin: minMap, backingZMax: maxMap, maxZLayers, maxHeightMm, isFloat32 };
}

/**
 * Build a 2.5D relief voxel matrix with heights by color or by pixel.
 *
 * The optical layers are at the top of each column. Below them is the backing. Where there is backing
 * but no artwork, only backing fills the configured thickness or height.
 */
export function buildReliefVoxelMatrix(options: ReliefOptions): VoxelResult {
  const {
    material, solid, backingColorId, layerHeightMm = DEFAULT_LAYER_HEIGHT, allocations = new MeshArrays(),
  } = options;
  const { opticalStart, backingZMin: minMap, backingZMax: maxMap, maxZLayers, maxHeightMm, isFloat32 } =
    reliefColumns({ ...options, allocations });
  const [height, width, opticalLayers] = material.shape;
  const size = height * width;
  let lastBackingZ = -1;
  for (let index = 0; index < size; index++) lastBackingZ = Math.max(lastBackingZ, maxMap[index]);

  const volume = createVolume(material, [backingColorId], [maxZLayers, height, width], "int64", allocations);
  for (let z = 0, offset = 0; z <= lastBackingZ; z++, offset += size) {
    checkTaskCancelled();
    for (let index = 0; index < size; index++) if (maxMap[index] >= z) volume.data[offset + index] = backingColorId;
  }
  const read = labelReader(material);
  for (let layer = 0; layer < opticalLayers; layer++) {
    checkTaskCancelled();
    for (let index = 0; index < size; index++) {
      if (solid.data[index] === 0) continue;
      const z = opticalStart[index] + layer;
      if (z < maxZLayers) volume.data[z * size + index] = read(index * opticalLayers + opticalLayers - 1 - layer);
    }
  }
  allocations.release(opticalStart);

  // Python's max() compares a float32 with a float in float32, and keeps the first value if they are equal.
  const backingHeight = (lastBackingZ + 1) * layerHeightMm;
  const isBackingHigher = (isFloat32 ? Math.fround(backingHeight) : backingHeight) > maxHeightMm;
  return {
    volume,
    metadata: {
      backing_color_id: backingColorId,
      backing_z_range: [0, lastBackingZ], // relief stacks start on the bed and face up
      backing_z_min_map: { data: minMap, shape: [height, width], dtype: "int64" },
      backing_z_max_map: { data: maxMap, shape: [height, width], dtype: "int64" },
      is_relief: true,
      max_height_mm: isBackingHigher ? backingHeight : maxHeightMm,
    },
  };
}

/**
 * Build the voxel matrix for cloisonné mode, which is always single-sided and face-up: backing, then the
 * recipe in reverse order, then the raised wire. The wire has the label -3 and becomes its own object.
 */
export function buildCloisonneVoxelMatrix(
  material: NdArray, solid: Mask, wireframe: Uint8Array, spacerThick: number, wireHeightMm: number,
  backingColorId = 0, options: BuildOptions = {},
): VoxelResult {
  const { compactBacking = false, layerHeightMm = DEFAULT_LAYER_HEIGHT, allocations = new MeshArrays() } = options;
  const [height, width, opticalLayers] = checkGrid(material, [solid]);
  if (wireframe.length !== height * width) throw new Error("S06 arrays have different sizes");
  const footprint = resolveBackingMask(options.backingMask, solid, allocations);
  const spacerLayers = backingLayers(spacerThick, layerHeightMm);
  const wireLayers = wireLayerCount(wireHeightMm, layerHeightMm);
  const storedSpacer = compactBacking ? 1 : spacerLayers;
  const wireStart = storedSpacer + opticalLayers;
  const volume = createVolume(
    material, [backingColorId, -3], [wireStart + (compactBacking ? 1 : wireLayers), height, width],
    compactBacking ? compactLabelDtype(material.dtype, backingColorId) : "int64", allocations,
  );
  fillPlanes(volume, 0, storedSpacer, footprint.data, backingColorId);
  for (let layer = 0; layer < opticalLayers; layer++) {
    fillOptical(volume, storedSpacer + layer, material, opticalLayers - 1 - layer, solid);
  }
  const wire = allocations.create(Uint8Array, wireframe.length);
  for (let index = 0; index < wire.length; index++) {
    wire[index] = wireframe[index] !== 0 && solid.data[index] !== 0 ? 1 : 0;
  }
  fillPlanes(volume, wireStart, volume.shape[0], wire, -3);
  allocations.release(wire);

  const metadata = uniformMetadata(backingColorId, footprint, [0, spacerLayers - 1], allocations);
  metadata.is_cloisonne = true;
  metadata.wire_layers = wireLayers;
  if (compactBacking) {
    metadata.voxel_z_edges = edgesFromWidths(
      [spacerLayers, ...new Array<number>(opticalLayers).fill(1), wireLayers],
    );
  }
  if (footprint !== solid) allocations.release(footprint.data);
  return { volume, metadata };
}

// ---------------------------------------------------------------- stage

/** Load the heights of an external heightmap. */
async function loadHeightmap(
  ctx: VoxelContext, path: string, baseThickness: number,
): Promise<{ heights: Float32Array; stats: HeightmapStats | null }> {
  try {
    const { loadAndProcess } = await import("../heightmap_loader.ts");
    for (const key of ["target_w", "target_h"] as const) if (ctx[key] === undefined) throw new KeyError(key);
    const result = await loadAndProcess({
      heightmapPath: path,
      targetW: ctx.target_w!,
      targetH: ctx.target_h!,
      maxReliefHeight: ctx.heightmap_max_height ?? 5,
      baseThickness,
    });
    if (!result.success) throw new RuntimeError(`Heightmap processing failed: ${result.error}`);
    for (const warning of result.warnings) log.warning(warning);
    return { heights: result.height_matrix!, stats: result.stats };
  } catch (error) {
    const isExpected = [ImportError, OSError, ValueError, PyTypeError, KeyError].some((type) => error instanceof type);
    if (!isExpected) throw error;
    throw new RuntimeError(`Heightmap processing error: ${(error as Error).message}`, { cause: error });
  }
}

/** The material matrix without its layers. */
const withoutLayers = ({ shape: [height, width], dtype }: NdArray): NdArray =>
  ({ data: new Int32Array(0), shape: [height, width, 0], dtype });

/** `printable_silhouette()`, for a mask in either array form. */
async function silhouette(ctx: VoxelContext, mask: NdArray | ImageArray, nozzle: number): Promise<Mask> {
  const { printableSilhouette } = await import("../cloisonne.ts");
  const { data, shape } = toShaped<NdArray>(mask, { mask: true });
  const [height, width] = shape;
  const binary = Uint8Array.from(data as ArrayLike<number>, (value) => (value ? 1 : 0));
  const result = printableSilhouette({ data: binary, height, width }, ctx.pixel_scale, nozzle, await loadOpenCV());
  return { data: result.data, shape: [height, width], dtype: "bool" };
}

/** Pixels whose recipes the design must not merge: those of the colour replacements, and the free colours. */
function recipeMaskOf(ctx: VoxelContext): RasterMask | null {
  const given = ctx.cloisonne_recipe_mask ?? null;
  const freeColors = [...(ctx.free_color_set ?? [])];
  if (freeColors.length === 0) return given;
  const { data: rgb, height, width } = ctx.matched_rgb;
  const free = new Set(freeColors.map((color) => {
    const [r, g, b] = hexToRgbTuple(color);
    return r * 65536 + g * 256 + b;
  }));
  const data = new Uint8Array(height * width);
  for (let index = 0, at = 0; index < data.length; index++, at += 3) {
    const isFree = free.has(rgb[at] * 65536 + rgb[at + 1] * 256 + rgb[at + 2]);
    data[index] = isFree || (given !== null && given.data[index] !== 0) ? 1 : 0;
  }
  return { data, height, width };
}

/** The vector design of cloisonné mode. Also puts it and the boundary of the piece in the context. */
async function buildCloisonneDesign(
  ctx: VoxelContext, material: NdArray, solid: Mask, nozzle: number, threads: number | undefined,
): Promise<CloisonneDesign> {
  const { buildDesign, sourceGuide } = await import("../cloisonne.ts");
  const [height, width] = solid.shape;
  const pitch = ctx.pixel_scale;
  const boundary = await loadPieceBoundary(ctx.piece_boundary_geometry_path);
  ctx.boundary_geometry = boundary;
  const stacks = toImage(material) as ImageArray<NumberArray>;
  const { data } = material;
  if (data instanceof BigInt64Array || data instanceof BigUint64Array) stacks.data = Int32Array.from(data, Number);
  const design = await buildDesign({
    rgb: ctx.matched_rgb,
    solid: { data: solid.data, height, width },
    stacks,
    pitch,
    requestedWidth: ctx.wire_width_mm ?? 0.4,
    nozzle,
    colors: ctx.quantize_colors ?? 24,
    clip: boundary && affineTransform(boundary, [pitch, 0, 0, -pitch, 0, height * pitch]),
    recipeMask: recipeMaskOf(ctx),
    sourceRgb: await sourceGuide(ctx, height, width, { threads }),
    wireSource: (ctx.cloisonne_wire_source ?? "palette") as WireSource,
    enamelMode: (ctx.cloisonne_enamel_mode ?? "auto") as EnamelMode,
    svgPath: ctx.image_path,
    sampledBacking: ctx.backing_mask != null || Boolean(ctx.enable_fridge_magnet && ctx.fridge_magnets?.length),
    printedFill: (ctx.cloisonne_fill_mode ?? "printed") === "printed",
  }, { threads });
  ctx.cloisonne_design = design;
  return design;
}

/**
 * Give the optical voxels of each free colour their own slot, before the backing is added. Returns the material
 * matrix unchanged if there are no free colours; otherwise a copy that `allocations` holds.
 */
function separateFreeColors(ctx: VoxelContext, material: NdArray, solid: Mask, allocations: MeshArrays): NdArray {
  const values = [...(ctx.free_color_set ?? [])];
  if (values.length === 0) return material;
  const { data: rgb } = ctx.matched_rgb;
  const [height, width, layers] = material.shape;
  const read = labelReader(material);
  const labels = allocations.create(Int32Array, material.data.length);
  for (let index = 0; index < labels.length; index++) labels[index] = read(index);
  const slots = [...ctx.slot_names!];
  const previewColors = ctx.preview_colors!;
  const colors = new Map<number | string, unknown>(
    previewColors instanceof Map ? previewColors
      : Object.entries(previewColors).map(([key, value]) => [/^-?\d+$/.test(key) ? Number(key) : key, value]),
  );
  const wanted = new Map(values.map((value) => {
    const [r, g, b] = parseHexColor(value);
    return [r * 65536 + g * 256 + b, [r, g, b]] as const;
  }));
  for (const code of [...wanted.keys()].sort((a, b) => a - b)) {
    checkTaskCancelled();
    const slot = slots.length;
    let isUsed = false;
    for (let index = 0; index < height * width; index++) {
      const at = index * 3;
      if (solid.data[index] === 0 || rgb[at] * 65536 + rgb[at + 1] * 256 + rgb[at + 2] !== code) continue;
      isUsed = true;
      for (let layer = index * layers; layer < (index + 1) * layers; layer++) if (labels[layer] >= 0) labels[layer] = slot;
    }
    if (!isUsed) continue;
    slots.push(`Free_${code.toString(16).padStart(6, "0")}`);
    colors.set(slot, [...wanted.get(code)!, 255]);
  }
  ctx.slot_names = slots;
  ctx.preview_colors = colors;
  ctx.free_colors_in_optical_stack = true;
  return { data: labels, shape: material.shape, dtype: "int32" };
}

/**
 * Build the voxel matrix for the selected mode (standard, 5-color, cloisonné or relief) and add it to
 * the context, or set `ctx.error`. The caller releases `full_matrix` and both backing maps.
 */
export async function run(
  ctx: VoxelContext,
  options: {
    reserve?: ReserveMemory;
    /** For the rasterizer of SVG files. This never changes the result. */
    threads?: number;
  } = {},
): Promise<VoxelContext> {
  const start = performance.now();
  const allocations = new MeshArrays(options.reserve);
  const {
    material_matrix: material, mask_solid: rawSolid, color_mode: colorMode = "4-Color", pixel_scale: pixelScale,
    enable_cloisonne: enableCloisonne = false,
    color_height_map: colorHeightMap, height_mode: heightMode = "color", heightmap_path: heightmapPath = null,
    enable_fridge_magnet: enableFridgeMagnet = false,
  } = ctx;
  // Either array form (toShaped): S02 gives { dtype, shape, data }, the vector branch ImageArrays.
  let solid = toShaped<Mask>(rawSolid, { mask: true });
  const plan = resolveExportPlan(ctx);
  const { spacerThicknessMm: spacerThick, layerHeightMm, relief: enableRelief } = plan;
  let structureMode = plan.structure.mode;
  ctx.layer_height_mm = layerHeightMm;
  const magnets = ctx.fridge_magnets ?? [];
  const backingColorId = resolveGenerationBackingColorId(ctx.backing_color_id ?? 0, ctx.lut_metadata);

  let heightmapStats: HeightmapStats | null = null;
  const hasEmptyFields = enableCloisonne && ctx.cloisonne_fill_mode === "empty";
  let isBackingOnly = false;
  let volume: LabelVolume;
  let metadata: BackingMetadata;
  try {
    checkTaskCancelled();
    const nozzle = enableCloisonne ? pyFloatValue(ctx.nozzle_size || 0.4) : 0.4;
    if (enableCloisonne) {
      ctx.mask_solid = solid = await silhouette(ctx, solid, nozzle);
      if (ctx.backing_mask != null) {
        const backing = await silhouette(ctx, ctx.backing_mask, nozzle);
        ctx.backing_mask = backing;
        isBackingOnly = !solid.data.includes(1) && backing.data.includes(1);
      }
      structureMode = "单面";
    }
    const build = {
      backingMask: ctx.backing_mask == null ? ctx.backing_mask : toShaped<NdArray>(ctx.backing_mask),
      layerHeightMm, allocations,
    };
    const hasColors = colorHeightMap instanceof Map
      ? colorHeightMap.size > 0 : Object.keys(colorHeightMap ?? {}).length > 0;
    let result: VoxelResult;
    if (isBackingOnly) {
      // A cropped piece can contain just the explicitly selected backing.
      result = buildVoxelMatrixFaceup(
        withoutLayers(material), solid, spacerThick, backingColorId, { ...build, compactBacking: true },
      );
    } else if (enableCloisonne) {
      const design = await buildCloisonneDesign(ctx, material, solid, nozzle, options.threads);
      const [height, width] = solid.shape;
      result = buildCloisonneVoxelMatrix(
        hasEmptyFields ? withoutLayers(material) : material, solid, design.wireMask(height, width, pixelScale).data,
        spacerThick, ctx.wire_height_mm ?? 0.4, backingColorId, { ...build, compactBacking: true },
      );
    } else if (plan.fiveColor || plan.flatFaceUp || (enableRelief && heightMode === "color" && !hasColors)) {
      const optical = plan.flatFaceUp ? separateFreeColors(ctx, material, solid, allocations) : material;
      result = buildVoxelMatrixFaceup(optical, solid, spacerThick, backingColorId, { ...build, compactBacking: true });
      if (optical !== material) allocations.release(optical.data);
    } else {
      let heightMatrix: Float32Array | null = null;
      if (enableRelief && heightMode === "heightmap") {
        if (heightmapPath === null) throw new RuntimeError("Heightmap mode selected but no heightmap provided");
        ({ heights: heightMatrix, stats: heightmapStats } = await loadHeightmap(ctx, heightmapPath, spacerThick));
      }
      if (heightMatrix !== null || (enableRelief && heightMode === "color" && hasColors)) {
        result = buildReliefVoxelMatrix({
          ...build,
          matchedRgb: ctx.matched_rgb,
          material,
          solid,
          colorHeightMap: colorHeightMap ?? {},
          defaultHeight: spacerThick,
          backingColorId,
          heightMatrix,
          globalMaxHeight: ctx.relief_global_max_height,
          heightIdentityRgb: ctx.height_identity_rgb,
          minimumBackingLayers: ctx.material_source === "material_archive" ? 1 : 0,
        });
      } else {
        result = buildVoxelMatrix(
          material, solid, spacerThick, structureMode, backingColorId, { ...build, compactBacking: true },
        );
      }
    }
    ({ volume, metadata } = result);
    if (enableFridgeMagnet && magnets.length > 0) {
      volume = carveFridgeMagnetCavities(
        volume, solid, pixelScale, metadata, magnets, layerHeightMm, allocations,
      );
      volume = coalesceCarvedPlanes(volume, metadata, allocations);
    }
    allocations.keep(volume.data, metadata.backing_z_min_map.data, metadata.backing_z_max_map.data);
  } catch (error) {
    if (error instanceof CloisonneChamberError) throw error;
    const isExpected = [ValueError, PyTypeError, KeyError, RuntimeError, OSError]
      .some((type) => error instanceof type);
    if (!isExpected) throw error;
    // A flat retry would discard the requested relief, wire or cavities.
    const { name, message } = error as Error;
    log.error(`Voxel matrix generation failed: ${message}`, {
      event: "voxel_build_failed", error_type: name, error_message: message,
    });
    ctx.error = `[ERROR] Voxel matrix generation failed: ${message}`;
    return ctx;
  } finally {
    allocations.releaseAll();
  }

  const zEdges = metadata.voxel_z_edges ?? null;
  ctx.full_matrix = volume;
  ctx.voxel_z_edges = zEdges;
  ctx.backing_metadata = metadata;
  ctx.total_layers = zEdges === null ? volume.shape[0] : Number(zEdges[zEdges.length - 1]);
  ctx.heightmap_stats = heightmapStats;
  // The plan can force the structure mode and raise the backing for magnets.
  ctx.structure_mode = structureMode;
  ctx.spacer_thick = spacerThick;
  updateBambuBaseLayerCtxFromVoxels(ctx, {
    colorMode,
    structureMode,
    numLayers: isBackingOnly || hasEmptyFields ? 0 : material.shape[2],
    thicknessMm: spacerThick,
    faceOrientationOverride: metadata.is_relief || enableCloisonne ? "up" : null,
  });
  const elapsed = (performance.now() - start) / 1000;
  log.debug(`voxel_build done: ${elapsed.toFixed(3)}s`);
  (ctx._hifi_timings ??= {}).voxel_build_s = elapsed;
  return ctx;
}
