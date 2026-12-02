// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/artwork.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Files are in the engine's storage (engine/storage.ts): `sourcePath` is a storage path, and the result is a
// new storage file in this engine's directory, like `tempfile.mkstemp(dir=TEMP_DIR)` upstream. There is no
// `output_dir`: storage has only the engine's own directory. Call this in the engine or a compute Worker.

import { ValueError } from "../../engine/errors.ts";
import { readFileBytes, writeFile } from "../../engine/storage.ts";
import { Element, registerNamespace, subElement, write as writeXml } from "../../lib/element_tree.ts";
import { formatFixed, pyLower, pyRoundInt } from "../../lib/py_builtins.ts";
import { cos, radians, requireFinite, sin } from "../../lib/py_math.ts";
import { pathName, pathStem } from "../../lib/python_path.ts";
import { Image, composite } from "../../lib/pillow_image.ts";
import { ImageDraw, type Point } from "../../lib/pillow_draw.ts";
import { openImageAsync } from "../../lib/pillow_open.ts";
import { encodePng } from "../../lib/pillow_png.ts";
import {
  type Geometry, MultiPolygon, Polygon, makeValidIfNeeded, rotate, scale, translate,
} from "../../wasm/geos.ts";
import { initImageCodec } from "../../wasm/imagecodec.ts";
import {
  type NativeSvgModule, NativeSvgGeometry, analyzeNativeSvg, loadNativeModule,
} from "../native_svg_adapter.ts";
import { initLegacySvg, parseSurfaceLegacySvg, surfaceArtworkSource, withOpenCv } from "../vector_engine/legacy_entry.ts";
import {
  EdgeMode, MODEL_SURFACE_ARTWORK_NO_OVERLAP, ModelSurfaceError, type SurfaceFootprint, type Vec2,
} from "./types.ts";

/** `config.MIN_PRINTABLE_ALPHA`. */
const MIN_PRINTABLE_ALPHA = 10;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** `VectorProcessor._init_runtime_defaults()`: `sampling_precision`. */
const SAMPLING_PRECISION = 0.02;

/** Artwork placement parameters in selected-surface coordinates. */
export interface SurfacePlacement {
  mode: EdgeMode;
  offset_x_mm: number;
  offset_y_mm: number;
  scale: number;
  rotation_deg: number;
  inset_mm: number;
}

/** `SurfacePlacement(...)` with the dataclass defaults. */
export function surfacePlacement(fields: Partial<SurfacePlacement> = {}): SurfacePlacement {
  return {
    mode: fields.mode ?? EdgeMode.EDGE_TO_EDGE,
    offset_x_mm: fields.offset_x_mm ?? 0.0,
    offset_y_mm: fields.offset_y_mm ?? 0.0,
    scale: fields.scale ?? 1.0,
    rotation_deg: fields.rotation_deg ?? 0.0,
    inset_mm: fields.inset_mm ?? 0.0,
  };
}

/** Rendered masked artwork for model-surface preview/generation. `output_path` is a storage path. */
export interface RenderedSurfaceArtwork {
  output_path: string;
  width_px: number;
  height_px: number;
  target_width_mm: number;
  target_height_mm: number;
}

export interface RenderSurfaceArtworkOptions {
  /** Storage path of the source bitmap or SVG; its suffix selects the SVG path, as upstream. */
  sourcePath: string;
  footprint: SurfaceFootprint;
  placement: SurfacePlacement;
  /** Output raster density. Default 6. */
  pixelsPerMm?: number;
}

/** `round(x)` of a Python float, with the errors of `int()`. */
const roundToInt = (value: number): number => pyRoundInt(requireFinite(value));
/** Python `min(a, b)` and `max(a, b)`: the first argument wins unless the second compares smaller or larger. */
const pyMin = (a: number, b: number): number => (b < a ? b : a);
const pyMax = (a: number, b: number): number => (b > a ? b : a);

