// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/visible_region_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Upstream stores one dict per component. A JavaScript Map or Set cannot hold more than 2**24 entries and
// many small objects are slow to send between Workers, so components are rows of one Int32Array here. Use
// `getComponent` and `getComponentAt` to read them. A label is the number of its row, starting at 1.
// Functions that use OpenCV get it as their first argument. They are slow: in the engine, use the worker
// functions at the end of this file. The other functions have no `await` and only use plain data.
import { type NdArray, isNdArray } from "../core/ndarray";
import { IndexError, KeyError, OverflowError, PyTypeError, ValueError } from "../engine/errors";
import { sessionLocks } from "../engine/session_lock";
import { transferResult } from "../engine/tasks";
import { unique } from "../lib/np_sort";
import { pyBool, pyFloatValue, pyIntNumber, pyLower } from "../lib/py_builtins";
import {
  CC_STAT_AREA, CC_STAT_HEIGHT, CC_STAT_LEFT, CC_STAT_TOP, CC_STAT_WIDTH, type OpenCV, loadOpenCV,
} from "../wasm/opencv";
import type { SessionData, SessionStore } from "./session_store";
import { getLogger } from "./structured_logging";

export const VISIBLE_REGION_GENERATION_KEY = "visible_region_cache_generation";
export const VISIBLE_REGION_CACHE_KEY = "visible_region_component_cache";

const log = getLogger("api.visible_region_cache");

export type Mask = NdArray<"bool">;
export type Contours = number[][][];

/** The fields of the preview cache that are used here. Their values can have any type, as in Python. */
export interface VisibleRegionInput {
  matched_rgb?: NdArray | null;
  mask_solid?: NdArray | null;
  target_w?: unknown;
  target_width_mm?: unknown;
}

export interface VisibleRegionCache {
  generation: number;
  width: number;
  height: number;
  pixel_scale: number;
  label_map: NdArray<"uint32">;
  /** Eight values per component: colour (0xRRGGBB), pixel count, bbox (x, y, w, h) and anchor (x, y). */
  components: Int32Array;
  /** Contours that `ensureComponentContours` computed, by label. */
  contours: Map<number, Contours>;
  /** Only has the clicked component. Do not save it as the full cache. */
  partial?: true;
}

export interface VisibleComponent {
  region_id: string;
  color_hex: string;
  pixel_count: number;
  bbox: [x: number, y: number, width: number, height: number];
  anchor: [x: number, y: number];
  contours: Contours | null;
}

export interface VisibleComponentMetadata extends Omit<VisibleComponent, "contours"> {
  label: number;
}

/** Computes `buildVisibleRegionComponentCache` in a compute Worker. */
export type BuildVisibleRegions = (
  previewCache: VisibleRegionInput,
  generation: number,
) => Promise<VisibleRegionCache>;

const COLUMNS = 8;

/** Per-session lock for building the cache. */
export const getVisibleRegionCacheBuildLock = sessionLocks();

/** Return the current visible-region cache generation. */
export function getVisibleRegionGeneration(sessionData: SessionData): number {
  const value: unknown = sessionData[VISIBLE_REGION_GENERATION_KEY];
  try {
    return pyIntNumber(pyBool(value) ? value : 0);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return 0;
    throw error;
  }
}

/** Invalidate cached visible connected components after RGB changes. */
export function invalidateVisibleRegionCache(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
): void {
  const generation = getVisibleRegionGeneration(sessionData) + 1;
  sessionData[VISIBLE_REGION_GENERATION_KEY] = generation;
  sessionData[VISIBLE_REGION_CACHE_KEY] = null;
  store.put(sessionId, VISIBLE_REGION_GENERATION_KEY, generation);
  store.put(sessionId, VISIBLE_REGION_CACHE_KEY, null);
}

