// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The analytic SVG GLB preview of core/pipeline/vector_glb_preview.py (the quick path that
// api/routers/converter/async_glb.py uses for every vector preview): load_vector_quick_preview_source,
// build_vector_quick_preview_parts and export_vector_quick_preview_glb @ e31d78c8. The buffer postprocessor is in
// vector_glb_buffers.ts. Also _vector_backing_rgba of async_glb.
//
// Not ported: prepared_raw_footprint (only faster: the backing outline from the parse cache); the V1 and V2 exporters and the scene-reuse exporter (no product caller in the Web).
// A polygon that earcut cannot extrude into a watertight prism (for example a hole that touches the shell at a point)
// takes the fallback of _mesh_from_analytic_extrusion: _mesh_from_extrusion_v2 with
// s11_glb_preview._build_color_extruded_mesh_v2 (lumina_kernels rasterize_touched/trace_mask, here
// lib/rasterio_features.ts, and the Manifold 3.5.5 WASM; call
// initManifold() first). Upstream composes several components with CrossSection.compose / Manifold.compose; here
// they are one EvenOdd CrossSection (the same region), so a mask of several components may be triangulated
// differently.

import { getLogger } from "../../api/structured_logging.ts";
import { PrinterConfig } from "../../config/printer_config.ts";
import { AttributeError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors.ts";
import { rint } from "../../lib/np_round.ts";
import { toNumber } from "../../lib/python_json.ts";
import { type Affine, type PolygonRings, rasterize as rioRasterize, shapes as rioShapes } from "../../lib/rasterio_features.ts";
import { distanceTransformIndices } from "../../lib/label.ts";
import { PBRMaterial, Scene, TextureVisuals, Trimesh } from "../../lib/trimesh.ts";
import { exportSceneGlb } from "../../lib/trimesh_gltf.ts";
import { checkWatertight, concatenate, extrudePolygon } from "../../lib/trimesh_ops.ts";
import type { ImageArray } from "../../lib/types.ts";
import {
  GEOSException, type Geometry, type MaybeGeometry, MultiPolygon, Polygon, ShapelyError, box, getNumCoordinates, makeValid,
  scale as shapelyScale, translate as shapelyTranslate, withSTRtree,
} from "../../wasm/geos.ts";
import { type Manifold, extrudeContours } from "../../wasm/manifold.ts";
import type { OpenCV } from "../../wasm/opencv.ts";
import type { NativeSvgModule } from "../native_svg_adapter.ts";
import type { SvgCoordinateDomain } from "../svg_coordinate_domain.ts";
import { checkTaskCancelled } from "../task_cancellation.ts";
import { loadParseClipCacheArtifactByProvenance } from "../vector_engine/parse_clip_cache.ts";
import { type RoiMask, rasterizeGeometryRoiMask } from "../vector_engine/raster_roi.ts";
import { prepareFootprint, safeUnionGeometries } from "../vector_structure.ts";
import { NotPortedError } from "./not_ported.ts";
import { PREVIEW_CANVAS_BOUNDS_NODE_NAME, buildPreviewCanvasBoundsMesh } from "./s11_glb_preview.ts";
import { optimizeV2GlbBuffers } from "./vector_glb_buffers.ts";

const GLTF_UINT16_MAX_INDEX = 65535;
const UINT16_CHUNK_VERTEX_LIMIT = GLTF_UINT16_MAX_INDEX + 1;
const QUICK_PREVIEW_MAX_BYTES = 64 * 1024 * 1024;
const QUICK_PREVIEW_MAX_SHAPES = 20_000;
const QUICK_PREVIEW_MAX_COORDINATES = 4_000_000;
const QUICK_PREVIEW_MAX_SIMPLIFY_MM = 0.008;
const ANALYTIC_MIN_AREA_MM2 = 1e-12;
const ANALYTIC_TOPOLOGY_FALLBACK_PIXELS_PER_MM = 10.0;
// The fallback logs as upstream's s11_glb_preview kernel does.
const log = getLogger("core.pipeline.s11_glb_preview");

export type VectorPreviewRole = "color" | "backing" | "outline" | "auxiliary";
export type VectorPreviewFallbackReason =
  | "invalid_source" | "source_unavailable" | "byte_limit" | "shape_limit" | "coordinate_limit"
  | "invalid_geometry" | "invalid_bounds" | "invalid_preview_inputs" | "canvas_mismatch"
  | "component_mask_mismatch" | "classification_failed" | "color_group_limit"
  | "incomplete_coverage" | "no_color_geometry";
export type OnFallback = ((reason: VectorPreviewFallbackReason) => void) | null | undefined;
export type Rgba = readonly [number, number, number, number];

/** `VectorQuickPreviewSourceV1`: checked session geometry for the quick preview. */
export interface VectorQuickPreviewSource {
  provenance: string;
  clipped_shapes: readonly Record<string, unknown>[];
  silhouette: Geometry;
  image_vectorizer_bounds: Geometry | null;
  scale_factor: number;
  bbox: readonly [number, number, number, number];
  svg_coordinate_domain: SvgCoordinateDomain | null;
}

/** `VectorPreviewExtrusion`: footprints (mm) extruded from z_min to z_max. */
export interface VectorPreviewExtrusion {
  footprints: readonly Geometry[];
  z_min: number;
  z_max: number;
  footprints_validated?: boolean;
}

/** `VectorPreviewPart`. */
export interface VectorPreviewPart {
  source_name: string;
  export_name: string;
  role: VectorPreviewRole;
  rgba: Rgba;
  is_recolorable: boolean;
  height_key: string | null;
  extrusions: readonly VectorPreviewExtrusion[];
  fallback_mesh: Trimesh | null;
}

const fallback = (onFallback: OnFallback, reason: VectorPreviewFallbackReason): null => {
  onFallback?.(reason);
  return null;
};

const isShapelyError = (error: unknown): boolean =>
  [ShapelyError, ValueError, PyTypeError, AttributeError].some((type) => error instanceof type);

// ---------------------------------------------------------------- source

function validateQuickPreviewGeometry(geometry: unknown): [Geometry, number] | null {
  if (!(geometry instanceof Polygon || geometry instanceof MultiPolygon)) return null;
  if (geometry.isEmpty || !geometry.isValid) return null;
  if (!geometry.bounds.every(Number.isFinite)) return null;
  return [geometry, getNumCoordinates(geometry)];
}

/**
 * `load_vector_quick_preview_source` of the bytes of a parse/clip cache file (upstream reads a path; null bytes are
 * an unavailable file). `expectedProvenance` comes from the session's preview cache.
 */
export function loadVectorQuickPreviewSource(
  bytes: Uint8Array | null | undefined,
  options: {
    expectedProvenance: string; native: NativeSvgModule | null; maxBytes?: number; maxShapes?: number;
    maxCoordinates?: number; onFallback?: OnFallback;
  },
): VectorQuickPreviewSource | null {
  const {
    expectedProvenance, native, maxBytes = QUICK_PREVIEW_MAX_BYTES, maxShapes = QUICK_PREVIEW_MAX_SHAPES,
    maxCoordinates = QUICK_PREVIEW_MAX_COORDINATES, onFallback,
  } = options;
  if (maxBytes <= 0 || maxShapes <= 0 || maxCoordinates <= 0) return fallback(onFallback, "invalid_source");
  if (bytes === null || bytes === undefined) return fallback(onFallback, "source_unavailable");
  if (bytes.length > maxBytes) return fallback(onFallback, "byte_limit");
  let entry;
  try {
    entry = loadParseClipCacheArtifactByProvenance(bytes, expectedProvenance, native, { includeShapeData: false });
  } catch (error) {
    if (isShapelyError(error)) return fallback(onFallback, "invalid_geometry");
    throw error;
  }
  if (entry === null) return fallback(onFallback, "invalid_source");
  const clipped = entry.clipped_shapes;
  if (!Array.isArray(clipped)) return fallback(onFallback, "invalid_source");
  if (clipped.length > maxShapes) return fallback(onFallback, "shape_limit");

  let coordinates = 0;
  for (const item of clipped) {
    const validated = validateQuickPreviewGeometry(item.geometry);
    if (validated === null) return fallback(onFallback, "invalid_geometry");
    coordinates += validated[1];
    if (coordinates > maxCoordinates) return fallback(onFallback, "coordinate_limit");
  }
  const silhouette = validateQuickPreviewGeometry(entry.silhouette);
  if (silhouette === null) return fallback(onFallback, "invalid_geometry");
  coordinates += silhouette[1];
  let imageBounds: Geometry | null = entry.image_vectorizer_bounds ?? null;
  if (imageBounds !== null) {
    const result = validateQuickPreviewGeometry(imageBounds);
    if (result === null) return fallback(onFallback, "invalid_geometry");
    imageBounds = result[0];
    coordinates += result[1];
  }
  if (coordinates > maxCoordinates) return fallback(onFallback, "coordinate_limit");

  const scaleFactor = Number(entry.scale_factor);
  const bbox = Array.isArray(entry.bbox) ? entry.bbox.map(Number) : [];
  if (
    typeof entry.scale_factor !== "number" || !Number.isFinite(scaleFactor) || scaleFactor <= 0
    || bbox.length !== 4 || !bbox.every(Number.isFinite) || bbox[2]! <= 0 || bbox[3]! <= 0
  ) return fallback(onFallback, "invalid_bounds");

  return {
    provenance: expectedProvenance,
    clipped_shapes: [...clipped],
    silhouette: silhouette[0],
    image_vectorizer_bounds: imageBounds,
    scale_factor: scaleFactor,
    bbox: [bbox[0]!, bbox[1]!, bbox[2]!, bbox[3]!],
    svg_coordinate_domain: entry.svg_coordinate_domain ?? null,
  };
}

// ---------------------------------------------------------------- colours and names

/** `coerce_preview_rgba`: RGBA from 0-1 or 0-255 values, or null. */
export function coercePreviewRgba(value: unknown): Rgba | null {
  if (value === null || value === undefined) return null;
  let values: number[];
  if (typeof value === "number") values = [value];
  else if (Array.isArray(value) || ArrayBuffer.isView(value)) values = Array.from(value as ArrayLike<unknown>, (v) => toNumber(v));
  else return null;
  if (values.some((v) => typeof v !== "number")) return null;
  if (values.length < 3) return null;
  // rgba.max(initial=0.0): NaN propagates, and NaN <= 1 is false.
  const max = values.reduce((a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : Math.max(a, b)), 0);
  if (max <= 1.0) values = values.map((v) => v * 255.0);
  if (values.length < 4) values = [...values.slice(0, 3), 255.0];
  // np.clip(..., 0, 255).astype(np.uint8): NaN stays NaN and becomes 0.
  const safe = values.slice(0, 4).map((v) => (Number.isNaN(v) ? 0 : Math.trunc(Math.min(255, Math.max(0, v)))));
  return [safe[0]!, safe[1]!, safe[2]!, safe[3]!];
}

const hex2 = (value: number): string => value.toString(16).padStart(2, "0");

/** `make_vector_glb_export_name`: a frontend-compatible geometry name, reserved in `seenNames`. */
export function makeVectorGlbExportName(
  sourceName: string, role: VectorPreviewRole, rgba: Rgba, seenNames: Set<string>,
): string {
  const base = role === "color" ? `color_${hex2(rgba[0])}${hex2(rgba[1])}${hex2(rgba[2])}`
    : role === "backing" ? "backing_plate"
      : role === "outline" ? "Outline"
        : String(sourceName || "auxiliary");
  let candidate = base;
  for (let suffix = 1; seenNames.has(candidate); suffix += 1) candidate = `${base}_${suffix}`;
  seenNames.add(candidate);
  return candidate;
}

/** `int(value)` for the backing colour index; null where Python raises. */
function intOrNull(value: unknown): number | null {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) return Number.parseInt(value, 10);
  return null;
}