/** `Path(path).suffix`. */
function pathSuffix(path: string): string {
  const name = pathName(path);
  return name.slice(pathStem(path).length);
}

/**
 * Render placed artwork into the selected surface bounds and mask holes.
 *
 * Returns the new storage file and the physical/pixel dimensions. SVG input stays vector-native (a flattened
 * SVG); bitmap input produces PNG. `threads` is passed to svg-core.
 */
export async function renderSurfaceArtwork(
  { sourcePath, footprint, placement, pixelsPerMm = 6 }: RenderSurfaceArtworkOptions,
  { threads = 1 }: { threads?: number } = {},
): Promise<RenderedSurfaceArtwork> {
  if (pixelsPerMm <= 0) throw new ModelSurfaceError("pixels_per_mm must be positive.");
  if (placement.scale <= 0.0) throw new ModelSurfaceError("Surface artwork scale must be positive.");

  const targetWidthMm = footprint.bounds_width_mm;
  const targetHeightMm = footprint.bounds_height_mm;
  if (targetWidthMm <= 0.0 || targetHeightMm <= 0.0) {
    throw new ModelSurfaceError("Surface footprint bounds are invalid.");
  }

  const widthPx = Math.max(1, roundToInt(targetWidthMm * pixelsPerMm));
  const heightPx = Math.max(1, roundToInt(targetHeightMm * pixelsPerMm));
  if (pyLower(pathSuffix(sourcePath)) === ".svg") {
    const outputPath = await renderVectorSurfaceArtwork(sourcePath, footprint, placement, threads);
    return {
      output_path: outputPath,
      width_px: widthPx,
      height_px: heightPx,
      target_width_mm: targetWidthMm,
      target_height_mm: targetHeightMm,
    };
  }

  const source = await loadSourceRgba(sourcePath);
  const canvas = placeSourceOnCanvas(source, widthPx, heightPx, pixelsPerMm, placement);

  const mask = footprintMask(footprint, widthPx, heightPx);
  const alpha = composite(canvas.getChannel("A"), Image.new("L", canvas.width, canvas.height, 0), mask);
  if (alpha.getExtrema()[1] < MIN_PRINTABLE_ALPHA) {
    throw new ModelSurfaceError(MODEL_SURFACE_ARTWORK_NO_OVERLAP);
  }
  canvas.putAlpha(alpha);

  const outputPath = await writeFile(encodePng(canvas), ".png");
  return {
    output_path: outputPath,
    width_px: widthPx,
    height_px: heightPx,
    target_width_mm: targetWidthMm,
    target_height_mm: targetHeightMm,
  };
}

async function loadSourceRgba(sourcePath: string): Promise<Image> {
  const bytes = await readFileBytes(sourcePath);
  await initImageCodec();
  const image = await openImageAsync(bytes, { filename: sourcePath, extension: pathSuffix(sourcePath) });
  return image.convert("RGBA");
}

type ParsedShape = { poly?: Geometry | null; color: ArrayLike<number> };

/**
 * `parse_svg_geometry(svg_path, target_width_mm=...)` of core/vector_engine.py: svg-core first, and the
 * legacy parser only when svg-core asks for a whole-document fallback. Returns the shapes, the parser scale
 * factor and the source bounds.
 */
async function parseSvgGeometry(
  svg: Uint8Array, targetWidthMm: number, native: NativeSvgModule, callerDepth: number,
): Promise<[ParsedShape[], number, readonly number[]]> {
  await initLegacySvg();
  const source = surfaceArtworkSource(svg, targetWidthMm, callerDepth);
  const outcome = analyzeNativeSvg(source, targetWidthMm, SAMPLING_PRECISION, { native, expandStrokeToFill: true });
  if (outcome instanceof NativeSvgGeometry) {
    return [
      outcome.clippedShapes.map((item) => ({ poly: item.geometry, color: item.color })),
      outcome.scaleFactor,
      outcome.bbox,
    ];
  }
  // Only explicit whole-document fallback may select the legacy parser.
  const [shapes, scaleFactor, bbox] = await withOpenCv((cv) =>
    parseSurfaceLegacySvg(source, targetWidthMm, { cv, callerDepth }));
  return [shapes, scaleFactor, bbox];
}