/** Return the cache if it belongs to the current generation. */
export function getValidVisibleRegionCache(sessionData: SessionData): VisibleRegionCache | null {
  const cache: unknown = sessionData[VISIBLE_REGION_CACHE_KEY];
  if (cache === null || typeof cache !== "object" || isNdArray(cache)) return null;
  const { generation = -1, label_map, components } = cache as Partial<VisibleRegionCache>;
  if (pyIntNumber(generation) !== getVisibleRegionGeneration(sessionData)) return null;
  if (!isNdArray(label_map) || !(components instanceof Int32Array)) return null;
  return cache as VisibleRegionCache;
}

/** Python's text for an array shape. */
export function shapeText(shape: readonly number[]): string {
  return `(${shape.join(", ")}${shape.length === 1 ? "," : ""})`;
}

export function sameShape(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((size, axis) => size === b[axis]);
}

/** `np.asarray(array, dtype=bool)`: 0 or 1 per element. Like NumPy, it does not copy a bool array. */
export function boolData({ dtype, data }: NdArray): Uint8Array {
  if (dtype === "bool") return data;
  const out = new Uint8Array(data.length);
  // NaN is true. A bigint is never equal to the number 0.
  for (let i = 0; i < out.length; i++) out[i] = data[i] !== 0 && data[i] !== 0n ? 1 : 0;
  return out;
}

/** `np.asarray(array, dtype=np.uint8)`. Like NumPy, it does not copy a uint8 array. */
export function uint8Data({ dtype, data }: NdArray): Uint8Array {
  if (dtype === "uint8" || dtype === "bool") return data;
  if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
    const out = new Uint8Array(data.length);
    for (let i = 0; i < out.length; i++) out[i] = Number(BigInt.asUintN(8, data[i]));
    return out;
  }
  return Uint8Array.from(data);
}

/** Sorted colours (0xRRGGBB) of the pixels in the mask. A table of 16 MiB uses less memory than sorting. */
export function uniqueColors(rgb: Uint8Array, channels: number, mask: Uint8Array): number[] {
  const seen = new Uint8Array(2 ** 24);
  for (let i = 0, p = 0; i < mask.length; i++, p += channels) {
    if (mask[i]) seen[(rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2]] = 1;
  }
  const colors: number[] = [];
  for (let color = seen.indexOf(1); color >= 0; color = seen.indexOf(1, color + 1)) colors.push(color);
  return colors;
}

