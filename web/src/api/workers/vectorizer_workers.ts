// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/vectorizer_workers.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Not needed here: `_native_image_input` works around Windows paths (the file bytes are always used), and
// `_pending_cleanup_paths` files that Windows could not delete.
import {
  DecompressionBombError, OSError, PySyntaxError, PyTypeError, StructError, ValueError,
} from "../../engine/errors";
import { readFileBytes, removeFile, writeFile } from "../../engine/storage";
import type { TaskContext } from "../../engine/tasks";
import { crc32 } from "../../lib/crc32";
import type { Image } from "../../lib/pillow_image";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import { TiffImageFile } from "../../lib/pillow_tiff";
import { DEFAULT_VECTORIZER_CONFIG, vectorizeFile } from "../../wasm/vectorizer";
import { fileExtension } from "../file_bridge";
import type { VectorizeMetadata, VectorizeRequest } from "../schemas/vectorizer";
import { getLogger } from "../structured_logging";
import { buildVectorizerOptions } from "./vectorizer_compat";

export interface VectorizeWorkerResult {
  svg_path: string;
  width: number;
  height: number;
  num_shapes: number;
  num_colors: number;
  palette: string[];
  metadata?: Partial<VectorizeMetadata>;
}

const log = getLogger("api.workers.vectorizer_workers");

const TIFF_SIGNATURES = ["II*\0", "MM\0*", "II+\0", "MM\0+"];
const PNG_SIGNATURE = "\x89PNG\r\n\x1a\n";
const PNG_NATIVE_MODES = new Set(["1", "L", "LA", "P", "RGB", "RGBA", "I;16"]);

/**
 * `_scan_png_exif` and `_copy_png_without_exif`: a copy of a complete PNG without its EXIF chunks. Null if there are
 * none, or if the file is damaged or has data after its end. The compressed pixels stay as they are.
 */
function pngWithoutExif(file: Uint8Array): Uint8Array | null {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const chunks: { kind: string; start: number; end: number }[] = [];
  for (let start = PNG_SIGNATURE.length; chunks.at(-1)?.kind !== "IEND";) {
    if (start + 8 > file.length) return null;
    const length = view.getUint32(start);
    const kind = String.fromCharCode(...file.subarray(start + 4, start + 8));
    const end = start + 8 + length + 4; // Includes the CRC.
    if (length > 0x7fffffff || end > file.length) return null;
    // The first chunk, and only that one, is IHDR.
    if ((kind === "IHDR") !== (chunks.length === 0) || (kind === "IHDR" && length !== 13)) return null;
    if (kind === "IEND" && (length !== 0 || end !== file.length)) return null;
    chunks.push({ kind, start, end });
    start = end;
  }
  if (!chunks.some(({ kind }) => kind === "IDAT") || !chunks.some(({ kind }) => kind === "eXIf")) return null;
  if (chunks.some(({ start, end }) => crc32(file.subarray(start + 4, end - 4)) !== view.getUint32(end - 4))) return null;

  const kept = chunks.filter(({ kind }) => kind !== "eXIf");
  const copy = new Uint8Array(kept.reduce((size, { start, end }) => size + end - start, PNG_SIGNATURE.length));
  copy.set(file.subarray(0, PNG_SIGNATURE.length));
  let offset = PNG_SIGNATURE.length;
  for (const { start, end } of kept) {
    copy.set(file.subarray(start, end), offset);
    offset += end - start;
  }
  return copy;
}

/** `tag_v2.get(tag) == (value,)` */
function tagEquals(image: Image, tag: number, value: number): boolean {
  if (!(image instanceof TiffImageFile)) return false;
  const actual = image.tags.get(tag);
  return Array.isArray(actual) && actual.length === 1 && actual[0] === value;
}

/**
 * Return a PNG when the native loader needs a handoff: for WebP and TIFF content, which it cannot decode, and for
 * PNG and JPEG files with an EXIF orientation, which it would apply although the rest of the app shows the stored
 * pixels. Pillow applies the TIFF Orientation tag when decoding. Returns null for all other files, and when Pillow
 * cannot open, decode or size-check the file: the native loader then gets the original file.
 *
 * The original opens the file by its path, so `extension` is that of the temporary file. Its worker process
 * has not registered HEIF (tools/oracle/gen_vectorizer_open_order.py).
 */
