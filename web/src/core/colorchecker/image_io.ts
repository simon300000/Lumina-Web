// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/image_io.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only what api/preview_resources needs (rules: tests/fixtures/colorchecker_io/rules.json): decoding a file,
// image_to_uint8_display and encode_jpeg_bytes. The bytes and data URL functions and the PNG functions are not
// ported yet. Images are NumPy-like arrays in BGR order, as OpenCV returns them.
import { SourceImageTooLargeError } from "../errors";
import type { NdArray } from "../ndarray";
import { DecompressionBombError, DecompressionBombWarning, OSError, RuntimeError, ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import { withBombWarningAsError } from "../../lib/pillow_core";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import type { ImageArray, NumberArray } from "../../lib/types";
import { LibRawError, ColorSpace, DemosaicAlgorithm, loadLibRaw, withRaw } from "../../wasm/libraw";
import { COLOR_RGB2BGR, Cv2Error, IMREAD_COLOR, IMWRITE_JPEG_QUALITY, type OpenCV, loadOpenCV } from "../../wasm/opencv";

export const RAW_EXTENSIONS: ReadonlySet<string> = new Set([
  ".3fr", ".arw", ".cr2", ".cr3", ".dng", ".erf", ".kdc", ".mdc", ".mos", ".mrw", ".nef", ".nrw", ".orf", ".pef",
  ".raf", ".raw", ".rw2", ".rwl", ".sr2", ".srf", ".srw", ".x3f",
]);
export const STANDARD_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".bmp", ".heic", ".heif", ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp",
]);
export const RAW_SHARPEN_SIGMA = 1.1;
export const RAW_SHARPEN_AMOUNT = 0.32;

const UNDECODABLE =
  "当前文件无法解码。支持常规图片，以及 DNG、NEF、CR2、CR3、ARW、RAF、ORF、RW2、PEF、SRW、RAW 等格式。";

let openCV: Promise<OpenCV> | null = null;
/** One OpenCV instance for this Worker. A failed load is not kept, so the next call tries again. */
export function sharedOpenCV(): Promise<OpenCV> {
  openCV ??= loadOpenCV().catch((error: unknown) => {
    openCV = null;
    throw error;
  });
  return openCV;
}

/** Path(name).suffix: the part from the last dot of the last component, if that component does not start with it. */
function suffix(name: string): string {
  const last = name.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot > 0 && dot < last.length - 1 ? last.slice(dot) : "";
}

/** Python's str.lower() for the ASCII names and MIME types used here. */
const lower = (value: string) => value.toLowerCase();

export function looksLikeRawInput(mimeType: string, fileName: string): boolean {
  const mime = lower(mimeType || "");
  const ext = lower(suffix(fileName));
  if (STANDARD_IMAGE_EXTENSIONS.has(ext)) return false;
  if (!ext && mime === "application/octet-stream") return false;
  return RAW_EXTENSIONS.has(ext) || mime === "application/octet-stream" || mime.startsWith("image/x-")
    || mime.endsWith("/dng") || mime.includes("raw");
}

function toNdArray(image: ImageArray<NumberArray>): NdArray<"uint8"> {
  return { dtype: "uint8", shape: [image.height, image.width, image.channels], data: image.data as Uint8Array };
}

/**
 * decode_standard_image_file: Pillow, then cv2.imread. Null where upstream returns None. An image over the
 * pixel limit is a SourceImageTooLargeError.
 */
export async function decodeStandardImageFile(path: string): Promise<NdArray<"uint8"> | null> {
  if (!path) return null;
  const bytes = await readFileBytes(path);
  let rgb: ImageArray<Uint8Array>;
  try {
    await initImageCodec();
    const extension = /\.[^./]*$/.exec(path)?.[0] ?? "";
    // _pil_image_to_rgb_array: ImageOps.exif_transpose, then convert("RGB").
    const opened = await openImageAsync(bytes, { filename: path, extension, bombWarningIsError: true });
    rgb = withBombWarningAsError(() => opened.exifTranspose().convert("RGB").toUint8Array());
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof DecompressionBombWarning) {
      throw new SourceImageTooLargeError();
    }
    // UnidentifiedImageError is an OSError.
    if (!(error instanceof OSError || error instanceof ValueError)) throw error;
    const cv = await sharedOpenCV();
    let image: ImageArray<NumberArray> | null;
    try {
      image = cv.imdecode(bytes, IMREAD_COLOR);
      // cv2.imread reads a JPEG file through libjpeg's stdio source, which adds an EOI marker at the end of
      // the file ("Premature end of JPEG file") and returns the part that was read. imdecode's memory source
      // does not, and returns None. Adding the marker gives the result of imread.
      if (image === null && bytes[0] === 0xff && bytes[1] === 0xd8) {
        const padded = new Uint8Array(bytes.length + 2);
        padded.set(bytes);
        padded.set([0xff, 0xd9], bytes.length);
        image = cv.imdecode(padded, IMREAD_COLOR);
      }
    } catch (cvError) {
      if (cvError instanceof Cv2Error) return null;
      throw cvError;
    }
    if (image === null || image.data.length === 0) return null;
    return toNdArray(image);
  }
  if (rgb.data.length === 0) return null;
  return toNdArray((await sharedOpenCV()).cvtColor(rgb, COLOR_RGB2BGR));
}

