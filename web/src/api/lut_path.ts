// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

import { OSError } from "../engine/errors";
import { fileExists } from "../engine/storage";
import { libraryPathExists } from "../utils/lut_manager";

/**
 * `os.path.exists(lut_path)` / `Path(lut_path).is_file()` for a session's LUT path: a storage file or a file of the
 * user's LUT library (such as lut-preset/Custom/x.json). A path that is neither, or not valid for either, is false.
 */
export async function lutPathExists(path: string): Promise<boolean> {
  try {
    if (await fileExists(path)) return true;
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
  }
  try {
    return await libraryPathExists(path);
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}
