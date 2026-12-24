// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/raster_frame.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Shared, padded XY footprint for the backing, frame and coating. Masks are row-major with 0 and 1.
 *
 * Call `await initGeos()` before prepareRasterFrame() with a boundary geometry.
 */

import { ValueError, ZeroDivisionError } from "../engine/errors.ts";
import { readFileBytes } from "../engine/storage.ts";
import { loadNpy } from "../lib/npy.ts";
import { nearestPositions } from "../lib/pillow_resize.ts";
import type { ReserveMemory } from "../lib/reserve.ts";
import type { Trimesh } from "../lib/trimesh.ts";
import type { Matrix4 } from "../lib/trimesh_ops.ts";
import type { ImageArray } from "../lib/types.ts";
import { type Geometry, translate } from "../wasm/geos.ts";
import { loadOpenCV } from "../wasm/opencv.ts";
import { mapGrayscaleToHeight, resizeToTarget } from "./heightmap_loader.ts";
import { type NdArray, buildLabeledSurfaceMesh } from "./layered_meshing.ts";
import { type BoundaryMask, rasterizeBoundaryGeometry, translateSurface } from "./mesh_generators.ts";
import { type FrameBand, type FrameOwner, planFrameLayers } from "./outline_backing_policy.ts";
import {
  type RasterMask, dilateRasterOutline, expandOutline, outlinePixels, outlineWidths, rasterOutlineHoles,
} from "./outline_geometry.ts";
import { toImage } from "./pipeline/pipeline_context.ts";
import {
  type BackingMetadata, type ColorHeightMap, type LabelVolume, type Mask, reliefColumns,
} from "./pipeline/s06_voxel_building.ts";
import { surfaceToTrimesh, transformMesh } from "./pipeline/mesh_transforms.ts";

export type { RasterMask };

type AnyMask = NdArray | ImageArray | RasterMask;

/** Optical intervals of the whole image, for the frame of a tile: [total layers, intervals]. */
export type FrameSchedule = readonly [total: number, faces: readonly (readonly [start: number, stop: number])[]];

/** Where a tile is in the whole image, so that its frame knows its neighbours. */
export interface FrameCrop {
  /** An .npy mask: of the whole image with `bounds`, else the envelope of this tile with its padding. */
  path: string;
  /** Left, top, right, bottom of the tile, as fractions of the whole image. */
  bounds?: readonly [number, number, number, number];
  /** Which sides (left, top, right, bottom) are on the outside of the whole image. Goes with `bounds`. */
  exterior?: readonly [boolean, boolean, boolean, boolean];
  /** The tile in pixels of the whole image, when it was cropped from it. */
  pixel_bounds?: readonly [number, number, number, number] | null;
  /** An .npy mask of the enclosed background of the whole image. */
  holes_path?: string | null;
  label?: string;
  schedule?: FrameSchedule | null;
}

/** The keys of the pipeline context that prepareRasterFrame() reads, besides those of outlineWidths(). */
export interface FrameContext {
  mask_solid: AnyMask;
  backing_mask?: AnyMask | null;
  pixel_scale: number;
  boundary_geometry?: Geometry | null;
  frame_crop?: FrameCrop | null;
  /** The ring that S05 already has. It is taken out of the context. */
  outline_ring?: RasterMask;
  backing_metadata: Pick<BackingMetadata, "is_relief"> & { backing_z_range?: readonly [number, number] };
  total_layers: number;
  separate_backing?: boolean;
  outline_through_backing?: boolean;
  full_matrix: NdArray;
  voxel_z_edges?: BigInt64Array | null;
}

export class RasterFrame {
  constructor(
    /** The model, on the grid of the image. */
    readonly body: RasterMask,
    /** The frame, on the grid of the image with `pad` more pixels on every side. */
    readonly ring: RasterMask,
    readonly pad: number,
    readonly bands: readonly FrameBand[],
  ) {}

