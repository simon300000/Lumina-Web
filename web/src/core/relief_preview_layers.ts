// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/relief_preview_layers.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Physical filament colours for the side walls of a lightweight preview. */

import { zlibSync } from "fflate";
import { getSourceKind } from "../config/lut_metadata.ts";
import { PrinterConfig } from "../config/printer_config.ts";
import { pyFloatValue, pyIntNumber } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";
import { CoreValidationError } from "./errors.ts";
import type { NdArray } from "./layered_meshing.ts";
import { toShaped } from "./pipeline/pipeline_context.ts";
import { resolveMaterialPreview } from "./pipeline/preview_color_utils.ts";

/** Longest edge of the grid, as of the heightmap surface. */
const GRID_EDGE = 160;
const EMPTY_CELL = 255;

type Grid = NdArray | ImageArray<any>;

/** The keys of the preview cache that are read. */
export interface ReliefWallCache {
  material_matrix?: Grid | null;
  mask_solid?: Grid | null;
  matched_rgb?: Grid | null;
  layer_height_mm?: unknown;
  slot_names?: unknown;
  preview_colors?: unknown;
  color_conf?: unknown;
  lut_metadata?: unknown;
  backing_color_id?: unknown;
  material_source?: unknown;
}

type Rgba = [number, number, number, number];

/** The body of the relief-sidewall-layers response, without the session and its revision. */
export interface ReliefWallLayers {
  encoding: "base64+zlib";
  /** uint8, layer x atlas_height x atlas_width x 4, from the outside to the backing. Air is 0, 0, 0, 0. */
  rgba: string;
  /** Only when every display colour has one recipe: "rrggbb" of each atlas column. */
  recipe_colors?: string[];
  /** With `recipe_colors`: uint8, grid_height x grid_width, the atlas column of each cell or 255. */
  cell_indices?: string;
  atlas_width: number;
  atlas_height: number;
  grid_width: number;
  grid_height: number;
  layer_count: number;
  layer_height_mm: number;
  optical_thickness_mm: number;
  backing_slot: number;
  backing_rgba: Rgba;
}

function encode(bytes: Uint8Array): string {
  const compressed = zlibSync(bytes, { level: 1 });
  let text = "";
  for (let at = 0; at < compressed.length; at += 0x8000) {
    text += String.fromCharCode(...compressed.subarray(at, at + 0x8000));
  }
  return btoa(text);
}

/** `_sample_cells`: the pixel of each cell. Prefers the centre, and keeps thin artwork in a partly covered cell. */
function sampleCells(solid: Uint8Array, h: number, w: number, gridH: number, gridW: number): Int32Array {
  const centres = (size: number, count: number): number[] =>
    Array.from({ length: count }, (_, k) => Math.trunc(((k + 0.5) * size) / count));
  // Pixel centres define disjoint bins, including when the scale is fractional.
  const edges = (size: number, count: number): number[] =>
    Array.from({ length: count + 1 }, (_, k) => Math.floor((2 * k * size + count - 1) / (2 * count)));
  const [rows, cols] = [centres(h, gridH), centres(w, gridW)];
  const [y, x] = [edges(h, gridH), edges(w, gridW)];
  const samples = new Int32Array(gridH * gridW);
  for (let row = 0, cell = 0; row < gridH; row += 1) {
    for (let col = 0; col < gridW; col += 1, cell += 1) {
      const [centreY, centreX] = [rows[row]!, cols[col]!];
      let sample = centreY * w + centreX;
      if (solid[sample] === 0) {
        let nearest = Infinity;
        for (let py = y[row]!; py < y[row + 1]!; py += 1) {
          for (let px = x[col]!; px < x[col + 1]!; px += 1) {
            if (solid[py * w + px] === 0) continue;
            const distance = (py - centreY) ** 2 + (px - centreX) ** 2;
            if (distance < nearest) [nearest, sample] = [distance, py * w + px];
          }
        }
      }
      samples[cell] = sample;
    }
  }
  return samples;
}

/**
 * `_compact_recipes`: the first pixel of each display colour, by colour, when all its solid pixels have one recipe;
 * else null.
 */
function compactRecipes(
  matrix: ArrayLike<number | bigint>, depth: number, rgb: Uint8Array, solid: Uint8Array,
): Map<number, number> | null {
  const first = new Map<number, number>();
  for (let pixel = 0; pixel < solid.length; pixel += 1) {
    if (solid[pixel] === 0) continue;
    const code = (rgb[pixel * 3]! << 16) | (rgb[pixel * 3 + 1]! << 8) | rgb[pixel * 3 + 2]!;
    const known = first.get(code);
    if (known === undefined) {
      if (first.size === EMPTY_CELL) return null;
      first.set(code, pixel);
      continue;
    }
    for (let layer = 0; layer < depth; layer += 1) {
      if (matrix[known * depth + layer] !== matrix[pixel * depth + layer]) return null;
    }
  }
  return first.size === 0 ? null : new Map([...first].sort((a, b) => a[0] - b[0]));
}

