// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_bridge.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Ported so far: upload_to_tempfile and ensure_png_tempfile. HEIC/HEIF and RAW need decoders that are not
// part of this port yet. Until then they are missing optional dependencies, as pillow-heif and rawpy
// are in an upstream install without them, with the same errors.
import { HTTPException } from "../engine/http";
import { OSError } from "../engine/errors";
import { writeFile } from "../engine/storage";

export const HAS_HEIF = false;
export const HAS_RAW = false;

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
const RAW_UNSUPPORTED_DETAIL = "当前环境暂不支持 RAW 图片，请先转换为 PNG/JPEG 后再上传。";

/** `os.path.splitext(name)[1]` */
export function fileExtension(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  return /^\.*[^.].*?(\.[^.]*)$/s.exec(base)?.[1] ?? "";
}

/** Save an upload as a temporary file and return its path. */
export function uploadToTempfile(file: File, suffix: string = fileExtension(file.name) || ".tmp"): Promise<string> {
  return writeFile(file, suffix);
}

/** Validate and save an uploaded image to a temporary file. HEIC/HEIF/RAW files are converted to PNG. */
export async function ensurePngTempfile(file: File): Promise<string> {
  const extension = fileExtension(file.name).toLowerCase();
  if (!SUPPORTED_UPLOAD_IMAGE_EXTENSIONS.has(extension)) {
    throw new HTTPException(422, UNSUPPORTED_IMAGE_UPLOAD_DETAIL);
  }
  if (HEIC_EXTENSIONS.has(extension) && !HAS_HEIF) throw new HTTPException(422, HEIC_UNSUPPORTED_DETAIL);
  if (RAW_EXTENSIONS.has(extension) && !HAS_RAW) throw new HTTPException(422, RAW_UNSUPPORTED_DETAIL);
  if (HEIC_EXTENSIONS.has(extension) || RAW_EXTENSIONS.has(extension)) {
    throw new OSError("HEIC/HEIF and RAW conversion is not ported");
  }
  return uploadToTempfile(file);
}