  /**
   * The mesh of the frame bands of one owner, or null if there are none. `transform` is the row-major matrix from
   * pixels and layers to mm. The vertices and faces are registered with `reserve`; the caller releases them.
   */
  mesh(owner: FrameOwner, transform: Matrix4, reserve?: ReserveMemory): Trimesh | null {
    const active = this.bands.filter((band) => band.owner === owner);
    if (active.length === 0 || !this.ring.data.includes(1)) return null;
    const { start } = active[0];
    const last = active[active.length - 1].stop;
    const bands = this.bands.filter((band) => start <= band.start && band.start < last);
    const { data: ring, height, width } = this.ring;
    const planes = new Uint8Array(bands.length * ring.length);
    bands.forEach((band, index) => {
      if (band.owner === owner) planes.set(ring, index * ring.length);
    });
    const surface = buildLabeledSurfaceMesh({ data: planes, shape: [bands.length, height, width], dtype: "bool" }, {
      materialId: true, heightPx: height, zEdges: BigInt64Array.from([start, ...bands.map((band) => band.stop)], (z) => BigInt(z - start)),
      reserve,
    });
    if (surface === null) throw new ValueError(`Could not build ${owner} frame`);
    translateSurface(surface, [-this.pad, -this.pad, start]);
    return transformMesh(surfaceToTrimesh(surface, reserve), transform, reserve);
  }
}

/** Resolve the integer frame radius on the active raster lattice. */
export function outlineRadiusPx(widthMm: number, pixelScaleMm: number): number {
  if (widthMm > 0 && pixelScaleMm === 0) throw new ZeroDivisionError("float division by zero");
  return outlinePixels(widthMm, pixelScaleMm);
}

/** A mask of either array form as 0 and 1. The same data if it already is one. */
function rasterMask(value: AnyMask): RasterMask {
  const { data, height, width } = toImage(value) as { data: ArrayLike<number | bigint>; height: number; width: number };
  const isMask = data instanceof Uint8Array && data.every((cell) => cell <= 1);
  return { data: isMask ? data : Uint8Array.from(data, (cell) => (cell == 0 ? 0 : 1)), height, width };
}

const combine = (a: RasterMask, b: RasterMask, operation: (a: number, b: number) => number): RasterMask => {
  // np.broadcast_shapes() of S02's and S05's masks, which always have one size.
  if (a.height !== b.height || a.width !== b.width) throw new Error("Frame masks have different sizes");
  return { data: a.data.map((value, index) => operation(value, b.data[index])), height: a.height, width: a.width };
};

const union = (a: RasterMask, b: RasterMask): RasterMask => combine(a, b, (x, y) => x | y);
const intersection = (a: RasterMask, b: RasterMask): RasterMask => combine(a, b, (x, y) => x & y);
const difference = (a: RasterMask, b: RasterMask): RasterMask => combine(a, b, (x, y) => x & (y ^ 1));

/** `np.pad(mask, pad)` */
export function padMask({ data, height, width }: RasterMask, pad: number): RasterMask {
  const paddedWidth = width + 2 * pad;
  const padded = new Uint8Array((height + 2 * pad) * paddedWidth);
  for (let y = 0; y < height; y++) padded.set(data.subarray(y * width, (y + 1) * width), (y + pad) * paddedWidth + pad);
  return { data: padded, height: height + 2 * pad, width: paddedWidth };
}

/** The mask and the mask with its outline, both padded on every side by the larger radius + 1. */
export function expandedMask(
  mask: AnyMask, radius: number, innerRadius: number | null = null,
): { padded: RasterMask; envelope: RasterMask; pad: number } {
  const body = rasterMask(mask);
  const { pad, ...envelope } = dilateRasterOutline(body, radius, innerRadius);
  return { padded: padMask(body, pad), envelope, pad };
}

