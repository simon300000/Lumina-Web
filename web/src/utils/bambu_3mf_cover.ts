// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/bambu_3mf_cover.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Lumina Studio - 3MF Cover Thumbnail Builder
 *
 * 中文标题：3MF 封面缩略图构建器
 *
 * This module turns a cover image into five PNG byte payloads. Fat Cat describes
 * their package paths and relationships.
 *
 * 本模块生成三张封面缩略图与两张 512×512 盘内预览 PNG；包内路径与关系由 Fat Cat 描述。
 *
 * The five PNGs share one decode; letterbox fit keeps the aspect ratio on opaque white.
 * Any decode or encode failure becomes a placeholder bundle whose `warning` the caller can
 * inspect; `coverSource === null` is a silent placeholder.
 *
 * A static site has no file system and no Pillow: image decoding and path reads are injected
 * ({@link setCoverImageDecoder}, {@link setCoverFileSystem}). The default decoder reads PNG.
 */

import { OSError, PyTypeError, RuntimeError, ValueError, isMemoryError } from "../engine/errors.ts";
import { readFile, readFileBytes } from "../engine/storage";
import {
  type PillowImage,
  alphaComposite,
  convertToRgb,
  convertToRgba,
  decodePng,
  encodePng,
  newPillowImage,
  newRgb,
  pasteRgb,
  resizeLanczos,
  verifyPng,
} from "../lib/pillow_cover_ops.ts";
import { pyRoundInt, pyTypeName } from "../lib/py_builtins.ts";
import { metadataResourceSpecs } from "./fatcat_metadata.ts";

/** Single cover or plate PNG specification. */
export interface CoverSpec {
  readonly logicalName: string;
  readonly width: number;
  readonly height: number;
  readonly zipPath: string;
  readonly relationshipType: string | null;
}

function coverSpec(logicalName: string, role: string, width: number, height: number): CoverSpec {
  const resource = metadataResourceSpecs("BambuStudio")[role];
  const relationship = resource["relationship"];
  return {
    logicalName,
    width,
    height,
    zipPath: resource["path"],
    relationshipType: (relationship ?? {})["type"] ?? null,
  };
}

let thumbnailSpecs: readonly CoverSpec[] | null = null;
let plateSpecs: readonly CoverSpec[] | null = null;

/** `COVER_THUMBNAIL_SPECS`: resolved on first use (FatCat is loaded asynchronously in the browser). */
export function coverThumbnailSpecs(): readonly CoverSpec[] {
  return (thumbnailSpecs ??= [
    coverSpec("package", "thumbnail_package", 240, 180),
    coverSpec("middle", "thumbnail_middle", 680, 510),
    coverSpec("small", "thumbnail_small", 251, 188),
  ]);
}

/** `COVER_PLATE_SPECS`. */
export function coverPlateSpecs(): readonly CoverSpec[] {
  return (plateSpecs ??= [
    coverSpec("plate", "plate_main", 512, 512),
    coverSpec("plate_no_light", "plate_no_light", 512, 512),
  ]);
}

export interface CoverWarning {
  error_type: string;
  error_message: string;
  fallback_action: string;
}

/** All cover + plate PNG bytes one 3MF export needs. */
export interface CoverPngBundle {
  /** 240×180 package cover PNG. */
  thumbnail3mf: Uint8Array;
  /** 680×510 cover PNG. */
  thumbnailMiddle: Uint8Array;
  /** 251×188 cover PNG. */
  thumbnailSmall: Uint8Array;
  /** 512×512 plate preview PNG. */
  plateMain: Uint8Array;
  /** 512×512 unlit plate preview PNG. */
  plateNoLight: Uint8Array;
  /** True iff all five payloads come from the placeholder cache. */
  isPlaceholder: boolean;
  /** Set when a real failure caused the placeholder; null on success and for the silent `null` source. */
  warning: CoverWarning | null;
}