async function renderVectorSurfaceArtwork(
  sourcePath: string, footprint: SurfaceFootprint, placement: SurfacePlacement, threads: number,
): Promise<string> {
  const svg = await readFileBytes(sourcePath);
  const native = await loadNativeModule(threads);
  // render_surface_artwork, _render_vector_surface_artwork and parse_svg_geometry are active upstream.
  const [shapes, , bounds] = await parseSvgGeometry(svg, footprint.bounds_width_mm, native, 3);
  const sourceWidth = bounds[2]!;
  const sourceHeight = bounds[3]!;
  if (sourceWidth <= 0.0 || sourceHeight <= 0.0) {
    throw new ModelSurfaceError("Surface artwork SVG has invalid bounds.");
  }

  const insetMm = placement.mode === EdgeMode.INSET ? pyMax(0.0, placement.inset_mm) : 0.0;
  const availableWidth = pyMax(1e-9, footprint.bounds_width_mm - insetMm * 2.0);
  const availableHeight = pyMax(1e-9, footprint.bounds_height_mm - insetMm * 2.0);
  const artworkScale = computeArtworkScale(sourceWidth, sourceHeight, availableWidth, availableHeight, placement);

  const footprintGeometry = footprintGeometryOf(footprint);
  const transformedShapes: [Polygon | MultiPolygon, [number, number, number]][] = [];
  for (const item of shapes) {
    let geometry = item.poly;
    if (geometry === undefined || geometry === null || geometry.isEmpty) continue;
    geometry = translate(geometry, -sourceWidth / 2.0, -sourceHeight / 2.0);
    geometry = scale(geometry, artworkScale, artworkScale, [0.0, 0.0]);
    if (placement.rotation_deg !== 0) {
      // SVG coordinates are Y-down, while Shapely rotation is Y-up.
      geometry = rotate(geometry, -placement.rotation_deg, [0.0, 0.0]);
    }
    geometry = translate(
      geometry,
      footprint.bounds_width_mm / 2.0 + placement.offset_x_mm,
      footprint.bounds_height_mm / 2.0 - placement.offset_y_mm,
    );
    const clipped = extractPolygonalGeometry(makeValidIfNeeded(geometry.intersection(footprintGeometry)));
    if (clipped === null || clipped.isEmpty) continue;
    const color = Array.from(item.color).slice(0, 3)
      .map((channel) => Math.max(0, Math.min(255, Math.trunc(requireFinite(channel))))) as [number, number, number];
    transformedShapes.push([clipped, color]);
  }

  if (transformedShapes.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_ARTWORK_NO_OVERLAP);

  return writeFile(
    writeFlattenedSvg(footprint.bounds_width_mm, footprint.bounds_height_mm, transformedShapes),
    ".svg",
  );
}

function footprintGeometryOf(footprint: SurfaceFootprint): Polygon | MultiPolygon {
  const [minX] = footprint.bounds_min;
  const [, maxY] = footprint.bounds_max;
  const toSvgRing = (ring: readonly Vec2[]): [number, number][] =>
    ring.map(([x, y]) => [x - minX, maxY - y]);
  const geometry = extractPolygonalGeometry(
    makeValidIfNeeded(new Polygon(toSvgRing(footprint.outer), footprint.holes.map(toSvgRing))),
  );
  if (geometry === null || geometry.isEmpty) throw new ModelSurfaceError("Surface footprint geometry is invalid.");
  return geometry;
}

