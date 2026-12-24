// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/recipe_virtual_materials.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Shared virtual-material identity for preflight and raster/vector generation. */

import { ValueError } from "../engine/errors.ts";
import { pyBool, pyIterate, pyLower, pyStr, pyStrip } from "../lib/py_builtins.ts";
import { materialOutputNames } from "./material_lut_synthesis.ts";

export interface VirtualMaterial {
  readonly name: string;
  readonly hex: string;
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `str(value or "").strip()`. */
const textOf = (value: unknown): string => (pyBool(value) ? pyStrip(pyStr(value)) : "");

/**
 * The number of physical slots of a session cache or a conversion context. Recipe indices exclude backing-only
 * slots, but matrix indices include them.
 */
export function physicalPaletteLength(source: Readonly<Record<string, any>>, recipeChannels: number): number {
  if (pyBool(source.selected_materials) && source.material_source === "material_archive") {
    return materialOutputNames(source.selected_materials, source.material_backing_material_dir_name).length;
  }
  return recipeChannels;
}

/**
 * Resolve declared virtual materials and stable local-to-global channels. In a recipe the virtual materials follow
 * `recipeChannels` (default: `nativePaletteLength`); the global channels follow the physical palette.
 */
export function buildVirtualMaterialRegistry(
  recipeOverrides: readonly unknown[],
  nativePaletteLength: number,
  { recipeChannels = nativePaletteLength }: { recipeChannels?: number } = {},
): [registry: VirtualMaterial[], regionMaps: Map<string, Map<number, number>>] {
  const registry: VirtualMaterial[] = [];
  const lookup = new Map<string, number>();
  const regionMaps = new Map<string, Map<number, number>>();
  for (const item of recipeOverrides) {
    if (!isMapping(item)) continue;
    const regionId = item["region_id"] === undefined ? "" : pyStrip(pyStr(item["region_id"]));
    const localMap = new Map<number, number>();
    const materials = pyBool(item["virtual_materials"]) ? pyIterate(item["virtual_materials"]) : [];
    materials.forEach((material: unknown, localIndex: number) => {
      if (!isMapping(material)) return;
      const name = textOf(material["name"]);
      const hex = textOf(material["hex"]);
      if (!name || !hex) return;
      const key = JSON.stringify([pyLower(name), pyLower(hex)]);
      let globalIndex = lookup.get(key);
      if (globalIndex === undefined) {
        globalIndex = nativePaletteLength + registry.length;
        registry.push({ name, hex });
        lookup.set(key, globalIndex);
      }
      localMap.set(recipeChannels + localIndex, globalIndex);
    });
    if (regionId) regionMaps.set(regionId, localMap);
  }
  return [registry, regionMaps];
}

type Rgba = number[];

/** A copy of an int-keyed dict, which is a Map or a plain object, or an empty Map. */
function copyColors(value: unknown): Map<number, Rgba> | Record<number, Rgba> | null {
  if (!pyBool(value)) return null;
  return value instanceof Map ? new Map(value) : { ...(value as Record<number, Rgba>) };
}

function setColor(colors: Map<number, Rgba> | Record<number, Rgba>, index: number, rgba: Rgba): void {
  if (colors instanceof Map) colors.set(index, rgba);
  else colors[index] = rgba;
}

/**
 * Publish identical physical slots for live edits, restored previews and generation: adds the virtual materials to
 * color_conf, slot_names and preview_colors of `cache`. These are copied first, because standard LUTs share the
 * ColorSystem data, and may only have color_conf until the first override.
 */
export function extendVirtualPalette(
  cache: Record<string, any>, physicalCount: number, registry: readonly VirtualMaterial[],
): void {
  if (registry.length === 0) return;
  const conf: Record<string, any> = { ...cache.color_conf };
  const slots: string[] = [...(conf.slots ?? [])];
  const preview = copyColors(conf.preview) ?? {};
  const names: string[] = pyBool(cache.slot_names) ? [...cache.slot_names] : [...slots];
  const colors = copyColors(cache.preview_colors) ?? copyColors(preview) ?? {};
  registry.forEach((material, offset) => {
    const index = physicalCount + offset;
    const value = material.hex.replace(/^#/, "");
    if (!/^[0-9a-f]{6}$/i.test(value)) throw new ValueError("Invalid virtual material colour");
    const rgba = [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16)).concat(255);
    setColor(colors, index, rgba);
    setColor(preview, index, rgba);
    for (const target of [names, slots]) {
      while (target.length <= index) target.push(`Slot_${target.length}`);
      target[index] = material.name;
    }
  });
  cache.color_conf = { ...conf, slots, preview };
  cache.slot_names = names;
  cache.preview_colors = colors;
}