export function colorToHex(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

interface VisibleImage {
  rgb: Uint8Array;
  channels: number;
  height: number;
  width: number;
  maskSolid: NdArray;
}

function visibleImage({ matched_rgb: rgb, mask_solid: maskSolid }: VisibleRegionInput): VisibleImage {
  if (!rgb || !maskSolid) throw new ValueError("Preview cache missing matched_rgb or mask_solid.");
  if (rgb.shape.length !== 3 || rgb.shape[2] < 3) {
    throw new ValueError("Preview cache matched_rgb has invalid shape.");
  }
  const [height, width, channels] = rgb.shape;
  return { rgb: uint8Data(rgb), channels, height, width, maskSolid };
}

function solidData({ maskSolid, height, width }: VisibleImage): Uint8Array {
  if (!sameShape(maskSolid.shape, [height, width])) {
    throw new ValueError(
      `mask_solid shape ${shapeText(maskSolid.shape)} does not match matched_rgb ${height}x${width}.`,
    );
  }
  return boolData(maskSolid);
}

/** Connected components of one colour. `mask` is overwritten. */
function labelColor(cv: OpenCV, image: VisibleImage, solid: Uint8Array, color: number, mask: Uint8Array) {
  const { rgb, channels, height, width } = image;
  const [r, g, b] = [color >> 16, (color >> 8) & 0xff, color & 0xff];
  for (let i = 0, p = 0; i < mask.length; i++, p += channels) {
    mask[i] = solid[i] && rgb[p] === r && rgb[p + 1] === g && rgb[p + 2] === b ? 1 : 0;
  }
  const [count, labels, stats] = cv.connectedComponentsWithStats({ data: mask, height, width, channels: 1 }, 4);
  return { count, labels: labels.data, stats: stats.data };
}

/** Fills the row of a component. Its anchor is its first pixel. */
function setRow(
  row: Int32Array, color: number, stats: Int32Array, label: number, pixel: number, width: number,
): void {
  const at = (column: number) => stats[label * 5 + column];
  row[0] = color;
  row[1] = at(CC_STAT_AREA);
  row[2] = at(CC_STAT_LEFT);
  row[3] = at(CC_STAT_TOP);
  row[4] = at(CC_STAT_WIDTH);
  row[5] = at(CC_STAT_HEIGHT);
  row[6] = pixel % width;
  row[7] = Math.floor(pixel / width);
}

/** Build connected components for the current visible matched RGB image. */
export function buildVisibleRegionComponentCache(
  cv: OpenCV,
  previewCache: VisibleRegionInput,
  { generation }: { generation: number },
): VisibleRegionCache {
  const startedAt = performance.now();
  const image = visibleImage(previewCache);
  const { height, width } = image;
  const solid = solidData(image);
  const pixelScale = resolvePixelScale(previewCache, width);
  const colors = uniqueColors(image.rgb, image.channels, solid);

  const labelMap = new Uint32Array(height * width);
  const mask = new Uint8Array(height * width);
  let rows = new Int32Array(0);
  let total = 0;
  for (const color of colors) {
    const { count, labels, stats } = labelColor(cv, image, solid, color, mask);
    const size = (total + count - 1) * COLUMNS;
    if (size > rows.length) {
      const old = rows;
      rows = new Int32Array(Math.max(size, old.length * 2));
      rows.set(old);
    }
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i];
      if (label === 0) continue;
      labelMap[i] = total + label;
      const start = (total + label - 1) * COLUMNS;
      if (rows[start + 1] === 0) setRow(rows.subarray(start), color, stats, label, i, width);
    }
    total += count - 1;
  }

  log.debug("visible-region component cache built", {
    event: "visible_region_component_cache_built",
    generation,
    width,
    height,
    component_count: total,
    color_count: colors.length,
    elapsed_ms: Math.round((performance.now() - startedAt) * 100) / 100,
  });
  return {
    generation,
    width,
    height,
    pixel_scale: pixelScale,
    label_map: { dtype: "uint32", shape: [height, width], data: labelMap },
    components: rows.slice(0, total * COLUMNS),
    contours: new Map(),
  };
}

/** Save the full cache in the session. */
export function storeVisibleRegionComponentCache(
  sessionId: string,
  store: SessionStore,
  cache: VisibleRegionCache,
): void {
  store.put(sessionId, VISIBLE_REGION_CACHE_KEY, cache);
}

/** Build the cache in the background. The result is only saved if the session still needs it. */
export function scheduleVisibleRegionCachePrewarm(
  sessionId: string,
  store: SessionStore,
  previewCache: VisibleRegionInput | null,
  { generation, build }: { generation: number; build: BuildVisibleRegions },
): void {
  if (previewCache === null) return;
  void getVisibleRegionCacheBuildLock(sessionId).run(async () => {
    try {
      const before = store.get(sessionId);
      if (before === null) return;
      if (getValidVisibleRegionCache(before)?.generation === generation) return;
      const cache = await build(previewCache, generation);
      // There must be no `await` after this check: put() would create a session that does not exist.
      const latest = store.get(sessionId);
      if (latest === null || getVisibleRegionGeneration(latest) !== generation) return;
      storeVisibleRegionComponentCache(sessionId, store, cache);
    } catch (error) {
      log.debug("visible-region cache prewarm skipped", {
        event: "visible_region_component_cache_prewarm_failed",
        session_id: sessionId,
        error_type: (error as Error).name,
        error_message: (error as Error).message,
      });
    }
  });
}

