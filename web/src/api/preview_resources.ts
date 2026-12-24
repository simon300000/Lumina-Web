// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/preview_resources.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// ColorChecker decoding, the display conversion and JPEG encoding belong to the calibration module, and
// preview_dimensions to rasterpipe. None of them is in main yet: until `setColorCheckerPorts` connects them, the
// functions that need them throw NotImplementedError. Nothing here stands in for them.
// Difference: Python's preview-artifact route runs on the event loop and cannot interleave with a release. Here
// the decoding is an `await`, so a preview whose resource was released meanwhile is removed again (404).
import { SourceImageTooLargeError } from "../core/errors";
import { type NdArray } from "../core/ndarray";
import { NotImplementedError, OSError, PyTypeError, RuntimeError, UnidentifiedImageError, ValueError } from "../engine/errors";
import { HTTPException, withCause } from "../engine/http";
import { previewSessionExpired, toHttpException } from "./errors";
import { readFileBytes, removeFile } from "../engine/storage";
import { initImageCodec, openImageAsync } from "../lib/pillow_open";
import { pyLower, pyStr, pyStrip } from "../lib/py_builtins";
import { Cv2Error, INTER_AREA, loadOpenCV } from "../wasm/opencv";
import {
  COLORCHECKER_FULL_PENDING_PURPOSE, COLORCHECKER_FULL_PURPOSE, COLORCHECKER_SOURCE_PURPOSE,
  resolveColorcheckerSourceFile,
} from "./colorchecker_artifacts";
import { fileExtension, uploadToTempfile } from "./file_bridge";
import type { FileRegistry } from "./file_registry";
import { getLogger } from "./structured_logging";

export const PREVIEW_CONTEXT_COLORCHECKER = "colorchecker";
export const PREVIEW_PUBLIC_PURPOSE = "bounded_preview";
const PREVIEW_OWNER_SESSION_PREFIX = "bounded-preview-owner:";
const log = getLogger("api.preview_resources");

// config.py
const IMAGE_PREVIEW_MAX_EDGE = 1600;
const IMAGE_PREVIEW_JPEG_QUALITY = 85;
const COLORCHECKER_TEMP_TTL_SECONDS = 600;

const SUPPORTED_CONTEXTS = new Set([PREVIEW_CONTEXT_COLORCHECKER]);
const COLORCHECKER_STANDARD_MIME_SUFFIXES = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/bmp", ".bmp"],
  ["image/heic", ".heic"],
  ["image/heic-sequence", ".heic"],
  ["image/heif", ".heif"],
  ["image/heif-sequence", ".heif"],
  ["image/tiff", ".tif"],
  ["image/x-tiff", ".tif"],
]);
const COLORCHECKER_STANDARD_SUFFIXES = new Set([...COLORCHECKER_STANDARD_MIME_SUFFIXES.values(), ".jpeg", ".tiff"]);
const COLORCHECKER_PREVIEW_ROLES = [null, "source", "warp", "calibrated", "overlay", "artifact"];
const COLORCHECKER_PREVIEW_UNREADABLE_DETAIL =
  "ColorChecker preview is unavailable or unreadable. Re-run ColorChecker calibration and try again.";
const COLORCHECKER_PREVIEW_GENERATION_FAILED_DETAIL =
  "ColorChecker preview could not be generated from this image. Choose a supported image file and try again.";
const COLORCHECKER_PREVIEW_SERVICE_UNAVAILABLE_DETAIL =
  "ColorChecker preview service is unavailable. Check the server ColorChecker dependencies and try again.";
const PREVIEW_ARTIFACT_UNREADABLE_DETAIL =
  "Preview artifact is unavailable or unreadable. Re-run the previous step and try again.";
const PREVIEW_NOT_FOUND_DETAIL = "Preview resource not found or expired";

// ---------------------------------------------------------------- modules of other branches

export interface DecodedColorCheckerImage {
  /** BGR, as OpenCV orders the channels. */
  image_bgr: NdArray;
  source_type: string;
}

type ErrorClass = abstract new (...args: never[]) => Error;

