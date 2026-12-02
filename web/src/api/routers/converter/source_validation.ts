// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/source_validation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  DecompressionBombError, DecompressionBombWarning, FileNotFoundError, OSError, ParseError, PySyntaxError,
  UnidentifiedImageError, ValueError, registerError,
} from "../../../engine/errors";
import { readFileBytes, fileExists } from "../../../engine/storage";
import { initElementTree, parse as parseElementTree } from "../../../lib/element_tree";
import { withBombWarningAsError } from "../../../lib/pillow_core";
import { initImageCodec, openImageAsync } from "../../../lib/pillow_open";

export const SOURCE_IMAGE_UNREADABLE_ERROR = "source_image_unreadable";
export const SOURCE_IMAGE_TOO_LARGE_ERROR = "source_image_too_large";
export const SOURCE_SVG_INVALID_ERROR = "source_svg_invalid";
export const SOURCE_SVG_NO_RENDERABLE_GEOMETRY_ERROR = "source_svg_no_renderable_geometry";

export const SOURCE_IMAGE_UNREADABLE_DETAIL =
  "The image could not be read. Check that the file is not damaged, then " +
  "re-export it as PNG, JPEG, or WebP and upload it again.";
export const SOURCE_IMAGE_TOO_LARGE_DETAIL =
  "The image dimensions are too large to process safely. Reduce the image resolution and upload it again.";
export const SOURCE_SVG_INVALID_DETAIL =
  "The SVG could not be parsed. Re-export a valid SVG from your design application and upload it again.";
export const SOURCE_SVG_NO_RENDERABLE_GEOMETRY_DETAIL =
  "The SVG has no visible filled geometry supported by Vector mode. Make " +
  "the artwork visible, convert strokes and text to filled paths, or switch to High-Fidelity mode.";

/** A safe validation failure for newly uploaded artwork. */
export class ConverterSourceValidationError extends ValueError {
  constructor(
    readonly error_code: string,
    readonly public_message: string,
    { statusCode = 422 }: { statusCode?: number } = {},
  ) {
    super(public_message);
    this.status_code = statusCode;
  }

  readonly status_code: number;

  /** The stable structured API detail. */
  get detail(): { error: string; message: string } {
    return { error: this.error_code, message: this.public_message };
  }
}
registerError("ConverterSourceValidationError", ConverterSourceValidationError);

async function validateRasterDocument(bytes: Uint8Array): Promise<void> {
  try {
    await initImageCodec();
    const first = await openImageAsync(bytes, { bombWarningIsError: true });
    first.verify();
    // verify() does not decode every pixel, so decode the whole file again.
    const image = await openImageAsync(bytes, { bombWarningIsError: true });
    withBombWarningAsError(() => image.load());
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof DecompressionBombWarning) {
      throw new ConverterSourceValidationError(SOURCE_IMAGE_TOO_LARGE_ERROR, SOURCE_IMAGE_TOO_LARGE_DETAIL, {
        statusCode: 413,
      });
    }
    if (
      error instanceof UnidentifiedImageError || error instanceof OSError || error instanceof ValueError ||
      error instanceof PySyntaxError
    ) {
      throw new ConverterSourceValidationError(SOURCE_IMAGE_UNREADABLE_ERROR, SOURCE_IMAGE_UNREADABLE_DETAIL);
    }
    throw error;
  }
}

/** `_validate_svg_document`: the file must parse as XML and its root must be an SVG element. */
async function validateSvgDocument(data: Uint8Array): Promise<void> {
  await initElementTree();
  let rootTag: string;
  try {
    rootTag = String(parseElementTree(data).tag);
  } catch (error) {
    if (error instanceof ParseError) {
      throw new ConverterSourceValidationError(SOURCE_SVG_INVALID_ERROR, SOURCE_SVG_INVALID_DETAIL);
    }
    throw error;
  }
  if (rootTag !== "svg" && rootTag !== "{http://www.w3.org/2000/svg}svg") {
    throw new ConverterSourceValidationError(SOURCE_SVG_INVALID_ERROR, SOURCE_SVG_INVALID_DETAIL);
  }
}

/**
 * Validate a stored converter upload before worker submission. Errors opening the file propagate; only
 * decode failures of an opened file are user-input errors.
 */
export async function validateConverterSource(sourcePath: string): Promise<void> {
  if (!(await fileExists(sourcePath))) {
    throw new FileNotFoundError(2, "No such file or directory", sourcePath);
  }
  const name = sourcePath.split("/").at(-1) ?? "";
  const suffix = /^.+?(\.[^.]*)$/s.exec(name)?.[1] ?? "";
  if (suffix.toLowerCase() === ".svg") {
    await validateSvgDocument(await readFileBytes(sourcePath));
  } else {
    await validateRasterDocument(await readFileBytes(sourcePath));
  }
}
