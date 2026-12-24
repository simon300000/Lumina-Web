// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/bambu_3mf_cover.py @ e31d78c8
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
import { toImage } from "../core/pipeline/pipeline_context.ts";
import { rasterizeSvg } from "../core/pipeline/processing_ops/svg_rasterizer.ts";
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
import { pyBool, pyRoundInt, pyTypeName } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";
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

const PREVIEW_SIZE = 512;

/**
 * Render top and object-picking images with a depth rasterizer (`lumina_kernels.project_plate`).
 *
 * The orthographic camera covers the printable bed, with +Y upward. Picking stores
 * model_instance.identify_id in little-endian RGB, with alpha 255; all volumes of an instance
 * share that ID. No antialiasing may blend IDs.
 */
export class PlatePreviewRenderer {
  private readonly centerX: number;
  private readonly centerY: number;
  private readonly scale: number;
  private readonly depth = new Float64Array(PREVIEW_SIZE * PREVIEW_SIZE).fill(-Infinity);
  private readonly top = new Uint8Array(PREVIEW_SIZE * PREVIEW_SIZE * 4);
  private readonly pick = new Uint8Array(PREVIEW_SIZE * PREVIEW_SIZE * 4);

  constructor(printableArea: readonly (readonly number[])[]) {
    if (printableArea.length < 3 || !printableArea.every((point) => point.length === 2 && point.every(Number.isFinite))) {
      throw new ValueError("Preview requires a finite XY printable area");
    }
    let [left, bottom, right, top] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of printableArea as readonly [number, number][]) {
      left = Math.min(left, x); right = Math.max(right, x);
      bottom = Math.min(bottom, y); top = Math.max(top, y);
    }
    if (right <= left || top <= bottom) throw new ValueError("Preview requires a non-empty printable area");
    this.centerX = (left + right) / 2;
    this.centerY = (bottom + top) / 2;
    this.scale = PREVIEW_SIZE / Math.max(right - left, top - bottom);
  }

  /** Project actual triangles, preserving concavities, holes and occlusion. */
  addMesh(
    vertices: ArrayLike<number>, faces: ArrayLike<number>, color: readonly [number, number, number],
    identifyId: number, transform: readonly number[] | null = null,
  ): void {
    if (vertices.length === 0 || faces.length === 0) return;
    if (!(identifyId >= 0 && identifyId <= 0xffffff)) {
      throw new ValueError("Native picking identify_id must fit in 24 bits");
    }
    const size = PREVIEW_SIZE;
    const { centerX, centerY, scale, depth, top, pick } = this;
    const m = transform ?? [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
    // The errors of the native rasterizer, in its order. Unused vertices are checked as well.
    if (!m.every((value) => Number.isFinite(Number(value)))) throw new ValueError("transform must be finite");
    const vertexCount = vertices.length / 3;
    for (let i = 0; i < faces.length; i += 1) {
      if (!(faces[i]! >= 0 && faces[i]! < vertexCount)) throw new ValueError("face index is out of range");
    }
    for (let i = 0; i < vertices.length; i += 1) {
      if (!Number.isFinite(vertices[i]!)) throw new ValueError("vertex coordinates must be finite");
    }
    const points = new Float64Array(vertices.length);
    for (let i = 0; i < points.length; i += 3) {
      const [x, y, z] = [vertices[i]!, vertices[i + 1]!, vertices[i + 2]!];
      points[i] = (x * m[0]! + y * m[3]! + z * m[6]! + m[9]! - centerX) * scale + size / 2;
      points[i + 1] = (centerY - (x * m[1]! + y * m[4]! + z * m[7]! + m[10]!)) * scale + size / 2;
      points[i + 2] = x * m[2]! + y * m[5]! + z * m[8]! + m[11]!;
    }
    for (let face = 0; face < faces.length; face += 3) {
      const [a, b, c] = [faces[face]! * 3, faces[face + 1]! * 3, faces[face + 2]! * 3];
      const [ax, ay, az] = [points[a]!, points[a + 1]!, points[a + 2]!];
      const [bx, by, bz] = [points[b]!, points[b + 1]!, points[b + 2]!];
      const [cx, cy, cz] = [points[c]!, points[c + 1]!, points[c + 2]!];
      const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (!(Math.abs(denominator) > 1e-12)) continue;
      const x0 = Math.max(Math.ceil(Math.min(ax, bx, cx) - 0.5), 0);
      const y0 = Math.max(Math.ceil(Math.min(ay, by, cy) - 0.5), 0);
      const x1 = Math.min(Math.floor(Math.max(ax, bx, cx) - 0.5), size - 1);
      const y1 = Math.min(Math.floor(Math.max(ay, by, cy) - 0.5), size - 1);
      for (let y = y0; y <= y1; y += 1) {
        const py = y + 0.5 - cy;
        for (let x = x0; x <= x1; x += 1) {
          const px = x + 0.5 - cx;
          const wa = ((by - cy) * px + (cx - bx) * py) / denominator;
          const wb = ((cy - ay) * px + (ax - cx) * py) / denominator;
          if (!(wa >= -1e-9 && wb >= -1e-9 && wa + wb <= 1 + 1e-9)) continue;
          const z = wa * az + wb * bz + (1 - wa - wb) * cz;
          const pixel = y * size + x;
          if (!(z >= depth[pixel]!)) continue;
          depth[pixel] = z;
          const at = pixel * 4;
          top[at] = color[0]; top[at + 1] = color[1]; top[at + 2] = color[2]; top[at + 3] = 255;
          pick[at] = identifyId & 255; pick[at + 1] = (identifyId >> 8) & 255; pick[at + 2] = identifyId >> 16;
          pick[at + 3] = 255;
        }
      }
    }
  }

  /** The aligned top and picking images as RGBA PNG files. */
  pngBytes(): [top: Uint8Array, pick: Uint8Array] {
    const encode = (pixels: Uint8Array): Uint8Array =>
      encodePng(newPillowImage("RGBA", PREVIEW_SIZE, PREVIEW_SIZE, pixels), { compressLevel: 1 });
    return [encode(this.top), encode(this.pick)];
  }
}

