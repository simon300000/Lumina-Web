// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_bridge.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Ported so far: upload_to_tempfile and ensure_png_tempfile, with RAW. HEIC/HEIF waits for a way to choose the
// HEIF plugin for one call: upstream's vectorizer process does not register it, and Workers share one list of
// plugins. Until then, HEIC/HEIF behaves like an upstream install without pillow-heif, with the same error.
import { HTTPException } from "../engine/http";
import { removeFile, writeFile } from "../engine/storage";
import { workerPool } from "./dependencies";

export const HAS_HEIF = false;
export const HAS_RAW = true;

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
const HEIC_UNSUPPORTED_DETAIL = "当前环境暂不支持 HEIC/HEIF 图片，请先转换为 PNG/JPEG 后再上传。";
// Also in workers/file_bridge_workers.ts. Importing that file here would load the decoders at startup.
const RAW_UNREADABLE_DETAIL = "RAW 文件解码失败: 请重新上传有效的 RAW 图片，或先转换为 PNG/JPEG 后再试。";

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
 * Validate and save an uploaded image to a temporary file. RAW files are converted to PNG. `signal` ends the
 * conversion, which upstream cannot do.
 */
export async function ensurePngTempfile(file: File, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
  const extension = fileExtension(file.name).toLowerCase();
  if (!SUPPORTED_UPLOAD_IMAGE_EXTENSIONS.has(extension)) {
    throw new HTTPException(422, UNSUPPORTED_IMAGE_UPLOAD_DETAIL);
  }
  if (HEIC_EXTENSIONS.has(extension) && !HAS_HEIF) throw new HTTPException(422, HEIC_UNSUPPORTED_DETAIL);
  const uploadPath = await uploadToTempfile(file);
  if (!RAW_EXTENSIONS.has(extension)) return uploadPath;

  try {
    const pngPath = await workerPool.submit("file_bridge.rawToPng", { path: uploadPath }, { signal });
    if (pngPath === null) throw new HTTPException(422, RAW_UNREADABLE_DETAIL);
    return pngPath;
  } finally {
    await removeFile(uploadPath);
  }
}
