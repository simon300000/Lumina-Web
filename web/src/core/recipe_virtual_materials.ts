// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/recipe_virtual_materials.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Shared virtual-material identity for preflight and raster/vector generation. */

import { pyBool, pyIterate, pyLower, pyStr, pyStrip } from "../lib/py_builtins.ts";

export interface VirtualMaterial {
  readonly name: string;
  readonly hex: string;
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `str(value or "").strip()`. */
const textOf = (value: unknown): string => (pyBool(value) ? pyStrip(pyStr(value)) : "");

/** Resolve declared virtual materials and stable local-to-global channels. */
export function buildVirtualMaterialRegistry(
  recipeOverrides: readonly unknown[], nativePaletteLength: number,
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
      localMap.set(nativePaletteLength + localIndex, globalIndex);
    });
    if (regionId) regionMaps.set(regionId, localMap);
  }
  return [registry, regionMaps];
}
