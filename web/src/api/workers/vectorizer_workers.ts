// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/vectorizer_workers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Not needed here: `_native_image_input` works around Windows paths. The file bytes are always used.
import { RuntimeError, isMemoryError } from "../../engine/errors";
import { readFileBytes, removeFile, writeFile } from "../../engine/storage";
import { PyError } from "../../lib/types";
import { IMREAD_COLOR, IMREAD_UNCHANGED, loadOpenCV } from "../../wasm/opencv";
import {
  type VectorizerImage, type VectorizerModule, type VectorizerResult, VectorizerJob, checkVectorizerMemory,
  jpegIccAction, loadVectorizer,
} from "../../wasm/vectorizer";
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
    // The desktop binding reports OpenCV errors, including failed allocations, as RuntimeError.
    if (
      isMemoryError(error) || error instanceof WebAssembly.RuntimeError ||
      (error instanceof PyError && error.pyType === "cv2.error")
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

    const result = await vectorizeFile(await readFileBytes(image_path), params);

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
