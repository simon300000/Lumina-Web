// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/print_layers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Physical layer heights shared by conversion, preview, and 3MF export. */

/** `PrinterConfig.LAYER_HEIGHT`. */
export const DEFAULT_LAYER_HEIGHT = 0.08;

/** Python's `float(value)`, or null where it raises TypeError. */
function toFloat(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean" || typeof value === "bigint") return Number(value);
  // Python parses numeric text. The shared parser (lib/py_builtins.ts) is not in main yet.
  if (typeof value === "string") throw new Error("Layer heights as text are not supported yet");
  return null;
}

export interface LayerHeightContext {
  layer_height_mm?: unknown;
  material_source?: unknown;
  material_layer_height_mm?: unknown;
}

/** Prefer the effective recipe layer height, including older archive contexts. */
export function resolveLayerHeightMm(ctx: LayerHeightContext): number {
  const values = [ctx.layer_height_mm];
  if (ctx.material_source === "material_archive") values.push(ctx.material_layer_height_mm);
  for (const raw of values) {
    const height = toFloat(raw);
    if (height !== null && Number.isFinite(height) && height > 0) return height;
  }
  return DEFAULT_LAYER_HEIGHT;
}

/** Snap the physical film to the 0.02 mm grid, independent of the recipe. */
export function resolveCoatingHeightMm(value: unknown): number {
  let height = toFloat(value) ?? DEFAULT_LAYER_HEIGHT;
  if (!Number.isFinite(height) || height <= 0) height = DEFAULT_LAYER_HEIGHT;
  return Math.floor(Math.min(0.12, Math.max(0.04, height)) * 50 + 0.5) / 50;
}
