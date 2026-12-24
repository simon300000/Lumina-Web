// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/recipe_override_resolution.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Resolve effective recipe declarations for preflight and generation; the cache only backfills missing
// material declarations. Request items are plain objects here, so Python's model and dict cases are one.
import { PyTypeError, ValueError } from "../engine/errors";
import { physicalPaletteLength } from "../core/recipe_virtual_materials";
import { pyBool, pyIntNumber, pyStr } from "../lib/py_builtins";
import { deepCopy, getPreviewCacheMetadata, isDict } from "./preview_cache_artifacts";
import type { SessionData } from "./session_store";

export type RecipeOverride = Record<string, any>;

/** `mapping.get(key)` for a Python dict (a Map, or a plain object with string keys). */
function dictGet(mapping: unknown, key: unknown): unknown {
  if (mapping instanceof Map) return mapping.get(key);
  if (isDict(mapping) && typeof key === "string" && Object.hasOwn(mapping, key)) return mapping[key];
  return undefined;
}

const field = (item: Record<string, unknown>, name: string): unknown => item[name] ?? null;

/** Normalize recipe overrides into per-region items. */
export function normalizeRecipeOverrides(recipeOverrides: unknown): RecipeOverride[] | null {
  if (recipeOverrides === null || recipeOverrides === undefined) return null;
  const normalized: RecipeOverride[] = [];
  for (const itemData of recipeOverrides as Iterable<Record<string, unknown>>) {
    const regionId = field(itemData, "region_id");
    const regionIds = field(itemData, "region_ids");
    const recipe = field(itemData, "recipe");
    const layerOrder = field(itemData, "layer_order");
    const rawVirtuals = field(itemData, "virtual_materials");
    let virtualsPayload: { name: string; hex: string }[] | null = null;
    if (pyBool(rawVirtuals)) {
      const accumulated: { name: string; hex: string }[] = [];
      for (const vm of rawVirtuals as Iterable<Record<string, unknown>>) {
        const name = vm?.name ?? null;
        const hexValue = vm?.hex ?? null;
        if (pyBool(name) && pyBool(hexValue)) accumulated.push({ name: pyStr(name), hex: pyStr(hexValue) });
      }
      virtualsPayload = accumulated.length ? accumulated : null;
    }

    const expandedRegionIds: string[] = [];
    if (typeof regionId === "string" && regionId) expandedRegionIds.push(regionId);
    else if (Array.isArray(regionIds)) expandedRegionIds.push(...regionIds.filter(pyBool).map(pyStr));
    if (!expandedRegionIds.length || recipe === null) continue;

    const recipeValues = [...(recipe as Iterable<unknown>)].map(pyIntNumber);
    if (!recipeValues.length) continue;

    for (const expandedRegionId of expandedRegionIds) {
      const payload: RecipeOverride = {
        region_id: expandedRegionId,
        recipe: [...recipeValues],
        layer_order: pyStr(pyBool(layerOrder) ? layerOrder : "Top2Bottom"),
      };
      for (const countField of ["color_layers", "actual_layer_count", "padding_layer_count"]) {
        const rawCount = field(itemData, countField);
        if (rawCount !== null) payload[countField] = pyIntNumber(rawCount);
      }
      for (const recipeField of ["actual_recipe_top_to_bottom", "print_recipe_top_to_bottom"]) {
        const rawRecipe = field(itemData, recipeField);
        if (rawRecipe !== null) payload[recipeField] = [...(rawRecipe as Iterable<unknown>)].map(pyIntNumber);
      }
      if (virtualsPayload) payload.virtual_materials = virtualsPayload.map((entry) => ({ ...entry }));
      normalized.push(payload);
    }
  }
  return normalized.length ? normalized : null;
}

/** `np.asarray(value, dtype=np.uint8).reshape(-1)` as "#RRGGBB", or null. */
export function rgbaToHex(value: unknown): string | null {
  let values: number[];
  try {
    const flat = (Array.isArray(value) || ArrayBuffer.isView(value))
      ? [...(value as Iterable<unknown>)].flat(Infinity)
      : [value];
    values = flat.map((item) => {
      const number = Number(item);
      if (typeof item === "object" || Number.isNaN(number)) throw new ValueError("invalid literal");
      return Math.trunc(number) & 0xff;
    });
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) return null;
    throw error;
  }
  if (values.length < 3) return null;
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
  return `#${hex(values[0])}${hex(values[1])}${hex(values[2])}`;
}

/** The width of the editor's recipes: channels from here on are virtual, also if the cache has more physical slots. */
export function nativePaletteLengthForVirtualRecovery(sessionData: SessionData, cache: Record<string, any>): number {
  if (pyStr(sessionData.material_source || "lut") === "material_archive") {
    const selectedMaterials = sessionData.selected_materials || [];
    if (Array.isArray(selectedMaterials) && selectedMaterials.length) return selectedMaterials.length;
  }
  const nativePalette = cache.lut_metadata?.palette ?? null;
  return pyBool(nativePalette) ? nativePalette.length : 0;
}

