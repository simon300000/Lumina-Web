// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/system.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The image work of `/api/system/validate-heightmap` and `/api/system/image-preview`, which the original runs
 * with `run_in_threadpool`. These are compute tasks (`engine/tasks.ts`), so the engine thread does not decode.
 */
import { SourceImageTooLargeError } from "../../core/errors";
import { DecompressionBombError, DecompressionBombWarning, ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import { transferResult } from "../../engine/tasks";
import { loadAndValidate } from "../../core/heightmap_loader";
import { withBombWarningAsError } from "../../lib/pillow_core";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import { Cv2Error } from "../../wasm/opencv";

/** `HeightmapLoader.load_and_validate(path)`, the two fields that the route reads. */
export async function validateHeightmap(
  payload: { path: string },
): Promise<{ success: boolean; original_size: [number, number] | null }> {
  try {
    const result = await loadAndValidate(payload.path);
    return { success: result.success, original_size: result.original_size };
  } catch (error) {
    // The route catches `cv2.error` as it catches ValueError.
    if (error instanceof Cv2Error) throw new ValueError(error.message);
    throw error;
  }
}

const BROWSER_MODES = new Set(["RGB", "RGBA", "L", "LA", "P", "1", "I", "I;16"]);

/**
 * `_prepare_browser_preview(path)`. The original saves the PNG over the file; here `converted` holds its bytes
 * (null when the file is used as it is). An image over the pixel limit is a SourceImageTooLargeError.
 */
export async function prepareBrowserPreview(
  payload: { path: string },
): Promise<{ width: number; height: number; converted: Uint8Array | null }> {
  const { path } = payload;
  await initImageCodec();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const start = name.search(/[^.]/); // leading dots do not start an extension
  const extension = start >= 0 && dot > start ? name.slice(dot) : "";
  const bytes = await readFileBytes(path);
  try {
    const source = await openImageAsync(bytes, { filename: path, extension, bombWarningIsError: true });
    return withBombWarningAsError(() => {
      const needsConversion = source.format !== "PNG" || (source.getOrientation() ?? 1) !== 1;
      if (!needsConversion) return { width: source.width, height: source.height, converted: null };
      let image = source.exifTranspose();
      if (!BROWSER_MODES.has(image.mode)) image = image.convert("RGB");
      const converted = encodePng(image);
      return transferResult({ width: image.width, height: image.height, converted });
    });
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof DecompressionBombWarning) {
      throw new SourceImageTooLargeError();
    }
    throw error;
  }
}
