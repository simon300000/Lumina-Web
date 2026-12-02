// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/vectorizer_workers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Not needed here: `_native_image_input` works around Windows paths. The file bytes are always used.
import { DecompressionBombError, MemoryError, OSError, RuntimeError, isMemoryError } from "../../engine/errors";
import { readFileBytes, removeFile, writeFile } from "../../engine/storage";
import type { Image } from "../../lib/pillow_image";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import { TiffImageFile } from "../../lib/pillow_tiff";
import { Cv2Error, IMREAD_COLOR, IMREAD_UNCHANGED, loadOpenCV } from "../../wasm/opencv";
import {
  type VectorizerImage, type VectorizerModule, type VectorizerResult, VectorizerJob, checkVectorizerMemory,
  jpegIccAction, loadVectorizer,
} from "../../wasm/vectorizer";
import { fileExtension } from "../file_bridge";
import type { VectorizeParams } from "../schemas/vectorizer";
import { getLogger } from "../structured_logging";

export interface VectorizeWorkerResult {
  svg_path: string;
  width: number;
  height: number;
  num_shapes: number;
  num_colors: number;
  palette: string[];
}

const log = getLogger("api.workers.vectorizer_workers");

const TIFF_SIGNATURES = ["II*\0", "MM\0*", "II+\0", "MM\0+"];
const PNG_NATIVE_MODES = new Set(["1", "L", "LA", "P", "RGB", "RGBA", "I;16"]);

/** Return true when the file starts with a WebP or TIFF signature. */
function isNativeUnreadable(file: Uint8Array): boolean {
  const head = String.fromCharCode(...file.subarray(0, 12));
  return (head.startsWith("RIFF") && head.slice(8) === "WEBP") || TIFF_SIGNATURES.includes(head.slice(0, 4));
}

/** `tag_v2.get(tag) == (value,)` */
function tagEquals(image: Image, tag: number, value: number): boolean {
  if (!(image instanceof TiffImageFile)) return false;
  const actual = image.tags.get(tag);
  return Array.isArray(actual) && actual.length === 1 && actual[0] === value;
}

/**
 * Re-encode WebP/TIFF content as a lossless PNG, with Pillow's decoded pixels and alpha. Pillow applies the
 * TIFF Orientation tag, but not WebP EXIF orientation. Returns null for other formats, and when Pillow
 * cannot open, decode or size-check the file: the native loader then gets the original file.
 *
 * The original opens the file by its path, so `extension` is that of the temporary file. Its worker process
 * has not registered HEIF (tools/oracle/gen_vectorizer_open_order.py).
 */
export async function transcodeForNativeLoader(file: Uint8Array, extension: string): Promise<Uint8Array | null> {
  if (!isNativeUnreadable(file)) return null;
  await initImageCodec();
  let image: Image;
  try {
    image = await openImageAsync(file, { extension, heif: false });
    if (image.format !== "WEBP" && image.format !== "TIFF") return null;
    image.load();
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof OSError) return null;
    throw error;
  }
  if (image.format === "TIFF" && image.mode === "I" && tagEquals(image, 258, 16) && tagEquals(image, 339, 2)) {
    // Signed 16-bit gray. PNG cannot store signed samples: negatives become zero, and the native
    // loader then applies its 1/256 scaling once.
    image = image.convert("I;16");
  } else if (image.mode.startsWith("I;16") && image.mode !== "I;16") {
    // Other 16-bit gray byte orders clip at 255 when converted directly.
    image = image.convert("I").convert("I;16");
  } else if (!PNG_NATIVE_MODES.has(image.mode)) {
    image = image.convert(image.getBands().includes("A") ? "RGBA" : "RGB");
  }
  return encodePng(image);
}

/** `cv::imdecode`. Null if the file cannot be decoded. */
async function decode(file: Uint8Array, flags: number): Promise<VectorizerImage | null> {
  // A separate instance, so its copy of the image can be freed before the vectorizer starts.
  return (await loadOpenCV()).imdecode(file, flags) as VectorizerImage | null;
}

/** `LoadImageIcc` (neroued_vectorizer src/detail/icc_utils.cpp) of the macOS wheel. */
async function loadImageIcc(
  module: VectorizerModule,
  file: Uint8Array,
  params: VectorizeParams,
  memoryLimit?: number,
): Promise<VectorizerJob> {
  if (file.length === 0) throw new RuntimeError("Empty image buffer");
  const create = (image: VectorizerImage) => {
    checkVectorizerMemory(image, params, memoryLimit);
    return VectorizerJob.create(module, image);
  };

  const action = jpegIccAction(module, file);
  if (action === "cmyk") {
    const job = VectorizerJob.createFromCmykJpeg(module, file);
    if (job) {
      try {
        checkVectorizerMemory({ width: job.width, height: job.height, channels: 3 }, params, memoryLimit);
        return job;
      } catch (error) {
        job.dispose();
        throw error;
      }
    }
  } else if (action === "rgb") {
    const image = await decode(file, IMREAD_COLOR);
    if (image) {
      const job = create(image);
      if (job.applyRgbProfile(file)) return job;
      job.dispose();
    }
  }

  const image = await decode(file, IMREAD_UNCHANGED);
  if (!image) throw new RuntimeError("Failed to decode image buffer");
  return create(image);
}

/** `nv.vectorize(file, config)`. `memoryLimit` is only for tests. */
export async function vectorizeFile(
  file: Uint8Array,
  params: VectorizeParams,
  memoryLimit?: number,
): Promise<VectorizerResult> {
  try {
    const job = await loadImageIcc(await loadVectorizer(), file, params, memoryLimit);
    try {
      return job.run(params);
    } finally {
      job.dispose();
    }
  } catch (error) {
    // The desktop binding reports std::bad_alloc as MemoryError (the route does not catch it), and OpenCV
    // errors, including failed cv::Mat allocations, as RuntimeError. Failed browser allocations outside C++
    // and crashed modules are reported the same way as OpenCV errors.
    if (error instanceof MemoryError) throw error;
    if (
      isMemoryError(error) || error instanceof WebAssembly.RuntimeError ||
      error instanceof Cv2Error
    ) {
      throw new RuntimeError((error as Error).message);
    }
    throw error;
  }
}

/** Vectorize an image file in a compute Worker, write the SVG, and delete the image file. */
export async function workerVectorize(
  { image_path, params }: { image_path: string; params: VectorizeParams },
): Promise<VectorizeWorkerResult> {
  try {
    log.info("Worker vectorization started", { event: "worker_vectorize_started", image_path, params });

    const file = await readFileBytes(image_path);
    // The temporary file keeps the suffix of the upload (`upload_to_tempfile`), as in the original.
    const png = await transcodeForNativeLoader(file, fileExtension(image_path));
    const result = await vectorizeFile(png ?? file, params);

    let svg = result.svg_content;
    if (!svg.includes("data-lumina-origin=")) {
      svg = svg.replace(/(<svg\b)/i, '$1 data-lumina-origin="image-vectorizer"');
    }
    return {
      svg_path: await writeFile(svg, ".svg"),
      width: result.width,
      height: result.height,
      num_shapes: result.num_shapes,
      num_colors: result.resolved_num_colors,
      palette: result.palette.map((rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("")),
    };
  } finally {
    await removeFile(image_path);
  }
}