/** A Python dict lookup on a Map (keys keep their type) or a plain object (string keys). */
function lookup(mapping: unknown, key: unknown): unknown {
  if (mapping instanceof Map) return mapping.get(key);
  if (mapping !== null && typeof mapping === "object" && typeof key === "string") {
    return Object.hasOwn(mapping, key) ? (mapping as Record<string, unknown>)[key] : undefined;
  }
  return undefined;
}

/** `_vector_backing_rgba` of api/routers/converter/async_glb.py: the colour of the backing plate. */
export function vectorBackingRgba(cache: Record<string, unknown>): Rgba {
  const previewColors = cache.preview_colors instanceof Map
    || (cache.preview_colors !== null && typeof cache.preview_colors === "object" && !Array.isArray(cache.preview_colors))
    ? cache.preview_colors : new Map();
  const backingIndex = intOrNull(cache.backing_color_id || 0) ?? 0;
  const slotNames = cache.slot_names;
  let slotName: unknown = null;
  if (Array.isArray(slotNames) && backingIndex >= 0 && backingIndex < slotNames.length) slotName = slotNames[backingIndex];
  for (const key of ["Board", backingIndex, String(backingIndex), slotName]) {
    if (key === null || key === undefined) continue;
    const rgba = coercePreviewRgba(lookup(previewColors, key));
    if (rgba !== null) return rgba;
  }
  const colorConf = cache.color_conf;
  const colorPreview = colorConf !== null && typeof colorConf === "object" ? lookup(colorConf, "preview") : undefined;
  if (colorPreview !== null && typeof colorPreview === "object") {
    for (const key of [backingIndex, String(backingIndex), slotName]) {
      const rgba = coercePreviewRgba(lookup(colorPreview, key));
      if (rgba !== null) return rgba;
    }
  }
  return [255, 255, 255, 255];
}