export interface ColorCheckerPorts {
  /** core.colorchecker_adapter.ColorCheckerUnavailableError (a RuntimeError). */
  ColorCheckerUnavailableError: ErrorClass;
  /** core.colorchecker_adapter.ColorCheckerCalibrationError (a RuntimeError). */
  ColorCheckerCalibrationError: ErrorClass;
  /** core.colorchecker_adapter.decode_colorchecker_file */
  decodeColorcheckerFile(
    path: string,
    options: { file_name: string; mime_type: string },
  ): Promise<DecodedColorCheckerImage>;
  /** core.colorchecker.image_io.RAW_EXTENSIONS */
  RAW_EXTENSIONS: ReadonlySet<string>;
  /** core.colorchecker.image_io.image_to_uint8_display */
  imageToUint8Display(image: NdArray): NdArray<"uint8">;
  /** core.colorchecker.image_io.encode_jpeg_bytes */
  encodeJpegBytes(image: NdArray<"uint8">, options: { quality: number }): Promise<Uint8Array>;
  /** core.preview_sizing.preview_dimensions (rasterpipe) */
  previewDimensions(width: number, height: number, options: { maxEdge: number }): [number, number];
}

let ports: ColorCheckerPorts | null = null;

/** Connect the calibration module and preview_sizing (at engine start, or in a test). */
export function setColorCheckerPorts(value: ColorCheckerPorts | null): void {
  ports = value;
}

function colorChecker(): ColorCheckerPorts {
  if (ports === null) {
    throw new NotImplementedError(
      "api/preview_resources: setColorCheckerPorts() was not called; the calibration module " +
      "(core/colorchecker_adapter, core/colorchecker/image_io) and rasterpipe (core/preview_sizing) must provide it",
    );
  }
  return ports;
}

// ---------------------------------------------------------------- results

export interface PreviewResourceRegistration {
  resource_id: string;
  preview_id: string;
  preview_url: string;
  full_width: number;
  full_height: number;
  preview_width: number;
  preview_height: number;
  source_type: string;
}

export interface PreviewArtifactRegistration {
  preview_id: string;
  preview_url: string;
  preview_width: number;
  preview_height: number;
}

export interface PreviewFileSnapshot {
  data: Uint8Array;
  preview_width: number;
  preview_height: number;
}

// ---------------------------------------------------------------- functions

/** Validate a preview resource context (throws HTTPException 422). */
export function validatePreviewContext(context: string | null): string {
  const value = pyLower(pyStrip(context || ""));
  if (!SUPPORTED_CONTEXTS.has(value)) throw new HTTPException(422, `Unsupported preview context: ${pyStr(context)}`);
  return value;
}

/** Bounded preview dimensions for a full-size image. */
export function previewDimensions(width: number, height: number): [number, number] {
  return colorChecker().previewDimensions(width, height, { maxEdge: IMAGE_PREVIEW_MAX_EDGE });
}

/** A display copy within the preview size. */
export async function resizeBgrForPreview(imageBgr: NdArray): Promise<NdArray<"uint8">> {
  const display = colorChecker().imageToUint8Display(imageBgr);
  const [h, w] = display.shape;
  const [previewW, previewH] = previewDimensions(w, h);
  if (previewW === w && previewH === h) return display;
  const channels = display.shape[2] ?? 1;
  const resized = (await loadOpenCV()).resize(
    { data: display.data, height: h, width: w, channels }, [previewW, previewH], INTER_AREA,
  );
  const shape = display.shape.length === 3 ? [previewH, previewW, channels] : [previewH, previewW];
  return { dtype: "uint8", shape, data: resized.data as Uint8Array };
}

/** Encode a bounded JPEG preview: bytes, width and height. */
export async function encodePreviewJpeg(imageBgr: NdArray): Promise<[Uint8Array, number, number]> {
  const preview = await resizeBgrForPreview(imageBgr);
  const [h, w] = preview.shape;
  return [await colorChecker().encodeJpegBytes(preview, { quality: IMAGE_PREVIEW_JPEG_QUALITY }), w, h];
}