/** Which layers of the frame belong to the backing and which to the outline. */
export function rasterFrameBands(
  ctx: Omit<FrameContext, "mask_solid" | "pixel_scale">, body: RasterMask,
): readonly FrameBand[] {
  const { backing_metadata: metadata, separate_backing: separateBacking = false } = ctx;
  const through = !separateBacking || (ctx.outline_through_backing ?? false);
  const schedule = ctx.frame_crop?.schedule;
  if (schedule) return planFrameLayers(schedule[0], schedule[1], { through });
  let total = ctx.total_layers;
  let faces: [number, number][] = [];
  if (metadata.is_relief && separateBacking) {
    const { data, shape: [layers] } = ctx.full_matrix;
    const edges = ctx.voxel_z_edges ?? null;
    const edge = (z: number): number => (edges === null ? z : Number(edges[z]));
    const size = body.data.length;
    total = 0;
    for (let z = 0; z < layers; z++) {
      let isUsed = false;
      let isOptical = false;
      for (let cell = 0, at = z * size; cell < size && !isOptical; cell++, at++) {
        if (body.data[cell] === 0) continue;
        const label = data[at];
        if (label != -1) isUsed = true;
        if (label >= 0) isOptical = true;
      }
      if (isUsed) total = edge(z + 1);
      if (isOptical) faces.push([edge(z), total]);
    }
  } else {
    const [first, last] = metadata.backing_z_range ?? [0, -1];
    faces = ([[0, first], [last + 1, total]] as [number, number][]).filter(([start, stop]) => start < stop);
  }
  return planFrameLayers(total, faces, { through });
}

async function loadMask(path: string): Promise<RasterMask> {
  const { data, shape } = loadNpy(await readFileBytes(path));
  if (shape.length !== 2) throw new ValueError(`Frame mask must have 2 dimensions, got ${shape.length}`);
  return rasterMask({ data: data as Uint8Array, height: shape[0], width: shape[1], channels: 1 });
}

const sameSize = (a: RasterMask, height: number, width: number): boolean => a.height === height && a.width === width;

/** The footprint, ring and bands of the frame of this image or tile. */
export async function prepareRasterFrame(
  ctx: FrameContext, sampledBoundary: BoundaryMask | null = null,
): Promise<RasterFrame> {
  let body = rasterMask(ctx.mask_solid);
  if (ctx.backing_mask) body = union(body, rasterMask(ctx.backing_mask));
  const { height, width } = body;
  const [outer, inner] = outlineWidths(ctx).map((value) => outlineRadiusPx(value, ctx.pixel_scale));
  const pad = Math.max(outer, inner) + 1;
  const boundary = ctx.boundary_geometry ?? null;
  const crop = ctx.frame_crop;
  let boundaryMask: RasterMask | null = sampledBoundary;
  if (boundary !== null && boundaryMask === null) {
    boundaryMask = { data: rasterizeBoundaryGeometry(boundary, { heightPx: height, widthPx: width }), height, width };
  }
  if (boundaryMask !== null) body = intersection(body, boundaryMask);
  let ring: RasterMask;
  if (crop) {
    const source = await loadMask(crop.path);
    if (crop.bounds) {
      let holes: RasterMask | null = null;
      if (outer !== inner) {
        holes = crop.holes_path ? await loadMask(crop.holes_path) : { ...source, data: rasterOutlineHoles(source) };
        if (!sameSize(holes, source.height, source.width)) {
          throw new ValueError(`Frame topology grid mismatch for ${crop.label}`);
        }
      }
      ring = tileFrameMask(body, outer, source, crop.bounds, crop.exterior!, {
        innerRadius: inner, holes, pixelBounds: crop.pixel_bounds,
      });
    } else {
      if (!sameSize(source, height + 2 * pad, width + 2 * pad)) {
        throw new ValueError(`Frame grid mismatch for ${crop.label}`);
      }
      ring = difference(source, padMask(body, pad));
    }
  } else if (boundary !== null) {
    const size = { heightPx: height + 2 * pad, widthPx: width + 2 * pad };
    const envelope = rasterizeBoundaryGeometry(translate(expandOutline(boundary, outer, inner), pad, pad), size);
    ring = difference({ data: envelope, height: size.heightPx, width: size.widthPx }, padMask(boundaryMask!, pad));
  } else if (ctx.outline_ring !== undefined) {
    ring = ctx.outline_ring;
    delete ctx.outline_ring;
  } else {
    const { padded, envelope } = expandedMask(body, outer, inner);
    ring = difference(envelope, padded);
  }
  return new RasterFrame(body, ring, pad, rasterFrameBands(ctx, body));
}