/** `str` path, encoded bytes, a decoded image, or null (silent placeholder). */
export type CoverSource = string | Uint8Array | PillowImage | null;

/** Decode an image file like `PIL.Image.open(...).load()`; throw a Python error on failure. */
/** `options.path` is given for path sources so error messages can name the file. */
export type CoverImageDecoder = (bytes: Uint8Array, options?: { path?: string }) => PillowImage;

interface FileStat { size: number; mtimeNs: number }

/** The file access `os.path` / `open` gave the original; paths come from the engine's storage. */
export interface CoverFileSystem {
  /** `os.stat` (size and modification time); null when the path does not exist. */
  stat(path: string): FileStat | null | Promise<FileStat | null>;
  read(path: string): Uint8Array | Promise<Uint8Array>;
}

let imageDecoder: CoverImageDecoder = decodePng;
const engineFiles: CoverFileSystem = {
  async stat(path) {
    const file = await readFile(path);
    return file && { size: file.size, mtimeNs: file.lastModified * 1e6 };
  },
  read: readFileBytes,
};
let fileSystem: CoverFileSystem = engineFiles;

export function setCoverImageDecoder(decoder: CoverImageDecoder | null): void {
  imageDecoder = decoder ?? decodePng;
}

export function setCoverFileSystem(system: CoverFileSystem | null): void {
  fileSystem = system ?? engineFiles;
}

/** Build the native 128x128 plate preview (resized RGBA PNG bytes) from the main plate image. */
export function buildPlateSmallPreview(plateMain: Uint8Array): Uint8Array {
  const image = imageDecoder(plateMain);
  const resized = resizeLanczos(convertToRgba(image), 128, 128);
  return encodePng(resized, { optimize: true });
}

