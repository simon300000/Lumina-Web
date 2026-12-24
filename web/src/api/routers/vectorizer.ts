// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/vectorizer.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  KeyError, OSError, PySyntaxError, PyTypeError, RuntimeError, UnidentifiedImageError, ValueError, ZlibError,
} from "../../engine/errors";
import { HTTPException, jsonResponse, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { removeFile } from "../../engine/storage";
import { fileRegistry, workerPool } from "../dependencies";
import { ensurePngTempfile } from "../file_bridge";
import { VectorizeDefaultsResponse, VectorizeMetadata, VectorizeParams, VectorizeRequest, VectorizeResponse } from "../schemas/vectorizer";
import { getLogger } from "../structured_logging";
import { UnsupportedVectorizerOptions } from "../workers/vectorizer_compat";
import type { VectorizeWorkerResult } from "../workers/vectorizer_workers";

export const router = new APIRouter("/api/vectorize");
export const VECTORIZER_OUTPUT_TTL_SECONDS = 1200;
export const VECTORIZER_FAILURE_DETAIL = "Vectorization failed. Check server logs for details.";
export const VECTORIZER_OUTPUT_FAILURE_DETAIL =
  "Vectorization output could not be prepared. Check server logs for details.";
export const VECTORIZER_PARAMS_JSON_DETAIL =
  "Invalid vectorizer parameters JSON. Check the form value and try again.";

const log = getLogger("api.routers.vectorizer");

/** `_VECTORIZER_BOUNDARY_ERRORS` */
function isBoundaryError(error: unknown): error is Error {
  return (
    error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
    error instanceof OSError || error instanceof RuntimeError
  );
}

/** `_is_image_decode_error`: only decoder failures, never general worker or file errors. */
function isImageDecodeError(error: unknown): boolean {
  if (error instanceof UnidentifiedImageError) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message.trim().toLowerCase();
  if (error instanceof ValueError || error instanceof RuntimeError) return message === "failed to decode image buffer";
  if (error instanceof ZlibError) return message.includes("while decompressing data");
  if (error instanceof PySyntaxError) {
    return /^broken png file \(bad (header )?checksum/.test(message);
  }
  return error instanceof OSError && error.errno === null && (
    [
      "broken data stream when reading image file",
      "unrecognized data stream contents when reading image file",
      "buffer overrun when reading image file",
    ].includes(message) || /^(image file is truncated|truncated file read)/.test(message)
  );
}

/** Keep only loc and type. */
function sanitizeValidationErrors(error: t.ValidationError): Record<string, unknown>[] {
  return error.issues.map(({ loc, msg, type }) => ({ loc, msg, type }));
}

/** Best-effort cleanup for vectorize files without registry ownership. */
async function cleanupTempPaths(...paths: (string | null)[]): Promise<void> {
  for (const path of new Set(paths)) {
    if (!path) continue;
    try {
      await removeFile(path);
    } catch (error) {
      log.warning("Failed to clean vectorize temp file", {
        event: "vectorize_temp_cleanup_failed",
        temp_path: path,
        error_type: (error as Error).name,
        error_message: (error as Error).message,
      });
    }
  }
}

function logFailure(stage: string, error: Error): void {
  log.error("Vectorization failed", {
    event: "vectorize_image_failed",
    stage,
    error_type: error.name,
    error_message: error.message,
    error,
  });
}

/** Return default vectorization parameters. */
router.get("/defaults", { response: VectorizeDefaultsResponse }, () => VectorizeDefaultsResponse.create({}));

/**
 * The memory that the pool reserves for one image. The library scales the image down to a long edge of
 * `max_working_dim` first (0: at most 2048, negative: no limit), and that size decides most of the peak. Measured
 * in Node with JPEG files of a flat drawing and of a photo, size of the WebAssembly memory:
 * 2300x1500: 389 and 201 MiB; 4000x3000: 467 and 256; 12000x8000: 705 for the drawing;
 * 4000x3000 with a long edge of 3162: 1045 and 1141. Each further thread adds 2 to 3 MiB.
 */
function vectorizerMemoryBytes({ max_working_dim, max_working_pixels }: Partial<VectorizeRequest>): number {
  const limit = 4 * 1024 ** 3; // of the module
  let dim = max_working_dim ?? 0;
  // The older setting, as `buildVectorizerOptions` reads it.
  if (dim === 0 && max_working_pixels !== undefined && max_working_pixels !== VectorizeParams.create({}).max_working_pixels) {
    dim = Math.sqrt(max_working_pixels);
  }
  if (dim < 0) return limit;
  return Math.min(192 * 1024 ** 2 + 128 * (dim || 2048) ** 2, limit);
}

/**
 * Vectorize an uploaded image to SVG. The form has an image file and a JSON string of parameters. The
 * vectorization runs in a compute Worker. Returns the SVG download URL with statistics. Fields without a value are
 * left out.
 */
router.post("", {
  form: { image: t.file(), params: t.str().default("{}") },
  response: VectorizeResponse,
}, async ({ form, request }) => {
  const { image } = form;
  let values: unknown;
  try {
    values = JSON.parse(form.params);
  } catch {
    throw new HTTPException(422, VECTORIZER_PARAMS_JSON_DETAIL);
  }
  if (values === null || typeof values !== "object" || Array.isArray(values)) {
    throw new HTTPException(422, "params must be a JSON object");
  }

  let params: Partial<VectorizeRequest>;
  try {
    params = t.excludeNone(VectorizeRequest.parse(values));
  } catch (error) {
    if (error instanceof t.ValidationError) throw new HTTPException(422, sanitizeValidationErrors(error));
    throw error;
  }

  const contentType = image.type.split(";", 1)[0].trim().toLowerCase();
  if (image.name.toLowerCase().endsWith(".svg") || contentType === "image/svg+xml") {
    throw new HTTPException(422, {
      code: "vectorizer_svg_input",
      message:
        "SVG 已经是矢量图，请在「图像转换」中直接上传。 / " +
        "SVG is already a vector format. Upload this file directly in Converter.",
    });
  }

  let imagePath: string | null = null;
  let svgPath: string | null = null;
  let svgRegistered = false;
  try {
    imagePath = await ensurePngTempfile(image, { signal: request.signal });

    let result: VectorizeWorkerResult;
    try {
      result = await workerPool.submit(
        "vectorizer.run", { image_path: imagePath, params },
        // The library uses every processor by default. The result does not depend on the number of threads.
        {
          signal: request.signal,
          maxThreads: navigator.hardwareConcurrency || 1,
          memoryBytes: vectorizerMemoryBytes(params),
        },
      );
    } catch (error) {
      if (error instanceof UnsupportedVectorizerOptions) {
        throw withCause(new HTTPException(422, error.message), error);
      }
      if (isImageDecodeError(error)) {
        throw withCause(new HTTPException(422, {
          code: "vectorizer_image_decode_failed",
          stage: "vectorizer",
          recoverable: true,
          message:
            "无法读取图片。请从原图重新导出 PNG 后再试。 / " +
            "The image could not be read. Please re-export the original as PNG and try again.",
        }), error);
      }
      if (!isBoundaryError(error)) throw error;
      logFailure("worker", error);
      throw withCause(new HTTPException(500, VECTORIZER_FAILURE_DETAIL), error);
    }
    svgPath = result.svg_path;
    const { num_shapes, num_colors, width, height, palette } = result;
    let metadata: VectorizeMetadata | null;
    try {
      metadata = result.metadata ? VectorizeMetadata.parse(result.metadata) : null;
    } catch (error) {
      if (!isBoundaryError(error)) throw error;
      logFailure("worker_result", error);
      throw withCause(new HTTPException(500, VECTORIZER_FAILURE_DETAIL), error);
    }

    let svgFileId: string;
    try {
      svgFileId = await fileRegistry.registerPath(crypto.randomUUID(), svgPath, "output.svg", {
        ttlSeconds: VECTORIZER_OUTPUT_TTL_SECONDS,
      });
    } catch (error) {
      if (!isBoundaryError(error)) throw error;
      logFailure("register_output", error);
      throw withCause(new HTTPException(500, VECTORIZER_OUTPUT_FAILURE_DETAIL), error);
    }
    svgRegistered = true;

    log.info("Image vectorized", {
      event: "vectorize_image_done",
      svg_file_id: svgFileId,
      num_shapes,
      num_colors,
      width,
      height,
      palette_size: palette.length,
    });

    // `response_model_exclude_none=True`
    return jsonResponse(t.excludeNone(VectorizeResponse.create({
      status: "ok",
      message: `Vectorized: ${num_shapes} shapes, ${num_colors} colors`,
      svg_url: `/api/files/${svgFileId}`,
      width,
      height,
      num_shapes,
      num_colors,
      palette,
      metadata,
    })));
  } finally {
    await cleanupTempPaths(imagePath, svgRegistered ? null : svgPath);
  }
});
