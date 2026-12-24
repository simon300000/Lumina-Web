// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_bridge.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Ported so far: upload_to_tempfile, ensure_png_tempfile and upload_to_ndarray. The decoders for HEIC/HEIF
// and RAW are part of the Web version, so upstream's answers for missing optional dependencies are never used.
import { SourceImageTooLargeError } from "../core/errors";
import { DecompressionBombError, DecompressionBombWarning, OSError, ValueError, registerError } from "../engine/errors";
import { HTTPException, withCause } from "../engine/http";
import { removeFile, writeFile } from "../engine/storage";
import type { ImageArray } from "../lib/types";
import { workerPool } from "./dependencies";

export const HEIC_EXTENSIONS: ReadonlySet<string> = new Set([".heic", ".heif"]);
export const RAW_EXTENSIONS: ReadonlySet<string> = new Set([
  ".dng", ".cr2", ".cr3", ".nef", ".arw", ".orf", ".rw2", ".raf", ".pef", ".srw", ".raw",
]);
const PASSTHROUGH_IMAGE_EXTENSIONS = [
  ".bmp", ".gif", ".jpg", ".jpeg", ".jfif", ".png", ".svg", ".tif", ".tiff", ".webp",
];
/** Canonical filename extensions accepted by converter image uploads. */
export const SUPPORTED_UPLOAD_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...PASSTHROUGH_IMAGE_EXTENSIONS, ...HEIC_EXTENSIONS, ...RAW_EXTENSIONS,
]);

const UNSUPPORTED_IMAGE_UPLOAD_DETAIL =
  "不支持的图像文件类型: 请上传 PNG、JPEG、SVG、WebP、HEIC/HEIF、RAW、BMP、GIF 或 TIFF 图片。";
const HEIC_UNREADABLE_DETAIL =
  "HEIC/HEIF 文件解码失败: 请重新上传有效的 HEIC/HEIF 图片，或先转换为 PNG/JPEG 后再试。";
// Also in workers/file_bridge_workers.ts. Importing that file here would load the decoders at startup.
const RAW_UNREADABLE_DETAIL = "RAW 文件解码失败: 请重新上传有效的 RAW 图片，或先转换为 PNG/JPEG 后再试。";

/** An uploaded image exceeds safe pixel dimensions. It is also a ValueError, so catch it first. */
export class UploadedImageTooLargeError extends SourceImageTooLargeError {
  readonly status_code = 413;

  /** The stable structured HTTP 413 error detail. */
  get http_detail(): { error: string; code: string; message: string } {
    return { error: this.error_type, code: this.error_type, message: this.detail };
  }
}
registerError("UploadedImageTooLargeError", UploadedImageTooLargeError, ValueError);

/** `os.path.splitext(name)[1]` */
export function fileExtension(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  return /^\.*[^.].*?(\.[^.]*)$/s.exec(base)?.[1] ?? "";
}

/** Save an upload as a temporary file and return its path. */
export function uploadToTempfile(file: File, suffix: string = fileExtension(file.name) || ".tmp"): Promise<string> {
  return writeFile(file, suffix);
}

/**
 * Validate and save an uploaded image to a temporary file. HEIC/HEIF and RAW files are converted to PNG.
 * `signal` ends the conversion, which upstream cannot do.
 */
export async function ensurePngTempfile(file: File, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
  const extension = fileExtension(file.name).toLowerCase();
  if (!SUPPORTED_UPLOAD_IMAGE_EXTENSIONS.has(extension)) {
    throw new HTTPException(422, UNSUPPORTED_IMAGE_UPLOAD_DETAIL);
  }
  const uploadPath = await uploadToTempfile(file);
  const isRaw = RAW_EXTENSIONS.has(extension);
  if (!isRaw && !HEIC_EXTENSIONS.has(extension)) return uploadPath;

  try {
    const task = isRaw ? "file_bridge.rawToPng" : "file_bridge.heicToPng";
    const pngPath = await workerPool.submit(task, { path: uploadPath }, { signal });
    if (pngPath === null) throw new HTTPException(422, isRaw ? RAW_UNREADABLE_DETAIL : HEIC_UNREADABLE_DETAIL);
    return pngPath;
  } catch (error) {
    if (error instanceof SourceImageTooLargeError) {
      throw withCause(new HTTPException(413, new UploadedImageTooLargeError().http_detail), error);
    }
    throw error;
  } finally {
    await removeFile(uploadPath);
  }
}

const UPLOAD_IMAGE_UNREADABLE_DETAIL = "无法解码图像文件: 请重新上传有效的 PNG、JPEG、HEIC 或 RAW 图片后再试。";

/**
 * `upload_to_ndarray`: an RGB uint8 (height, width, 3) array with the EXIF orientation applied (not for
 * RAW, as upstream). Decodes in the calling thread, as upstream does in the server process. Errors:
 * UploadedImageTooLargeError (not for RAW), or ValueError with upstream's texts.
 */
export async function uploadToNdarray(file: File): Promise<ImageArray<Uint8Array>> {
  const contents = new Uint8Array(await file.arrayBuffer());
  const extension = fileExtension(file.name).toLowerCase();
  if (RAW_EXTENSIONS.has(extension)) {
    // Loaded only here, so that the decoders are not loaded at startup.
    const [{ decodeRawToPil }, { loadLibRaw }] = await Promise.all([
      import("./workers/file_bridge_workers"), import("../wasm/libraw"),
    ]);
    return decodeRawToPil(await loadLibRaw(), contents).toUint8Array();
  }
  const [{ initImageCodec, openImageAsync }, { withBombWarningAsError }] =
    await Promise.all([import("../lib/pillow_open"), import("../lib/pillow_core")]);
  try {
    await initImageCodec();
    const opened = await openImageAsync(contents, { bombWarningIsError: true });
    return withBombWarningAsError(() => {
      let image = opened.exifTranspose();
      if (image.mode !== "RGB") image = image.convert("RGB");
      return image.toUint8Array();
    });
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof DecompressionBombWarning) {
      throw withCause(new UploadedImageTooLargeError(), error);
    }
    // UnidentifiedImageError is an OSError.
    if (error instanceof OSError || error instanceof ValueError) {
      throw new ValueError(UPLOAD_IMAGE_UNREADABLE_DETAIL, { cause: error });
    }
    throw error;
  }
}