// ---------------------------------------------------------------- geometry helpers

/** `_valid_geometry`: repaired when invalid; null when missing or empty. */
function validGeometry(geometry: MaybeGeometry | undefined): Geometry | null {
  if (geometry === null || geometry === undefined || geometry.isEmpty) return null;
  let result: Geometry = geometry;
  try {
    if (!result.isValid) result = makeValid(result);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof AttributeError) return null;
    throw error;
  }
  return result.isEmpty ? null : result;
}

/** `_polygon_components`: the polygons of a geometry, in order. */
function polygonComponents(geometry: MaybeGeometry | undefined): Polygon[] {
  if (geometry instanceof Polygon) return [geometry];
  const parts = (geometry as { geoms?: readonly Geometry[] } | null | undefined)?.geoms ?? [];
  return parts.flatMap((part) => polygonComponents(part));
}

function scaledGeometryMm(geometry: Geometry, scaleFactor: number): Geometry | null {
  return validGeometry(shapelyScale(geometry, scaleFactor, scaleFactor, [0, 0]));
}

/** `_screen_geometry_to_preview_world_y`: SVG Y (down) to preview Y (up). */
function screenGeometryToPreviewWorldY(geometry: MaybeGeometry, canvasHeightMm: number): Geometry | null {
  const prepared = validGeometry(geometry);
  if (prepared === null || !Number.isFinite(canvasHeightMm) || canvasHeightMm <= 0) return null;
  const flipped = shapelyScale(prepared, 1.0, -1.0, [0, 0]);
  return validGeometry(shapelyTranslate(flipped, 0, canvasHeightMm));
}

function isSubpixelGeometry(geometry: Geometry, coordScale: number): boolean {
  const pixelArea = Math.abs(geometry.area) * coordScale ** 2;
  return Number.isFinite(pixelArea) && pixelArea <= 1.0;
}

const roiWidth = (roi: RoiMask): number => roi.x1 - roi.x0;
const roiHeight = (roi: RoiMask): number => roi.y1 - roi.y0;
const anyOf = (mask: Uint8Array): boolean => mask.some((value) => value !== 0);

function isPreviewSliver(component: Polygon, coordScale: number, footprint: Uint8Array, interior: Uint8Array): boolean {
  return isSubpixelGeometry(component, coordScale)
    || (anyOf(footprint) && !anyOf(interior) && component.buffer(-1.0 / coordScale).isEmpty);
}

/** `_interior_preview_mask`: pixels whose four neighbours are all set (outside counts as unset). */
function interiorPreviewMask(mask: Uint8Array, height: number, width: number): Uint8Array {
  const out = new Uint8Array(height * width);
  if (height < 3 || width < 3) return out;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      out[i] = mask[i] && y > 0 && mask[i - width] && y < height - 1 && mask[i + width]
        && x > 0 && mask[i - 1] && x < width - 1 && mask[i + 1] ? 1 : 0;
    }
  }
  return out;
}

/** `_dominant_preview_code`: the most frequent code, the smallest of equally frequent ones. */
function dominantPreviewCode(codes: Iterable<number>): number | null {
  const counts = new Map<number, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  let best: number | null = null;
  let bestCount = 0;
  for (const code of [...counts.keys()].sort((a, b) => a - b)) {
    if (counts.get(code)! > bestCount) [best, bestCount] = [code, counts.get(code)!];
  }
  return best;
}

function* selected(codes: Uint32Array, mask: Uint8Array): Generator<number> {
  for (let i = 0; i < codes.length; i += 1) if (mask[i]) yield codes[i]!;
}

/** `_preview_rgb_codes` of the ROI of an RGB image: r << 16 | g << 8 | b. */
function previewRgbCodes(image: ImageArray, roi: RoiMask): Uint32Array {
  const [w, h] = [roiWidth(roi), roiHeight(roi)];
  const out = new Uint32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const at = ((roi.y0 + y) * image.width + roi.x0 + x) * 3;
      out[y * w + x] = (image.data[at]! << 16) | (image.data[at + 1]! << 8) | image.data[at + 2]!;
    }
  }
  return out;
}

const rgbFromCode = (code: number): [number, number, number] => [(code >> 16) & 0xff, (code >> 8) & 0xff, code & 0xff];

/** `np.nextafter(value, ±inf)`. */
function nextAfter(value: number, direction: number): number {
  if (Number.isNaN(value) || value === direction) return value;
  if (value === 0) return direction > 0 ? Number.MIN_VALUE : -Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  let bits = view.getBigUint64(0);
  bits += (value < direction) === (value > 0) ? 1n : -1n;
  view.setBigUint64(0, bits);
  return view.getFloat64(0);
}

/** `_propagate_preview_codes`: every pixel takes the code of its nearest seed pixel. */
function propagatePreviewCodes(codes: Uint32Array, seed: Uint8Array, height: number, width: number): Uint32Array | null {
  if (!anyOf(seed)) return null;
  const notSeed = seed.map((v) => (v ? 0 : 1));
  const nearest = distanceTransformIndices(notSeed, height, width);
  const size = height * width;
  const out = new Uint32Array(size);
  for (let i = 0; i < size; i += 1) out[i] = codes[nearest[i]! * width + nearest[size + i]!]!;
  return out;
}

/** `_polygonize_preview_classification`: the pixel class, clipped to the smooth source polygon. */
function polygonizePreviewClassification(
  mask: Uint8Array, height: number, width: number, component: Polygon, xOffset: number, yOffset: number,
  coordScale: number,
): Polygon[] | null {
  if (!anyOf(mask)) return [];
  const pixelGeometries = rioShapes(mask, width, height, { mask, connectivity: 4 })
    .filter((item) => Math.trunc(item.value) === 1)
    .map((item) => new Polygon(item.rings[0]!, item.rings.slice(1)));
  if (pixelGeometries.length === 0) return null;
  try {
    const pixelGeometry = validGeometry(
      safeUnionGeometries(pixelGeometries, { context: "glb_preview_pixels", polygonalOnly: true }));
    if (pixelGeometry === null) return null;
    const sourceGeometry = shapelyTranslate(
      shapelyScale(pixelGeometry, 1.0 / coordScale, 1.0 / coordScale, [0, 0]), xOffset / coordScale, yOffset / coordScale,
    );
    return polygonComponents(validGeometry(sourceGeometry.intersection(component)));
  } catch (error) {
    if ([ValueError, PyTypeError, AttributeError, GEOSException].some((type) => error instanceof type)) return null;
    throw error;
  }
}

