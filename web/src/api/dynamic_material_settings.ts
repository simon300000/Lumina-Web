// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/dynamic_material_settings.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { PyTypeError, ValueError } from "../engine/errors";
import { pyBool, pyFloatValue } from "../lib/py_builtins";

export const MIN_DYNAMIC_MATERIAL_LAYER_COUNT = 5;
export const MAX_DYNAMIC_MATERIAL_LAYER_COUNT = 30;
export const DEFAULT_DYNAMIC_MATERIAL_DELTA_E00_TOLERANCE = 0.5;
const HUE_WEIGHT_EPSILON = 1e-12;

/** `float(value)` where Python's TypeError and ValueError both become `message` as a TypeError. */
function realNumber(value: unknown, message: string): number {
  try {
    return pyFloatValue(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) throw new PyTypeError(message);
    throw error;
  }
}

function normalizeIntegralLayerCount(value: unknown, fieldName: string): number {
  if (typeof value === "boolean") throw new PyTypeError(`${fieldName} must be an integer`);
  const numeric = realNumber(value, `${fieldName} must be an integer`);
  if (!Number.isFinite(numeric) || numeric !== Math.floor(numeric)) {
    throw new ValueError(`${fieldName} must be a finite integer`);
  }
  if (numeric < MIN_DYNAMIC_MATERIAL_LAYER_COUNT || numeric > MAX_DYNAMIC_MATERIAL_LAYER_COUNT) {
    throw new ValueError(
      `${fieldName} must be between ${MIN_DYNAMIC_MATERIAL_LAYER_COUNT} and ${MAX_DYNAMIC_MATERIAL_LAYER_COUNT}`,
    );
  }
  return numeric;
}

export interface DynamicMaterialSettingsInput {
  material_source: string;
  enabled: unknown;
  min_layer_count: unknown;
  max_layer_count: unknown;
  delta_e00_tolerance: unknown;
  hue_weight: unknown;
  /** Kept for the wire contract; it has no effect. */
  native_svg_vector?: boolean;
}

/** Normalizes and validates the dynamic material wire contract: `[enabled, minimum, maximum, tolerance]`. */
export function normalizeDynamicMaterialSettings(
  settings: DynamicMaterialSettingsInput,
): [boolean, number, number, number] {
  const normalizedEnabled = pyBool(settings.enabled);
  const minimum = normalizeIntegralLayerCount(settings.min_layer_count, "material_min_layer_count");
  const maximum = normalizeIntegralLayerCount(settings.max_layer_count, "material_max_layer_count");
  if (minimum > maximum) {
    throw new ValueError("material_min_layer_count must not exceed material_max_layer_count");
  }
  if (typeof settings.delta_e00_tolerance === "boolean") {
    throw new PyTypeError("material_delta_e00_tolerance must be a real number");
  }
  const tolerance = realNumber(settings.delta_e00_tolerance, "material_delta_e00_tolerance must be a real number");
  if (!Number.isFinite(tolerance) || !(tolerance >= 0 && tolerance <= 5)) {
    throw new ValueError("material_delta_e00_tolerance must be between 0 and 5");
  }

  if (normalizedEnabled) {
    if (settings.material_source !== "material_archive") {
      throw new ValueError("dynamic material layer count requires material_archive mode");
    }
    const normalizedHueWeight = realNumber(settings.hue_weight, "hue_weight must be a real number");
    if (!Number.isFinite(normalizedHueWeight) || Math.abs(normalizedHueWeight) > HUE_WEIGHT_EPSILON) {
      throw new ValueError("dynamic material layer count requires hue_weight to be 0");
    }
  }
  return [normalizedEnabled, minimum, maximum, tolerance];
}