function extractPolygonalGeometry(geometry: Geometry | null): Polygon | MultiPolygon | null {
  if (geometry === null || geometry.isEmpty) return null;
  if (geometry instanceof Polygon || geometry instanceof MultiPolygon) return geometry;
  const parts = "geoms" in geometry ? (geometry.geoms as readonly Geometry[]) : [];
  const polygons = parts.filter(
    (part): part is Polygon | MultiPolygon =>
      (part instanceof Polygon || part instanceof MultiPolygon) && !part.isEmpty,
  );
  if (polygons.length === 0) return null;
  const flattened: Polygon[] = [];
  for (const part of polygons) {
    if (part instanceof Polygon) flattened.push(part);
    else flattened.push(...part.geoms.filter((polygon) => !polygon.isEmpty));
  }
  if (flattened.length === 0) return null;
  return flattened.length === 1 ? flattened[0]! : new MultiPolygon(flattened);
}

/** The file of `ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)`. */
function writeFlattenedSvg(
  widthMm: number, heightMm: number, shapes: readonly [Polygon | MultiPolygon, readonly number[]][],
): Uint8Array {
  registerNamespace("", SVG_NAMESPACE);
  const root = new Element(`{${SVG_NAMESPACE}}svg`, new Map([
    ["width", `${formatSvgNumber(widthMm)}mm`],
    ["height", `${formatSvgNumber(heightMm)}mm`],
    ["viewBox", `0 0 ${formatSvgNumber(widthMm)} ${formatSvgNumber(heightMm)}`],
  ]));
  for (const [geometry, color] of shapes) {
    const pathData = geometryToSvgPathData(geometry);
    if (!pathData) continue;
    subElement(root, `{${SVG_NAMESPACE}}path`, new Map([
      ["d", pathData],
      ["fill", `rgb(${color[0]},${color[1]},${color[2]})`],
      ["fill-rule", "evenodd"],
    ]));
  }
  return writeXml(root);
}

function geometryToSvgPathData(geometry: Polygon | MultiPolygon): string {
  const polygons = geometry instanceof Polygon ? [geometry] : [...geometry.geoms];
  const commands: string[] = [];
  for (const polygon of polygons) {
    if (!(polygon instanceof Polygon) || polygon.isEmpty) continue;
    for (const ring of [polygon.exterior, ...polygon.interiors]) {
      const coordinates = ring.coords;
      if (coordinates.length < 4) continue;
      const points = coordinates.slice(0, -1);
      const [firstX, firstY] = points[0]!;
      commands.push(`M${formatSvgNumber(firstX)} ${formatSvgNumber(firstY)}`);
      for (const [x, y] of points.slice(1)) commands.push(`L${formatSvgNumber(x)} ${formatSvgNumber(y)}`);
      commands.push("Z");
    }
  }
  return commands.join("");
}

/** `f"{value:.6f}".rstrip("0").rstrip(".")`, with "0" for "" and "-0". */
function formatSvgNumber(value: number): string {
  const formatted = formatFixed(value, 6).replace(/0+$/, "").replace(/\.+$/, "");
  return formatted === "" || formatted === "-0" ? "0" : formatted;
}

function placeSourceOnCanvas(
  source: Image, widthPx: number, heightPx: number, pixelsPerMm: number, placement: SurfacePlacement,
): Image {
  const canvas = Image.new("RGBA", widthPx, heightPx, [0, 0, 0, 0]);
  const insetPx = placement.mode === EdgeMode.INSET ? Math.max(0, roundToInt(placement.inset_mm * pixelsPerMm)) : 0;
  const availableWidth = Math.max(1, widthPx - insetPx * 2);
  const availableHeight = Math.max(1, heightPx - insetPx * 2);
  const [targetWidth, targetHeight] = placedArtworkSize(
    source.width, source.height, availableWidth, availableHeight, placement,
  );

  let artwork = source.resize(targetWidth, targetHeight, "LANCZOS");
  if (placement.rotation_deg !== 0) {
    // Pillow's rotate(): a NaN or infinite angle gives a NaN output size, and math.ceil() of it raises.
    // lib/pillow_image.ts does not check this.
    if (!Number.isFinite(placement.rotation_deg)) throw new ValueError("cannot convert float NaN to integer");
    artwork = artwork.rotateBicubicExpand(placement.rotation_deg);
  }

  const xPx = roundToInt((widthPx - artwork.width) / 2.0 + placement.offset_x_mm * pixelsPerMm);
  const yPx = roundToInt((heightPx - artwork.height) / 2.0 - placement.offset_y_mm * pixelsPerMm);
  alphaCompositeClipped(canvas, artwork, xPx, yPx);
  return canvas;
}

