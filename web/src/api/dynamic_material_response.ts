// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/dynamic_material_response.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { PyTypeError, ValueError } from "../engine/errors";
import { pyInt } from "../lib/py_builtins";
import { DynamicMaterialResultResponse } from "./schemas/dynamic_material";

type Mapping = Map<string, unknown> | Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return value instanceof Map || (value !== null && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null));
}

function get(mapping: Mapping, key: string): unknown {
  if (mapping instanceof Map) return mapping.get(key) ?? null;
  return Object.hasOwn(mapping, key) ? mapping[key] : null;
}

const BENEFIT_SCOPES = new Set(["all_printable_pixels", "automatic_pixels"]);

/** Builds the typed response fields from the committed preview cache. */
export function dynamicMaterialResultFromCache(cache: unknown): DynamicMaterialResultResponse {
  if (!isMapping(cache)) return DynamicMaterialResultResponse.create({});
  const info = get(cache, "material_dynamic_layer_info");
  if (!isMapping(info)) return DynamicMaterialResultResponse.create({});
  const recipes = get(info, "colors");
  const benefitCurve = get(info, "benefit_curve");
  let scope = get(info, "benefit_curve_scope");
  // `scope not in {...}` needs a hashable value.
  if (Array.isArray(scope) || isMapping(scope)) {
    throw new PyTypeError(`unhashable type: '${Array.isArray(scope) ? "list" : "dict"}'`);
  }
  if (typeof scope !== "string" || !BENEFIT_SCOPES.has(scope)) {
    // Caches written before scope coverage was added described the whole printable image.
    scope = Array.isArray(benefitCurve) ? "all_printable_pixels" : null;
  }
  let pixelCount = get(info, "benefit_curve_pixel_count");
  if (typeof pixelCount === "boolean") {
    pixelCount = null;
  } else if (pixelCount !== null) {
    try {
      // Kept as a bigint: the schema takes Python's unbounded int and rejects floats of 2**63 and more.
      pixelCount = pyInt(pixelCount);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      pixelCount = null;
    }
    if (pixelCount !== null && (pixelCount as bigint) < 0n) pixelCount = null;
  }
  if ((scope === null) !== (pixelCount === null)) {
    // Legacy caches do not have a reliable persisted coverage count.
    scope = null;
    pixelCount = null;
  }
  return DynamicMaterialResultResponse.create({
    material_dynamic_recipes: Array.isArray(recipes) ? (recipes as never) : null,
    material_layer_benefit_curve: Array.isArray(benefitCurve) ? (benefitCurve as never) : null,
    material_layer_benefit_scope: scope as never,
    material_layer_benefit_pixel_count: pixelCount as unknown as number | null,
  });
}