/** `_remaining_pixels_touch_source`: every solid pixel no contour explained touches a source polygon. */
function remainingPixelsTouchSource(
  remaining: Uint8Array, height: number, width: number, sourcePolygons: Polygon[], coordScale: number,
): boolean {
  const rows: number[] = [];
  for (let y = 0; y < height; y += 1) if (remaining.subarray(y * width, (y + 1) * width).some((v) => v)) rows.push(y);
  if (rows.length === 0) return true;
  return withSTRtree(sourcePolygons, (tree) => {
    for (const row of rows) {
      checkTaskCancelled();
      const cols: number[] = [];
      for (let x = 0; x < width; x += 1) if (remaining[row * width + x]) cols.push(x);
      const cells = cols.map((col) => box(
        nextAfter(col / coordScale, -Infinity), nextAfter(row / coordScale, -Infinity),
        nextAfter((col + 1) / coordScale, Infinity), nextAfter((row + 1) / coordScale, Infinity),
      ));
      const { distance } = tree.queryNearest(cells, { allMatches: false, maxDistance: 1.0 / coordScale });
      if (distance.length !== cols.length || distance.some((d) => d !== 0)) return false;
    }
    return true;
  });
}

/** `_simplify_quick_preview_polygons`: display-only simplification within a bound. */
function simplifyQuickPreviewPolygons(polygons: Polygon[], toleranceMm: number): Polygon[] {
  if (!Number.isFinite(toleranceMm) || toleranceMm <= 0) return polygons;
  const out: Polygon[] = [];
  for (const polygon of polygons) {
    let simplified: Geometry | null;
    try {
      simplified = validGeometry(polygon.simplify(toleranceMm, true));
    } catch (error) {
      if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof AttributeError)) throw error;
      simplified = null;
    }
    const components = polygonComponents(simplified);
    out.push(...(components.length > 0 ? components : [polygon]));
  }
  return out;
}

// ---------------------------------------------------------------- parts

export interface QuickPreviewRenderInputs {
  matched_rgb: unknown;
  height_identity_rgb: unknown;
  mask_solid: unknown;
  backing_rgba: Rgba;
  backing_thickness_mm: unknown;
  max_color_groups?: number;
}

const isImage = (value: unknown, channels: number): value is ImageArray =>
  value !== null && typeof value === "object" && (value as ImageArray).data instanceof Uint8Array
  && (value as ImageArray).channels === channels;

/**
 * `build_vector_quick_preview_parts`: the smooth SVG footprints grouped by display colour and height identity, the
 * backing plate and the canvas anchor. Null (after `onFallback`) when the preview grid and the geometry disagree.
 */