/** Return a component, or null if the label does not exist. */
export function getComponent(cache: VisibleRegionCache, label: number): VisibleComponent | null {
  if (!(label >= 1 && label * COLUMNS <= cache.components.length)) return null;
  const start = (label - 1) * COLUMNS;
  const [color, pixelCount, x, y, width, height, anchorX, anchorY] =
    cache.components.subarray(start, start + COLUMNS);
  const colorHex = colorToHex(color);
  return {
    // The label depends on how the cache was built. Geometry and colour identify the region in the interface.
    region_id: `region-${cache.generation}:${colorHex}:${pixelCount}:${x},${y},${width},${height}`,
    color_hex: colorHex,
    pixel_count: pixelCount,
    bbox: [x, y, width, height],
    anchor: [anchorX, anchorY],
    contours: cache.contours.get(label) ?? null,
  };
}

/** Return the component at a clicked pixel. */
export function getComponentAt(
  cache: VisibleRegionCache,
  x: number,
  y: number,
): { label: number; component: VisibleComponent } {
  const [height, width] = cache.label_map.shape;
  if (!(x >= 0 && x < width && y >= 0 && y < height)) {
    throw new IndexError(`Coordinates (${x}, ${y}) out of bounds for image ${width}x${height}.`);
  }
  const label = cache.label_map.data[y * width + x];
  if (label === 0) throw new KeyError("Clicked on background area.");
  const component = getComponent(cache, label);
  if (!component) throw new KeyError(`Component label ${label} is missing.`);
  return { label, component };
}

/** Build a cache that only has the component at the clicked pixel. */
export function detectSingleComponentAtPoint(
  cv: OpenCV,
  previewCache: VisibleRegionInput,
  { generation, x, y }: { generation: number; x: number; y: number },
): VisibleRegionCache {
  const image = visibleImage(previewCache);
  const { rgb, channels, height, width } = image;
  if (!(x >= 0 && x < width && y >= 0 && y < height)) {
    throw new ValueError(`Coordinates (${x}, ${y}) out of bounds for image ${width}x${height}.`);
  }
  const solid = solidData(image);
  const clicked = y * width + x;
  if (!solid[clicked]) throw new KeyError("Clicked on background area.");
  const pixelScale = resolvePixelScale(previewCache, width);

  const p = clicked * channels;
  const color = (rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2];
  const { labels, stats } = labelColor(cv, image, solid, color, new Uint8Array(height * width));
  const label = labels[clicked];
  const labelMap = new Uint32Array(height * width);
  const first = labels.indexOf(label);
  for (let i = first; i < labels.length; i++) if (labels[i] === label) labelMap[i] = 1;
  const components = new Int32Array(COLUMNS);
  setRow(components, color, stats, label, first, width);
  return {
    generation,
    width,
    height,
    pixel_scale: pixelScale,
    label_map: { dtype: "uint32", shape: [height, width], data: labelMap },
    components,
    contours: new Map(),
    partial: true,
  };
}

/** Return the mask of one component. */
export function componentMask(cache: VisibleRegionCache, label: number): Mask {
  if (label < 0 || label >= 2 ** 32) {
    throw new OverflowError(`Python integer ${label} out of bounds for uint32`);
  }
  const { data: labels, shape } = cache.label_map;
  const data = new Uint8Array(labels.length);
  for (let i = 0; i < data.length; i++) if (labels[i] === label) data[i] = 1;
  return { dtype: "bool", shape: [...shape], data };
}

/** Return the labels of every component with this colour. */
export function componentLabelsForColor(cache: VisibleRegionCache, colorHex: string): number[] {
  const normalized = pyLower(colorHex.replaceAll("#", ""));
  const labels: number[] = [];
  if (!/^[0-9a-f]{6}$/.test(normalized)) return labels;
  const color = parseInt(normalized, 16);
  for (let i = 0, label = 1; i < cache.components.length; i += COLUMNS, label++) {
    if (cache.components[i] === color) labels.push(label);
  }
  return labels;
}

