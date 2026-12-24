// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_bridge.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Upstream decodes uploads in the server process. The Web version does it in a compute Worker, which can
// be ended when the request is cancelled.
import { SourceImageTooLargeError } from "../../core/errors";
import { DecompressionBombError, DecompressionBombWarning, OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { readFileBytes, writeFile } from "../../engine/storage";
import { withBombWarningAsError } from "../../lib/pillow_core";
import { Image } from "../../lib/pillow_image";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import { LibRawError, type LibRawModule, loadLibRaw, withRaw } from "../../wasm/libraw";

const RAW_UNREADABLE_DETAIL = "RAW 文件解码失败: 请重新上传有效的 RAW 图片，或先转换为 PNG/JPEG 后再试。";

/**
 * `_decode_raw_to_pil`, with the parameters of normal previews. It never uses the preview embedded in the
 * file.
 */
export function decodeRawToPil(libraw: LibRawModule, data: Uint8Array): Image {
  let rgb;
  try {
    rgb = withRaw(libraw, data, (raw) => raw.postprocess({ useCameraWb: true, outputBps: 8 }));
  } catch (error) {
    // RAW_DECODE_ERRORS
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError
      || error instanceof LibRawError
    ) {
      throw new ValueError(RAW_UNREADABLE_DETAIL, { cause: error });
    }
    throw error;
  }
  if (rgb.channels === 1) {
    // rawpy returns (height, width, 1) for monochrome cameras, which Image.fromarray does not accept.
    // Upstream does not catch this error.
    throw new PyTypeError("Cannot handle this data type: (1, 1, 1), |u1");
  }
  return Image.fromArray(rgb);
}

/**
 * The rest of `ensure_png_tempfile` after `decode`. Returns the path of a PNG file, or null where upstream
 * answers that the file cannot be decoded. This is decided here, around the same steps as in upstream, and
 * not from the error of the task: when a Worker or the pool fails, the file may be fine. Errors of loading a
 * decoder are JavaScript errors, so they are never null either. An image over the pixel limit is a
 * SourceImageTooLargeError.
 */
async function toPng(decode: () => Promise<Image>): Promise<string | null> {
  try {
    const decoded = await decode();
    const png = withBombWarningAsError(() => {
      let image = decoded.exifTranspose(); // _normalize_pil_orientation
      if (image.mode !== "RGB") image = image.convert("RGB");
      return encodePng(image);
    });
    return await writeFile(png, ".png");
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof DecompressionBombWarning) {
      throw new SourceImageTooLargeError();
    }
    if (error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError) return null;
    throw error;
  }
}

export async function workerRawToPng({ path }: { path: string }): Promise<string | null> {
  const libraw = await loadLibRaw();
  await initImageCodec();
  return toPng(async () => decodeRawToPil(libraw, await readFileBytes(path)));
}

/** The content decides the format. libheif is only loaded for a file that the HEIF plugin accepts. */
export async function workerHeicToPng({ path }: { path: string }): Promise<string | null> {
  await initImageCodec();
  // Upstream opens the temporary file, which has the extension of the upload (upload_to_tempfile()).
  const extension = /\.[^./]*$/.exec(path)?.[0] ?? "";
  return toPng(async () => openImageAsync(await readFileBytes(path), { filename: path, extension, bombWarningIsError: true }));
}
