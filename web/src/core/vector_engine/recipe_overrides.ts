// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// apply_recipe_overrides_to_analysis of core/vector_engine.py: the per-region recipes of the custom recipe dialog
// (and appended layers and virtual materials), projected from the preview-grid region masks onto the vector shapes
// before build_mesh.

import { getLogger } from "../../api/structured_logging.ts";
import { ValueError } from "../../engine/errors.ts";
import type { NpyArray } from "../../lib/npy.ts";
import { type Geometry, GeometryCollection, MultiPolygon, Polygon } from "../../wasm/geos.ts";
import type { OpenCV } from "../../wasm/opencv.ts";
import { hexToRgbTuple } from "../pipeline/pipeline_utils.ts";
import { convertRecipeBetweenOrders, padRecipeToLayerCount } from "../recipe_order.ts";
import { buildVirtualMaterialRegistry } from "../recipe_virtual_materials.ts";
import type { MatchedShape, VectorAnalysis } from "./analysis.ts";

const log = getLogger("core.vector_engine");

export interface RecipeOverrideOptions {
  recipeOverrides: readonly unknown[];
  /** region_id -> boolean mask on the preview grid (NumPy-like, 2-D). */
  regionMasks: ReadonlyMap<string, NpyArray> | null;
  targetLayers?: unknown;
  baseChannelIdx?: number;
  pixelsPerMm?: number;
  maxWidthPx?: number;
  minOverlapRatio?: number;
  /** `img_processor.lut_rgb`, for preview colours of newly used LUT channels. */
  lutRgb?: NpyArray | null;
  sourceGridShape?: readonly [number, number] | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `int(value)` of a recipe entry or a count. */
function toInt(value: unknown): number {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") return Number(value);
  const number = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (typeof value === "string" && !/^\s*[+-]?\d+\s*$/.test(value)) throw new ValueError(`invalid literal for int() with base 10: '${value}'`);
  if (!Number.isFinite(number)) throw new ValueError(`cannot convert ${String(value)} to int`);
  return Math.trunc(number);
}

/** `str(value or "").strip()` of a region id; Python's `str(item.get("region_id", ""))`. */
const regionIdOf = (item: Record<string, unknown>): string => {
  const value = item.region_id === undefined ? "" : item.region_id;
  return (value === null ? "None" : String(value)).trim();
};

/** `_iter_polygon_components` */
function polygonComponents(geometry: Geometry | null | undefined): Polygon[] {
  if (geometry === null || geometry === undefined || geometry.isEmpty) return [];
  if (geometry instanceof Polygon) return [geometry];
  if (geometry instanceof MultiPolygon || geometry instanceof GeometryCollection) {
    return (geometry.geoms as readonly Geometry[]).flatMap((child) => polygonComponents(child));
  }
  return [];
}

/** `.astype(np.int32)` of a float: truncation toward zero, as on macOS arm64. */
const toInt32 = (value: number): number => {
  if (Number.isNaN(value)) return -2147483648;
  const t = Math.trunc(value);
  return t > 2147483647 || t < -2147483648 ? -2147483648 : t;
};

/** `apply_recipe_overrides_to_analysis`: mutates `analysis`. */
export function applyRecipeOverridesToAnalysis(cv: OpenCV, analysis: VectorAnalysis, options: RecipeOverrideOptions): void {
  const {
    recipeOverrides, regionMasks, targetLayers = null, baseChannelIdx = 0, pixelsPerMm = 10.0, maxWidthPx = 1600,
    minOverlapRatio = 0.5, lutRgb = null, sourceGridShape = null,
  } = options;
  if (!recipeOverrides || recipeOverrides.length === 0 || !regionMasks || regionMasks.size === 0) return;

  // --- The grid of build_preview_cache, so that the region masks line up ---
  const realW = Number(analysis.bbox[2]);
  const realH = Number(analysis.bbox[3]);
  const sf = Number(analysis.scale_factor);
  const wMm = realW * sf;
  const hMm = realH * sf;
  if (wMm <= 0 || hMm <= 0) return;
  let hPx: number;
  let wPx: number;
  let scaleX: number;
  let scaleY: number;
  if (sourceGridShape !== null) {
    if (!Array.isArray(sourceGridShape) || sourceGridShape.length < 2) {
      throw new ValueError("source recipe grid must contain two dimensions");
    }
    [hPx, wPx] = [toInt(sourceGridShape[0]), toInt(sourceGridShape[1])];
    if (hPx <= 0 || wPx <= 0) throw new ValueError("source recipe grid dimensions must be positive");
    [scaleX, scaleY] = [wPx / realW, hPx / realH];
  } else {
    let ppm = pixelsPerMm;
    wPx = Math.max(1, roundHalfEven(wMm * ppm));
    hPx = Math.max(1, roundHalfEven(hMm * ppm));
    if (wPx > maxWidthPx) {
      const ratio = maxWidthPx / wPx;
      wPx = maxWidthPx;
      hPx = Math.max(1, roundHalfEven(hPx * ratio));
      ppm = wPx / wMm;
    }
    scaleX = scaleY = sf * ppm;
  }

  // --- Region masks on the preview grid ---
  const normalised = new Map<string, Uint8Array>();
  for (const [rid, mask] of regionMasks) {
    const shape = mask.shape;
    if (shape.length !== 2 || shape[0] !== hPx || shape[1] !== wPx) {
      log.warning("Region mask does not match preview grid; skipped", {
        event: "vector_recipe_region_mask_skipped", error_type: "ValueError",
        error_message: `Region mask ${rid} shape (${shape.join(", ")}${shape.length === 1 ? "," : ""}) does not match preview grid (${hPx}, ${wPx})`,
        region_id: String(rid), mask_shape: [...shape], expected_shape: [hPx, wPx],
      });
      continue;
    }
    const data = mask.data as ArrayLike<number | bigint | boolean>;
    normalised.set(String(rid), Uint8Array.from({ length: hPx * wPx }, (_, i) => (data[i] ? 1 : 0)));
  }
  if (normalised.size === 0) {
    log.warning("No region masks matched preview grid; recipe overrides ignored", {
      event: "vector_recipe_region_masks_missing", error_type: "ValueError",
      error_message: "No recipe override region masks matched the preview grid",
      region_count: regionMasks.size, expected_shape: [hPx, wPx],
    });
    return;
  }

  // --- Virtual materials, deduplicated by name and colour ---
  const lutPaletteLength = toInt(analysis.num_channels);
  const [virtualRegistry, perRegionVirtualMaps] = buildVirtualMaterialRegistry(recipeOverrides, lutPaletteLength);

  // --- Effective layer count ---
  const recipeMaxLen = Math.max(0, ...recipeOverrides.filter(isRecord).map((item) => {
    const recipe = item.recipe ?? [];
    return Array.isArray(recipe) ? recipe.length : 0;
  }));
  let effectiveTarget = Math.max(toInt(analysis.num_layers), recipeMaxLen);
  if (targetLayers !== null && targetLayers !== undefined) {
    try {
      effectiveTarget = Math.max(effectiveTarget, toInt(targetLayers));
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
    }
  }
  effectiveTarget = Math.max(1, effectiveTarget);

  // --- slot_names / preview_colors / color_conf with the virtual materials ---
  if (virtualRegistry.length > 0) {
    const newSlotNames = [...analysis.slot_names];
    const newPreviewColors = new Map(analysis.preview_colors);
    const newColorConf: Record<string, unknown> = { ...analysis.color_conf };
    const confPreview: Record<number, number[]> = { ...((analysis.color_conf.preview as Record<number, number[]> | undefined) || {}) };
    const confSlots: string[] = [...((analysis.color_conf.slots as string[] | undefined) || [])];
    newColorConf.preview = confPreview;
    newColorConf.slots = confSlots;
    virtualRegistry.forEach((material, offset) => {
      const cacheIndex = lutPaletteLength + offset;
      let rgb: [number, number, number];
      try {
        rgb = hexToRgbTuple(material.hex);
      } catch (error) {
        if (error instanceof ValueError) return;
        throw error;
      }
      const rgba = [...rgb, 255];
      const name = String(material.name || `Virtual_${offset}`);
      while (newSlotNames.length < cacheIndex) newSlotNames.push(`Slot_${newSlotNames.length}`);
      if (newSlotNames.length === cacheIndex) newSlotNames.push(name);
      else newSlotNames[cacheIndex] = name;
      while (confSlots.length < cacheIndex) confSlots.push(`Slot_${confSlots.length}`);
      if (confSlots.length === cacheIndex) confSlots.push(name);
      else confSlots[cacheIndex] = name;
      newPreviewColors.set(cacheIndex, rgba);
      confPreview[cacheIndex] = rgba;
    });
    analysis.slot_names = newSlotNames;
    analysis.preview_colors = newPreviewColors;
    analysis.color_conf = newColorConf as VectorAnalysis["color_conf"];
    analysis.num_channels = Math.max(toInt(analysis.num_channels), lutPaletteLength + virtualRegistry.length);
  }

  // --- Rasterise shapes onto the preview grid ---
  const ringPoints = (ring: Float64Array): Int32Array | null => {
    if (ring.length / 2 < 3) return null;
    return Int32Array.from(ring, (value, i) => toInt32(value * (i % 2 === 0 ? scaleX : scaleY)));
  };
  const shapeMask = (geometry: Geometry | null | undefined): Uint8Array | null => {
    const region = { data: new Uint8Array(hPx * wPx), height: hPx, width: wPx, channels: 1 };
    let painted = false;
    for (const polygon of polygonComponents(geometry)) {
      if (polygon.isEmpty) continue;
      const exterior = ringPoints(polygon.rings[0]!);
      if (exterior === null) continue;
      cv.fillPoly(region, [exterior], 255);
      painted = true;
      for (const ring of polygon.rings.slice(1)) {
        const hole = ringPoints(ring);
        if (hole !== null) cv.fillPoly(region, [hole], 0);
      }
    }
    return painted ? region.data : null;
  };

  // --- The latest override of each region, in the order of its last occurrence ---
  const overrideByRegion = new Map<string, Record<string, unknown>>();
  for (const item of recipeOverrides) {
    if (!isRecord(item)) continue;
    const rid = regionIdOf(item);
    if (rid) {
      overrideByRegion.delete(rid);
      overrideByRegion.set(rid, item);
    }
  }
  // Later edits own the pixels of earlier ones.
  const pixelOwners = new Int32Array(hPx * wPx);
  const orderedOverrides: Record<string, unknown>[] = [];
  for (const [rid, override] of overrideByRegion) {
    const regionMask = normalised.get(rid);
    if (regionMask === undefined) continue;
    orderedOverrides.push(override);
    for (let i = 0; i < regionMask.length; i += 1) if (regionMask[i]) pixelOwners[i] = orderedOverrides.length;
  }

  const selectOverride = (geometry: Geometry | null | undefined): Record<string, unknown> | null => {
    const mask = shapeMask(geometry);
    if (mask === null) return null;
    let shapePx = 0;
    const overlaps = new Array<number>(orderedOverrides.length).fill(0);
    for (let i = 0; i < mask.length; i += 1) {
      if (!mask[i]) continue;
      shapePx += 1;
      const owner = pixelOwners[i]!;
      if (owner > 0) overlaps[owner - 1]! += 1;
    }
    if (shapePx === 0) return null;
    if (overlaps.length === 0 || !overlaps.some((count) => count > 0)) return null;
    // Equal coverage favours the most recent edit.
    let bestIndex = overlaps.length - 1;
    for (let i = overlaps.length - 1; i >= 0; i -= 1) if (overlaps[i]! > overlaps[bestIndex]!) bestIndex = i;
    if (overlaps[bestIndex]! / shapePx < minOverlapRatio) return null;
    return orderedOverrides[bestIndex]!;
  };

  const resolveRecipe = (shape: MatchedShape, override: Record<string, unknown> | null): [number[], boolean] => {
    if (override !== null) {
      let rawRecipe = (override.recipe as unknown[] | undefined ?? []).map(toInt);
      const rid = regionIdOf(override);
      const localMap = perRegionVirtualMaps.get(rid);
      if (localMap && localMap.size > 0) rawRecipe = rawRecipe.map((v) => localMap.get(v) ?? v);
      const sourceOrder = String(override.layer_order || "Top2Bottom");
      // Vector recipes run top to bottom (recipe[0] at z = 0, the visible face).
      const normalisedRecipe = convertRecipeBetweenOrders(rawRecipe, sourceOrder, "Top2Bottom");
      return [padRecipeToLayerCount(normalisedRecipe, effectiveTarget, baseChannelIdx, "Top2Bottom"), true];
    }
    let existing = (shape.recipe ?? []).map(toInt);
    if (existing.length < effectiveTarget) existing = padRecipeToLayerCount(existing, effectiveTarget, baseChannelIdx, "Top2Bottom");
    else if (existing.length > effectiveTarget) existing = existing.slice(0, effectiveTarget);
    return [existing, false];
  };

  // --- Per connected component; a shape is split only when its components get different recipes ---
  let overriddenCount = 0;
  const projected: MatchedShape[] = [];
  for (const shape of analysis.matched_shapes) {
    const geometry = shape.geometry as Geometry | null | undefined;
    const components = polygonComponents(geometry);
    if (components.length <= 1) {
      const override = selectOverride(components.length ? components[0] : geometry);
      const [recipe, overridden] = resolveRecipe(shape, override);
      shape.recipe = recipe;
      overriddenCount += Number(overridden);
      projected.push(shape);
      continue;
    }
    const records: MatchedShape[] = components.map((component) => {
      const record = { ...shape, geometry: component } as MatchedShape;
      const [recipe, overridden] = resolveRecipe(record, selectOverride(component));
      record.recipe = recipe;
      overriddenCount += Number(overridden);
      return record;
    });
    const recipes = new Set(records.map((record) => JSON.stringify(record.recipe ?? [])));
    if (recipes.size <= 1) {
      shape.recipe = [...(records[0]!.recipe ?? [])];
      projected.push(shape);
    } else {
      projected.push(...records);
    }
  }
  analysis.matched_shapes = projected;
  analysis.num_layers = effectiveTarget;

  const newPreviewColors = new Map(analysis.preview_colors);
  const newSlotNames = [...analysis.slot_names];
  let changedPreview = false;
  for (const shape of analysis.matched_shapes) {
    const recipe = shape.recipe ?? [];
    if (recipe.length === 0) continue;
    const topCh = toInt(recipe[0]);
    if (newPreviewColors.has(topCh)) continue;
    if (topCh < lutPaletteLength && lutRgb !== null) {
      const columns = lutRgb.shape[1] ?? 0;
      if (topCh >= -(lutRgb.shape[0] ?? 0) && topCh < (lutRgb.shape[0] ?? 0)) {
        const row = topCh < 0 ? topCh + lutRgb.shape[0]! : topCh;
        const data = lutRgb.data as ArrayLike<number | bigint>;
        newPreviewColors.set(topCh, [...Array.from({ length: columns }, (_, c) => Number(data[row * columns + c])), 255]);
        changedPreview = true;
      }
    } else if (topCh >= lutPaletteLength) {
      const vidx = topCh - lutPaletteLength;
      if (vidx >= 0 && vidx < virtualRegistry.length) {
        try {
          newPreviewColors.set(topCh, [...hexToRgbTuple(virtualRegistry[vidx]!.hex), 255]);
          changedPreview = true;
        } catch (error) {
          if (!(error instanceof ValueError)) throw error;
        }
      }
    }
    while (newSlotNames.length <= topCh) newSlotNames.push(`Slot_${newSlotNames.length}`);
  }
  if (changedPreview) {
    analysis.preview_colors = newPreviewColors;
    analysis.slot_names = newSlotNames;
  }
  log.debug(
    `Applied recipe overrides: shapes=${analysis.matched_shapes.length}, overridden=${overriddenCount}, `
    + `regions=${normalised.size}, virtuals=${virtualRegistry.length}, target_layers=${effectiveTarget}`,
  );
}

/** Python's `round()` of a float to an int (half to even). */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}
