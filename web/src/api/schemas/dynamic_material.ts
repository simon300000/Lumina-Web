// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/dynamic_material.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";

const rgbChannel = () => t.int().ge(0).le(255);
const materialIndex = () => t.int().ge(0);
const layerCount = () => t.int().ge(5).le(30);
const nonNegativeFloat = () => t.float().ge(0);
const rgb = () => t.tuple<[number, number, number]>(rgbChannel(), rgbChannel(), rgbChannel());
const dynamicBenefitScope = () => t.literal("all_printable_pixels", "automatic_pixels");

/** `_DynamicMaterialResponseModel`'s config. */
export const DYNAMIC_MATERIAL_RESPONSE_OPTIONS = { extra: "forbid", allowNonFinite: false } as const;

/** Python list equality for lists of numbers. */
function sameList(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export const DynamicMaterialLayerCapOptionResponse = t.model("DynamicMaterialLayerCapOptionResponse", {
  max_effective_layer_count: layerCount(),
  actual_layer_count: layerCount(),
  matched_srgb: rgb(),
  actual_recipe_top_to_bottom: t.list(materialIndex()),
  print_recipe_top_to_bottom: t.list(materialIndex()),
  delta_e00: nonNegativeFloat(),
}, DYNAMIC_MATERIAL_RESPONSE_OPTIONS).after((self) => {
  if (self.actual_recipe_top_to_bottom.length !== self.actual_layer_count) {
    throw new ValueError("actual recipe length must equal actual_layer_count");
  }
  if (self.actual_layer_count > self.max_effective_layer_count) {
    throw new ValueError("actual_layer_count must not exceed its cap");
  }
  if (self.print_recipe_top_to_bottom.length < self.actual_layer_count) {
    throw new ValueError("print recipe must contain every actual layer");
  }
  if (!sameList(self.print_recipe_top_to_bottom.slice(0, self.actual_layer_count), self.actual_recipe_top_to_bottom)) {
    throw new ValueError("print recipe must start with the actual recipe");
  }
  const padding = self.print_recipe_top_to_bottom.slice(self.actual_layer_count);
  if (padding.length > 0 && padding.some((value) => value !== padding[0])) {
    throw new ValueError("print recipe padding must use one backing material");
  }
  return self;
});
export type DynamicMaterialLayerCapOptionResponse = t.Infer<typeof DynamicMaterialLayerCapOptionResponse>;

export const DynamicMaterialRecipeResponse = t.model("DynamicMaterialRecipeResponse", {
  target_srgb: rgb(),
  matched_srgb: rgb(),
  actual_layer_count: layerCount(),
  padding_layer_count: t.int().ge(0),
  actual_recipe_top_to_bottom: t.list(materialIndex()),
  print_recipe_top_to_bottom: t.list(materialIndex()),
  selected_delta_e00: nonNegativeFloat(),
  best_range_delta_e00: nonNegativeFloat(),
  fixed_max_delta_e00: nonNegativeFloat(),
  delta_e00_sacrifice: nonNegativeFloat(),
  layer_cap_options: t.list(DynamicMaterialLayerCapOptionResponse),
}, DYNAMIC_MATERIAL_RESPONSE_OPTIONS).after((self) => {
  if (self.actual_recipe_top_to_bottom.length !== self.actual_layer_count) {
    throw new ValueError("actual recipe length must equal actual_layer_count");
  }
  if (self.print_recipe_top_to_bottom.length !== self.actual_layer_count + self.padding_layer_count) {
    throw new ValueError("print recipe length must equal actual plus padding");
  }
  if (!sameList(self.print_recipe_top_to_bottom.slice(0, self.actual_layer_count), self.actual_recipe_top_to_bottom)) {
    throw new ValueError("print recipe must start with the actual recipe");
  }
  const selectedPadding = self.print_recipe_top_to_bottom.slice(self.actual_layer_count);
  if (selectedPadding.length > 0 && selectedPadding.some((value) => value !== selectedPadding[0])) {
    throw new ValueError("print recipe padding must use one backing material");
  }
  if (self.layer_cap_options.some(
    (option) => option.print_recipe_top_to_bottom.length !== self.print_recipe_top_to_bottom.length,
  )) {
    throw new ValueError("layer-cap print recipes must use the selected print depth");
  }
  const caps = self.layer_cap_options.map((option) => option.max_effective_layer_count);
  if (caps.length === 0 || !sameList(caps, Array.from({ length: caps.at(-1)! - caps[0] + 1 }, (_, i) => caps[0] + i))) {
    throw new ValueError("layer-cap options must be non-empty and consecutive");
  }
  if (caps.at(-1) !== self.print_recipe_top_to_bottom.length) {
    throw new ValueError("maximum layer cap must equal the print depth");
  }
  const backingCandidates = self.layer_cap_options
    .filter((option) => option.print_recipe_top_to_bottom.length > option.actual_layer_count)
    .map((option) => option.print_recipe_top_to_bottom[option.actual_layer_count]);
  if (selectedPadding.length > 0) backingCandidates.push(selectedPadding[0]);
  if (backingCandidates.length > 0 && backingCandidates.some((value) => value !== backingCandidates[0])) {
    throw new ValueError("all layer-cap options must use one backing material");
  }
  if (!self.layer_cap_options.some(
    (option) =>
      option.actual_layer_count === self.actual_layer_count &&
      sameList(option.matched_srgb, self.matched_srgb) &&
      sameList(option.actual_recipe_top_to_bottom, self.actual_recipe_top_to_bottom) &&
      option.delta_e00 === self.selected_delta_e00,
  )) {
    throw new ValueError("selected recipe must match one layer-cap option");
  }
  return self;
});
export type DynamicMaterialRecipeResponse = t.Infer<typeof DynamicMaterialRecipeResponse>;

export const MaterialLayerBenefitPointResponse = t.model("MaterialLayerBenefitPointResponse", {
  max_effective_layer_count: layerCount(),
  weighted_mean_delta_e00: nonNegativeFloat(),
  marginal_delta_e00_reduction: nonNegativeFloat(),
}, DYNAMIC_MATERIAL_RESPONSE_OPTIONS);
export type MaterialLayerBenefitPointResponse = t.Infer<typeof MaterialLayerBenefitPointResponse>;

/** The model validator of `DynamicMaterialResultResponse`. Subclasses must add it again (`extend` drops it). */
export function validateBenefitCaps<
  T extends {
    material_dynamic_recipes: DynamicMaterialRecipeResponse[] | null;
    material_layer_benefit_curve: MaterialLayerBenefitPointResponse[] | null;
    material_layer_benefit_scope: string | null;
    material_layer_benefit_pixel_count: number | null;
  },
>(self: T): T {
  if ((self.material_layer_benefit_scope === null) !== (self.material_layer_benefit_pixel_count === null)) {
    throw new ValueError("benefit scope and effective pixel count must be supplied together");
  }
  const recipes = self.material_dynamic_recipes;
  const curve = self.material_layer_benefit_curve;
  if (!recipes || recipes.length === 0 || !curve || curve.length === 0) return self;
  const expectedCaps = recipes[0].layer_cap_options.map((option) => option.max_effective_layer_count);
  if (recipes.some(
    (recipe) => !sameList(recipe.layer_cap_options.map((option) => option.max_effective_layer_count), expectedCaps),
  )) {
    throw new ValueError("all dynamic recipes must expose the same layer caps");
  }
  if (!sameList(curve.map((point) => point.max_effective_layer_count), expectedCaps)) {
    throw new ValueError("benefit curve caps must match recipe layer caps");
  }
  return self;
}

/** Optional dynamic result fields shared by preview and edit responses. */
const resultFields = {
  material_dynamic_recipes: t.list(DynamicMaterialRecipeResponse).nullable().default(null),
  material_layer_benefit_curve: t.list(MaterialLayerBenefitPointResponse).nullable().default(null),
  material_layer_benefit_scope: dynamicBenefitScope().nullable().default(null),
  material_layer_benefit_pixel_count: t.int().ge(0).nullable().default(null),
  operation_id: t.str().nullable().default(null),
  editor_content_revision: t.int().ge(0).nullable().default(null),
};

export const DynamicMaterialResultResponse = t.model(
  "DynamicMaterialResultResponse", resultFields, DYNAMIC_MATERIAL_RESPONSE_OPTIONS,
).after(validateBenefitCaps);
export type DynamicMaterialResultResponse = t.Infer<typeof DynamicMaterialResultResponse>;