export function buildVectorQuickPreviewParts(
  source: VectorQuickPreviewSource, inputs: QuickPreviewRenderInputs, cv: OpenCV, onFallback?: OnFallback,
): VectorPreviewPart[] | null {
  const display = inputs.matched_rgb;
  const identity = inputs.height_identity_rgb ?? null;
  const solid = inputs.mask_solid;
  const maxColorGroups = inputs.max_color_groups ?? 128;
  if (
    identity === null || !isImage(display, 3) || !isImage(identity, 3) || identity.height !== display.height
    || identity.width !== display.width || !isImage(solid, 1) || solid.height !== display.height
    || solid.width !== display.width || !(maxColorGroups > 0)
  ) return fallback(onFallback, "invalid_preview_inputs");

  const realWidth = source.bbox[2];
  const realHeight = source.bbox[3];
  if (realWidth <= 0 || realHeight <= 0) return fallback(onFallback, "invalid_bounds");
  const { height, width } = display;
  const coordScale = width / realWidth;
  const pixelsPerMm = coordScale / source.scale_factor;
  const canvasHeightMm = realHeight * source.scale_factor;
  if (!Number.isFinite(pixelsPerMm) || pixelsPerMm <= 0) return fallback(onFallback, "invalid_bounds");
  const simplifyToleranceMm = Math.min(QUICK_PREVIEW_MAX_SIMPLIFY_MM, 0.5 / pixelsPerMm);
  const expectedHeight = Math.max(1, rint(realHeight * coordScale));
  if (Math.abs(expectedHeight - height) > 1) return fallback(onFallback, "canvas_mismatch");

  const grouped = new Map<string, { display: [number, number, number]; height: [number, number, number]; footprints: Polygon[] }>();
  const solidMask = solid.data.map((v) => (v ? 1 : 0));
  const remainingSolid = solidMask.slice();
  const sourceSupport: Polygon[] = [];
  const minSourceArea = ANALYTIC_MIN_AREA_MM2 / source.scale_factor / source.scale_factor;
  for (const item of source.clipped_shapes) {
    checkTaskCancelled();
    const geometry = item !== null && typeof item === "object" ? item.geometry : undefined;
    if (!(geometry instanceof Polygon || geometry instanceof MultiPolygon)) return fallback(onFallback, "invalid_geometry");
    for (const component of polygonComponents(geometry)) {
      if (component.area <= minSourceArea) {
        sourceSupport.push(component);
        continue;
      }
      const roi = rasterizeGeometryRoiMask(cv, component, height, width, coordScale);
      if (roi === null) {
        if (isSubpixelGeometry(component, coordScale)) continue;
        return fallback(onFallback, "component_mask_mismatch");
      }
      const [rw, rh] = [roiWidth(roi), roiHeight(roi)];
      const size = rw * rh;
      const componentMask = roi.mask;
      const componentInterior = interiorPreviewMask(componentMask, rh, rw);
      const solidRoi = new Uint8Array(size);
      for (let y = 0; y < rh; y += 1) {
        for (let x = 0; x < rw; x += 1) solidRoi[y * rw + x] = solidMask[(roi.y0 + y) * width + roi.x0 + x]!;
      }
      const effective = componentMask.map((v, i) => v & solidRoi[i]!);
      if (!anyOf(effective)) {
        if (isPreviewSliver(component, coordScale, componentMask, componentInterior)) continue;
        return fallback(onFallback, "component_mask_mismatch");
      }
      const displayCodes = previewRgbCodes(display, roi);
      const heightCodes = previewRgbCodes(identity, roi);
      const interior = effective.map((v, i) => v & componentInterior[i]!);
      const identitySample = anyOf(interior) ? interior : effective;
      const dominantHeight = dominantPreviewCode(selected(heightCodes, identitySample));
      if (dominantHeight === null) return fallback(onFallback, "classification_failed");
      const ownedEffective = effective.map((v, i) => (v && heightCodes[i] === dominantHeight ? 1 : 0));
      const ownedInterior = interior.map((v, i) => (v && heightCodes[i] === dominantHeight ? 1 : 0));
      const hasOwnedInterior = anyOf(ownedInterior);
      const displaySample = hasOwnedInterior ? ownedInterior : ownedEffective;
      if (!anyOf(displaySample)) return fallback(onFallback, "classification_failed");
      const hasInteriorSolidHole = componentInterior.some((v, i) => v && !solidRoi[i]);
      let uniqueDisplayCodes: number[];
      if (hasOwnedInterior) {
        uniqueDisplayCodes = [...new Set(selected(displayCodes, displaySample))].sort((a, b) => a - b);
      } else {
        const dominantDisplay = dominantPreviewCode(selected(displayCodes, displaySample));
        if (dominantDisplay === null) return fallback(onFallback, "classification_failed");
        uniqueDisplayCodes = [dominantDisplay];
      }
      const preserveEntireComponent = uniqueDisplayCodes.length === 1 && !hasInteriorSolidHole;
      const classificationTarget = hasInteriorSolidHole ? effective : componentMask;
      let propagated: Uint32Array | null = null;
      if (!preserveEntireComponent) {
        propagated = propagatePreviewCodes(displayCodes, displaySample, rh, rw);
        if (propagated === null) return fallback(onFallback, "classification_failed");
      }
      const classifiedSourceComponents: Polygon[] = [];
      for (const displayCode of uniqueDisplayCodes) {
        let sourceComponents: Polygon[];
        if (preserveEntireComponent) {
          sourceComponents = [component];
        } else {
          const classMask = classificationTarget.map((v, i) => (v && propagated![i] === displayCode ? 1 : 0));
          const result = polygonizePreviewClassification(classMask, rh, rw, component, roi.x0, roi.y0, coordScale);
          if (result === null) return fallback(onFallback, "classification_failed");
          if (result.length === 0) return fallback(onFallback, "incomplete_coverage");
          sourceComponents = result;
        }
        const scaledComponents: Polygon[] = [];
        for (const sourceComponent of sourceComponents) {
          const mm = scaledGeometryMm(sourceComponent, source.scale_factor);
          const scaled = mm === null ? null : screenGeometryToPreviewWorldY(mm, canvasHeightMm);
          const emitted = simplifyQuickPreviewPolygons(polygonComponents(scaled), simplifyToleranceMm);
          if (emitted.length === 0) {
            // A repaired narrow stroke can collapse to a line; only its own pixels are explained.
            if (scaled !== null && preserveEntireComponent
              && isPreviewSliver(component, coordScale, componentMask, componentInterior)) {
              sourceSupport.push(component);
              continue;
            }
            return fallback(onFallback, "incomplete_coverage");
          }
          scaledComponents.push(...emitted);
          classifiedSourceComponents.push(sourceComponent);
        }
        if (scaledComponents.length === 0) continue;
        const displayRgb = rgbFromCode(displayCode);
        const heightRgb = rgbFromCode(dominantHeight);
        const key = `${displayRgb.join()}|${heightRgb.join()}`;
        if (!grouped.has(key)) grouped.set(key, { display: displayRgb, height: heightRgb, footprints: [] });
        grouped.get(key)!.footprints.push(...scaledComponents);
        if (grouped.size > Math.trunc(maxColorGroups)) return fallback(onFallback, "color_group_limit");
      }
      if (classifiedSourceComponents.length === 0) continue;
      if (!hasInteriorSolidHole && !preserveEntireComponent) {
        let missingArea: number;
        try {
          const coverage = validGeometry(safeUnionGeometries(classifiedSourceComponents, {
            context: "glb_preview_coverage", polygonalOnly: true,
          }));
          missingArea = coverage !== null ? component.difference(coverage).area : component.area;
        } catch (error) {
          if ([ValueError, PyTypeError, AttributeError, GEOSException].some((type) => error instanceof type)) {
            return fallback(onFallback, "incomplete_coverage");
          }
          throw error;
        }
        if (missingArea > Math.max(1e-12, component.area * 1e-9)) return fallback(onFallback, "incomplete_coverage");
      }
      for (let y = 0; y < rh; y += 1) {
        for (let x = 0; x < rw; x += 1) if (componentMask[y * rw + x]) remainingSolid[(roi.y0 + y) * width + roi.x0 + x] = 0;
      }
      sourceSupport.push(...classifiedSourceComponents);
    }
  }

  if (grouped.size === 0) return fallback(onFallback, "no_color_geometry");
  if (!remainingPixelsTouchSource(remainingSolid, height, width, sourceSupport, coordScale)) {
    return fallback(onFallback, "component_mask_mismatch");
  }

  let colorShellHeight = Number(PrinterConfig.LAYER_HEIGHT);
  if (!Number.isFinite(colorShellHeight) || colorShellHeight <= 0) colorShellHeight = 0.08;

  const seenNames = new Set<string>();
  const parts: VectorPreviewPart[] = [];
  for (const { display: displayRgb, height: heightRgb, footprints } of grouped.values()) {
    const rgba: Rgba = [...displayRgb, 255];
    const exportName = makeVectorGlbExportName(displayRgb.map(hex2).join(""), "color", rgba, seenNames);
    parts.push({
      source_name: exportName, export_name: exportName, role: "color", rgba, is_recolorable: true,
      height_key: heightRgb.map(hex2).join(""),
      extrusions: footprints.map((footprint) => ({ footprints: [footprint], z_min: 0.0, z_max: colorShellHeight })),
      fallback_mesh: null,
    });
  }

  // _visible_backing_footprint
  const silhouette = validGeometry(source.silhouette);
  const sourceUnitsPerUnit = source.svg_coordinate_domain !== null ? source.svg_coordinate_domain.sourceUnitsPerUnit : 1.0;
  const visibleBacking = silhouette === null ? null : prepareFootprint(silhouette, source.scale_factor, sourceUnitsPerUnit);
  const backing = screenGeometryToPreviewWorldY(visibleBacking, canvasHeightMm);
  if (backing !== null) {
    const thickness = typeof inputs.backing_thickness_mm === "number" ? inputs.backing_thickness_mm : NaN;
    // max(float(thickness), shell): Python's max keeps the first of a NaN pair.
    const backingHeight = typeof inputs.backing_thickness_mm !== "number" ? colorShellHeight
      : colorShellHeight > thickness ? colorShellHeight : thickness;
    parts.push({
      source_name: "Board",
      export_name: makeVectorGlbExportName("Board", "backing", inputs.backing_rgba, seenNames),
      role: "backing", rgba: inputs.backing_rgba, is_recolorable: false, height_key: null,
      extrusions: [{ footprints: [backing], z_min: 0.0, z_max: backingHeight }],
      fallback_mesh: null,
    });
  }

  const anchor = buildPreviewCanvasAnchorPart(source, canvasHeightMm)
    ?? buildFullCanvasAnchorPart(realWidth, realHeight, source.scale_factor);
  if (anchor !== null) parts.push(anchor);
  return parts;
}