function placedArtworkSize(
  sourceWidth: number, sourceHeight: number, availableWidth: number, availableHeight: number,
  placement: SurfacePlacement,
): [number, number] {
  const artworkScale = computeArtworkScale(sourceWidth, sourceHeight, availableWidth, availableHeight, placement);
  const roundSize = placement.mode === EdgeMode.INSET ? Math.floor : Math.ceil;
  return [
    Math.max(1, roundSize(requireFinite(sourceWidth * artworkScale))),
    Math.max(1, roundSize(requireFinite(sourceHeight * artworkScale))),
  ];
}

/** `_artwork_scale`. */
function computeArtworkScale(
  sourceWidth: number, sourceHeight: number, availableWidth: number, availableHeight: number,
  placement: SurfacePlacement,
): number {
  if (sourceWidth <= 0.0 || sourceHeight <= 0.0) throw new ModelSurfaceError("Surface artwork source has invalid size.");
  const rotationDeg = Number.isFinite(placement.rotation_deg) ? placement.rotation_deg : 0.0;
  const rotationRadians = radians(rotationDeg);
  const cosine = Math.abs(cos(rotationRadians));
  const sine = Math.abs(sin(rotationRadians));
  let fitRatio: number;
  if (placement.mode === EdgeMode.INSET) {
    const rotatedSourceWidth = sourceWidth * cosine + sourceHeight * sine;
    const rotatedSourceHeight = sourceWidth * sine + sourceHeight * cosine;
    fitRatio = pyMin(availableWidth / rotatedSourceWidth, availableHeight / rotatedSourceHeight);
  } else {
    const requiredLocalWidth = availableWidth * cosine + availableHeight * sine;
    const requiredLocalHeight = availableWidth * sine + availableHeight * cosine;
    fitRatio = pyMax(requiredLocalWidth / sourceWidth, requiredLocalHeight / sourceHeight);
  }
  return fitRatio * placement.scale;
}

/** `_alpha_composite_clipped`: changes `canvas`. */
function alphaCompositeClipped(canvas: Image, overlay: Image, xPx: number, yPx: number): void {
  const srcLeft = Math.max(0, -xPx);
  const srcTop = Math.max(0, -yPx);
  const dstLeft = Math.max(0, xPx);
  const dstTop = Math.max(0, yPx);
  const width = Math.min(overlay.width - srcLeft, canvas.width - dstLeft);
  const height = Math.min(overlay.height - srcTop, canvas.height - dstTop);
  if (width <= 0 || height <= 0) return;
  const cropped = overlay.crop([srcLeft, srcTop, srcLeft + width, srcTop + height]);
  canvas.alphaCompositeInPlace(cropped, dstLeft, dstTop);
}

function footprintMask(footprint: SurfaceFootprint, widthPx: number, heightPx: number): Image {
  const [minX, minY] = footprint.bounds_min;
  const [maxX, maxY] = footprint.bounds_max;
  const scaleX = widthPx / pyMax(maxX - minX, 1e-9);
  const scaleY = heightPx / pyMax(maxY - minY, 1e-9);
  const toPx = ([x, y]: Vec2): Point => [roundToInt((x - minX) * scaleX), roundToInt((maxY - y) * scaleY)];

  const mask = Image.new("L", widthPx, heightPx, 0);
  const draw = new ImageDraw(mask);
  draw.polygon(footprint.outer.map(toPx), 255);
  for (const hole of footprint.holes) draw.polygon(hole.map(toPx), 0);
  return mask;
}
