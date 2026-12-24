// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/outline_preview.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Unit-height frame for the editor's existing artwork coordinate system. Runs GEOS and, for a height map, OpenCV:
 * call it in a compute Worker.
 */

import { ValueError } from "../engine/errors.ts";
import { pyRoundInt } from "../lib/py_builtins.ts";
import type { Trimesh } from "../lib/trimesh.ts";
import { applyTransform, applyTranslation } from "../lib/trimesh_ops.ts";
import type { ImageArray } from "../lib/types.ts";
import { initEarcut } from "../wasm/earcut.ts";
import { Point, fromWkb, initGeos, scale } from "../wasm/geos.ts";
import type { NdArray } from "./layered_meshing.ts";
import { type FrameBand, planFrameLayers } from "./outline_backing_policy.ts";
import { type RasterMask, dilateRasterOutline, outlinePixels, outlineWidths } from "./outline_geometry.ts";
import { diagonalMatrix } from "./pipeline/mesh_transforms.ts";
import { toImage } from "./pipeline/pipeline_context.ts";
import { type PrintFace, backingLayers } from "./print_layers.ts";
import { RasterFrame, padMask, reliefFrameSchedule } from "./raster_frame.ts";
import type { MatchedShape } from "./vector_engine/analysis.ts";
import { prepareReliefRuns, reliefFrameBands } from "./vector_engine/mesh.ts";
import { buildVectorLayeredVolume } from "./vector_layer_geometry.ts";
import { outlineEnvelope } from "./vector_structure.ts";

type Grid = NdArray | ImageArray<any>;

/** The keys of the preview cache that are read. The arrays of the second group are only needed for a relief. */
export interface OutlinePreviewCache {
  mask_solid: Grid;
  backing_mask?: Grid | null;
  pixel_scale?: number | null;
  target_width_mm?: number | null;
  /** WKB of the print body of a vector preview, with `keychain_vector_mm_per_unit`. */
  keychain_vector_body?: { readonly data: Uint8Array } | null;
  keychain_vector_mm_per_unit?: number | null;
  glb_renderer?: unknown;

  material_matrix?: NdArray | null;
  matched_rgb?: Grid | null;
  height_identity_rgb?: Grid | null;
  /** (n, 2) float64: one location per shape, as fractions of the document. */
  vector_relief_points?: { readonly data: Float64Array } | null;
  slot_names?: readonly string[] | null;
  material_source?: unknown;
}

/** The fields of OutlineFrameRequest without `editor_content_revision`. Lengths are in mm. */
export interface OutlinePreviewOptions {
  width: number;
  scale_x: number;
  scale_y: number;
  /** Layer height. */
  pitch: number;
  backing: number;
  optical: number;
  face: PrintFace;
  /** Total height by colour ("#rrggbb"). */
  heights?: Record<string, number> | null;
  heightmap_max?: number | null;
  /** Height of the cloisonné wire above the optical layers. */
  wire?: number | null;
  enable_outline?: boolean;
  enable_inner_outline?: boolean | null;
  inner_outline_width?: number;
}

/** The body of the outline-frame response, without the session and its revision. */
export interface OutlinePreview {
  /** float32 values; empty when there is no ring. */
  positions: number[];
  indices: number[];
  bands: FrameBand[];
  face: PrintFace;
  pitch: number;
  total: number;
  color_layers: number;
}

function solidMask(value: Grid): RasterMask {
  const { data, height, width } = toImage(value) as { data: ArrayLike<number | bigint>; height: number; width: number };
  return { data: Uint8Array.from(data, (cell) => (cell == 0 ? 0 : 1)), height, width };
}

/** The first and the last + 1 row and column with artwork, or null. */
function artworkRange({ data, height, width }: RasterMask) {
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0, at = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, at += 1) {
      if (data[at] === 0) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = y + 1;
    }
  }
  return right === 0 ? null : { left, top, right, bottom };
}

