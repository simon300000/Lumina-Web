// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker_adapter.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the two error classes and decode_colorchecker_file, for api/preview_resources (rules:
// tests/fixtures/colorchecker_io/rules.json). Detection, warping and calibration are not ported yet.
//
// Difference: upstream raises ColorCheckerUnavailableError when `import core.colorchecker` fails. There is no
// such import here; a WASM module that cannot be downloaded is a ResourceLoadError, as everywhere else. The
// class exists for the callers and is never raised.
import type { ColorCheckerPorts } from "../api/preview_resources";
import { RuntimeError, ValueError } from "../engine/errors";
import { previewDimensions } from "./preview_sizing";
import type { NdArray } from "./ndarray";
import {
  RAW_EXTENSIONS, decodeUploadedFile, encodeJpegBytes, imageToUint8Display,
} from "./colorchecker/image_io";

/** Raised when the local ColorChecker core cannot be imported. */
export class ColorCheckerUnavailableError extends RuntimeError {}

/** Raised when ColorChecker processing fails. */
export class ColorCheckerCalibrationError extends RuntimeError {}

export interface DecodedColorCheckerImage {
  /** BGR, as OpenCV orders the channels. */
  image_bgr: NdArray;
  source_type: string;
}

function validateImage(image: NdArray): void {
  if (image.shape.length !== 3 || image.shape[2]! < 3) {
    throw new ColorCheckerCalibrationError("Image must have shape (H, W, 3) or (H, W, 4).");
  }
}

/** decode_colorchecker_file: decode a stored ColorChecker source file as BGR. */
export async function decodeColorcheckerFile(
  path: string,
  { file_name = "", mime_type = "application/octet-stream" }: { file_name?: string; mime_type?: string } = {},
): Promise<DecodedColorCheckerImage> {
  let image: NdArray;
  let sourceType: string;
  try {
    [image, sourceType] = await decodeUploadedFile(path, file_name, mime_type);
  } catch (error) {
    if (error instanceof ValueError) throw new ColorCheckerCalibrationError(error.message, { cause: error });
    throw error;
  }
  validateImage(image);
  return { image_bgr: image, source_type: sourceType };
}

/**
 * The calibration functions of `ColorCheckerPorts`. converterapi connects them with `setColorCheckerPorts` (in
 * api/ports_wiring.ts), together with rasterpipe's preview_dimensions.
 */
export const colorCheckerPorts: ColorCheckerPorts = {
  ColorCheckerUnavailableError,
  ColorCheckerCalibrationError,
  decodeColorcheckerFile,
  RAW_EXTENSIONS,
  imageToUint8Display,
  encodeJpegBytes: (image, { quality }) => encodeJpegBytes(image, { quality }),
  previewDimensions: (width, height, { maxEdge }) => previewDimensions(width, height, maxEdge),
};
