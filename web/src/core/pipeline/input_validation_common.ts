// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/_input_validation_common.py and the opacity check of
// core/pipeline/svg_opacity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Shared input checks of S01 (raster) and P01 (preview).
// Not ported: the material-archive branch (it needs material_lut_provider and material_lut_synthesis, which have
// no port) and svg_uses_partial_opacity (only for SVGs in vector mode, whose branch is not ported either). Both
// throw NotPortedError.
import { NotPortedError } from "./not_ported";

export const VECTOR_NATIVE_REQUIRES_SVG_DETAIL =
  "⚠️ Vector Native mode requires SVG files!\n\n" +
  "Your file is not an SVG. Please either:\n" +
  "• Upload an SVG file, or\n" +
  "• Switch to 'High-Fidelity' or 'Pixel Art' mode";

/** `_validate_vector_svg_input`: sets ctx.is_svg_vector, and ctx.error for a non-SVG in vector mode. */
export function validateVectorSvgInput(ctx: Record<string, any>, imagePath: unknown, modelingMode: string): boolean {
  const isSvg = typeof imagePath === "string" && imagePath.toLowerCase().endsWith(".svg");
  const isSvgVector = modelingMode === "vector" && isSvg;
  ctx.is_svg_vector = isSvgVector;
  if (modelingMode === "vector" && !isSvgVector && typeof imagePath === "string" && !isSvg) {
    ctx.error = VECTOR_NATIVE_REQUIRES_SVG_DETAIL;
  }
  return isSvgVector;
}

/** `_clamp_quantize_colors`: [8, 8192]. */
export function clampQuantizeColors(value: number): number {
  return Math.max(8, Math.min(8192, Math.trunc(value)));
}

/** `_resolve_lut_path_or_error`: [path, null] or [null, error message]. */
export function resolveLutPathOrError(ctx: Record<string, any>, errorPrefix: string): [string | null, string | null] {
  const lutPath = ctx.lut_path;
  if (lutPath === null || lutPath === undefined) return [null, errorPrefix];
  if (typeof lutPath === "string") return [lutPath, null];
  if (typeof lutPath === "object" && "name" in lutPath) return [lutPath.name, null];
  return [null, "[ERROR] Invalid LUT file format"];
}

/** `_apply_material_archive_branch`. */
export function applyMaterialArchiveBranch(): never {
  throw new NotPortedError(
    "The material archive is not ported yet: it needs material_lut_provider and material_lut_synthesis",
  );
}

/** `is_five_color_extended_mode` of svg_opacity.py. */
export function isFiveColorExtendedMode(colorMode: unknown): boolean {
  const text = String(colorMode ?? "").toLowerCase();
  return text.includes("5") && text.includes("color") && text.includes("extended");
}

/** `should_use_opacity_safe_svg_raster_fallback` of svg_opacity.py. */
export function shouldUseOpacitySafeSvgRasterFallback(imagePath: unknown, colorMode: unknown, modelingMode: unknown): boolean {
  if (String(modelingMode ?? "") !== "vector") return false;
  if (typeof imagePath !== "string" || !imagePath.toLowerCase().endsWith(".svg")) return false;
  if (!isFiveColorExtendedMode(colorMode)) return false;
  throw new NotPortedError("svg_uses_partial_opacity (svg_opacity.py) is not ported yet");
}