function previewOwnerSessionId(ownerFileId: string, previewRole: string | null): string {
  return `${PREVIEW_OWNER_SESSION_PREFIX}${ownerFileId}${previewRole ? `:role:${previewRole}` : ""}`;
}

/** Register public bounded preview bytes. */
export function registerPreviewBytes(
  registry: FileRegistry,
  data: Uint8Array,
  filename: string,
  {
    ttlSeconds = COLORCHECKER_TEMP_TTL_SECONDS,
    ownerFileId = null,
    previewRole = null,
  }: { ttlSeconds?: number; ownerFileId?: string | null; previewRole?: string | null } = {},
): Promise<string> {
  return registry.registerBytes(
    ownerFileId ? previewOwnerSessionId(ownerFileId, previewRole) : `preview:${crypto.randomUUID()}`,
    data as Uint8Array<ArrayBuffer>,
    filename,
    { ttlSeconds, isPublic: true, purpose: PREVIEW_PUBLIC_PURPOSE },
  );
}

/** Encode and register one bounded public JPEG preview. */
export async function registerPreviewJpeg(
  registry: FileRegistry,
  imageBgr: NdArray,
  filename: string,
  options: { ttlSeconds?: number; ownerFileId?: string | null; previewRole?: string | null } = {},
): Promise<PreviewArtifactRegistration> {
  const [bytes, previewW, previewH] = await encodePreviewJpeg(imageBgr);
  const previewId = await registerPreviewBytes(registry, bytes, filename, options);
  return { preview_id: previewId, preview_url: `/api/files/${previewId}`, preview_width: previewW, preview_height: previewH };
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function splitextRoot(path: string): string {
  const extension = fileExtension(path);
  return extension ? path.slice(0, -extension.length) : path;
}

/** An internal file name that keeps the type hints of a ColorChecker upload. */
export function colorcheckerSourceRegistryFilename(file: File, sourcePath: string, sourceType: string): string {
  const originalName = pyStrip(file.name || "");
  const contentType = pyLower((file.type || "").split(";", 1)[0]);
  const suffix = originalName ? pyLower(fileExtension(originalName)) : "";
  if (sourceType !== "standard") return originalName || basename(sourcePath);
  if (COLORCHECKER_STANDARD_SUFFIXES.has(suffix)) return originalName;
  if (suffix && colorChecker().RAW_EXTENSIONS.has(suffix)) return originalName;
  const inferredSuffix = COLORCHECKER_STANDARD_MIME_SUFFIXES.get(contentType);
  if (inferredSuffix) return `${splitextRoot(originalName || basename(sourcePath)) || "preview-source"}${inferredSuffix}`;
  return originalName || basename(sourcePath);
}

const colorcheckerPreviewUnavailable = (error: Error) => withCause(new HTTPException(503, {
  code: "colorchecker_unavailable", message: COLORCHECKER_PREVIEW_SERVICE_UNAVAILABLE_DETAIL, recoverable: true,
}), error);

const isPreparationError = (error: unknown) =>
  error instanceof Cv2Error || error instanceof OSError || error instanceof RuntimeError ||
  error instanceof PyTypeError || error instanceof ValueError;

/** Register one private source resource and its public bounded preview. */
export async function registerPreviewResourceUpload(
  registry: FileRegistry,
  file: File,
  options: { context: string },
): Promise<PreviewResourceRegistration> {
  const context = validatePreviewContext(options.context);
  if (context !== PREVIEW_CONTEXT_COLORCHECKER) throw new HTTPException(422, `Unsupported preview context: ${context}`);
  const cc = colorChecker();
  let sourcePath: string | null = null;
  let resourceId: string | null = null;
  let previewId: string | null = null;
  try {
    sourcePath = await uploadToTempfile(file);
    const decoded = await cc.decodeColorcheckerFile(sourcePath, {
      file_name: file.name || basename(sourcePath),
      mime_type: file.type || "application/octet-stream",
    });
    const [fullH, fullW] = decoded.image_bgr.shape;
    const registryFilename = colorcheckerSourceRegistryFilename(file, sourcePath, decoded.source_type);
    resourceId = await registry.registerPath(`preview-source:${context}:${crypto.randomUUID()}`, sourcePath,
      registryFilename, { ttlSeconds: COLORCHECKER_TEMP_TTL_SECONDS, isPublic: false, purpose: COLORCHECKER_SOURCE_PURPOSE });
    sourcePath = null;
    const preview = await registerPreviewJpeg(registry, decoded.image_bgr, "preview_source.jpg", {
      ownerFileId: resourceId, previewRole: "source",
    });
    previewId = preview.preview_id;
    return {
      resource_id: resourceId,
      preview_id: preview.preview_id,
      preview_url: preview.preview_url,
      full_width: fullW,
      full_height: fullH,
      preview_width: preview.preview_width,
      preview_height: preview.preview_height,
      source_type: pyStr(decoded.source_type),
    };
  } catch (error) {
    // No registered record may remain after a failure, whatever the error.
    for (const id of [resourceId, previewId]) if (id) await registry.cleanupFile(id).catch(() => 0);
    if (error instanceof cc.ColorCheckerUnavailableError) {
      throw colorcheckerPreviewUnavailable(error);
    }
    if (error instanceof SourceImageTooLargeError) throw toHttpException(error, "preview");
    if (error instanceof cc.ColorCheckerCalibrationError) {
      throw new HTTPException(422, COLORCHECKER_PREVIEW_GENERATION_FAILED_DETAIL);
    }
    if (!isPreparationError(error)) throw error;
    log.error("ColorChecker preview resource preparation failed", {
      event: "preview_resource_registration_failed",
      context,
      error_type: (error as Error).name,
      error_message: (error as Error).message,
    });
    throw withCause(toHttpException(error, "preview"), error);
  } finally {
    if (sourcePath !== null) await removeFile(sourcePath).catch(() => false);
  }
}

/** A preview is only kept while its private resource exists. */
async function keepWhileOwnerExists(
  registry: FileRegistry,
  resourceId: string,
  preview: PreviewArtifactRegistration,
): Promise<PreviewArtifactRegistration> {
  if ((await registry.getEntry(resourceId)) !== null) return preview;
  await registry.cleanupFile(preview.preview_id);
  throw previewSessionExpired(PREVIEW_NOT_FOUND_DETAIL);
}

const isUnreadable = (error: unknown) =>
  error instanceof UnidentifiedImageError || error instanceof OSError || error instanceof ValueError;

/** `Image.open(path)`; the caller handles the errors that Python catches there. */
async function openImageFile(path: string) {
  await initImageCodec();
  return openImageAsync(await readFileBytes(path), { filename: path });
}

/** Generate a bounded public preview for a private resource or artifact. */
export async function registerPreviewForArtifact(
  registry: FileRegistry,
  options: { context: string; resource_id: string },
): Promise<PreviewArtifactRegistration> {
  const context = validatePreviewContext(options.context);
  if (context !== PREVIEW_CONTEXT_COLORCHECKER) throw new HTTPException(422, `Unsupported preview context: ${context}`);
  const resourceId = options.resource_id;
  const entry = await registry.getEntry(resourceId);
  if (entry === null) throw previewSessionExpired(PREVIEW_NOT_FOUND_DETAIL);
  const purpose = entry.purpose;
  if (purpose === COLORCHECKER_SOURCE_PURPOSE) {
    const cc = colorChecker();
    const { path, filename } = await resolveColorcheckerSourceFile(registry, resourceId);
    let decoded: DecodedColorCheckerImage;
    try {
      decoded = await cc.decodeColorcheckerFile(path, { file_name: filename, mime_type: "application/octet-stream" });
    } catch (error) {
      if (error instanceof cc.ColorCheckerUnavailableError) {
        throw colorcheckerPreviewUnavailable(error);
      }
      if (error instanceof SourceImageTooLargeError) throw toHttpException(error, "preview");
      if (error instanceof cc.ColorCheckerCalibrationError) {
        throw new HTTPException(422, COLORCHECKER_PREVIEW_GENERATION_FAILED_DETAIL);
      }
      throw error;
    }
    const preview = await registerPreviewJpeg(registry, decoded.image_bgr, "preview_source.jpg", {
      ownerFileId: resourceId, previewRole: "source",
    });
    return keepWhileOwnerExists(registry, resourceId, preview);
  }

  if (purpose === COLORCHECKER_FULL_PENDING_PURPOSE || purpose === COLORCHECKER_FULL_PURPOSE) {
    if (entry.is_public !== false) throw previewSessionExpired(PREVIEW_NOT_FOUND_DETAIL);
    const resolved = await registry.resolve(resourceId);
    if (resolved === null) throw previewSessionExpired(PREVIEW_NOT_FOUND_DETAIL);
    let rgb: Uint8Array;
    let width: number;
    let height: number;
    try {
      const image = (await openImageFile(resolved.path)).convert("RGB");
      [width, height] = image.size;
      rgb = image.data as Uint8Array;
    } catch (error) {
      if (isUnreadable(error)) throw new HTTPException(422, PREVIEW_ARTIFACT_UNREADABLE_DETAIL);
      throw error;
    }
    const bgr = new Uint8Array(rgb.length);
    for (let i = 0; i < rgb.length; i += 3) {
      bgr[i] = rgb[i + 2];
      bgr[i + 1] = rgb[i + 1];
      bgr[i + 2] = rgb[i];
    }
    const preview = await registerPreviewJpeg(
      registry, { dtype: "uint8", shape: [height, width, 3], data: bgr }, "preview_artifact.jpg",
      { ownerFileId: resourceId, previewRole: "artifact" },
    );
    return keepWhileOwnerExists(registry, resourceId, preview);
  }

  throw previewSessionExpired(PREVIEW_NOT_FOUND_DETAIL);
}

/** Validate an existing bounded public preview and return its URL and size (null when not readable). */
export async function validatePublicPreviewFile(
  registry: FileRegistry,
  previewFileId: string,
  { ownerFileId = null, previewRole = null }: { ownerFileId?: string | null; previewRole?: string | null } = {},
): Promise<[string, number | null, number | null] | null> {
  if (!previewFileId) return null;
  const entry = await registry.getEntry(previewFileId);
  if (entry === null || entry.is_public !== true || entry.purpose !== PREVIEW_PUBLIC_PURPOSE) return null;
  if (ownerFileId && entry.session_id !== previewOwnerSessionId(ownerFileId, previewRole)) return null;
  const resolved = await registry.resolve(previewFileId);
  if (resolved === null) return null;
  let width: number | null = null;
  let height: number | null = null;
  try {
    [width, height] = (await openImageFile(resolved.path)).size;
  } catch (error) {
    if (!isUnreadable(error)) throw error;
  }
  return [`/api/files/${previewFileId}`, width, height];
}

/** Copy a validated public preview into memory before its owner is cleaned up. */
export async function snapshotPublicPreviewFile(
  registry: FileRegistry,
  previewFileId: string,
  options: { ownerFileId?: string | null; previewRole?: string | null } = {},
): Promise<PreviewFileSnapshot | null> {
  const existing = await validatePublicPreviewFile(registry, previewFileId, options);
  if (existing === null) return null;
  const resolved = await registry.resolve(previewFileId);
  if (resolved === null) return null;
  let [, width, height] = existing;
  let data: Uint8Array;
  try {
    if (width === null || height === null) [width, height] = (await openImageFile(resolved.path)).size;
    data = await readFileBytes(resolved.path);
  } catch (error) {
    if (isUnreadable(error)) throw new HTTPException(422, COLORCHECKER_PREVIEW_UNREADABLE_DETAIL);
    throw error;
  }
  return { data, preview_width: width, preview_height: height };
}

/** Delete the public previews of one private artifact. Returns how many were deleted. */
export async function cleanupPreviewsForOwner(registry: FileRegistry, ownerFileId: string | null): Promise<number> {
  if (!ownerFileId) return 0;
  let removed = 0;
  for (const role of COLORCHECKER_PREVIEW_ROLES) {
    removed += await registry.cleanupSession(previewOwnerSessionId(ownerFileId, role));
  }
  return removed;
}