/** Internals exposed for the unit tests (the original tests call these private functions). */
export const coverInternals = {
  get truncate() { return truncate; },
  get makeWarning() { return makeWarning; },
  get decodeSource() { return decodeSource; },
  get letterboxFit() { return letterboxFit; },
  get compositeToWhite() { return compositeToWhite; },
  get placeholderPng() { return placeholderPng; },
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// Process-wide white-background placeholder PNG bytes keyed by "width,height".
const placeholderPngCache = new Map<string, Uint8Array>();
const COVER_PATH_BUNDLE_CACHE_SIZE = 64;

/** Truncate to at most `limit` code points, `...` suffix on cut (error_message <= 2048, error_type <= 256). */
function truncate(value: string, limit: number): string {
  const points = Array.from(value);
  if (points.length <= limit) return value;
  if (limit <= 3) return points.slice(0, limit).join("");
  return `${points.slice(0, limit - 3).join("")}...`;
}

function makeWarning(errorType: string, errorMessage: string): CoverWarning {
  return {
    error_type: truncate(errorType, 256),
    error_message: truncate(errorMessage, 2048),
    fallback_action: "placeholder_written",
  };
}

const exceptionText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Alpha-composite onto opaque white and return an RGB copy. */
function compositeToWhite(image: PillowImage): PillowImage {
  const hasAlpha =
    image.mode === "RGBA" || image.mode === "LA" || (image.mode === "P" && image.info.transparency !== undefined);
  if (hasAlpha) {
    const rgba = convertToRgba(image);
    const white = newPillowImage("RGBA", rgba.width, rgba.height, new Uint8Array(rgba.width * rgba.height * 4).fill(255));
    return convertToRgb(alphaComposite(white, rgba));
  }
  return convertToRgb(image);
}

const isPillowImage = (value: unknown): value is PillowImage =>
  typeof value === "object" && value !== null && "mode" in value && "width" in value && "height" in value && "data" in value;

/** Returns `[image, warning]` like `_decode_source`: `[null, null]` for the silent null source. */
async function decodeSource(source: unknown): Promise<[PillowImage | null, CoverWarning | null]> {
  if (source === null || source === undefined) return [null, null];

  if (typeof source === "string") {
    try {
      const stat = await fileSystem.stat(source);
      if (stat === null) return [null, makeWarning("source_unavailable", `no such file: ${source}`)];
      if (stat.size === 0) return [null, makeWarning("source_empty", `zero-byte file: ${source}`)];
      const opened = imageDecoder(await fileSystem.read(source), { path: source });
      if (opened.width < 1 || opened.height < 1) {
        return [null, makeWarning("source_zero_dimension", `decoded size (${opened.width}, ${opened.height}) has zero dimension`)];
      }
      return [compositeToWhite(opened), null];
    } catch (error) {
      if (isMemoryError(error)) throw error;
      return [null, makeWarning("source_decode_error", exceptionText(error))];
    }
  }

  if (source instanceof Uint8Array) {
    const raw = source;
    if (raw.length === 0) return [null, makeWarning("source_empty", "empty bytes")];
    try {
      const opened = imageDecoder(raw);
      if (opened.width < 1 || opened.height < 1) {
        return [null, makeWarning("source_zero_dimension", `decoded size (${opened.width}, ${opened.height}) has zero dimension`)];
      }
      return [compositeToWhite(opened), null];
    } catch (error) {
      if (isMemoryError(error)) throw error;
      return [null, makeWarning("source_decode_error", exceptionText(error))];
    }
  }

  if (isPillowImage(source)) {
    try {
      if (source.width < 1 || source.height < 1) {
        return [null, makeWarning("source_zero_dimension", `image size (${source.width}, ${source.height}) has zero dimension`)];
      }
      return [compositeToWhite(source), null];
    } catch (error) {
      if (isMemoryError(error)) throw error;
      return [null, makeWarning("source_decode_error", exceptionText(error))];
    }
  }

  return [null, makeWarning("source_unsupported_type", `unsupported cover_source type: ${pyTypeName(source)}`)];
}

/** Scale uniformly into `target` and center on opaque white; returns an RGB image of exactly `target`. */
function letterboxFit(image: PillowImage, target: readonly [number, number]): PillowImage {
  const [targetWidth, targetHeight] = target;
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  if (sourceWidth < 1 || sourceHeight < 1) return newRgb(targetWidth, targetHeight, [255, 255, 255]);

  const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
  const newWidth = Math.max(1, pyRoundInt(sourceWidth * scale));
  const newHeight = Math.max(1, pyRoundInt(sourceHeight * scale));

  const scaled = resizeLanczos(image, newWidth, newHeight);
  const canvas = newRgb(targetWidth, targetHeight, [255, 255, 255]);
  // `_decode_source` always yields RGB, so the defensive RGBA-mask branch of the original is unreachable.
  pasteRgb(canvas, scaled.mode === "RGB" ? scaled : convertToRgb(scaled), Math.floor((targetWidth - newWidth) / 2), Math.floor((targetHeight - newHeight) / 2));
  return canvas;
}

/** PNG-encode an RGB image and verify the output round-trips. */
function encodeVerifiedPng(image: PillowImage): Uint8Array {
  const payload = encodePng(image, { optimize: true });
  try {
    verifyPng(payload);
  } catch (error) {
    if (isMemoryError(error)) throw error;
    throw new RuntimeError(`PNG verify() failed: ${exceptionText(error)}`);
  }
  return payload;
}

function placeholderPng(width: number, height: number): Uint8Array {
  const key = `${width},${height}`;
  const cached = placeholderPngCache.get(key);
  if (cached !== undefined) return cached;
  const payload = encodeVerifiedPng(newRgb(width, height, [255, 255, 255]));
  placeholderPngCache.set(key, payload);
  return payload;
}

function buildPlaceholderBundle(warning: CoverWarning | null): CoverPngBundle {
  const thumbnails = coverThumbnailSpecs();
  const plates = coverPlateSpecs();
  return {
    thumbnail3mf: placeholderPng(thumbnails[0]!.width, thumbnails[0]!.height),
    thumbnailMiddle: placeholderPng(thumbnails[1]!.width, thumbnails[1]!.height),
    thumbnailSmall: placeholderPng(thumbnails[2]!.width, thumbnails[2]!.height),
    plateMain: placeholderPng(plates[0]!.width, plates[0]!.height),
    plateNoLight: placeholderPng(plates[1]!.width, plates[1]!.height),
    isPlaceholder: true,
    warning,
  };
}

function cloneCoverBundle(bundle: CoverPngBundle): CoverPngBundle {
  return { ...bundle, warning: bundle.warning !== null ? { ...bundle.warning } : null };
}

// An LRU of `lru_cache(maxsize=64)` over (path, mtime_ns, size).
const pathBundleCache = new Map<string, CoverPngBundle>();

async function coverPathCacheKey(source: unknown): Promise<[string, number, number] | null> {
  if (typeof source !== "string") return null;
  let stat: { size: number; mtimeNs: number } | null;
  try {
    stat = await fileSystem.stat(source);
  } catch (error) {
    if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError)) throw error;
    return null;
  }
  if (stat === null) return null;
  return [source, stat.mtimeNs, stat.size];
}