function anchorPart(mesh: Trimesh): VectorPreviewPart {
  return {
    source_name: PREVIEW_CANVAS_BOUNDS_NODE_NAME, export_name: PREVIEW_CANVAS_BOUNDS_NODE_NAME, role: "auxiliary",
    rgba: [0, 0, 0, 0], is_recolorable: false, height_key: null, extrusions: [], fallback_mesh: mesh,
  };
}

/** `_build_preview_canvas_anchor_part`: the image-vectorizer canvas, for overlay placement. */
function buildPreviewCanvasAnchorPart(source: VectorQuickPreviewSource, screenToWorldCanvasHeightMm: number): VectorPreviewPart | null {
  const canvas = validGeometry(source.image_vectorizer_bounds);
  if (canvas === null) return null;
  const scaleFactor = source.scale_factor || 1.0;
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return null;
  const [minX, minY, maxX, maxY] = canvas.bounds;
  const mesh = buildPreviewCanvasBoundsMesh(maxX - minX, maxY - minY, scaleFactor);
  if (mesh === null) return null;
  if (!Number.isFinite(screenToWorldCanvasHeightMm) || screenToWorldCanvasHeightMm <= 0) return null;
  const anchorY = screenToWorldCanvasHeightMm - maxY * scaleFactor;
  const [dx, dy] = [minX * scaleFactor, anchorY];
  const vertices = mesh.vertices.slice();
  for (let i = 0; i < vertices.length; i += 3) {
    vertices[i] = vertices[i]! + dx;
    vertices[i + 1] = vertices[i + 1]! + dy;
  }
  return anchorPart(new Trimesh(vertices, mesh.faces));
}

/** `_build_full_canvas_anchor_part`: the whole SVG canvas, for documents without image-vectorizer bounds. */
function buildFullCanvasAnchorPart(canvasWidth: number, canvasHeight: number, scaleFactor: number): VectorPreviewPart | null {
  const mesh = buildPreviewCanvasBoundsMesh(canvasWidth, canvasHeight, scaleFactor);
  return mesh === null ? null : anchorPart(mesh);
}

// ---------------------------------------------------------------- meshes

const geometryOnlyCopy = (mesh: Trimesh): Trimesh =>
  new Trimesh(Float64Array.from(mesh.vertices), Uint32Array.from(mesh.faces));

/** `_batch_part_extrusions_for_v2`: footprints grouped by Z range, in order. */
function batchPartExtrusions(part: VectorPreviewPart): VectorPreviewExtrusion[] {
  const grouped = new Map<string, { zMin: number; zMax: number; footprints: Geometry[] }>();
  for (const extrusion of part.extrusions) {
    const key = `${extrusion.z_min}|${extrusion.z_max}`;
    if (!grouped.has(key)) grouped.set(key, { zMin: extrusion.z_min, zMax: extrusion.z_max, footprints: [] });
    grouped.get(key)!.footprints.push(...extrusion.footprints);
  }
  const batched: VectorPreviewExtrusion[] = [];
  for (const { zMin, zMax, footprints } of grouped.values()) {
    const valid = footprints.map((footprint) => validGeometry(footprint)).filter((footprint) => footprint !== null);
    if (valid.length === 0) continue;
    batched.push({ footprints: valid, z_min: zMin, z_max: zMax, footprints_validated: true });
  }
  return batched;
}

const isAnalyticFallbackError = (error: unknown): boolean =>
  !(error instanceof NotPortedError) && [AttributeError, PyTypeError, ValueError, RuntimeError, RangeError]
    .some((type) => error instanceof type);

/**
 * `_mesh_from_extrusion_v2` (without face colours): the footprints rasterized at `pixelsPerMm` (all_touched), the
 * mask extruded by `buildColorExtrudedMeshV2` in pixel units, then scaled to millimetres between zMin and zMax.
 */
function meshFromExtrusionV2(rawFootprints: readonly Geometry[], zMin: number, zMax: number, pixelsPerMm: number): Trimesh {
  const footprints = rawFootprints.map((footprint) => validGeometry(footprint)).filter((g) => g !== null);
  if (footprints.length === 0) throw new RuntimeError("V2 vector GLB extrusion has no valid footprints");
  const bounds = footprints.map((footprint) => footprint.bounds);
  const minx = Math.min(...bounds.map((b) => b[0]));
  const miny = Math.min(...bounds.map((b) => b[1]));
  const maxx = Math.max(...bounds.map((b) => b[2]));
  const maxy = Math.max(...bounds.map((b) => b[3]));
  const width = Math.max(1, Math.ceil((maxx - minx) * pixelsPerMm));
  const height = Math.max(1, Math.ceil((maxy - miny) * pixelsPerMm));
  const transform: Affine = [1.0 / pixelsPerMm, 0, minx, 0, -1.0 / pixelsPerMm, maxy];
  const polygons: PolygonRings[] = footprints.flatMap((footprint) => polygonComponents(footprint)).map((p) => p.rings);
  if (polygons.length === 0) throw new RuntimeError("V2 vector GLB extrusion has no polygonal footprints");
  const mask = rioRasterize(polygons, width, height, transform);
  if (!mask.some((v) => v !== 0)) throw new RuntimeError("V2 vector GLB footprint rasterized to an empty mask");
  const zHeight = zMax - zMin;
  if (zHeight <= 0) throw new RuntimeError("V2 vector GLB extrusion has non-positive height");
  const totalLayers = Math.max(1, rint(zHeight * pixelsPerMm));
  const mesh = buildColorExtrudedMeshV2(mask, width, height, totalLayers);
  if (mesh === null) throw new RuntimeError("V2 vector GLB mesh kernel returned no mesh");
  const vertices = Float64Array.from(mesh.vertices);
  const zScale = zHeight / totalLayers;
  for (let i = 0; i < vertices.length; i += 3) {
    vertices[i] = vertices[i]! * (1.0 / pixelsPerMm) + minx;
    vertices[i + 1] = vertices[i + 1]! * (1.0 / pixelsPerMm) + miny;
    vertices[i + 2] = vertices[i + 2]! * zScale + zMin;
  }
  return new Trimesh(vertices, Uint32Array.from(mesh.faces));
}

/**
 * `s11_glb_preview._build_color_extruded_mesh_v2` without face colours: the 4-connected regions of the mask
 * (rasterio shapes, Y flipped so that image-up is world-up) extruded `totalLayers` high with Manifold, vertices sorted
 * by x, y, z. Null on an empty mask or when Manifold fails.
 */