/** `build_relief_wall_layers`: outward-to-inward optical slices. The backing needs only one RGBA. */
export function buildReliefWallLayers(
  cache: ReliefWallCache,
  options: { sessionLayerHeight?: number | null; backingSlot?: number | null } = {},
): ReliefWallLayers {
  const shaped = (value: Grid | null | undefined) =>
    value ? toShaped<{ dtype: string; shape: number[]; data: ArrayLike<number | bigint> }>(value) : null;
  let matrix = shaped(cache.material_matrix);
  // An ImageArray with one channel is (H, W, 1) here: the matrix always has a layer axis.
  if (matrix !== null && matrix.shape.length === 2 && !("dtype" in cache.material_matrix!)) {
    matrix = { ...matrix, shape: [...matrix.shape, 1] };
  }
  if (matrix === null || matrix.shape.length !== 3 || Math.min(...matrix.shape) < 1 || !/^u?int/.test(matrix.dtype)) {
    throw new CoreValidationError("Refresh the preview to load its material recipes.");
  }
  const [h, w, depth] = matrix.shape as [number, number, number];
  const mask = shaped(cache.mask_solid);
  const rgb = shaped(cache.matched_rgb);
  if (mask?.shape.join() !== `${h},${w}` || rgb?.shape.join() !== `${h},${w},3`) {
    throw new CoreValidationError("The artwork and material recipe grids do not match.");
  }
  const solid = Uint8Array.from(mask.data, (value) => (value == 0 ? 0 : 1));

  const metadata = cache.lut_metadata ?? null;
  const metadataValue = (key: string): unknown => (metadata === null ? null
    : (metadata instanceof Map ? metadata.get(key) : (metadata as Record<string, unknown>)[key]) ?? null);
  const height = pyFloatValue(
    cache.layer_height_mm ?? options.sessionLayerHeight ?? metadataValue("layer_height_mm") ?? PrinterConfig.LAYER_HEIGHT,
  );
  if (!Number.isFinite(height) || height <= 0) {
    throw new CoreValidationError("The committed material layer height must be positive.");
  }
  let backingSlot = options.backingSlot ?? null;
  if (backingSlot === null || cache.material_source === "lut") {
    backingSlot = pyIntNumber(cache.backing_color_id === undefined ? 0 : cache.backing_color_id);
    const base = metadataValue("base_channel_idx");
    if (cache.material_source !== "material_archive" && getSourceKind(metadata) !== "legacy_lookup"
      && base !== null && pyIntNumber(base) >= 0) backingSlot = pyIntNumber(base);
  }
  if (backingSlot < 0) throw new CoreValidationError("Select a backing filament to preview its side walls.");
  const conf = (cache.color_conf ?? {}) as Record<string, unknown>;
  const cacheNames = cache.slot_names as readonly unknown[] | null | undefined;
  const slotNames = cacheNames?.length ? cacheNames : conf.slots;

  const rgbaOf = (slot: number): Rgba => {
    if (slot === -1) return [0, 0, 0, 0];
    const { rgba } = resolveMaterialPreview({
      materialId: slot, slotNames, previewColors: cache.preview_colors, colorConf: conf,
    });
    if (rgba === null) throw new CoreValidationError(`Refresh the preview to load the filament colour for slot ${slot}.`);
    return [...rgba] as Rgba;
  };

  const scale = Math.min(1.0, GRID_EDGE / Math.max(h, w));
  const gridH = Math.max(1, Math.trunc(h * scale + 0.5));
  const gridW = Math.max(1, Math.trunc(w * scale + 0.5));
  const samples = sampleCells(solid, h, w, gridH, gridW);
  const compact = compactRecipes(matrix.data, depth, rgb!.data as Uint8Array, solid);
  // The pixel whose recipe each atlas column shows; -1 is air in every layer.
  let pixels: Int32Array;
  let lookup: Pick<ReliefWallLayers, "recipe_colors" | "cell_indices"> = {};
  if (compact === null) {
    pixels = samples.map((pixel) => (solid[pixel] === 0 ? -1 : pixel));
  } else {
    const codes = [...compact.keys()];
    const columns = new Map(codes.map((code, column) => [code, column]));
    const colors = rgb!.data as Uint8Array;
    pixels = Int32Array.from(compact.values());
    lookup = {
      recipe_colors: codes.map((code) => code.toString(16).padStart(6, "0")),
      cell_indices: encode(Uint8Array.from(samples, (pixel) => (solid[pixel] === 0 ? EMPTY_CELL
        : columns.get((colors[pixel * 3]! << 16) | (colors[pixel * 3 + 1]! << 8) | colors[pixel * 3 + 2]!)!))),
    };
  }

  const slices = new Uint8Array(depth * pixels.length * 4);
  const slots = new Int32Array(depth * pixels.length);
  for (let layer = 0, at = 0; layer < depth; layer += 1) {
    for (const pixel of pixels) slots[at++] = pixel < 0 ? -1 : Number(matrix.data[pixel * depth + layer]);
  }
  // In order of the slot, so that the same missing colour is reported as upstream.
  const colorOf = new Map([...new Set(slots)].sort((a, b) => a - b).map((slot) => [slot, rgbaOf(slot)]));
  slots.forEach((slot, at) => slices.set(colorOf.get(slot)!, at * 4));

  const [atlasHeight, atlasWidth] = compact === null ? [gridH, gridW] : [1, pixels.length];
  return {
    encoding: "base64+zlib", rgba: encode(slices), ...lookup,
    atlas_width: atlasWidth, atlas_height: atlasHeight, grid_width: gridW, grid_height: gridH,
    layer_count: depth, layer_height_mm: height, optical_thickness_mm: height * depth,
    backing_slot: backingSlot, backing_rgba: rgbaOf(backingSlot),
  };
}
