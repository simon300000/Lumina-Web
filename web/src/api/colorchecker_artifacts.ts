// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/colorchecker_artifacts.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// What api/preview_resources.ts, api/routers/projects.ts and the gradient card extraction use. The calibration
// module ports the rest of this file.
import { OSError, ValueError } from "../engine/errors";
import { HTTPException } from "../engine/http";
import { readFileBytes } from "../engine/storage";
import type { ImageArray } from "../lib/types";
import { pyFloatValue, pyRoundInt } from "../lib/py_builtins";
import { requireFinite } from "../lib/py_math";
import type { FileRegistry } from "./file_registry";

export const COLORCHECKER_FULL_PENDING_PURPOSE = "colorchecker_full_pending";
export const COLORCHECKER_FULL_PURPOSE = "colorchecker_full";
export const COLORCHECKER_SOURCE_PURPOSE = "colorchecker_source";

/** Resolve a private ColorChecker source file ID to its path and file name. */
export async function resolveColorcheckerSourceFile(
  registry: FileRegistry,
  fileId: string,
): Promise<{ path: string; filename: string }> {
  if (!fileId) throw new HTTPException(422, "ColorChecker source file id is required");
  const entry = await registry.getEntry(fileId);
  if (entry === null || entry.purpose !== COLORCHECKER_SOURCE_PURPOSE || entry.is_public !== false) {
    throw new HTTPException(404, "ColorChecker source image not found or expired");
  }
  const result = await registry.resolve(fileId);
  if (result === null) throw new HTTPException(404, "ColorChecker source image not found or expired");
  return result;
}

const COLORCHECKER_FULL_UNREADABLE_DETAIL =
  "ColorChecker calibrated image is unavailable or unreadable. Recalibrate and try again.";

/** `resolve_colorchecker_full_path` */
export async function resolveColorcheckerFullPath(registry: FileRegistry, fileId: string): Promise<string> {
  if (!fileId) throw new HTTPException(422, "ColorChecker file id is required");
  const entry = await registry.getEntry(fileId);
  if (entry === null || entry.purpose !== COLORCHECKER_FULL_PURPOSE || entry.is_public !== false) {
    throw new HTTPException(404, "ColorChecker calibrated image not found or expired");
  }
  const result = await registry.resolve(fileId);
  if (result === null) throw new HTTPException(404, "ColorChecker calibrated image not found or expired");
  return result.path;
}

/** `load_colorchecker_full_rgb`: Image.open(path).convert("RGB"), without the EXIF orientation. */
export async function loadColorcheckerFullRgb(registry: FileRegistry, fileId: string): Promise<ImageArray<Uint8Array>> {
  const path = await resolveColorcheckerFullPath(registry, fileId);
  try {
    const { initImageCodec, openImageAsync } = await import("../lib/pillow_open");
    await initImageCodec();
    const bytes = await readFileBytes(path);
    const extension = /\.[^./]*$/.exec(path)?.[0] ?? "";
    return (await openImageAsync(bytes, { filename: path, extension })).convert("RGB").toUint8Array();
  } catch (error) {
    // UnidentifiedImageError is an OSError.
    if (error instanceof OSError || error instanceof ValueError) {
      throw new HTTPException(422, COLORCHECKER_FULL_UNREADABLE_DETAIL);
    }
    throw error;
  }
}

/** `int(round(x))` of a float */
const roundInt = (x: number): number => pyRoundInt(requireFinite(x));

/** `scale_corner_points`: from preview to full-image coordinates. A missing or non-positive size keeps them. */
export function scaleCornerPoints(
  points: readonly (readonly number[])[],
  options: { sourceWidth: number | null; sourceHeight: number | null; targetWidth: number; targetHeight: number },
): number[][] {
  const { sourceWidth, sourceHeight, targetWidth, targetHeight } = options;
  // Python truthiness: None and 0 are false, NaN is true
  const missing = (v: number | null) => v === null || v === 0;
  if (missing(sourceWidth) || missing(sourceHeight) || sourceWidth! <= 0 || sourceHeight! <= 0) {
    return points.map((point) => [roundInt(point[0]!), roundInt(point[1]!)]);
  }
  const scaleX = targetWidth / sourceWidth!;
  const scaleY = targetHeight / sourceHeight!;
  return points.map((point) => [roundInt(pyFloatValue(point[0]) * scaleX), roundInt(pyFloatValue(point[1]) * scaleY)]);
}
