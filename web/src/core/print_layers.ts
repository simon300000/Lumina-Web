// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/print_layers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Physical layer heights shared by conversion, preview, and 3MF export. */

import { PrinterConfig } from "../config/printer_config.ts";
import { PyTypeError, ValueError } from "../engine/errors.ts";
import { pyFloatValue } from "../lib/py_builtins.ts";

/** `float(value)`, or null for a value that Python rejects with TypeError or ValueError. */
function floatOrNull(value: unknown): number | null {
  try {
    return pyFloatValue(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
}

export interface LayerHeightContext {
  readonly layer_height_mm?: unknown;
  readonly material_source?: unknown;
  readonly material_layer_height_mm?: unknown;
}

/** Prefer the effective recipe layer height, including older archive contexts. */
export function resolveLayerHeightMm(ctx: LayerHeightContext): number {
  const values = [ctx.layer_height_mm];
  if (ctx.material_source === "material_archive") values.push(ctx.material_layer_height_mm);
  for (const raw of values) {
    const height = floatOrNull(raw);
    if (height !== null && Number.isFinite(height) && height > 0) return height;
  }
  return PrinterConfig.LAYER_HEIGHT;
}

/** Snap the physical film to the 0.02 mm grid, independent of the recipe. */
export function resolveCoatingHeightMm(value: unknown): number {
  let height = floatOrNull(value) ?? PrinterConfig.LAYER_HEIGHT;
  if (!Number.isFinite(height) || height <= 0) height = PrinterConfig.LAYER_HEIGHT;
  const ticks = Math.floor(Math.min(0.12, Math.max(0.04, height)) * 50 + 0.5);
  return ticks / 50;
}