/** Return the sorted labels of the components that a mask touches. */
export function componentLabelsForMask(cache: VisibleRegionCache, hitMask: NdArray): number[] {
  const { data: labels, shape } = cache.label_map;
  if (!sameShape(hitMask.shape, shape)) {
    throw new ValueError(
      `Hit mask shape ${shapeText(hitMask.shape)} does not match label map ${shapeText(shape)}.`,
    );
  }
  const mask = boolData(hitMask);
  let largest = 0;
  for (let i = 0; i < labels.length; i++) if (mask[i] && labels[i] > largest) largest = labels[i];
  // A table needs 1 byte per label. unique() would need at least 8 bytes per pixel.
  const seen = new Uint8Array(largest + 1);
  for (let i = 0; i < labels.length; i++) if (mask[i]) seen[labels[i]] = 1;
  const found: number[] = [];
  for (let label = 1; label <= largest; label++) if (seen[label]) found.push(label);
  return found;
}

/** Return the mask of several components. Labels that do not exist are ignored. */
export function componentUnionMask(cache: VisibleRegionCache, labels: Iterable<number>): Mask {
  const { data: labelMap, shape } = cache.label_map;
  let largest = 0;
  for (let i = 0; i < labelMap.length; i++) if (labelMap[i] > largest) largest = labelMap[i];
  // A table needs 1 byte per label. isin() would need 8 bytes per pixel.
  const wanted = new Uint8Array(largest + 1);
  for (const label of labels) if (label > 0 && label <= largest) wanted[label] = 1;
  const data = new Uint8Array(labelMap.length);
  for (let i = 0; i < data.length; i++) data[i] = wanted[labelMap[i]];
  return { dtype: "bool", shape: [...shape], data };
}

/** Return the component fields for the interface, sorted by label. */
export function componentMetadata(
  cache: VisibleRegionCache,
  labels: Iterable<number>,
): VisibleComponentMetadata[] {
  const selected: VisibleComponentMetadata[] = [];
  for (const label of unique(Float64Array.from(labels)).values) {
    const component = getComponent(cache, label);
    if (!component) continue;
    const { contours: _contours, ...fields } = component;
    selected.push({ label, ...fields });
  }
  return selected;
}

/** Trace the exact outer and hole boundaries of a selection. */
export function unionMaskContours(cache: VisibleRegionCache, mask: NdArray): Contours {
  const { height, width } = cache;
  if (!sameShape(mask.shape, [height, width])) {
    throw new ValueError(
      `Selection mask shape ${shapeText(mask.shape)} does not match cache ${shapeText([height, width])}.`,
    );
  }
  return boundaryContours(boolData(mask), height, width, 0, 0, cache);
}

/** Return the contours of one component. They are only computed once. */
export function ensureComponentContours(cache: VisibleRegionCache, label: number): Contours {
  const component = getComponent(cache, label);
  if (!component) throw new KeyError(`Component label ${label} is missing.`);
  if (component.contours?.length) return component.contours;
  const [x0, y0, width, height] = component.bbox;
  const { data: labels, shape } = cache.label_map;
  const crop = new Uint8Array(width * height);
  for (let y = 0, i = 0; y < height; y++) {
    const row = (y0 + y) * shape[1] + x0;
    for (let x = 0; x < width; x++, i++) if (labels[row + x] === label) crop[i] = 1;
  }
  const contours = boundaryContours(crop, height, width, x0, y0, cache);
  cache.contours.set(label, contours);
  return contours;
}

/** `int(value)`, or the fallback where Python catches TypeError and ValueError. */
function convertOr<T>(convert: () => T, fallback: T): T {
  try {
    return convert();
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback;
    throw error;
  }
}