function buildColorExtrudedMeshV2(mask: Uint8Array, width: number, height: number, totalLayers: number): Trimesh | null {
  if (!mask.some((v) => v !== 0)) return null;
  const components: Float64Array[][] = [];
  try {
    for (const item of rioShapes(mask, width, height, { mask, connectivity: 4 })) {
      if (item.value !== 1) continue;
      const contours: Float64Array[] = [];
      for (const ring of item.rings) {
        let points = ring.length / 2;
        if (points >= 2 && Math.abs(ring[0]! - ring[2 * points - 2]!) <= 1e-8 + 1e-5 * Math.abs(ring[2 * points - 2]!)
          && Math.abs(ring[1]! - ring[2 * points - 1]!) <= 1e-8 + 1e-5 * Math.abs(ring[2 * points - 1]!)) points -= 1;
        if (points < 3) continue;
        const contour = ring.slice(0, 2 * points);
        for (let i = 1; i < contour.length; i += 2) contour[i] = height - contour[i]!;
        contours.push(contour);
      }
      if (contours.length) components.push(contours);
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    log.warning("rasterio.features.shapes failed", {
      event: "glb_kernel_v2_polygonize_failed", error_type: error.name, error_message: error.message,
    });
    return null;
  }
  if (!components.length) return null;

  const owned: Manifold[] = [];
  const meshOf = (solid: Manifold) => {
    const mesh = solid.toMesh();
    const count = mesh.vertProperties.length / mesh.numProp;
    const vertices = new Float64Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      for (let k = 0; k < 3; k += 1) vertices[3 * i + k] = mesh.vertProperties[i * mesh.numProp + k]!;
    }
    return { vertices, faces: mesh.triVerts };
  };
  try {
    let data: { vertices: Float64Array; faces: Uint32Array } | null = null;
    try {
      const combined = extrudeContours(components.flat(), "EvenOdd", totalLayers);
      owned.push(combined);
      if (!combined.isEmpty()) data = meshOf(combined);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      data = null;
    }
    if (data === null) {
      const pieces: { vertices: Float64Array; faces: Uint32Array }[] = [];
      for (const [componentIdx, contours] of components.entries()) {
        let solid: Manifold;
        try {
          solid = extrudeContours(contours, "EvenOdd", totalLayers);
          owned.push(solid);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          log.warning("v2 kernel per-component extrude failed, aborting color", {
            event: "glb_kernel_v2_no_manifolds", components: components.length, failed_component_index: componentIdx,
            error_type: error.name, error_message: error.message.slice(0, 200), fallback_kernel: "shapely_v1",
          });
          return null;
        }
        if (solid.isEmpty()) {
          log.warning("v2 kernel produced empty manifold for non-empty component", {
            event: "glb_kernel_v2_no_manifolds", components: components.length, failed_component_index: componentIdx,
            error_type: "EmptyManifold", error_message: "CrossSection.extrude returned an empty Manifold",
            fallback_kernel: "shapely_v1",
          });
          return null;
        }
        pieces.push(meshOf(solid));
      }
      // Manifold.compose: the solids side by side, without a boolean.
      let offset = 0;
      const vertices = new Float64Array(pieces.reduce((total, piece) => total + piece.vertices.length, 0));
      const faces = new Uint32Array(pieces.reduce((total, piece) => total + piece.faces.length, 0));
      let faceAt = 0;
      for (const piece of pieces) {
        vertices.set(piece.vertices, offset * 3);
        for (let i = 0; i < piece.faces.length; i += 1) faces[faceAt + i] = piece.faces[i]! + offset;
        faceAt += piece.faces.length;
        offset += piece.vertices.length / 3;
      }
      data = { vertices, faces };
    }
    if (data.vertices.length === 0 || data.faces.length === 0) return null;
    return sortMeshVerticesSpatially(data.vertices, data.faces);
  } finally {
    for (const solid of owned) solid.delete();
  }
}

/** `_sort_mesh_vertices_spatially_for_gzip`: vertices in np.lexsort((z, y, x)) order (stable), faces renumbered. */
function sortMeshVerticesSpatially(vertices: Float64Array, faces: Uint32Array): Trimesh {
  const count = vertices.length / 3;
  const order = Array.from({ length: count }, (_v, i) => i).sort((a, b) =>
    vertices[3 * a]! - vertices[3 * b]! || vertices[3 * a + 1]! - vertices[3 * b + 1]!
    || vertices[3 * a + 2]! - vertices[3 * b + 2]! || a - b);
  const inverse = new Uint32Array(count);
  const sorted = new Float64Array(vertices.length);
  order.forEach((from, to) => {
    inverse[from] = to;
    sorted.set(vertices.subarray(3 * from, 3 * from + 3), 3 * to);
  });
  return new Trimesh(sorted, faces.map((index) => inverse[index]!));
}

/** `_mesh_from_analytic_extrusion`: earcut prisms of the footprint polygons, without a pixel grid. */
export function meshFromAnalyticExtrusion(extrusion: VectorPreviewExtrusion): Trimesh {
  const footprints = extrusion.footprints_validated
    ? extrusion.footprints
    : extrusion.footprints.map((footprint) => validGeometry(footprint)).filter((footprint) => footprint !== null);
  const polygons = footprints.flatMap((footprint) => polygonComponents(footprint))
    .filter((polygon) => !polygon.isEmpty && Number.isFinite(polygon.area) && polygon.area > ANALYTIC_MIN_AREA_MM2);
  if (polygons.length === 0) throw new RuntimeError("Analytic Vector GLB extrusion has no Polygon footprints");
  const zHeight = extrusion.z_max - extrusion.z_min;
  if (!Number.isFinite(zHeight) || zHeight <= 0) throw new RuntimeError("Analytic Vector GLB extrusion has non-positive height");
  const meshes: Trimesh[] = [];
  for (const polygon of polygons) {
    let piece: Trimesh;
    try {
      piece = extrudePolygon(polygon, 1.0);
      if (piece.vertices.length === 0 || piece.faces.length === 0 || !piece.vertices.every(Number.isFinite)
        || !checkWatertight(piece).isWatertight) {
        throw new ValueError("Analytic Vector GLB extrusion is not usable");
      }
    } catch (error) {
      if (!isAnalyticFallbackError(error)) throw error;
      meshes.push(meshFromExtrusionV2([polygon], extrusion.z_min, extrusion.z_max, ANALYTIC_TOPOLOGY_FALLBACK_PIXELS_PER_MM));
      continue;
    }
    const vertices = Float64Array.from(piece.vertices);
    for (let i = 2; i < vertices.length; i += 3) vertices[i] = vertices[i]! * zHeight + extrusion.z_min;
    meshes.push(new Trimesh(vertices, Uint32Array.from(piece.faces)));
  }
  return meshes.length === 1 ? meshes[0]! : concatenate(meshes);
}

/** `_count_unique_face_vertices` of faces[start:end]. `marks` is scratch space of one entry per vertex. */
function countUniqueFaceVertices(faces: ArrayLike<number>, start: number, end: number, marks: Int32Array, stamp: number): number {
  let count = 0;
  for (let i = start * 3; i < end * 3; i += 1) {
    const vertex = faces[i]!;
    if (marks[vertex] !== stamp) {
      marks[vertex] = stamp;
      count += 1;
    }
  }
  return count;
}