export async function transcodeForNativeLoader(file: Uint8Array, extension: string): Promise<Uint8Array | null> {
  const head = String.fromCharCode(...file.subarray(0, 12));
  if (head.startsWith(PNG_SIGNATURE)) return pngWithoutExif(file);
  const isWebp = head.startsWith("RIFF") && head.slice(8) === "WEBP";
  const isJpeg = head.startsWith("\xff\xd8");
  if (!isWebp && !isJpeg && !TIFF_SIGNATURES.includes(head.slice(0, 4))) return null;

  await initImageCodec();
  let image: Image;
  try {
    image = await openImageAsync(file, { extension, heif: false });
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof OSError) return null;
    throw error;
  }
  if (image.format !== "WEBP" && image.format !== "TIFF") {
    if (!isJpeg || image.format !== "JPEG") return null;
    try {
      if ((image.getOrientation() ?? 1) === 1) return null;
    } catch (error) {
      if (
        error instanceof StructError || error instanceof ValueError || error instanceof PyTypeError ||
        error instanceof PySyntaxError || error instanceof OSError || error instanceof DecompressionBombError
      ) return null;
      throw error;
    }
  }
  try {
    image.load();
  } catch (error) {
    if (
      error instanceof DecompressionBombError || error instanceof OSError || error instanceof PySyntaxError
    ) return null;
    throw error;
  }
  if (image.format === "TIFF" && image.mode === "I" && tagEquals(image, 258, 16) && tagEquals(image, 339, 2)) {
    // Signed 16-bit gray. PNG cannot store signed samples: negatives become zero.
    image = image.convert("I;16");
  } else if (image.mode.startsWith("I;16") && image.mode !== "I;16") {
    // Other 16-bit gray byte orders clip at 255 when converted directly.
    image = image.convert("I").convert("I;16");
  } else if (!PNG_NATIVE_MODES.has(image.mode)) {
    image = image.convert(image.getBands().includes("A") ? "RGBA" : "RGB");
  }
  return encodePng(image);
}

/** Vectorize an image file in a compute Worker, write the SVG, and delete the image file. */
export async function workerVectorize(
  { image_path, params }: { image_path: string; params: Partial<VectorizeRequest> },
  { threads }: Pick<TaskContext, "threads">,
): Promise<VectorizeWorkerResult> {
  try {
    const { options, warnings } = buildVectorizerOptions(params);
    if (options.compute_quality) {
      // Not in this build, and the interface never asks for it. The SVG is the same without it.
      options.compute_quality = false;
      warnings.push("compute_quality is not available in the web version.");
    }

    log.info("Worker vectorization started", { event: "worker_vectorize_started", image_path, params });

    const file = await readFileBytes(image_path);
    // The text of the native path loader. The wrapper has that of the bytes loader.
    if (file.length === 0) throw new ValueError("invalid encoded image size");
    // The temporary file keeps the suffix of the upload (`upload_to_tempfile`), as in the original.
    const png = await transcodeForNativeLoader(file, fileExtension(image_path));
    const result = await vectorizeFile(png ?? file, { ...DEFAULT_VECTORIZER_CONFIG, ...options }, threads);

    let { svg } = result;
    if (!svg.includes("data-lumina-origin=")) {
      svg = svg.replace(/(<svg\b)/i, '$1 data-lumina-origin="image-vectorizer"');
    }
    const { width, height, num_shapes, resolved_num_colors, palette_hex } = result;
    const { resolved_mode, resolved_method, num_regions, elapsed_ms, num_gradients, num_anchors } = result;
    return {
      svg_path: await writeFile(svg, ".svg"),
      width,
      height,
      num_shapes,
      num_colors: resolved_num_colors,
      palette: palette_hex,
      metadata: { resolved_mode, resolved_method, num_regions, elapsed_ms, num_gradients, num_anchors, warnings },
    };
  } finally {
    await removeFile(image_path);
  }
}