/** decode_raw_image_file, with _postprocess_raw_image and apply_unsharp_mask. */
export async function decodeRawImageFile(path: string): Promise<NdArray<"uint8">> {
  const [libraw, bytes] = await Promise.all([loadLibRaw(), readFileBytes(path)]);
  let rgb;
  try {
    rgb = withRaw(libraw, bytes, (raw) => raw.postprocess({
      useCameraWb: true, noAutoBright: true, outputBps: 8,
      outputColor: ColorSpace.sRGB, demosaicAlgorithm: DemosaicAlgorithm.AHD,
    }));
  } catch (error) {
    // RAW_DECODE_ERRORS
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError
      || error instanceof LibRawError
    ) {
      throw new ValueError(`RAW 图片解码失败：${error.message}`, { cause: error });
    }
    throw error;
  }
  if (rgb.data.length === 0) throw new ValueError("RAW 图片解码失败。");
  const cv = await sharedOpenCV();
  const bgr = cv.cvtColor(rgb as ImageArray<Uint8Array>, COLOR_RGB2BGR);
  const blurred = cv.GaussianBlur(bgr, [0, 0], RAW_SHARPEN_SIGMA, RAW_SHARPEN_SIGMA);
  return toNdArray(cv.addWeighted(bgr, 1.0 + RAW_SHARPEN_AMOUNT, blurred, -RAW_SHARPEN_AMOUNT, 0));
}

/** decode_uploaded_file: the image in BGR order and "standard" or "raw". */
export async function decodeUploadedFile(
  path: string, fileName = "", mimeType = "application/octet-stream",
): Promise<[NdArray<"uint8">, string]> {
  const mime = lower(mimeType || "application/octet-stream");
  const detectedName = fileName || path;
  if (looksLikeRawInput(mime, detectedName)) return [await decodeRawImageFile(path), "raw"];
  const image = await decodeStandardImageFile(path);
  if (image !== null) return [image, "standard"];
  try {
    return [await decodeRawImageFile(path), "raw"];
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
  }
  throw new ValueError(UNDECODABLE);
}

/** image_to_uint8_display: the same array for uint8; uint16 keeps the high byte; others are clipped to 0..255. */
export function imageToUint8Display(image: NdArray): NdArray<"uint8"> {
  if (image.dtype === "uint8") return image;
  const out = new Uint8Array(image.data.length);
  if (image.dtype === "uint16") {
    for (let i = 0; i < out.length; i++) out[i] = (image.data[i] as number) >>> 8;
  } else {
    for (let i = 0; i < out.length; i++) {
      const value = Number(image.data[i]);
      // np.clip, then astype(uint8): truncates toward zero. NaN stays NaN in np.clip and becomes 0 on arm64.
      out[i] = Number.isNaN(value) ? 0 : Math.trunc(Math.min(Math.max(value, 0), 255));
    }
  }
  return { dtype: "uint8", shape: [...image.shape], data: out };
}

/** encode_jpeg_bytes */
export async function encodeJpegBytes(image: NdArray, { quality = 95 }: { quality?: number } = {}): Promise<Uint8Array> {
  const display = imageToUint8Display(image);
  const [height, width, channels = 1] = display.shape;
  // cv2.error (for example 2 channels) passes through, as in upstream.
  const [ok, buffer] = (await sharedOpenCV()).imencode(".jpg", { data: display.data, height, width, channels },
    [IMWRITE_JPEG_QUALITY, quality]);
  if (!ok) throw new ValueError("Failed to encode JPEG.");
  return buffer;
}
