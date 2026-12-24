// SPDX-License-Identifier: AGPL-3.0-only
// core/recipe_virtual_materials.ts against Python (tools/oracle/gen_virtual_materials.py). Tolerance: exact.
// More registry cases are in export_material_selection.test.ts.
import { describe, expect, test } from "vitest";
import {
  buildVirtualMaterialRegistry, extendVirtualPalette, physicalPaletteLength,
} from "../src/core/recipe_virtual_materials.ts";
import { fixtureText } from "./support/threemf.ts";

const cases = JSON.parse(fixtureText("virtual_materials/cases.json"));

test("virtual channels follow the recipe channels locally and the physical slots globally", () => {
  for (const { physical, recipe, registry, regions } of cases.registries) {
    const [actual, maps] = buildVirtualMaterialRegistry(cases.overrides, physical, recipe === null ? {} : { recipeChannels: recipe });
    expect(actual).toEqual(registry);
    expect(Object.fromEntries([...maps].map(([region, channels]) => [region, [...channels]]))).toEqual(regions);
  }
});

test("physical palette length", () => {
  for (const [source, channels, expected] of cases.lengths) expect(physicalPaletteLength(source, channels)).toBe(expected);
});

describe.each(["plain objects", "maps"])("extendVirtualPalette with colours in %s", (kind) => {
  const colors = (pairs: [number, number[]][]) => (kind === "maps" ? new Map(pairs) : Object.fromEntries(pairs));
  const load = (json: any): any => ({
    ...json,
    ...(json.preview_colors ? { preview_colors: colors(json.preview_colors) } : {}),
    ...(json.color_conf?.preview ? { color_conf: { ...json.color_conf, preview: colors(json.color_conf.preview) } } : {}),
  });
  const pairsOf = (value: any): unknown =>
    (value instanceof Map ? [...value] : Object.entries(value).map(([key, color]) => [Number(key), color]));
  const dump = (cache: any): any => ({
    ...cache,
    ...(cache.preview_colors ? { preview_colors: pairsOf(cache.preview_colors) } : {}),
    ...(cache.color_conf?.preview ? { color_conf: { ...cache.color_conf, preview: pairsOf(cache.color_conf.preview) } } : {}),
  });

  test.each(cases.extended.map((item: any, index: number) => [index, item]) as [number, any][])("case %d", (_, item) => {
    const cache = load(item.cache);
    const before = structuredClone(cache);
    const work = { ...cache };
    if (item.error) {
      expect(() => extendVirtualPalette(work, item.physical, item.registry)).toThrow(item.error[1]);
    } else {
      extendVirtualPalette(work, item.physical, item.registry);
      expect(dump(work)).toEqual(item.expected);
    }
    // The shared objects of the input did not change.
    expect(cache).toEqual(before);
  });
});
