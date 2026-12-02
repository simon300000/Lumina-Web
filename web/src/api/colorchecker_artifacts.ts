// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/colorchecker_artifacts.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only what api/preview_resources.ts and api/routers/projects.ts use. The calibration module ports the rest of
// this file.
import { HTTPException } from "../engine/http";
import type { FileRegistry } from "./file_registry";

export const COLORCHECKER_FULL_PENDING_PURPOSE = "colorchecker_full_pending";
export const COLORCHECKER_FULL_PURPOSE = "colorchecker_full";
export const COLORCHECKER_SOURCE_PURPOSE = "colorchecker_source";

/** Resolve a private ColorChecker full-image file id to its path. / 将内部完整校色图 file id 解析为本地路径。 */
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