/** `_unit_frame`: the ring with a height of 1 around the centre of the artwork, or null when it is empty. */
function unitFrame(
  cache: OutlinePreviewCache, outerWidth: number, innerWidth: number, scaleX: number, scaleY: number,
): Trimesh | null {
  const mask = solidMask(cache.mask_solid);
  if (!mask.data.includes(1)) throw new ValueError("No artwork in the preview");
  if (cache.backing_mask) {
    const backing = solidMask(cache.backing_mask);
    if (backing.data.length !== mask.data.length) throw new ValueError("The preview masks have different sizes");
    for (let at = 0; at < mask.data.length; at += 1) mask.data[at]! |= backing.data[at]!;
  }
  const pixel = cache.pixel_scale || cache.target_width_mm! / mask.width;
  const [sx, sy] = [pixel * scaleX, pixel * scaleY];
  const { left, top, right, bottom } = artworkRange(mask)!;
  let [cx, cy] = [((left + right) * sx) / 2, ((top + bottom) * sy) / 2];

  if (cache.keychain_vector_body) {
    const unit = cache.keychain_vector_mm_per_unit!;
    const body = scale(fromWkb(cache.keychain_vector_body.data), unit * scaleX, unit * scaleY, [0, 0]);
    if (cache.glb_renderer !== "segmented") {
      const [x0, y0, x1, y1] = body.bounds;
      [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
    }
    const ring = outlineEnvelope(body, outerWidth, 0, { innerWidth }).difference(body);
    if (ring.isEmpty) return null;
    const mesh = buildVectorLayeredVolume([{ geometry: ring, height: 1, z_offset: 0 }], { scaleMmPerSvgUnit: 1 });
    if (mesh === null) throw new ValueError("Empty vector outline");
    return applyTranslation(applyTransform(mesh, diagonalMatrix([1, -1, 1])), -cx, cy, 0);
  }

  const exterior = outlinePixels(outerWidth, sx);
  const interior = outlinePixels(innerWidth, sx);
  if (Math.max(exterior, interior) > Math.max(1024, mask.height, mask.width)) {
    throw new ValueError("Outline is too wide for the preview grid");
  }
  const { pad, ...ring } = dilateRasterOutline(mask, exterior, interior);
  padMask(mask, pad).data.forEach((cell, at) => { if (cell !== 0) ring.data[at] = 0; });
  const frame = new RasterFrame(mask, ring, pad, [{ start: 0, stop: 1, owner: "outline" }]);
  const mesh = frame.mesh("outline", diagonalMatrix([sx, sy, 1]));
  return mesh && applyTranslation(mesh, -cx, cy - mask.height * sy, 0);
}

/** `_native_relief_bands`: sample the current edited recipes at native representative points. */
async function nativeReliefBands(
  cache: OutlinePreviewCache, points: Float64Array, gray: ImageArray | null, options: OutlinePreviewOptions,
): Promise<readonly FrameBand[]> {
  const { data: matrix, shape: [rows, cols, depth] } = cache.material_matrix as NdArray & { shape: [number, number, number] };
  const colors = toImage(cache.height_identity_rgb ?? cache.matched_rgb);
  const solid = solidMask(cache.mask_solid).data;
  const index = (value: number, size: number): number => Math.min(Math.max(Math.trunc(value * size), 0), size - 1);
  const records: Pick<MatchedShape, "geometry" | "recipe" | "height_identity_rgb">[] = [];
  for (let at = 0; at < points.length; at += 2) {
    const [x, y] = [points[at]!, points[at + 1]!];
    const cell = index(y, rows) * cols + index(x, cols);
    if (solid[cell] === 0) continue;
    records.push({
      geometry: new Point(x, y * (rows / cols)),
      recipe: Array.from(matrix.slice(cell * depth, (cell + 1) * depth) as ArrayLike<number | bigint>, Number),
      height_identity_rgb: Array.from(colors.data.slice(cell * 3, cell * 3 + 3), Number) as [number, number, number],
    });
  }
  const channels = cache.slot_names!.length;
  const runs = await prepareReliefRuns(records as MatchedShape[], {
    numLayers: depth, numChannels: channels, layerH: options.pitch, defaultHeightMm: options.backing,
    heightMode: gray === null ? "color" : "heightmap", colorHeightMap: options.heights ?? null,
    heightmapGray: gray, heightmapMaxHeight: options.heightmap_max ?? null,
    bbox: [0, 0, 1, rows / cols], scaleFactor: cache.target_width_mm! * options.scale_x,
  });
  return reliefFrameBands(runs, channels, { through: false });
}

/** `build_outline_preview`. `gray` is the decoded height map of the session, or null. */
export async function buildOutlinePreview(
  cache: OutlinePreviewCache, gray: ImageArray | null, options: OutlinePreviewOptions,
): Promise<OutlinePreview> {
  const { pitch, backing, wire = null } = options;
  const heights = options.heights && Object.keys(options.heights).length > 0 ? options.heights : null;
  const points = heights !== null || gray !== null ? cache.vector_relief_points ?? null : null;
  if (cache.keychain_vector_body || points) await Promise.all([initGeos(), initEarcut()]);

  const [outer, inner] = outlineWidths({
    enable_outline: options.enable_outline ?? true, outline_width: options.width,
    enable_inner_outline: options.enable_inner_outline ?? null, inner_outline_width: options.inner_outline_width ?? 2.0,
  });
  const mesh = unitFrame(cache, outer, inner, options.scale_x, options.scale_y);

  let { face } = options;
  let count = Math.max(1, pyRoundInt(options.optical / pitch));
  let total: number;
  let bands: readonly FrameBand[];
  const schedule = points || (heights === null && gray === null) ? null : await reliefFrameSchedule({
    material_matrix: cache.material_matrix!, mask_solid: cache.mask_solid, backing_mask: cache.backing_mask,
    matched_rgb: toImage(cache.matched_rgb), material_source: cache.material_source,
    height_identity_rgb: cache.height_identity_rgb ? toImage(cache.height_identity_rgb) : null,
  }, { thickness: backing, pitch, heights, grayscale: gray, maximum: options.heightmap_max });
  if (points) {
    bands = await nativeReliefBands(cache, points.data, gray, options);
    if (bands.length === 0) throw new ValueError("No visible native relief recipes");
    total = bands.at(-1)!.stop;
    face = "up";
  } else if (schedule) {
    total = schedule[0];
    bands = planFrameLayers(total, schedule[1], { through: false });
    face = "up";
  } else {
    if (wire) {
      count += Math.max(1, pyRoundInt(wire / pitch));
      face = "up";
    }
    const base = backingLayers(backing, pitch);
    total = base + count * (face === "double" ? 2 : 1);
    const start = face === "up" ? base : 0;
    const faces: [number, number][] = [[start, start + count]];
    if (face === "double") faces.push([total - count, total]);
    bands = planFrameLayers(total, faces, { through: false });
  }
  return {
    positions: mesh === null ? [] : Array.from(Float32Array.from(mesh.vertices)),
    indices: mesh === null ? [] : Array.from(mesh.faces, Number),
    bands: bands.map(({ start, stop, owner }) => ({ start, stop, owner })),
    face, pitch, total, color_layers: count,
  };
}
