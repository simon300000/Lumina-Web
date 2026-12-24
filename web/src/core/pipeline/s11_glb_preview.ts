// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s11_glb_preview.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The GLB of the finished cloisonné parts, or the segmented GLB. Its meshes come from the v2 kernel (trace_mask of
// lumina-kernels, here lib/trace_mask.ts, and the Manifold WASM); a colour that fails there uses the Shapely v1 kernel.
// The GLB is written to temporary storage; `glb_path` is its storage path.
// The material-archive branch of generate_segmented_glb (material_matrix) is used by the preview cache of the
// converter routes; run() never passes one. Not ported: generate_realtime_glb with _create_preview_mesh, the
// workshop forms, and the timings that upstream writes to the cache.

import { getLogger } from "../../api/structured_logging";
import { PrinterConfig } from "../../config/printer_config";
import {
  AttributeError, KeyError, MemoryError, OSError, OverflowError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors";
import { pyFloatValue, pyIntNumber } from "../../lib/py_builtins";
import { argsort, negative, unique } from "../../lib/np_sort";
import { writeFile, fileExists } from "../../engine/storage";
import { basenameWithoutExtension } from "../../lib/python_path";
import { Image } from "../../lib/pillow_image";
import { PBRMaterial, Scene, TextureVisuals, Trimesh } from "../../lib/trimesh";
import { type GltfBufferItems, type GltfTree, exportSceneGlb } from "../../lib/trimesh_gltf";
import {
  applyTransform, concatenate, extrudePolygon, faceNormals, removeUnreferencedVertices, updateFaces,
} from "../../lib/trimesh_ops";
import { traceMask } from "../../lib/trace_mask";
import type { ImageArray } from "../../lib/types";
import { initEarcut } from "../../wasm/earcut";
import { initImageCodec } from "../../wasm/imagecodec";
import { type Geometry, MultiPolygon, Polygon, box, initGeos, unionAll } from "../../wasm/geos";
import {
  CHAIN_APPROX_SIMPLE, INTER_NEAREST, RETR_EXTERNAL, type OpenCV, loadOpenCV,
} from "../../wasm/opencv";
import { CrossSection, type Manifold, extrudeContours, initManifold } from "../../wasm/manifold";
import type { CloisonneDesign } from "../cloisonne";
import { paintPoly } from "../cloisonne_geometry";
import { generatePreviewFilename } from "../naming";
import { resolveLayerHeightMm } from "../print_layers";
import { checkTaskCancelled } from "../task_cancellation";
import { NotPortedError } from "./not_ported";
import { type NpyImage, toImage } from "./pipeline_context";
import { BedManager } from "../../config/bed_manager";
import { createBedMesh } from "./p06_bed_rendering";

const log = getLogger("core.pipeline.s11_glb_preview");

export { NotPortedError };

export const PREVIEW_CANVAS_BOUNDS_NODE_NAME = "preview_canvas_bounds";

const GLB_SIMPLIFY_THRESHOLD_PIXELS = 500_000;
const GLB_TARGET_PIXELS = 300_000;

/** Millimetres per pixel; the nozzle width if there is no usable width. */
export function resolveGlbPixelScale(targetWidthMm: unknown, pixelWidth: number): number {
  if (pixelWidth > 0) {
    let widthMm = 0.0;
    try {
      widthMm = pyFloatValue(targetWidthMm);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
    if (Number.isFinite(widthMm) && widthMm > 0) return widthMm / pixelWidth;
  }
  return PrinterConfig.NOZZLE_WIDTH;
}

/** How much to reduce a large preview in each direction; 1 means not at all. */
export function resolveGlbDownsampleFactor(totalPixels: number): number {
  if (totalPixels <= GLB_SIMPLIFY_THRESHOLD_PIXELS) return 1;
  return Math.max(2, Math.min(Math.trunc(Math.sqrt(totalPixels / GLB_TARGET_PIXELS)), 16));
}

/** A list of contours, each a list of [x, y] points. */
export type Contours = number[][][];

/** The outer contours of a mask in millimetres, with the origin at the bottom left of the canvas. */
function extractMaskContours(cv: OpenCV, mask: ImageArray, pixelScale: number): Contours {
  const result: Contours = [];
  for (const contour of cv.findContours(mask, RETR_EXTERNAL, CHAIN_APPROX_SIMPLE)[0]) {
    if (contour.length < 3 * 2) continue;
    const points: number[][] = [];
    for (let i = 0; i < contour.length; i += 2) {
      points.push([contour[i] * pixelScale, (mask.height - contour[i + 1]) * pixelScale]);
    }
    result.push(points);
  }
  return result;
}

/**
 * The contours of each color ("rrggbb"), in the order of the colors. They use the same downsampling, scale
 * and origin as the segmented GLB. Empty if the input is missing or the sizes are different.
 *
 * This is a Map because an object moves keys such as "500000" to the front. Use Object.fromEntries() for a
 * response. JSON.parse() in the frontend moves these keys in upstream too.
 */
export function extractColorContours(
  cv: OpenCV,
  matchedRgb: ImageArray | null,
  maskSolid: ImageArray | null,
  targetWidthMm: unknown,
): Map<string, Contours> {
  const result = new Map<string, Contours>();
  if (matchedRgb === null || maskSolid === null || matchedRgb.channels < 3) return result;
  if (maskSolid.height !== matchedRgb.height || maskSolid.width !== matchedRgb.width) return result;

  let rgb = matchedRgb;
  let solid = maskSolid;
  const factor = resolveGlbDownsampleFactor(solid.width * solid.height);
  if (factor > 1) {
    const size = [Math.floor(solid.width / factor), Math.floor(solid.height / factor)] as const;
    rgb = cv.resize(rgb, size, INTER_NEAREST);
    solid = cv.resize(solid, size, INTER_NEAREST);
  }
  const { height, width } = solid;
  const pixelScale = resolveGlbPixelScale(targetWidthMm, width);

  const codes = new Uint32Array(height * width);
  let visible = 0;
  const visibleCodes = new Uint32Array(height * width);
  for (let i = 0, p = 0; i < codes.length; i++, p += rgb.channels) {
    codes[i] = (rgb.data[p] << 16) | (rgb.data[p + 1] << 8) | rgb.data[p + 2];
    if (solid.data[i]) visibleCodes[visible++] = codes[i];
  }

  for (const code of unique(visibleCodes.subarray(0, visible)).values) {
    checkTaskCancelled();
    const mask = new Uint8Array(codes.length);
    for (let i = 0; i < codes.length; i++) if (solid.data[i] && codes[i] === code) mask[i] = 255;
    const contours = extractMaskContours(cv, { data: mask, height, width, channels: 1 }, pixelScale);
    if (contours.length) result.set(code.toString(16).padStart(6, "0"), contours);
  }
  return result;
}

/**
 * The valid polygons of a Polygon or MultiPolygon with at least `minArea`. Other types have none. Invalid
 * polygons are repaired with buffer(0).
 */
export function iterValidPolygons(geometry: Geometry | null, minArea = 1e-4): Polygon[] {
  const result: Polygon[] = [];
  const polygons = geometry instanceof Polygon ? [geometry] : geometry instanceof MultiPolygon ? geometry.geoms : [];
  for (const polygon of polygons) {
    // Upstream skips polygons whose buffer(0) raises ValueError, TypeError or RuntimeError. GEOS errors
    // are none of these.
    const valid: Geometry = polygon.isValid ? polygon : polygon.buffer(0);
    if (valid.isEmpty || valid.area < minArea) continue;
    if (valid instanceof Polygon) result.push(valid);
    else if (valid instanceof MultiPolygon) {
      result.push(...valid.geoms.filter((part) => !part.isEmpty && part.area >= minArea));
    }
  }
  return result;
}

/**
 * The polygons of the nonzero pixels, which the Shapely v1 kernel extrudes. They follow the edges of the
 * pixels and include holes. `height` is the image height; Y points up. Call initGeos() first.
 */
export function colorRegionPolygons(mask: ImageArray, height: number): Polygon[] {
  const boxes: Polygon[] = [];
  for (let y = 0; y < mask.height; y++) {
    checkTaskCancelled();
    const row = y * mask.width;
    for (let x = 0; x < mask.width; x++) {
      if (!mask.data[row + x]) continue;
      const start = x;
      while (x < mask.width && mask.data[row + x]) x++;
      boxes.push(box(start, height - y - 1, x, height - y));
    }
  }
  return boxes.length ? iterValidPolygons(unionAll(boxes)) : [];
}

/**
 * Keeps the most common colors and replaces each other one with the nearest of them. Equal counts depend on
 * NumPy's unstable argsort. `uniqueColors` has three values per color.
 */
export function mergeLowFrequencyColors(
  uniqueColors: Uint8Array,
  pixelCounts: Float64Array,
  maxMeshes: number,
): Uint8Array {
  const merged = uniqueColors.slice();
  if (pixelCounts.length <= maxMeshes) return merged;
  const order = argsort(negative(pixelCounts));
  for (let t = maxMeshes; t < order.length; t++) {
    const tail = order[t] * 3;
    let nearest = 0;
    let best = Infinity;
    for (let k = 0; k < maxMeshes; k++) {
      const kept = order[k] * 3;
      const r = uniqueColors[tail] - uniqueColors[kept];
      const g = uniqueColors[tail + 1] - uniqueColors[kept + 1];
      const b = uniqueColors[tail + 2] - uniqueColors[kept + 2];
      // Exact integers in upstream's float64 too. The first of equal distances is used.
      const distance = r * r + g * g + b * b;
      if (distance < best) {
        best = distance;
        nearest = kept;
      }
    }
    for (let c = 0; c < 3; c++) merged[tail + c] = uniqueColors[nearest + c];
  }
  return merged;
}

/** The requested kernel, which is part of cache keys. The browser has no LUMINA_GLB_KERNEL setting. */
export function resolveKernelChoice(): "native_v2" {
  return "native_v2";
}

// ---------------------------------------------------------------- meshes

/** Why the v2 kernel cannot be used: Manifold did not load, or it ran out of memory and has stopped. */
let v2Error: Error | null = null;
let v2ErrorLogged = false;

/** Loads what the mesh kernels need. Without Manifold, every mesh uses the Shapely v1 kernel, as upstream does. */
async function initGlbKernels(): Promise<void> {
  await Promise.all([initGeos(), initEarcut(), initManifold().then(() => { v2Error = null; }, (error: Error) => {
    v2Error = error;
    v2ErrorLogged = false;
    log.warning("GLB kernel v2 unavailable, will fall back to shapely_v1", {
      event: "glb_kernel_v2_unavailable", error_type: error.name, error_message: error.message,
    });
  })]);
}

const isError = (error: unknown): error is Error => error instanceof Error;

/** The mesh of a solid, with float64 vertices. */
function solidMesh(solid: Manifold): { vertices: Float64Array; faces: Uint32Array } {
  const { vertProperties, numProp, triVerts } = solid.toMesh();
  if (numProp === 3) return { vertices: Float64Array.from(vertProperties), faces: triVerts };
  const vertices = new Float64Array((vertProperties.length / numProp) * 3);
  for (let i = 0; i < vertices.length; i++) vertices[i] = vertProperties[Math.floor(i / 3) * numProp + (i % 3)]!;
  return { vertices, faces: triVerts };
}

/** The regions as one solid: CrossSection.compose of their EvenOdd sections, extruded. Null when it is empty. */
function extrudeTogether(components: readonly Float64Array[][], height: number) {
  const sections: CrossSection[] = [];
  let solid: Manifold | null = null;
  try {
    for (const contours of components) sections.push(new CrossSection(contours, "EvenOdd"));
    if (sections.length > 1) sections.push(CrossSection.compose(sections));
    solid = sections.at(-1)!.extrude(height);
    return solid.isEmpty() ? null : solidMesh(solid);
  } finally {
    solid?.delete();
    for (const section of sections) section.delete();
  }
}

/**
 * `_build_color_extruded_mesh_v2` without face colours: the 4-connected regions of the nonzero pixels, extruded from 0 to
 * `totalLayers` with Manifold, vertices sorted by x, y, z. Null for an empty mask, and when a region fails, so that the
 * caller can build the whole colour with another kernel. Call initManifold() first. Upstream's
 * component_compose_chunk_size is not ported: its caller extrudes one polygon, which is one region.
 */
export function buildColorExtrudedMeshV2(
  mask: ArrayLike<number>, width: number, height: number, totalLayers: number,
): Trimesh | null {
  // A section closes each ring itself, so the repeated last point is left out.
  const components = traceMask(mask, width, height, true).map((rings) => rings.map((ring) => ring.subarray(0, -2)));
  if (components.length === 0) return null;
  let data: { vertices: Float64Array; faces: Uint32Array } | null = null;
  let failure: Error | null = null;
  try {
    data = extrudeTogether(components, totalLayers);
  } catch (error) {
    if (!isError(error)) throw error;
    failure = error;
  }
  if (data === null) {
    const fail = (message: string, index: number, type: string, text: string): null => {
      log.warning(message, {
        event: "glb_kernel_v2_no_manifolds", components: components.length, failed_component_index: index,
        error_type: type, error_message: text.slice(0, 200), fallback_kernel: "shapely_v1",
      });
      return null;
    };
    const vertices: number[] = [];
    const faces: number[] = [];
    for (const [index, contours] of components.entries()) {
      let solid: Manifold | null = null;
      try {
        // After a failed allocation Manifold has stopped (see wasm/manifold.ts): a second attempt cannot succeed.
        if (failure instanceof MemoryError) throw failure;
        solid = extrudeContours(contours, "EvenOdd", totalLayers);
        if (solid.isEmpty()) {
          return fail("v2 kernel produced empty manifold for non-empty component", index, "EmptyManifold",
            "CrossSection.extrude returned an empty Manifold");
        }
        // Manifold.compose: the solids side by side, without a boolean.
        const part = solidMesh(solid);
        const offset = vertices.length / 3;
        for (const value of part.vertices) vertices.push(value);
        for (const value of part.faces) faces.push(value + offset);
      } catch (error) {
        if (!isError(error)) throw error;
        if (error instanceof MemoryError) {
          v2Error = error;
          v2ErrorLogged = false;
        }
        return fail("v2 kernel per-component extrude failed, aborting color", index, error.name, error.message);
      } finally {
        solid?.delete();
      }
    }
    data = { vertices: Float64Array.from(vertices), faces: Uint32Array.from(faces) };
  }
  if (data.vertices.length === 0 || data.faces.length === 0) return null;
  return sortMeshVerticesSpatially(data.vertices, data.faces);
}

/** `_sort_mesh_vertices_spatially_for_gzip`: vertices in np.lexsort((z, y, x)) order (stable), faces renumbered. */
function sortMeshVerticesSpatially(vertices: Float64Array, faces: Uint32Array): Trimesh {
  const order = Uint32Array.from({ length: vertices.length / 3 }, (_, i) => i).sort((a, b) =>
    vertices[3 * a]! - vertices[3 * b]! || vertices[3 * a + 1]! - vertices[3 * b + 1]!
    || vertices[3 * a + 2]! - vertices[3 * b + 2]! || a - b);
  const inverse = new Uint32Array(order.length);
  const sorted = new Float64Array(vertices.length);
  order.forEach((from, to) => {
    inverse[from] = to;
    sorted.set(vertices.subarray(3 * from, 3 * from + 3), 3 * to);
  });
  return new Trimesh(sorted, faces.map((index) => inverse[index]!));
}

const isExtrusionError = (error: unknown): boolean =>
  !(error instanceof NotPortedError) && [ValueError, PyTypeError, RuntimeError, AttributeError].some((type) => error instanceof type);

/**
 * `_build_color_extruded_mesh`: the nonzero pixels extruded from 0 to `totalLayers`, with one colour on every face, by the
 * v2 kernel or, when that fails, by v1. Null for an empty mask. `height` is the image height; Y points up. Call initGeos(),
 * initEarcut() and initManifold() first.
 */
export function buildColorExtrudedMesh(
  mask: ImageArray, height: number, totalLayers: number, rgba: readonly number[],
): Trimesh | null {
  if (!mask.data.some((value) => value !== 0)) return null;
  if (v2Error !== null) {
    if (!v2ErrorLogged) {
      v2ErrorLogged = true;
      log.warning("LUMINA_GLB_KERNEL=v2 requested but unavailable, using shapely_v1", {
        event: "glb_kernel_v2_requested_unavailable", import_error: `${v2Error.name}: ${v2Error.message}`,
        error_type: "ImportError", fallback_kernel: "shapely_v1",
      });
    }
  } else {
    const mesh = buildColorExtrudedMeshV2(mask.data, mask.width, mask.height, totalLayers);
    if (mesh !== null) {
      mesh.visual.faceColors = [...rgba];
      return mesh;
    }
    log.warning("GLB kernel v2 returned None on non-empty mask, falling back to shapely_v1", {
      event: "glb_kernel_v2_runtime_fallback", mask_pixels: mask.data.reduce((n: number, v: number) => n + (v ? 1 : 0), 0),
      mask_shape: [mask.height, mask.width], fallback_kernel: "shapely_v1",
    });
  }
  return buildColorExtrudedMeshShapelyV1(mask, height, totalLayers, rgba);
}

/** `_build_color_extruded_mesh_shapely_v1`: the pixel polygons, extruded one by one with earcut. */
export function buildColorExtrudedMeshShapelyV1(
  mask: ImageArray, height: number, totalLayers: number, rgba: readonly number[],
): Trimesh | null {
  const polygons = colorRegionPolygons(mask, height);
  if (polygons.length === 0) return null;
  const meshes: Trimesh[] = [];
  let failures = 0;
  for (const polygon of polygons) {
    try {
      meshes.push(extrudePolygon(polygon, totalLayers));
    } catch (error) {
      if (!isExtrusionError(error)) throw error;
      failures += 1;
    }
  }
  if (meshes.length === 0) {
    log.warning(
      `Color mesh extrusion failed for all components: components=${polygons.length}, extrude_fail=${failures}`,
    );
    return null;
  }
  const result = meshes.length > 1 ? concatenate(meshes) : meshes[0];
  result.visual.faceColors = [...rgba];
  return result;
}

/** The scene before the GLB export. */
export interface SegmentedGlbScene {
  scene: Scene;
  /** The same as `cache.color_contours`. */
  colorContours: Map<string, Contours>;
}

/** The errors that generate_segmented_glb logs before it returns None. A step that is not ported is not one. */
const isSegmentedGlbError = (error: unknown): error is Error =>
  !(error instanceof NotPortedError) &&
  [OSError, ValueError, PyTypeError, RuntimeError].some((type) => error instanceof type);

function logSegmentedGlbFailure(
  error: Error, details: { width: number; height: number; geometryCount: number; maxMeshes: number },
): void {
  log.error("Segmented GLB export failed", {
    event: "segmented_glb_export_failed",
    error_type: error.name,
    error_message: error.message,
    width: details.width,
    height: details.height,
    geometry_count: details.geometryCount,
    max_meshes: details.maxMeshes,
    kernel: resolveKernelChoice(),
    error,
  });
}

// ---------------------------------------------------------------- export

const GLTF_UINT16_COMPONENT_TYPE = 5123;
const GLTF_UINT32_COMPONENT_TYPE = 5125;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !ArrayBuffer.isView(value) &&
  !(value instanceof Map);

/** `int(value)`, or null where Python raises TypeError or ValueError. */
function intOrNull(value: unknown): number | null {
  try {
    return pyIntNumber(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
}

/** `_ordered_key_at`: the key at a position of a dict, counting from the end for a negative index. */
function orderedKeyAt<K>(keys: readonly K[], index: unknown): K | null {
  let at = intOrNull(index);
  if (at === null) return null;
  if (at < 0) at += keys.length;
  return at >= 0 && at < keys.length ? keys[at]! : null;
}

/**
 * `_sort_triangle_index_buffers_for_gzip`, the buffer postprocessor of the GLB export: sorts the triangles
 * of each triangle index buffer (uint16 or uint32) by their first, then their second index, so that the
 * file compresses better. Each view is sorted once; anything unexpected is left as it is.
 */
export function sortTriangleIndexBuffersForGzip(bufferItems: GltfBufferItems, tree: GltfTree): void {
  const accessors = tree.accessors;
  if (!(accessors instanceof Map)) return;
  const accessorKeys = [...accessors.keys()];
  const sortedViews = new Set<string>();
  const meshes = tree.meshes;
  for (const mesh of Array.isArray(meshes) ? meshes : []) {
    if (!isObject(mesh)) continue;
    const primitives = mesh.primitives;
    for (const primitive of Array.isArray(primitives) ? primitives : []) {
      if (!isObject(primitive)) continue;
      if (pyIntNumber(primitive.mode || 4) !== 4) continue;
      const accessorIndex = primitive.indices;
      if (accessorIndex === undefined || accessorIndex === null) continue;
      const accessorKey = orderedKeyAt(accessorKeys, accessorIndex);
      if (accessorKey === null) continue;
      const accessor = accessors.get(accessorKey);
      if (!isObject(accessor) || accessor.type !== "SCALAR") continue;
      const itemSize = accessor.componentType === GLTF_UINT16_COMPONENT_TYPE ? 2
        : accessor.componentType === GLTF_UINT32_COMPONENT_TYPE ? 4 : 0;
      if (itemSize === 0) continue;
      if (!("bufferView" in accessor)) continue;
      const count = intOrNull(accessor.count || 0);
      const bufferView = intOrNull(accessor.bufferView);
      const byteOffset = intOrNull(accessor.byteOffset || 0);
      if (count === null || bufferView === null || byteOffset === null) continue;
      if (count <= 0 || count % 3 !== 0) continue;
      const bufferKey = orderedKeyAt([...bufferItems.keys()], bufferView);
      if (bufferKey === null) continue;
      const raw = bufferItems.get(bufferKey);
      if (!(raw instanceof Uint8Array)) continue;
      const viewKey = JSON.stringify([bufferKey, byteOffset, count, itemSize]);
      if (sortedViews.has(viewKey)) continue;
      const byteLength = count * itemSize;
      if (byteOffset < 0 || byteOffset + byteLength > raw.length) continue;
      const rows = count / 3;
      if (rows <= 1) continue;
      const view = new DataView(raw.buffer, raw.byteOffset + byteOffset, byteLength);
      const read = (at: number): number => (itemSize === 2 ? view.getUint16(at * 2, true) : view.getUint32(at * 4, true));
      const triangles = Array.from({ length: rows }, (_, row) => [read(3 * row), read(3 * row + 1), read(3 * row + 2)]);
      // np.lexsort is stable.
      const order = triangles.map((_, row) => row).sort((a, b) =>
        triangles[a]![0]! - triangles[b]![0]! || triangles[a]![1]! - triangles[b]![1]! || a - b);
      const updated = raw.slice();
      const out = new DataView(updated.buffer, byteOffset, byteLength);
      order.forEach((row, index) => {
        for (let column = 0; column < 3; column += 1) {
          const value = triangles[row]![column]!;
          if (itemSize === 2) out.setUint16((3 * index + column) * 2, value, true);
          else out.setUint32((3 * index + column) * 4, value, true);
        }
      });
      bufferItems.set(bufferKey, updated);
      sortedViews.add(viewKey);
    }
  }
}

/** The keys of the preview cache that generate_segmented_glb reads. */
export interface SegmentedGlbCache {
  /** Either array form (toImage). */
  matched_rgb?: ImageArray | NpyImage | null;
  mask_solid?: ImageArray | NpyImage | null;
  backing_mask?: ImageArray | NpyImage | null;
  target_width_mm?: unknown;
  layer_height_mm?: unknown;
  material_source?: unknown;
  material_layer_height_mm?: unknown;
  /** A material archive's (H, W, N) recipes, Top2Bottom: { dtype, shape, data } or an ImageArray. */
  material_matrix?: unknown;
  /** The relief identity of each pixel (ImageArray or { dtype, shape, data }); else original_matched_rgb. */
  height_identity_rgb?: unknown;
  original_matched_rgb?: unknown;
  /** Display colours of the materials: by index, by str(index) or by slot name (a Map or a plain object). */
  preview_colors?: unknown;
  slot_names?: unknown;
  color_conf?: unknown;
  glb_max_meshes?: unknown;
  /** Written: the contours of each colour ("rrggbb"), in the order of the colours. */
  color_contours?: Map<string, Contours>;
}

// ---------------------------------------------------------------- material archives

/** An array as NumPy sees it: { dtype, shape, data } as given, an ImageArray as (H, W) or (H, W, C). */
function asNdArray(value: unknown): { shape: number[]; data: ArrayLike<number | bigint> } | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, any>;
  if (typeof v.dtype === "string" && Array.isArray(v.shape) && v.data !== undefined) return { shape: v.shape, data: v.data };
  if (typeof v.height === "number" && typeof v.width === "number" && v.data !== undefined) {
    const channels = typeof v.channels === "number" ? v.channels : 1;
    return { shape: channels === 1 ? [v.height, v.width] : [v.height, v.width, channels], data: v.data };
  }
  return null;
}

const sameShape = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((n, i) => n === b[i]);

/** `_resolve_height_identity_rgb`: height_identity_rgb, else original_matched_rgb, else the display colours. */
function resolveHeightIdentityRgb(cache: SegmentedGlbCache, matchedRgb: ImageArray): ImageArray {
  let candidate = cache.height_identity_rgb;
  if (candidate === null || candidate === undefined) candidate = cache.original_matched_rgb;
  // np.asarray(None, dtype=np.uint8) raises TypeError: the display colours are used.
  const identity = asNdArray(candidate);
  if (identity === null) return matchedRgb;
  const matchedShape = [matchedRgb.height, matchedRgb.width, matchedRgb.channels];
  if (!sameShape(identity.shape, matchedShape)) {
    log.warning("Height identity shape mismatch; using current matched RGB", {
      event: "segmented_glb_height_identity_shape_mismatch",
      error_type: "ValueError",
      error_message: "height_identity_rgb shape does not match matched_rgb; falling back to current display colours",
      height_identity_shape: identity.shape,
      matched_rgb_shape: matchedShape,
    });
    return matchedRgb;
  }
  return { data: Uint8Array.from(identity.data as ArrayLike<number>), height: matchedRgb.height, width: matchedRgb.width, channels: matchedRgb.channels };
}

/** A material matrix: (H, W, N) values as numbers. */
interface LayerMatrix {
  height: number;
  width: number;
  layers: number;
  data: Int32Array;
}

/** `_material_matrix_for_segmented_glb`: the material matrix of a material-archive cache, or null. */
function materialMatrixForSegmentedGlb(cache: SegmentedGlbCache, maskSolid: ImageArray): LayerMatrix | null {
  if (String(cache.material_source || "lut") !== "material_archive") return null;
  const raw = cache.material_matrix;
  if (raw === null || raw === undefined) return null;
  // np.asarray of anything that is not an array is 0-dimensional.
  const array = asNdArray(raw) ?? { shape: [], data: [] };
  const { shape } = array;
  if (shape.length !== 3 || shape[0] !== maskSolid.height || shape[1] !== maskSolid.width || shape[2]! <= 0) {
    log.warning("Material-archive preview cache has invalid material_matrix shape", {
      event: "segmented_glb_material_matrix_invalid",
      material_matrix_shape: [...shape],
      mask_solid_shape: [maskSolid.height, maskSolid.width],
      error_type: "ValueError",
    });
    return null;
  }
  const data = array.data instanceof Int32Array ? array.data : Int32Array.from(array.data as ArrayLike<number>, Number);
  return { height: shape[0]!, width: shape[1]!, layers: shape[2]!, data };
}

/** `_resize_material_matrix_nearest`: cv2.resize(INTER_NEAREST) of each layer. */
function resizeMaterialMatrixNearest(cv: OpenCV, matrix: LayerMatrix, width: number, height: number): LayerMatrix {
  const out = new Int32Array(width * height * matrix.layers);
  const plane = new Int32Array(matrix.height * matrix.width);
  for (let layer = 0; layer < matrix.layers; layer++) {
    for (let p = 0; p < plane.length; p++) plane[p] = matrix.data[p * matrix.layers + layer]!;
    const resized = cv.resize({ data: plane, height: matrix.height, width: matrix.width, channels: 1 }, [width, height], INTER_NEAREST);
    for (let p = 0; p < width * height; p++) out[p * matrix.layers + layer] = resized.data[p]!;
  }
  return { height, width, layers: matrix.layers, data: out };
}

/** `_coerce_preview_rgba`: an RGBA row of preview colour metadata, or null. */
function coercePreviewRgba(raw: unknown): number[] | null {
  const values: number[] = [];
  const flatten = (value: unknown): boolean => {
    if (typeof value === "number" || typeof value === "boolean") {
      const number = Number(value);
      if (Number.isInteger(number) && (number < 0 || number > 255)) {
        throw new OverflowError(`Python integer ${number} out of bounds for uint8`);
      }
      values.push(Math.trunc(number) & 255);
      return true;
    }
    if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
      return Array.from(value as ArrayLike<unknown>).every(flatten);
    }
    return false;
  };
  // None, strings, dicts and other objects: TypeError or ValueError, or fewer than three values.
  if (!flatten(raw) || values.length < 3) return null;
  return values.length >= 4 ? values.slice(0, 4) : [values[0]!, values[1]!, values[2]!, 255];
}

/** `dict.get(key)` of a Map or a plain object (whose keys are strings). */
function dictGet(dict: unknown, key: unknown): unknown {
  if (dict instanceof Map) return dict.get(key);
  const k = String(key);
  return Object.prototype.hasOwnProperty.call(dict, k) ? (dict as Record<string, unknown>)[k] : undefined;
}

const isDictLike = (value: unknown): boolean => value instanceof Map || isObject(value);

/** `_preview_rgba_for_material`: the preview colour of a material, else grey. */
function previewRgbaForMaterial(cache: SegmentedGlbCache, materialId: number): number[] {
  const candidates: unknown[] = [];
  const lookup = (colors: unknown, slots: unknown): void => {
    if (!isDictLike(colors)) return;
    candidates.push(dictGet(colors, materialId), dictGet(colors, String(materialId)));
    if (Array.isArray(slots) && materialId < slots.length) candidates.push(dictGet(colors, slots[materialId]));
  };
  lookup(cache.preview_colors, cache.slot_names);
  const conf = cache.color_conf || {};
  if (isDictLike(conf)) lookup(dictGet(conf, "preview"), dictGet(conf, "slots"));
  for (const candidate of candidates) {
    const rgba = coercePreviewRgba(candidate);
    if (rgba !== null) return rgba;
  }
  return [128, 128, 128, 255];
}

/** `_remove_mesh_horizontal_caps(remove_bottom=True)`: without the faces whose vertices all lie at the lowest Z. */
function removeMeshBottomCap(mesh: Trimesh): Trimesh | null {
  if (mesh.faceCount === 0 || mesh.vertexCount === 0) return null;
  let minZ = Infinity;
  for (const vertex of mesh.faces) minZ = Math.min(minZ, mesh.vertices[vertex * 3 + 2]!);
  // np.isclose(z, min_z, atol=1e-9): |z - min_z| <= 1e-9 + 1e-5 * |min_z|.
  const close = (z: number) => Math.abs(z - minZ) <= 1e-9 + 1e-5 * Math.abs(minZ);
  const keep = new Uint8Array(mesh.faceCount);
  for (let face = 0; face < keep.length; face++) {
    const allLow = [0, 1, 2].every((corner) => close(mesh.vertices[mesh.faces[face * 3 + corner]! * 3 + 2]!));
    keep[face] = allLow ? 0 : 1;
  }
  if (!keep.some((v) => v === 1)) return null;
  return removeUnreferencedVertices(updateFaces(mesh, (face) => keep[face] === 1));
}

/** `_concatenate_layered_mesh_parts`: the parts concatenated, with the metadata added; null without parts. */
function concatenateLayeredMeshParts(parts: readonly Trimesh[], metadata: Record<string, unknown>): Trimesh | null {
  if (parts.length === 0) return null;
  const combined = concatenate(parts);
  Object.assign(combined.metadata, metadata);
  return combined;
}

/** `_assign_mesh_material_rgba`. */
function assignMeshMaterialRgba(mesh: Trimesh, rgba: readonly number[], materialName: string): void {
  mesh.visual = new TextureVisuals(new PBRMaterial({ name: materialName, baseColorFactor: [...rgba] }));
}

/** Scales a mesh to millimetres, moves its lowest vertex to Z = 0 and then up by `zOffsetMm`. */
function placeLayerMesh(mesh: Trimesh, scale: readonly number[], zOffsetMm: number): Trimesh {
  const placed = applyTransform(mesh, [...scale]);
  const minZ = minimumZ(placed);
  if (minZ !== 0) for (let i = 2; i < placed.vertices.length; i += 3) placed.vertices[i] -= minZ;
  if (zOffsetMm !== 0) for (let i = 2; i < placed.vertices.length; i += 3) placed.vertices[i] += zOffsetMm;
  return placed;
}

/**
 * `_add_material_matrix_color_meshes`: one vertex-range mesh per physical layer below the appearance layer (layer 0
 * is only the appearance shell), with the display colour of each material in material_segments.
 */
function addMaterialMatrixColorMeshes(
  scene: Scene, cache: SegmentedGlbCache, matrix: LayerMatrix, maskSolid: ImageArray, height: number, pixelScale: number,
): number {
  const layerCount = matrix.layers;
  const layerHeightMm = resolveLayerHeightMm(cache);
  const scale = scaleMatrix(pixelScale, pixelScale, layerHeightMm);
  const pixels = matrix.height * matrix.width;
  let added = 0;
  for (let layerIdx = 1; layerIdx < layerCount; layerIdx++) {
    checkTaskCancelled();
    const ids = new Set<number>();
    for (let p = 0; p < pixels; p++) {
      const id = matrix.data[p * layerCount + layerIdx]!;
      if (maskSolid.data[p] && id >= 0) ids.add(id);
    }
    const zOffsetMm = (layerCount - layerIdx - 1) * layerHeightMm;
    const parts: Trimesh[] = [];
    const segments: Record<string, number | string>[] = [];
    let cursor = 0;
    for (const materialId of [...ids].sort((a, b) => a - b)) {
      checkTaskCancelled();
      const match = new Uint8Array(pixels);
      for (let p = 0; p < pixels; p++) if (maskSolid.data[p] && matrix.data[p * layerCount + layerIdx] === materialId) match[p] = 1;
      const rgba = previewRgbaForMaterial(cache, materialId);
      const mesh = buildColorExtrudedMesh({ data: match, height: matrix.height, width: matrix.width, channels: 1 }, height, 1, rgba);
      if (mesh === null) continue;
      const placed = placeLayerMesh(mesh, scale, zOffsetMm);
      segments.push({
        display_hex: rgba.slice(0, 3).map(hex2).join(""), vertex_start: cursor, vertex_count: placed.vertexCount,
      });
      cursor += placed.vertexCount;
      parts.push(placed);
    }
    const combined = concatenateLayeredMeshParts(parts, { material_segments: segments });
    if (combined === null) continue;
    const suffix = String(layerIdx).padStart(3, "0");
    assignMeshMaterialRgba(combined, [255, 255, 255, 255], `layered_physical_${suffix}_palette`);
    const nodeName = `color_layered_physical_l${suffix}`;
    scene.addGeometry(combined, nodeName, nodeName);
    added += 1;
  }
  return added;
}

const scaleMatrix = (x: number, y: number, z: number): number[] =>
  [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];

function minimumZ(mesh: Trimesh): number {
  let minimum = Infinity;
  for (let i = 2; i < mesh.vertices.length; i += 3) minimum = Math.min(minimum, mesh.vertices[i]);
  return minimum;
}

const hex2 = (value: number): string => value.toString(16).padStart(2, "0");

/** Unique sorted codes, the index of each value's code, and the counts. */
function uniqueCodes(values: Uint32Array): { codes: number[]; inverse: Uint32Array; counts: Float64Array } {
  const codes = unique(values).values as Uint32Array;
  const position = new Map<number, number>();
  codes.forEach((code, index) => position.set(code, index));
  const inverse = new Uint32Array(values.length);
  const counts = new Float64Array(codes.length);
  values.forEach((code, index) => {
    const at = position.get(code)!;
    inverse[index] = at;
    counts[at] += 1;
  });
  return { codes: [...codes], inverse, counts };
}

export interface SegmentedGlbOptions {
  maxMeshes?: number;
  /** The outline of a batch preview, in preview coordinates. */
  outlineMesh?: Trimesh | null;
  /** The real backing of a batch preview, in place of a plate from the mask. */
  backingPart?: Trimesh | null;
  totalLayers?: number;
}

/**
 * `generate_segmented_glb` up to the export: one mesh per colour (rare colours merged first), the backing
 * plate, the outline of a batch preview, and an invisible rectangle of the canvas. Writes
 * `cache.color_contours`. Null where upstream returns None without exporting. A material-archive cache with a
 * material matrix gets one appearance mesh (by relief identity) and one mesh per lower physical layer instead of
 * the colour meshes. Call initGeos(), initEarcut() and initManifold() first.
 */
export function buildSegmentedGlbScene(
  cv: OpenCV,
  cache: SegmentedGlbCache,
  { maxMeshes = 128, outlineMesh = null, backingPart = null, totalLayers = 25 }: SegmentedGlbOptions = {},
): SegmentedGlbScene | null {
  checkTaskCancelled();
  // Either array form (see toImage): S02 hands mask_solid on as { dtype, shape, data }, P03 as an ImageArray.
  let rgb = cache.matched_rgb == null ? null : toImage(cache.matched_rgb);
  let solid = cache.mask_solid == null ? null : toImage(cache.mask_solid);
  if (rgb === null || solid === null) return null;
  let identity = resolveHeightIdentityRgb(cache, rgb);
  let materialMatrix = materialMatrixForSegmentedGlb(cache, solid);
  let backing = cache.backing_mask == null ? null : toImage(cache.backing_mask);
  if (backing !== null && (backing.height !== solid.height || backing.width !== solid.width)) {
    log.warning("Backing mask shape mismatch; falling back to mask_solid", {
      event: "segmented_glb_backing_mask_mismatch",
      backing_mask_shape: [backing.height, backing.width],
      mask_solid_shape: [solid.height, solid.width],
    });
    backing = null;
  }
  const override = cache.glb_max_meshes;
  if (typeof override === "number" && Number.isInteger(override) && override > maxMeshes) maxMeshes = override;

  let { height, width } = rgb;
  let scene: Scene | null = null;
  try {
    // 1. Downsample large images.
    checkTaskCancelled();
    const factor = resolveGlbDownsampleFactor(width * height);
    if (factor > 1) {
      log.debug(`Downsampling by ${factor}x`);
      const size = [Math.floor(width / factor), Math.floor(height / factor)] as const;
      rgb = cv.resize(rgb, size, INTER_NEAREST);
      solid = cv.resize(solid, size, INTER_NEAREST);
      identity = cv.resize(identity, size, INTER_NEAREST);
      if (backing !== null) backing = cv.resize(backing, size, INTER_NEAREST);
      if (materialMatrix !== null) materialMatrix = resizeMaterialMatrixNearest(cv, materialMatrix, ...size);
      [width, height] = size;
    }

    // 2. The colours of the solid pixels.
    checkTaskCancelled();
    const solidIndices: number[] = [];
    for (let i = 0; i < width * height; i++) if (solid.data[i]) solidIndices.push(i);
    if (solidIndices.length === 0) {
      log.warning("No solid pixels, returning None");
      return null;
    }
    const solidCodes = Uint32Array.from(solidIndices, (i) => {
      const p = i * rgb!.channels;
      return ((rgb!.data[p] << 16) | (rgb!.data[p + 1] << 8) | rgb!.data[p + 2]) >>> 0;
    });
    let { codes, inverse, counts } = uniqueCodes(solidCodes);

    // 3. Merge rare colours.
    checkTaskCancelled();
    if (codes.length > maxMeshes) {
      const colors = new Uint8Array(codes.length * 3);
      codes.forEach((code, i) => colors.set([(code >> 16) & 0xff, (code >> 8) & 0xff, code & 0xff], i * 3));
      const merged = mergeLowFrequencyColors(colors, counts, maxMeshes);
      const mergedCodes = Array.from({ length: codes.length }, (_, i) =>
        ((merged[i * 3] << 16) | (merged[i * 3 + 1] << 8) | merged[i * 3 + 2]) >>> 0);
      ({ codes, inverse, counts } = uniqueCodes(Uint32Array.from(inverse, (index) => mergedCodes[index])));
      log.debug(`After merge: ${codes.length} colors`);
    }
    const colorIndices: number[][] = codes.map(() => []);
    inverse.forEach((index, i) => colorIndices[index].push(solidIndices[i]));

    // 4. A mesh and the contours of each colour.
    checkTaskCancelled();
    scene = new Scene();
    const contours = new Map<string, Contours>();
    const pixelScale = resolveGlbPixelScale(cache.target_width_mm, width);
    const layerHeightMm = resolveLayerHeightMm(cache);
    const scale = scaleMatrix(pixelScale, pixelScale, layerHeightMm);
    const match = new Uint8Array(width * height);
    const matchImage: ImageArray = { data: match, height, width, channels: 1 };
    // A material archive: appearance shells by relief identity, one mesh for all of them (layer 0).
    const appearance = new Uint8Array(width * height);
    const appearanceImage: ImageArray = { data: appearance, height, width, channels: 1 };
    const appearanceParts: Trimesh[] = [];
    const heightSegments: Record<string, number | string>[] = [];
    let appearanceCursor = 0;
    const identityCodes = new Uint32Array(width * height);
    for (let i = 0, p = 0; i < identityCodes.length; i++, p += identity.channels) {
      identityCodes[i] = ((identity.data[p] << 16) | (identity.data[p + 1] << 8) | identity.data[p + 2]) >>> 0;
    }
    codes.forEach((code, index) => {
      checkTaskCancelled();
      const rgba = [(code >> 16) & 0xff, (code >> 8) & 0xff, code & 0xff, 255];
      const hex = rgba.slice(0, 3).map(hex2).join("");
      const indices = colorIndices[index];
      if (indices.length === 0) return;
      for (const i of indices) match[i] = 255;
      if (materialMatrix !== null) {
        const topZOffsetMm = (materialMatrix.layers - 1) * layerHeightMm;
        const byIdentity = new Map<number, number[]>();
        for (const i of indices) {
          const key = identityCodes[i]!;
          if (!byIdentity.has(key)) byIdentity.set(key, []);
          byIdentity.get(key)!.push(i);
        }
        for (const heightCode of [...byIdentity.keys()].sort((a, b) => a - b)) {
          checkTaskCancelled();
          const heightIndices = byIdentity.get(heightCode)!;
          for (const i of heightIndices) appearance[i] = 1;
          const shell = buildColorExtrudedMesh(appearanceImage, height, 1, rgba);
          for (const i of heightIndices) appearance[i] = 0;
          if (shell === null) continue;
          const open = removeMeshBottomCap(shell);
          if (open === null) continue;
          const placed = placeLayerMesh(open, scale, topZOffsetMm);
          heightSegments.push({
            height_key: [(heightCode >> 16) & 0xff, (heightCode >> 8) & 0xff, heightCode & 0xff].map(hex2).join(""),
            display_hex: hex, vertex_start: appearanceCursor, vertex_count: placed.vertexCount,
          });
          appearanceCursor += placed.vertexCount;
          appearanceParts.push(placed);
        }
        const found = extractMaskContours(cv, matchImage, pixelScale);
        if (found.length) contours.set(hex, found);
        for (const i of indices) match[i] = 0;
        return;
      }
      const extruded = buildColorExtrudedMesh(matchImage, height, totalLayers, rgba);
      if (extruded !== null) {
        // `_assign_mesh_material_rgba`: the face colours become a material. Then upstream scales.
        const mesh = applyTransform(extruded, scale);
        mesh.visual = new TextureVisuals(new PBRMaterial({ name: `color_${hex}_material`, baseColorFactor: rgba }));
        const minZ = minimumZ(mesh);
        if (minZ !== 0) for (let i = 2; i < mesh.vertices.length; i += 3) mesh.vertices[i] -= minZ;
        scene!.addGeometry(mesh, null, `color_${hex}`);
      }
      const found = extractMaskContours(cv, matchImage, pixelScale);
      if (found.length) contours.set(hex, found);
      for (const i of indices) match[i] = 0;
    });
    if (materialMatrix !== null) {
      const appearanceMesh = concatenateLayeredMeshParts(appearanceParts, { height_segments: heightSegments });
      if (appearanceMesh !== null) {
        assignMeshMaterialRgba(appearanceMesh, [255, 255, 255, 255], "layered_appearance_palette");
        scene.addGeometry(appearanceMesh, "color_layered_appearance_l000", "color_layered_appearance_l000");
      }
      addMaterialMatrixColorMeshes(scene, cache, materialMatrix, solid, height, pixelScale);
    }
    if (scene.geometry.size === 0) {
      log.warning("No meshes generated");
      return null;
    }

    // 4.5 The backing plate.
    checkTaskCancelled();
    if (backingPart !== null) {
      scene.addGeometry(backingPart, null, "backing_plate");
    } else {
      const plate = buildColorExtrudedMesh(backing ?? solid, height, 1, [245, 245, 245, 255]);
      if (plate === null) {
        log.warning("Backing plate skipped: mask extrusion returned no mesh");
      } else {
        const mesh = applyTransform(plate, scale);
        mesh.visual.faceColors = [245, 245, 245, 255];
        scene.addGeometry(mesh, null, "backing_plate");
      }
    }
    if (outlineMesh !== null) scene.addGeometry(outlineMesh, "Outline", "Outline");

    checkTaskCancelled();
    const canvas = buildPreviewCanvasBoundsMesh(width, height, pixelScale);
    if (canvas !== null) scene.addGeometry(canvas, null, PREVIEW_CANVAS_BOUNDS_NODE_NAME);
    cache.color_contours = contours;
    log.debug(`Extracted contours for ${contours.size} colors`);
    return { scene, colorContours: contours };
  } catch (error) {
    if (!isSegmentedGlbError(error)) throw error;
    logSegmentedGlbFailure(error, { width, height, geometryCount: scene?.geometry.size ?? 0, maxMeshes });
    return null;
  }
}

/**
 * `generate_segmented_glb`: {@link buildSegmentedGlbScene}, then the GLB export with the index-buffer sorting
 * of the default kernel request. Writes the GLB to temporary storage and returns its path, or null where
 * upstream returns None.
 */
export async function generateSegmentedGlb(
  cv: OpenCV,
  cache: SegmentedGlbCache,
  options: SegmentedGlbOptions = {},
): Promise<string | null> {
  await initGlbKernels();
  const built = buildSegmentedGlbScene(cv, cache, options);
  if (built === null) return null;
  const { scene } = built;
  try {
    checkTaskCancelled();
    const data = exportSceneGlb(scene, { bufferPostprocessor: sortTriangleIndexBuffersForGzip });
    checkTaskCancelled();
    const path = await writeFile(data, ".glb");
    log.debug(`Exported ${scene.geometry.size} meshes -> ${path}`);
    return path;
  } catch (error) {
    if (!isSegmentedGlbError(error)) throw error;
    const rgb = toImage(cache.matched_rgb!);
    const factor = resolveGlbDownsampleFactor(rgb.width * rgb.height);
    logSegmentedGlbFailure(error, {
      width: factor > 1 ? Math.floor(rgb.width / factor) : rgb.width,
      height: factor > 1 ? Math.floor(rgb.height / factor) : rgb.height,
      geometryCount: scene.geometry.size,
      maxMeshes: Math.max(options.maxMeshes ?? 128, typeof cache.glb_max_meshes === "number" ? cache.glb_max_meshes : 0),
    });
    return null;
  }
}

/**
 * _build_preview_canvas_bounds_mesh: an invisible rectangle of the whole canvas (mm, Z = 0), which the
 * frontend uses to place overlays. Null for an empty canvas.
 */
export function buildPreviewCanvasBoundsMesh(width: number, height: number, pixelScale: number): Trimesh | null {
  if (width <= 0 || height <= 0 || pixelScale <= 0) return null;
  const canvasW = width * pixelScale;
  const canvasH = height * pixelScale;
  const mesh = new Trimesh(
    Float64Array.of(0, 0, 0, canvasW, 0, 0, canvasW, canvasH, 0, 0, canvasH, 0),
    Uint32Array.of(0, 1, 2, 0, 2, 3),
  );
  mesh.visual.faceColors = [0, 0, 0, 0];
  return mesh;
}

/**
 * generate_empty_bed_glb: a GLB with only the print bed. Upstream writes OUTPUT_DIR/empty_bed_{w}x{h}.glb;
 * here the GLB is a new file in temporary storage, and its storage path is returned. Null on failure.
 */
export async function generateEmptyBedGlb(
  bedW: number | null = null,
  bedH: number | null = null,
  isDark = false,
): Promise<string | null> {
  try {
    // The texture is written as PNG with imagecodec.
    await Promise.all([initEarcut(), initImageCodec()]);
    if (bedW === null || bedH === null) [bedW, bedH] = BedManager.getBedSize(BedManager.DEFAULT_BED);
    const bedMesh = createBedMesh(bedW, bedH, isDark);
    if (bedMesh === null) return null;
    const glbScene = new Scene();
    glbScene.addGeometry(bedMesh, null, "bed");
    return await writeFile(exportSceneGlb(glbScene), ".glb");
  } catch (error) {
    if (![OSError, ValueError, PyTypeError, RuntimeError].some((type) => error instanceof type)) throw error;
    log.warning(`Failed: ${(error as Error).message}`);
    return null;
  }
}

// ---------------------------------------------------------------- cloisonné

/** The keys of the pipeline context that the preview of the cloisonné parts reads. */
export interface CloisonnePreviewContext {
  scene: Scene;
  cloisonne_design?: CloisonneDesign | null;
  cloisonne_fill_mode?: string;
  /** Row-major 4x4 matrix from the print bed to the artwork, from S09. */
  cloisonne_bed_to_artwork?: readonly number[];
  matched_rgb?: ImageArray;
  pixel_scale?: number;
}

/** The unlit side of the artwork texture: a white texel, which leaves the colour of the filament. */
const ENAMEL_SIDE_U = 0.5;

/** `_apply_enamel_preview`: the matched enamel on the printed faces, and the filament on their edges. */
function enamelPreview(cv: OpenCV, ctx: CloisonnePreviewContext): Map<string, Trimesh> {
  const replacements = new Map<string, Trimesh>();
  const { cloisonne_design: design, matched_rgb: matched, pixel_scale: pitch } = ctx;
  if (!design || !matched || matched.channels !== 3 || matched.data.length === 0) return replacements;
  if (pitch === undefined || !Number.isFinite(pitch) || pitch <= 0) return replacements;
  const enamel = [...ctx.scene.geometry].filter(([, mesh]) => mesh.metadata.lumina_print_role === "optical_enamel");
  if (enamel.length === 0) return replacements;

  const { height, width } = matched;
  // One shared texture. The last white texel multiplies the original filament colour on sidewalls and
  // undersides. The artwork is padded at the seam.
  const rows = height + 3;
  const atlas = new Uint8Array(rows * width * 3).fill(255);
  atlas.set(matched.data);
  if (!design.pixelRecipes) {
    const labels = { data: new Int32Array(height * width), height, width };
    design.fills.forEach((cell, index) => paintPoly(cv, cell.footprint, labels, index + 1, [0, height * pitch], pitch));
    labels.data.forEach((label, index) => {
      if (label > 0) atlas.set(design.fills[label - 1].rgb, index * 3);
    });
  }
  atlas.copyWithin(height * width * 3, (height - 1) * width * 3, height * width * 3);
  const material = new PBRMaterial({
    name: "Enamel", baseColorTexture: Image.fromArray({ data: atlas, height: rows, width, channels: 3 }),
    metallicFactor: 0, roughnessFactor: 0.65,
  });
  const m = ctx.cloisonne_bed_to_artwork ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const [name, mesh] of enamel) {
    const normals = faceNormals(mesh);
    const isTop = Uint8Array.from({ length: mesh.faceCount }, (_, face) => (normals[face * 3 + 2] > 0.9999 ? 1 : 0));
    if (!isTop.includes(1)) continue;
    // Split vertex UVs at the top/side seam without moving a triangle.
    const { faces, vertexIds, mapped } = splitVertices(mesh, isTop);
    const count = vertexIds.length;
    const vertices = new Float64Array(count * 3);
    const uv = new Float64Array(count * 2);
    const colors = new Uint8Array(count * 4);
    const filament = mesh.visual.vertexColors;
    for (let index = 0; index < count; index++) {
      const from = vertexIds[index];
      const [x, y, z] = [mesh.vertices[from * 3], mesh.vertices[from * 3 + 1], mesh.vertices[from * 3 + 2]];
      vertices.set([x, y, z], index * 3);
      if (mapped[index]) {
        uv[index * 2] = (m[0] * x + m[1] * y + m[2] * z + m[3]) / (pitch * width);
        uv[index * 2 + 1] = ((m[4] * x + m[5] * y + m[6] * z + m[7]) / pitch + rows - height) / rows;
        colors.fill(255, index * 4, index * 4 + 4);
      } else {
        uv[index * 2] = ENAMEL_SIDE_U;
        uv[index * 2 + 1] = 1 / rows;
        colors.set(filament.subarray(from * 4, from * 4 + 4), index * 4);
      }
    }
    const preview = new Trimesh(vertices, faces, mesh.metadata);
    preview.visual = new TextureVisuals(material, uv, colors);
    replacements.set(name, preview);
  }
  return replacements;
}

/**
 * `trimesh.visual.texture.unmerge_faces()` with one flag for each face: a vertex of faces with both flags becomes two.
 * Gives the new faces, and the old vertex and the flag of each new vertex.
 */
function splitVertices(mesh: Trimesh, flags: Uint8Array): {
  faces: Uint32Array; vertexIds: Int32Array; mapped: Uint8Array;
} {
  const { faces, vertexCount } = mesh;
  // np.unique sorts the pairs by flag, then by vertex.
  const position = new Int32Array(vertexCount * 2).fill(-1);
  for (let corner = 0; corner < faces.length; corner++) {
    position[flags[Math.floor(corner / 3)] * vertexCount + faces[corner]] = 0;
  }
  const pairs: number[] = [];
  position.forEach((used, pair) => {
    if (used === 0) position[pair] = pairs.push(pair) - 1;
  });
  // Upstream's argsort is not stable, which decides the order of the two vertices at a seam.
  const order = argsort(Int32Array.from(pairs, (pair) => pair % vertexCount));
  const remap = new Int32Array(order.length);
  order.forEach((pair, index) => {
    remap[pair] = index;
  });
  return {
    faces: Uint32Array.from(faces, (vertex, corner) =>
      remap[position[flags[Math.floor(corner / 3)] * vertexCount + vertex]]),
    vertexIds: Int32Array.from(order, (pair) => pairs[pair] % vertexCount),
    mapped: Uint8Array.from(order, (pair) => (pairs[pair] >= vertexCount ? 1 : 0)),
  };
}

const WIRE_ROLES: readonly unknown[] = ["wire", "empty_lineart_wire", "custom_empty_wire", "custom_flat_wire"];

/**
 * `_cloisonne_preview_scene`: the parts of the print with materials for the 3D preview. The scene of the context stays
 * as it is. The frontend finds the wire by the name of its material (utils/cloisonneWireMaterial.ts).
 */
export function cloisonnePreviewScene(cv: OpenCV, ctx: CloisonnePreviewContext): Scene {
  const { scene } = ctx;
  const replacements = (ctx.cloisonne_fill_mode ?? "printed") === "printed"
    ? enamelPreview(cv, ctx) : new Map<string, Trimesh>();
  for (const [name, mesh] of scene.geometry) {
    const role = mesh.metadata.lumina_print_role;
    if (role === "flat_enamel" && mesh.faces.length > 0) {
      const flat = mesh.copy();
      flat.visual = new TextureVisuals(new PBRMaterial({
        name: "FlatEnamel", baseColorFactor: mesh.visual.faceColors.subarray(0, 4), metallicFactor: 0,
        roughnessFactor: 0.65,
      }));
      replacements.set(name, flat);
    } else if (WIRE_ROLES.includes(role)) {
      // Independent face corners keep the crown, shoulder and sidewall normals distinct.
      const { faces, vertices } = mesh;
      const corners = new Float64Array(faces.length * 3);
      const normals = new Float64Array(faces.length * 3);
      const ofFaces = faceNormals(mesh);
      for (let corner = 0; corner < faces.length; corner++) {
        const face = Math.floor(corner / 3);
        for (let axis = 0; axis < 3; axis++) {
          corners[corner * 3 + axis] = vertices[faces[corner] * 3 + axis];
          normals[corner * 3 + axis] = ofFaces[face * 3 + axis];
        }
      }
      const wire = new Trimesh(corners, Uint32Array.from(faces, (_, corner) => corner), { ...mesh.metadata });
      wire.vertexNormals = normals;
      wire.visual = new TextureVisuals(new PBRMaterial({
        name: "CloisonneWireGold", baseColorFactor: [0.91, 0.74, 0.35, 1.0], metallicFactor: 0.88,
        roughnessFactor: 0.25,
      }));
      replacements.set(name, wire);
    }
  }
  if (replacements.size === 0) return scene;
  const preview = new Scene();
  Object.assign(preview.metadata, scene.metadata);
  for (const [name, mesh] of scene.geometry) preview.geometry.set(name, replacements.get(name) ?? mesh);
  for (const [node, name] of scene.nodes) preview.nodes.set(node, name);
  return preview;
}

// ---------------------------------------------------------------- stage

/** The S11 keys of the pipeline context. */
export interface GlbPreviewContext extends Record<string, unknown> {
  matched_rgb: ImageArray;
  /** Either array form (toImage): S02 gives { dtype, shape, data }, P03 an ImageArray. */
  mask_solid: ImageArray | NpyImage;
  pixel_scale: number;
  image_path: string;
  total_layers?: number;
  layer_height_mm?: unknown;
  material_source?: unknown;
  material_layer_height_mm?: unknown;
  preview_glb_path?: string | null;
  high_precision_3d_preview?: boolean;
  quantize_colors?: unknown;
  batch_preview?: boolean;
  preview_outline_mesh?: Trimesh | null;
  /** The separate backing that belongs to the outline, from S08. */
  preview_backing_mesh?: Trimesh | null;
  progress?: ((fraction: number, message: string) => void) | null;
  /** From S07: the keys of CloisonnePreviewContext are also read. */
  cloisonne_parts_built?: boolean;
  // Results
  /** The storage path of the GLB, or null. */
  glb_path?: string | null;
  /**
   * Web only: the name that upstream gives the file of `glb_path`: `{image name}_Preview_{time}.glb` or
   * `cloisonne_{id}.glb`.
   */
  glb_filename?: string;
  _hifi_timings?: Record<string, unknown>;
}

/**
 * S11: the preview of the finished cloisonné parts, or the segmented GLB preview. An existing `preview_glb_path` in temporary storage is reused. Otherwise
 * the GLB is built and written to temporary storage, and `glb_path` is its path; it is null where upstream
 * returns None (no solid pixels, no meshes, or a handled error).
 */
export async function run(ctx: GlbPreviewContext, { cv }: { cv?: OpenCV } = {}): Promise<GlbPreviewContext> {
  const start = performance.now();
  const timings = (): Record<string, unknown> => (ctx._hifi_timings ??= {});
  if (ctx.cloisonne_parts_built) {
    const [opencv] = await Promise.all([cv ?? loadOpenCV(), initImageCodec()]);
    const scene = cloisonnePreviewScene(opencv, ctx as unknown as CloisonnePreviewContext);
    ctx.glb_path = await writeFile(exportSceneGlb(scene), ".glb");
    ctx.glb_filename = `cloisonne_${crypto.randomUUID().replaceAll("-", "")}.glb`;
    timings().glb_preview_s = (performance.now() - start) / 1000;
    return ctx;
  }
  const reusable = ctx.preview_glb_path;
  if (typeof reusable === "string" && await fileExists(reusable)) {
    ctx.progress?.(0.90, "复用 3D 预览中... | Reusing 3D preview...");
    ctx.glb_path = reusable;
    const seconds = (performance.now() - start) / 1000;
    timings().glb_preview_s = seconds;
    log.debug(`glb_preview reused: ${seconds.toFixed(3)}s`);
    return ctx;
  }
  const { cache, options } = previewCache(ctx);
  const filename = generatePreviewFilename(basenameWithoutExtension(ctx.image_path));
  const path = await generateSegmentedGlb(cv ?? await loadOpenCV(), cache, options);
  ctx.glb_path = path;
  if (path !== null) ctx.glb_filename = filename;
  const seconds = (performance.now() - start) / 1000;
  log.debug(`glb_preview done: ${seconds.toFixed(3)}s`);
  timings().glb_preview_s = seconds;
  return ctx;
}

/** What run() does before the export: the preview cache of the context, and its scene. */
export async function buildGlbPreviewScene(ctx: GlbPreviewContext, cv?: OpenCV): Promise<SegmentedGlbScene | null> {
  const { cache, options } = previewCache(ctx);
  await initGlbKernels();
  return buildSegmentedGlbScene(cv ?? await loadOpenCV(), cache, options);
}

/** The cache and options that run() passes to generate_segmented_glb. */
function previewCache(ctx: GlbPreviewContext): {
  cache: SegmentedGlbCache & Record<string, unknown>; options: SegmentedGlbOptions;
} {
  for (const key of ["matched_rgb", "mask_solid", "pixel_scale", "image_path"]) {
    if (!(key in ctx)) throw new KeyError(key);
  }
  ctx.progress?.(0.90, "生成 3D 预览中... | Generating 3D preview...");
  const { pixel_scale: pixelScale } = ctx;
  const rgb = toImage(ctx.matched_rgb);
  const mask = toImage(ctx.mask_solid);
  const cache: SegmentedGlbCache & Record<string, unknown> = {
    matched_rgb: rgb,
    mask_solid: mask,
    target_w: rgb.width,
    target_h: rgb.height,
    target_width_mm: pixelScale * rgb.width,
    layer_height_mm: resolveLayerHeightMm(ctx),
  };
  if (ctx.high_precision_3d_preview) {
    let budget = 0;
    try {
      budget = pyIntNumber(ctx.quantize_colors || 0);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
    if (budget > 128) cache.glb_max_meshes = budget;
  }
  let options: SegmentedGlbOptions = {};
  if (ctx.batch_preview) {
    if (!("total_layers" in ctx)) throw new KeyError("total_layers");
    options = {
      outlineMesh: ctx.preview_outline_mesh ?? null, backingPart: ctx.preview_backing_mesh ?? null,
      totalLayers: ctx.total_layers,
    };
  }
  return { cache, options };
}
