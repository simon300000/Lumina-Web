// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_bridge.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Upstream decodes uploads in the server process. The Web version does it in a compute Worker, which can
// be ended when the request is cancelled.
import { OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { readFileBytes, writeFile } from "../../engine/storage";
import { isPyError } from "../../lib/pillow_core";
import { Image } from "../../lib/pillow_image";
import { initImageCodec } from "../../lib/pillow_open";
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
 * The RAW part of `ensure_png_tempfile`. Returns the path of a PNG file, or null where upstream answers that
 * the file cannot be decoded. This is decided here, around the same steps as in upstream, and not from the
 * error of the task: when a decoder cannot be loaded, or a Worker or the pool fails, the file may be fine.
 */
export async function workerRawToPng({ path }: { path: string }): Promise<string | null> {
  const libraw = await loadLibRaw();
  await initImageCodec();
  try {
    let image = decodeRawToPil(libraw, await readFileBytes(path));
    // The decoded image has no EXIF data, so _normalize_pil_orientation does nothing. LibRaw has already
    // applied the orientation.
    if (image.mode !== "RGB") image = image.convert("RGB");
    return await writeFile(encodePng(image), ".png");
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError
      // Pillow's errors, until it uses the shared classes.
      || isPyError(error, "OSError", "ValueError", "RuntimeError")
    ) {
      return null;
    }
    throw error;
  }
}