/** Map the halo, and use the worker's exact nearest-neighbour map inside. */
function croppedAxisSamples(start: number, stop: number, size: number, pad: number): Int32Array {
  const span = stop - start;
  const samples = Int32Array.from(
    { length: size + 2 * pad }, (_, index) => start + Math.floor(((2 * (index - pad) + 1) * span) / (2 * size)),
  );
  // The image worker resizes the cropped image with Pillow, including its half-pixel tie behavior. Pillow writes 0
  // where it has no source pixel.
  if (span !== size) nearestPositions(size, span).forEach((at, index) => { samples[index + pad] = at < 0 ? 0 : start + at; });
  return samples;
}

export interface TileFrameOptions {
  innerRadius?: number | null;
  /** The enclosed background of the whole image, on the grid of `source`. */
  holes?: RasterMask | null;
  pixelBounds?: readonly [number, number, number, number] | null;
}

/** Dilate with global neighbours while preserving closed source holes and cuts. Returns the ring with its padding. */
export function tileFrameMask(
  body: RasterMask, radius: number, source: RasterMask, bounds: readonly [number, number, number, number],
  exterior: readonly [boolean, boolean, boolean, boolean], options: TileFrameOptions = {},
): RasterMask {
  const { height, width } = body;
  const [x0, y0, x1, y1] = bounds;
  const innerRadius = options.innerRadius ?? radius;
  const { holes = null, pixelBounds = null } = options;
  const pad = Math.max(radius, innerRadius) + 1;
  let xs: Int32Array;
  let ys: Int32Array;
  if (pixelBounds === null) {
    const axis = (start: number, stop: number, size: number, sourceSize: number): Int32Array => Int32Array.from(
      { length: size + 2 * pad },
      (_, index) => Math.floor((start + ((index - pad + 0.5) * (stop - start)) / size) * sourceSize),
    );
    xs = axis(x0, x1, width, source.width);
    ys = axis(y0, y1, height, source.height);
  } else {
    xs = croppedAxisSamples(pixelBounds[0], pixelBounds[2], width, pad);
    ys = croppedAxisSamples(pixelBounds[1], pixelBounds[3], height, pad);
  }
  /** The pixels of the whole image under the padded tile; 0 outside it. */
  const sample = (mask: RasterMask): RasterMask => {
    const data = new Uint8Array(ys.length * xs.length);
    ys.forEach((y, row) => {
      if (y < 0 || y >= mask.height) return;
      xs.forEach((x, column) => {
        if (x >= 0 && x < mask.width) data[row * xs.length + column] = mask.data[y * mask.width + x];
      });
    });
    return { data, height: ys.length, width: xs.length };
  };
  const halo = sample(source);
  for (let y = 0; y < height; y++) {
    halo.data.set(body.data.subarray(y * width, (y + 1) * width), (y + pad) * halo.width + pad);
  }
  const grown = dilateInPlace(halo, radius);
  if (holes !== null && radius !== innerRadius) {
    const enclosed = sample(holes).data;
    if (enclosed.includes(1)) {
      const narrow = dilateInPlace(halo, innerRadius).data;
      for (let index = 0; index < enclosed.length; index++) if (enclosed[index] !== 0) grown.data[index] = narrow[index];
    }
  }
  const ring = difference(grown, halo);
  const [left, top, right, bottom] = exterior;
  for (let row = 0, index = 0; row < ring.height; row++) {
    for (let column = 0; column < ring.width; column++, index++) {
      const isCut = (!left && column < pad) || (!top && row < pad) || (!right && column >= ring.width - pad) ||
        (!bottom && row >= ring.height - pad);
      if (isCut) ring.data[index] = 0;
    }
  }
  return ring;
}