/** `_split_mesh_for_uint16_indices`: chunks of whole faces with at most `maxVertices` vertices each. */
function splitMeshForUint16Indices(mesh: Trimesh, maxVertices = UINT16_CHUNK_VERTEX_LIMIT): Trimesh[] {
  const vertexCount = mesh.vertices.length / 3;
  const faces = mesh.faces;
  const faceCount = faces.length / 3;
  if (vertexCount <= maxVertices || faceCount === 0) return [geometryOnlyCopy(mesh)];
  const marks = new Int32Array(vertexCount);
  let stamp = 0;
  const unique = (start: number, end: number): number => countUniqueFaceVertices(faces, start, end, marks, ++stamp);
  const facesPerVertex = Math.max(1.0, faceCount / Math.max(1, vertexCount));
  const chunks: Trimesh[] = [];
  for (let start = 0; start < faceCount;) {
    // _find_uint16_chunk_end
    const safeFaceCount = Math.max(1, Math.floor(maxVertices / 3));
    const estimated = Math.max(safeFaceCount, Math.trunc(maxVertices * Math.max(1.0, facesPerVertex) * 0.95));
    const candidate = Math.min(faceCount, start + estimated);
    let end: number | null = null;
    if (candidate >= faceCount) {
      if (unique(start, faceCount) <= maxVertices) end = faceCount;
    } else if (unique(start, candidate) <= maxVertices) {
      end = candidate;
    }
    if (end === null) {
      let best = Math.min(faceCount, start + safeFaceCount);
      if (unique(start, best) <= maxVertices && best >= faceCount) {
        end = faceCount;
      } else {
        let low = best + 1;
        let upper = candidate - 1;
        while (low <= upper) {
          const midpoint = Math.floor((low + upper) / 2);
          if (unique(start, midpoint) <= maxVertices) {
            best = midpoint;
            low = midpoint + 1;
          } else {
            upper = midpoint - 1;
          }
        }
        end = Math.max(best, start + 1);
      }
    }
    chunks.push(buildMeshChunk(mesh.vertices, faces.subarray(start * 3, end * 3)));
    start = end;
  }
  return chunks;
}

/** `_build_mesh_chunk`: the used vertices in index order, and the faces renumbered. */
function buildMeshChunk(sourceVertices: ArrayLike<number>, sourceFaces: ArrayLike<number>): Trimesh {
  const used = [...new Set(Array.from(sourceFaces))].sort((a, b) => a - b);
  const inverse = new Map(used.map((vertex, index) => [vertex, index]));
  const vertices = new Float64Array(used.length * 3);
  used.forEach((vertex, index) => {
    for (let axis = 0; axis < 3; axis += 1) vertices[index * 3 + axis] = sourceVertices[vertex * 3 + axis]!;
  });
  return new Trimesh(vertices, Uint32Array.from(sourceFaces, (vertex) => inverse.get(vertex)!));
}

/** `_pack_meshes_for_uint16_indices`: meshes packed into chunks with at most `maxVertices` vertices. */
function packMeshesForUint16Indices(meshes: readonly Trimesh[], maxVertices = UINT16_CHUNK_VERTEX_LIMIT): Trimesh[] {
  const chunks: Trimesh[] = [];
  let batch: { vertices: ArrayLike<number>; faces: ArrayLike<number>; offset: number }[] = [];
  let vertexCount = 0;
  const flush = () => {
    if (batch.length === 0) return;
    const vertices = new Float64Array(vertexCount * 3);
    const faces = new Uint32Array(batch.reduce((total, item) => total + item.faces.length, 0));
    let at = 0;
    for (const item of batch) {
      vertices.set(item.vertices, item.offset * 3);
      for (let i = 0; i < item.faces.length; i += 1) faces[at + i] = item.faces[i]! + item.offset;
      at += item.faces.length;
    }
    chunks.push(new Trimesh(vertices, faces));
    batch = [];
    vertexCount = 0;
  };
  for (const mesh of meshes) {
    const sources = mesh.vertices.length / 3 <= maxVertices ? [mesh] : splitMeshForUint16Indices(mesh, maxVertices);
    for (const { vertices, faces } of sources) {
      const count = vertices.length / 3;
      if (count === 0 || faces.length === 0) continue;
      if (batch.length > 0 && vertexCount + count > maxVertices) flush();
      batch.push({ vertices, faces, offset: vertexCount });
      vertexCount += count;
    }
  }
  flush();
  return chunks;
}

/** `_scene_reuse_chunks_for_uint16_indices`. */
const sceneReuseChunksForUint16Indices = (mesh: Trimesh, maxVertices = UINT16_CHUNK_VERTEX_LIMIT): Trimesh[] =>
  mesh.vertices.length / 3 <= maxVertices ? [mesh] : splitMeshForUint16Indices(mesh, maxVertices);

// ---------------------------------------------------------------- export

/**
 * `export_vector_quick_preview_glb`: a display-only GLB of the parts. Upstream writes it to `output_path`; here the
 * bytes are returned.
 */
export function exportVectorQuickPreviewGlb(parts: readonly VectorPreviewPart[]): Uint8Array {
  const scene = new Scene();
  for (const part of parts) {
    checkTaskCancelled();
    let meshes: Trimesh[];
    if (part.extrusions.length > 0) meshes = batchPartExtrusions(part).map(meshFromAnalyticExtrusion);
    else if (part.fallback_mesh !== null) meshes = [geometryOnlyCopy(part.fallback_mesh)];
    else throw new RuntimeError(`Analytic Vector GLB part has no geometry: ${part.source_name}`);
    if (meshes.length === 0) throw new RuntimeError(`Analytic Vector GLB part is empty: ${part.source_name}`);
    const chunks = part.role === "color"
      ? packMeshesForUint16Indices(meshes)
      : sceneReuseChunksForUint16Indices(meshes.length === 1 ? meshes[0]! : concatenate(meshes));
    chunks.forEach((chunk, index) => {
      checkTaskCancelled();
      const exportName = chunks.length === 1 ? part.export_name : `${part.export_name}_chunk${String(index + 1).padStart(3, "0")}`;
      chunk.visual = new TextureVisuals(new PBRMaterial({ name: `${part.export_name}_material`, baseColorFactor: [...part.rgba] }));
      if (part.height_key !== null) chunk.metadata.height_key = part.height_key;
      scene.addGeometry(chunk, exportName);
    });
  }
  if (scene.geometry.size === 0) throw new RuntimeError("Analytic Vector GLB export has no geometry");
  return exportSceneGlb(scene, { bufferPostprocessor: optimizeV2GlbBuffers });
}