async function buildCoverPathBundleCached(
  pathAbs: string, mtimeNs: number, sizeBytes: number,
): Promise<CoverPngBundle> {
  const key = JSON.stringify([pathAbs, mtimeNs, sizeBytes]);
  const hit = pathBundleCache.get(key);
  if (hit !== undefined) {
    pathBundleCache.delete(key);
    pathBundleCache.set(key, hit);
    return hit;
  }
  const bundle = await buildCoverBundleUncached(pathAbs);
  pathBundleCache.set(key, bundle);
  if (pathBundleCache.size > COVER_PATH_BUNDLE_CACHE_SIZE) pathBundleCache.delete(pathBundleCache.keys().next().value!);
  return bundle;
}

/** Clear process-local cover thumbnail bundle caches. */
export function clearCoverThumbnailCache(): void {
  pathBundleCache.clear();
}

/** Decode `source` and produce a full {@link CoverPngBundle} without caching. */
async function buildCoverBundleUncached(source: unknown): Promise<CoverPngBundle> {
  const [image, decodeWarning] = await decodeSource(source);
  if (image === null) return buildPlaceholderBundle(decodeWarning);

  try {
    const fit = (spec: CoverSpec): Uint8Array => encodeVerifiedPng(letterboxFit(image, [spec.width, spec.height]));
    const thumbnails = coverThumbnailSpecs();
    const plates = coverPlateSpecs();
    return {
      thumbnail3mf: fit(thumbnails[0]!),
      thumbnailMiddle: fit(thumbnails[1]!),
      thumbnailSmall: fit(thumbnails[2]!),
      plateMain: fit(plates[0]!),
      plateNoLight: fit(plates[1]!),
      isPlaceholder: false,
      warning: null,
    };
  } catch (error) {
    if (isMemoryError(error)) throw error;
    return buildPlaceholderBundle({
      error_type: truncate("cover_encode_error", 256),
      error_message: truncate(exceptionText(error), 2048),
      fallback_action: "placeholder_written",
    });
  }
}

/** Convert any cover source into a {@link CoverPngBundle}. Pure: no mutable state across calls except caches. */
export class CoverThumbnailBuilder {
  /**
   * `null` means no source (calibration / kit paths): a silent all-placeholder bundle with `warning === null`.
   * A `string` is a path in the injected file system, `Uint8Array` is encoded image bytes and a
   * {@link PillowImage} is an already decoded image. Any other type becomes `source_unsupported_type`.
   * Decode and encode failures never propagate: they return a placeholder bundle with a `warning`.
   */
  async build(source: CoverSource): Promise<CoverPngBundle> {
    const cacheKey = await coverPathCacheKey(source);
    if (cacheKey !== null) return cloneCoverBundle(await buildCoverPathBundleCached(...cacheKey));
    return buildCoverBundleUncached(source);
  }
}