/** `cv2.dilate()` with a 3x3 kernel, `radius` times, on the grid of the mask. */
function dilateInPlace(mask: RasterMask, radius: number): RasterMask {
  const { pad, data, width } = dilateRasterOutline(mask, radius);
  const result = new Uint8Array(mask.data.length);
  for (let y = 0; y < mask.height; y++) {
    const start = (y + pad) * width + pad;
    result.set(data.subarray(start, start + mask.width), y * mask.width);
  }
  return { data: result, height: mask.height, width: mask.width };
}

/** The committed grid of a preview, with the keys of its cache. */
export interface ReliefScheduleCache {
  material_matrix: NdArray;
  mask_solid: NdArray | ImageArray;
  matched_rgb: ImageArray;
  height_identity_rgb?: ImageArray | null;
  backing_mask?: NdArray | ImageArray | null;
  material_source?: unknown;
}

export interface ReliefScheduleOptions {
  thickness: number;
  pitch: number;
  heights: ColorHeightMap | null;
  /** A grayscale height map, resized to the grid if needed. */
  grayscale?: ImageArray | null;
  /** The height of white, default 5 mm. */
  maximum?: number | null;
  globalMaxHeight?: number | null;
}

/** Return global optical intervals from the committed grid without stacking voxels; null without a relief. */
export async function reliefFrameSchedule(
  cache: ReliefScheduleCache, options: ReliefScheduleOptions,
): Promise<FrameSchedule | null> {
  const { thickness, pitch, grayscale = null } = options;
  const heights = options.heights ?? {};
  const isEmpty = heights instanceof Map ? heights.size === 0 : Object.keys(heights).length === 0;
  if (isEmpty && grayscale === null) return null;
  const material = cache.material_matrix;
  const { data: solid, height, width } = rasterMask(cache.mask_solid);
  const grid = (mask: RasterMask): Mask => ({ data: mask.data, shape: [mask.height, mask.width], dtype: "bool" });
  let heightMatrix: Float32Array | null = null;
  if (grayscale !== null) {
    const gray = sameSize(grayscale, height, width) ? grayscale
      : resizeToTarget(await loadOpenCV(), grayscale, width, height);
    heightMatrix = mapGrayscaleToHeight(gray.data, Math.max(thickness, options.maximum ?? 5.0), thickness);
  }
  const { opticalStart, backingZMax } = reliefColumns({
    matchedRgb: cache.matched_rgb, material, solid: { data: solid, shape: [height, width], dtype: "bool" },
    colorHeightMap: heights, defaultHeight: thickness, layerHeightMm: pitch,
    heightIdentityRgb: cache.height_identity_rgb, heightMatrix, globalMaxHeight: options.globalMaxHeight,
    minimumBackingLayers: cache.material_source === "material_archive" ? 1 : 0,
    backingMask: cache.backing_mask ? grid(rasterMask(cache.backing_mask)) : null,
  });
  const layers = material.shape[2];
  const occupied = new Set<number>();
  for (let cell = 0; cell < solid.length; cell++) {
    if (solid[cell] === 0) continue;
    for (let layer = 0; layer < layers; layer++) {
      if (material.data[cell * layers + layers - 1 - layer] >= 0) occupied.add(opticalStart[cell] + layer);
    }
  }
  const sorted = [...occupied].sort((a, b) => a - b);
  let top = sorted.at(-1) ?? -1;
  for (const z of backingZMax) top = Math.max(top, z);
  return [top + 1, sorted.map((z) => [z, z + 1] as const)];
}