let emptyPlatePreview: Uint8Array | null = null;

/** Return an unpickable 512px PNG when bed coordinates are unavailable. */
export function buildEmptyPlatePreview(): Uint8Array {
  return (emptyPlatePreview ??= encodePng(
    newPillowImage("RGBA", PREVIEW_SIZE, PREVIEW_SIZE, new Uint8Array(PREVIEW_SIZE * PREVIEW_SIZE * 4)),
    { compressLevel: 1 },
  ));
}

/**
 * The size of `Image.thumbnail((edge, edge))` for an image with a longer edge. Pillow first box-reduces
 * images that are at least 4 times larger; the plain resize here can differ a little from that.
 */
function thumbnailSize(width: number, height: number, edge: number): [width: number, height: number] {
  const roundAspect = (value: number, distance: (n: number) => number): number => {
    const [low, high] = [Math.floor(value), Math.ceil(value)];
    return Math.max(distance(high) < distance(low) ? high : low, 1);
  };
  const aspect = width / height;
  return aspect <= 1
    ? [roundAspect(edge * aspect, (n) => Math.abs(aspect - n / edge)), edge]
    : [edge, roundAspect(edge / aspect, (n) => (n === 0 ? 0 : Math.abs(aspect - edge / n)))];
}

/** Build a bounded cover image from the 2D preview arrays that the pipeline already has. */
export function buildPreviewCoverImage(
  matchedRgb: ImageArray | null | undefined, maskSolid: unknown = null, options: { maxEdge?: number } = {},
): PillowImage | null {
  if (!matchedRgb) return null;
  const { width, height, channels, data } = matchedRgb;
  if (width < 1 || height < 1 || (channels !== 3 && channels !== 4)) return null;
  let image = newPillowImage(channels === 4 ? "RGBA" : "RGB", width, height, data);
  if (channels === 3 && maskSolid !== null && maskSolid !== undefined) {
    const mask = toImage(maskSolid);
    if (mask.channels === 1 && mask.width === width && mask.height === height) {
      const rgba = new Uint8Array(width * height * 4);
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        rgba.set(data.subarray(pixel * 3, pixel * 3 + 3), pixel * 4);
        rgba[pixel * 4 + 3] = mask.data[pixel] ? 255 : 0;
      }
      image = newPillowImage("RGBA", width, height, rgba);
    }
  }
  const maxEdge = options.maxEdge ?? 1024;
  if (maxEdge > 0 && Math.max(width, height) > maxEdge) {
    image = resizeLanczos(image, ...thumbnailSize(width, height, maxEdge));
  }
  return image;
}

/**
 * Resolve the 3MF cover source: null for a puzzle piece; an explicit cover that is not the source image;
 * the colour-matched preview; then the cover or image path.
 */
export function resolveExportCoverSource(
  ctx: Readonly<Record<string, any>>, options: { piecePath?: unknown } = {},
): CoverSource {
  if (pyBool(options.piecePath)) return null;
  const explicitCover = ctx["cover_source_path"] ?? null;
  const imagePath = ctx["image_path"] ?? null;
  if (pyBool(explicitCover) && explicitCover !== imagePath) return explicitCover;
  return buildPreviewCoverImage(ctx["matched_rgb"], ctx["mask_solid"]) ?? (pyBool(explicitCover) ? explicitCover : imagePath);
}

/** Render the full transparent canvas within the largest plate preview size. */
export async function renderSvgCover(source: string, svgBytes: Uint8Array, targetWidthMm = 256.0): Promise<PillowImage> {
  const { data, width, height } = await rasterizeSvg(source, targetWidthMm, 2.0, {
    cropToContent: false, _minQualityPx: 1, _maxLongestPx: PREVIEW_SIZE, _cacheResult: false, svgBytes,
  });
  return newPillowImage("RGBA", width, height, data);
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
      const bytes = await fileSystem.read(source);
      if (source.toLowerCase().endsWith(".svg")) {
        return [compositeToWhite(await renderSvgCover(source, bytes)), null];
      }
      const opened = imageDecoder(bytes, { path: source });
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
  const payload = encodePng(image, { compressLevel: 3 });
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
    const bySize = new Map<string, Uint8Array>();
    const fit = (spec: CoverSpec): Uint8Array => {
      const size = `${spec.width},${spec.height}`;
      let payload = bySize.get(size);
      if (payload === undefined) bySize.set(size, payload = encodeVerifiedPng(letterboxFit(image, [spec.width, spec.height])));
      return payload;
    };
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