function resolvePixelScale(previewCache: VisibleRegionInput, imageWidth: number): number {
  const { target_w: rawWidth, target_width_mm: rawWidthMm } = previewCache;
  let targetW = convertOr(() => pyIntNumber(pyBool(rawWidth) ? rawWidth : imageWidth), imageWidth);
  let widthMm = rawWidthMm === null || rawWidthMm === undefined
    ? targetW
    : convertOr(() => pyFloatValue(rawWidthMm), targetW);
  if (targetW <= 0) targetW = imageWidth;
  if (widthMm <= 0) widthMm = targetW;
  return widthMm / Math.max(1, targetW);
}

// The edges of a pixel with the selected area on the right. Where several edges start at one corner,
// upstream uses the last one it added, and it adds them in this order.
const TOP = 1;
const RIGHT = 2;
const BOTTOM = 4;
const LEFT = 8;

/**
 * Trace the boundaries along the outer edges of the pixels. Like upstream, each loop starts at the
 * remaining corner with the smallest (x, y) and only keeps the points where the direction changes.
 * Upstream stores every edge in a dict. Here each corner has a bit for every edge that starts there.
 * Upstream's checks for broken and short loops are not needed: as many edges end as start at each corner.
 */
function boundaryContours(
  inside: Uint8Array,
  height: number,
  width: number,
  originX: number,
  originY: number,
  { height: imageHeight, pixel_scale: pixelScale }: VisibleRegionCache,
): Contours {
  // Corners are ordered by x and then y, so the first one in the array is the smallest.
  const columnSize = height + 1;
  const edges = new Uint8Array((width + 1) * columnSize);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (!inside[i]) continue;
      const corner = x * columnSize + y;
      if (y === 0 || !inside[i - width]) edges[corner] |= TOP;
      if (x === width - 1 || !inside[i + 1]) edges[corner + columnSize] |= RIGHT;
      if (y === height - 1 || !inside[i + width]) edges[corner + columnSize + 1] |= BOTTOM;
      if (x === 0 || !inside[i - 1]) edges[corner + 1] |= LEFT;
    }
  }

  const contours: Contours = [];
  for (let start = 0; start < edges.length; start++) {
    while (edges[start]) {
      const loop: number[][] = [];
      let corner = start;
      let direction = 0;
      do {
        const edge = 1 << (31 - Math.clz32(edges[corner]));
        if (edge !== direction) {
          const x = Math.floor(corner / columnSize);
          const y = corner - x * columnSize;
          loop.push([(originX + x) * pixelScale, (imageHeight - (originY + y)) * pixelScale]);
          direction = edge;
        }
        edges[corner] -= edge;
        if (edge === TOP) corner += columnSize;
        else if (edge === RIGHT) corner += 1;
        else if (edge === BOTTOM) corner -= columnSize;
        else corner -= 1;
      } while (corner !== start);
      contours.push(loop);
    }
  }
  return contours;
}

/** The fields to send to a Worker. Do not transfer their buffers: the session still needs them. */
export function visibleRegionInput(previewCache: VisibleRegionInput): VisibleRegionInput {
  const { matched_rgb, mask_solid, target_w, target_width_mm } = previewCache;
  return { matched_rgb, mask_solid, target_w, target_width_mm };
}

// Each task has its own OpenCV instance, because WebAssembly memory does not shrink.

/** Task for `buildVisibleRegionComponentCache`. */
export async function buildVisibleRegionsWorker(
  { previewCache, generation }: { previewCache: VisibleRegionInput; generation: number },
): Promise<VisibleRegionCache> {
  return transferResult(buildVisibleRegionComponentCache(await loadOpenCV(), previewCache, { generation }));
}

/** Task for `detectSingleComponentAtPoint`. */
export async function detectVisibleRegionWorker(
  { previewCache, ...options }: { previewCache: VisibleRegionInput; generation: number; x: number; y: number },
): Promise<VisibleRegionCache> {
  return transferResult(detectSingleComponentAtPoint(await loadOpenCV(), previewCache, options));
}
