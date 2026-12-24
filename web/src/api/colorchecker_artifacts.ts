// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/colorchecker_artifacts.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Everything except cleanup_colorchecker_full_file and touch_colorchecker_full_file (no caller in the routes).
import { SourceImageTooLargeError } from "../core/errors";
import { DecompressionBombError, DecompressionBombWarning, OSError, ValueError } from "../engine/errors";
import { HTTPException, withCause } from "../engine/http";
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
  const [{ initImageCodec, openImageAsync }, { withBombWarningAsError }] =
    await Promise.all([import("../lib/pillow_open"), import("../lib/pillow_core")]);
  try {
    await initImageCodec();
    const bytes = await readFileBytes(path);
    const extension = /\.[^./]*$/.exec(path)?.[0] ?? "";
    const image = await openImageAsync(bytes, { filename: path, extension, bombWarningIsError: true });
    return withBombWarningAsError(() => image.convert("RGB").toUint8Array());
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof DecompressionBombWarning) {
      const { error_type: code, detail: message } = new SourceImageTooLargeError();
      throw withCause(new HTTPException(413, { error: code, code, message }), error);
    }
    // UnidentifiedImageError is an OSError.
    if (error instanceof OSError || error instanceof ValueError) {
      throw new HTTPException(422, COLORCHECKER_FULL_UNREADABLE_DETAIL);
    }
    throw error;
  }
}

const COLORCHECKER_FULL_PURPOSES = new Set([COLORCHECKER_FULL_PENDING_PURPOSE, COLORCHECKER_FULL_PURPOSE]);
const COLORCHECKER_PRIVATE_PURPOSES = new Set([...COLORCHECKER_FULL_PURPOSES, COLORCHECKER_SOURCE_PURPOSE]);

/** `cleanup_colorchecker_private_file`: delete one private source or calibrated artifact. */
export async function cleanupColorcheckerPrivateFile(registry: FileRegistry, fileId: string): Promise<boolean> {
  const entry = await registry.getEntry(fileId);
  if (entry === null) return false;
  if (!COLORCHECKER_PRIVATE_PURPOSES.has(entry.purpose ?? "") || entry.is_public !== false) {
    throw new HTTPException(403, "Only ColorChecker private artifacts can be released");
  }
  return (await registry.cleanupFile(fileId)) > 0;
}

/** `confirm_colorchecker_full_file`: mark a pending calibrated image as confirmed. */
export async function confirmColorcheckerFullFile(registry: FileRegistry, fileId: string): Promise<boolean> {
  const entry = await registry.getEntry(fileId);
  if (entry === null || !COLORCHECKER_FULL_PURPOSES.has(entry.purpose ?? "") || entry.is_public !== false) {
    throw new HTTPException(404, "ColorChecker calibrated image not found or expired");
  }
  if ((await registry.resolve(fileId)) === null) throw new HTTPException(404, "ColorChecker calibrated image not found or expired");
  if (entry.purpose === COLORCHECKER_FULL_PURPOSE) return true;
  return registry.setPurpose(fileId, COLORCHECKER_FULL_PURPOSE);
}

/** `touch_colorchecker_private_file`: check that one private source or calibrated artifact still exists. */
export async function touchColorcheckerPrivateFile(registry: FileRegistry, fileId: string): Promise<boolean> {
  const entry = await registry.getEntry(fileId);
  if (entry === null || !COLORCHECKER_PRIVATE_PURPOSES.has(entry.purpose ?? "") || entry.is_public !== false) {
    throw new HTTPException(404, "ColorChecker private artifact not found or expired");
  }
  if ((await registry.resolve(fileId)) === null) throw new HTTPException(404, "ColorChecker private artifact not found or expired");
  return true;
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
