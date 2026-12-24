// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/vectorizer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { KeyError, OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { removeFile } from "../../engine/storage";
import { fileRegistry, workerPool } from "../dependencies";
import { ensurePngTempfile } from "../file_bridge";
import { VectorizeDefaultsResponse, VectorizeParams, VectorizeResponse } from "../schemas/vectorizer";
import { getLogger } from "../structured_logging";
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

/** Keep only loc, msg and type. */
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
 * Vectorize an uploaded image to SVG. The form has an image file and a JSON string of parameters. The
 * vectorization runs in a compute Worker. Returns the SVG download URL with statistics.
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

  let params: VectorizeParams;
  try {
    params = VectorizeParams.parse(values);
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
        "vectorizer.run", { image_path: imagePath, params }, { signal: request.signal },
      );
    } catch (error) {
      if (!isBoundaryError(error)) throw error;
      logFailure("worker", error);
      throw withCause(new HTTPException(500, VECTORIZER_FAILURE_DETAIL), error);
    }
    svgPath = result.svg_path;
    const { num_shapes, num_colors, width, height, palette } = result;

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

    return {
      status: "ok",
      message: `Vectorized: ${num_shapes} shapes, ${num_colors} colors`,
      svg_url: `/api/files/${svgFileId}`,
      width,
      height,
      num_shapes,
      num_colors,
      palette,
    };
  } finally {
    await cleanupTempPaths(imagePath, svgRegistered ? null : svgPath);
  }
});