/** Recover missing virtual material declarations from the preview cache. */
export function recoverVirtualMaterialsFromPreviewCache(
  sessionData: SessionData,
  recipe: number[],
): { name: string; hex: string }[] | null {
  if (!recipe.length) return null;
  const rawCache = sessionData.preview_cache || {};
  const cache = isDict(rawCache) ? getPreviewCacheMetadata(rawCache) : {};
  if (!isDict(cache)) return null;

  const nativeCount = nativePaletteLengthForVirtualRecovery(sessionData, cache);
  if (nativeCount <= 0) return null;
  const virtualIndices = [...new Set(recipe.filter((ch) => ch >= nativeCount))].sort((a, b) => a - b);
  if (!virtualIndices.length) return null;

  const maxOffset = Math.max(...virtualIndices.map((index) => index - nativeCount));
  const slotNamesSrc = cache.slot_names;
  const slotNames: unknown[] = Array.isArray(slotNamesSrc)
    ? [...slotNamesSrc]
    : [...((dictGet(cache.color_conf || {}, "slots") || []) as unknown[])];
  let previewColors: unknown = cache.preview_colors;
  if (!(previewColors instanceof Map || isDict(previewColors))) {
    previewColors = dictGet(cache.color_conf || {}, "preview") || {};
  }

  const physicalCount = physicalPaletteLength(sessionData, nativeCount);
  const recovered: { name: string; hex: string }[] = [];
  for (let offset = 0; offset <= maxOffset; offset++) {
    const globalIndex = physicalCount + offset;
    const name = globalIndex < slotNames.length && pyBool(slotNames[globalIndex])
      ? pyStr(slotNames[globalIndex])
      : `Virtual_${offset}`;
    let rgba = dictGet(previewColors, globalIndex) ?? null;
    if (rgba === null && globalIndex < slotNames.length) rgba = dictGet(previewColors, slotNames[globalIndex]) ?? null;
    const hexValue = rgba !== null ? rgbaToHex(rgba) : null;
    recovered.push({ name, hex: hexValue || "#808080" });
  }
  return recovered.length ? recovered : null;
}

export function backfillRecipeOverrideVirtualMaterials(
  sessionData: SessionData,
  recipeOverrides: RecipeOverride[] | null,
): RecipeOverride[] | null {
  if (!recipeOverrides || !recipeOverrides.length) return recipeOverrides;
  for (const item of recipeOverrides) {
    if (pyBool(item.virtual_materials)) continue;
    const recipe = item.recipe;
    if (!Array.isArray(recipe)) continue;
    const recovered = recoverVirtualMaterialsFromPreviewCache(sessionData, recipe.map(pyIntNumber));
    if (recovered) item.virtual_materials = recovered;
  }
  return recipeOverrides;
}

const sameList = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Resolve effective recipe overrides from session state and the request body. A non-empty request list is the
 * source of truth for recipes and layer order; missing metadata and virtual materials are backfilled from the
 * session by region id. An empty request list counts as "not supplied" when the session has overrides.
 */
export function resolveRecipeOverrides(
  sessionData: SessionData,
  request: { recipe_overrides?: unknown },
): RecipeOverride[] | null {
  const sessionOverrides = normalizeRecipeOverrides(pyBool(sessionData.recipe_overrides) ? sessionData.recipe_overrides : null);
  if (request.recipe_overrides === null || request.recipe_overrides === undefined) {
    return backfillRecipeOverrideVirtualMaterials(sessionData, sessionOverrides);
  }
  const requestOverrides = normalizeRecipeOverrides(request.recipe_overrides);
  if (!requestOverrides) return backfillRecipeOverrideVirtualMaterials(sessionData, sessionOverrides);
  if (!sessionOverrides) return backfillRecipeOverrideVirtualMaterials(sessionData, requestOverrides);

  const sessionItemsByRegion = new Map<string, RecipeOverride>();
  const sessionVirtualsByRegion = new Map<string, Record<string, string>[]>();
  for (const sessionItem of sessionOverrides) {
    const regionId = sessionItem.region_id;
    if (typeof regionId === "string" && regionId) sessionItemsByRegion.set(regionId, sessionItem);
    const virtuals = sessionItem.virtual_materials;
    if (typeof regionId === "string" && regionId && pyBool(virtuals)) {
      sessionVirtualsByRegion.set(regionId, virtuals.map((entry: Record<string, string>) => ({ ...entry })));
    }
  }

  for (const item of requestOverrides) {
    const regionId = item.region_id;
    if (typeof regionId !== "string") continue;
    const sessionItem = sessionItemsByRegion.get(regionId);
    if (
      sessionItem !== undefined && sameList(item.recipe, sessionItem.recipe) &&
      item.layer_order === sessionItem.layer_order
    ) {
      for (const fieldName of [
        "color_layers", "actual_recipe_top_to_bottom", "print_recipe_top_to_bottom", "actual_layer_count",
        "padding_layer_count",
      ]) {
        if ((item[fieldName] ?? null) === null && (sessionItem[fieldName] ?? null) !== null) {
          item[fieldName] = deepCopy(sessionItem[fieldName]);
        }
      }
    }
    if (!pyBool(item.virtual_materials)) {
      const backfill = sessionVirtualsByRegion.get(regionId);
      if (backfill?.length) item.virtual_materials = backfill.map((entry) => ({ ...entry }));
    }
  }
  return backfillRecipeOverrideVirtualMaterials(sessionData, requestOverrides);
}
