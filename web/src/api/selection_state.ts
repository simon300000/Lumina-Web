// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/selection_state.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Python dicts keyed by region ID are Maps, because the IDs can come from requests and project files:
// `selected_region_masks` (region ID → Mask), `recipe_override_applied_masks` (region ID → PackedRegionMask,
// or a Mask in older sessions) and `selected_region_component_refs`. Other dicts, such as a recipe override
// or a PackedRegionMask, are plain objects. The functions here have no `await`. Hold
// `selectionLock` around them where Python does, and take the replacement history lock first.
import { parseHexColor } from "../core/color_similarity";
import { type NdArray, isNdArray } from "../core/ndarray";
import { IndexError, KeyError, NotImplementedError, PyTypeError, ValueError } from "../engine/errors";
import { sessionLocks } from "../engine/session_lock";
import { packbits, unpackbits } from "../lib/np_round";
import { pyBool, pyIntNumber, pyRoundInt, pyStr } from "../lib/py_builtins";
import { type Mat, type OpenCV, LINE_8 } from "../wasm/opencv";
import type { SessionData, SessionStore } from "./session_store";
import {
  type Contours, type Mask, type VisibleComponentMetadata, type VisibleRegionCache, boolData, colorToHex,
  componentLabelsForColor, componentLabelsForMask, componentMetadata, componentUnionMask, getComponent,
  getComponentAt, sameShape, uint8Data, unionMaskContours, uniqueColors,
} from "./visible_region_cache";

export const SELECTION_MASK_KEY = "editor_selection_mask";
export const SELECTION_REVISION_KEY = "editor_selection_revision";
export const SELECTION_CONTENT_GENERATION_KEY = "editor_selection_content_generation";
export const SELECTION_REGION_PREFIX = "__editor_selection__:";

/**
 * The masks that recipe overrides were applied to, by region ID. /generate uses them because later
 * selection gestures remove the `__editor_selection__:<revision>` entries from `selected_region_masks`.
 */
export const RECIPE_OVERRIDE_APPLIED_MASKS_KEY = "recipe_override_applied_masks";

const REGION_MASKS_KEY = "selected_region_masks";

type Shape = readonly [height: number, width: number];
export type BrushPoint = readonly [x: number, y: number];

export interface PackedRegionMask {
  shape: [height: number, width: number];
  packed: NdArray<"uint8">;
}

/** A colour, or the clicked pixel whose colour is used. */
export interface ColorReference {
  x?: number | null;
  y?: number | null;
  color_hex?: string | null;
}

export interface SelectionSummary {
  selection_revision: number;
  content_revision: number;
  selected_pixel_count: number;
  selected_component_count: number;
  selected_color_hexes: string[];
  region_ids: string[];
  components: VisibleComponentMetadata[];
  contours: Contours;
}

/** The functions of core/color_similarity.py that are used here. */
export interface ColorSimilarity {
  parseHexColor(value: string): [r: number, g: number, b: number];
  /** `candidates` is (N, 3). Returns an (N,) mask. */
  colorsWithinDeltaE(
    reference: readonly [r: number, g: number, b: number],
    candidates: NdArray<"uint8">,
    maxDeltaE00: number,
  ): Mask;
}

/** Until `colors_within_delta_e` is ported. Other ΔE00 formulas give different results. */
const colorSimilarityNotPorted: ColorSimilarity = {
  parseHexColor,
  colorsWithinDeltaE() {
    throw new NotImplementedError("colors_within_delta_e in core/color_similarity.py is not ported yet");
  },
};

type HexColorParser = Pick<ColorSimilarity, "parseHexColor">;

/** Per-session lock for selection changes. */
export const selectionLock = sessionLocks();

function isDict(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || isNdArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const getItem = (dict: Record<string, unknown>, key: string) => Object.hasOwn(dict, key) ? dict[key] : null;

/** A region-ID dict of the session, or an empty one. */
const regionMap = (value: unknown): Map<string, unknown> => value instanceof Map ? value : new Map();

/** `np.asarray(array, dtype=bool).copy()` */
function copyMask(array: NdArray): Mask {
  const data = boolData(array);
  return { dtype: "bool", shape: [...array.shape], data: data === array.data ? data.slice() : data };
}

const hasPixels = (mask: Mask) => mask.data.includes(1);

export function getSelectionRevision(sessionData: SessionData): number {
  const value: unknown = sessionData[SELECTION_REVISION_KEY];
  try {
    return Math.max(0, pyIntNumber(pyBool(value) ? value : 0));
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return 0;
    throw error;
  }
}

/**
 * Connect the selection to newly committed visible content. For edits that keep the geometry, such as
 * global colour replacement. The mask and its revision do not change.
 */
export function syncSelectionContentGeneration(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  contentGeneration: number,
): void {
  const normalized = pyIntNumber(contentGeneration);
  sessionData[SELECTION_CONTENT_GENERATION_KEY] = normalized;
  store.put(sessionId, SELECTION_CONTENT_GENERATION_KEY, normalized);
}

/**
 * Return the mask of every recipe override, by region ID and in the order of the overrides. Sessions with
 * `recipe_override_applied_masks` only use those. Older sessions use `selected_region_masks` and then
 * `legacyFallback`. A missing, empty or wrongly sized mask is an error and never becomes the whole image.
 */
export function resolveRecipeOverrideMasks(
  sessionData: SessionData,
  recipeOverrides: readonly unknown[] | null | undefined,
  shape: Shape,
  { legacyFallback }: { legacyFallback?: ((regionId: string) => NdArray | null) | null } = {},
): Map<string, Mask> {
  if (shape[0] <= 0 || shape[1] <= 0) throw new ValueError("Recipe override mask shape is invalid");
  const resolved = new Map<string, Mask>();
  if (!recipeOverrides?.length) return resolved;

  const liveMasks = regionMap(sessionData[REGION_MASKS_KEY]);
  const hasSnapshots = Object.hasOwn(sessionData, RECIPE_OVERRIDE_APPLIED_MASKS_KEY);
  const snapshots = regionMap(sessionData[RECIPE_OVERRIDE_APPLIED_MASKS_KEY]);

  for (const item of recipeOverrides) {
    if (!isDict(item)) throw new ValueError("Recipe override entry is invalid");
    const rawId = getItem(item, "region_id");
    const regionId = pyBool(rawId) ? pyStr(rawId) : "";
    if (!regionId) throw new ValueError("Recipe override region id is missing");

    let mask: Mask | null = null;
    if (hasSnapshots) {
      mask = unpackAppliedRegionMask(snapshots.get(regionId), shape);
    } else {
      const live = liveMasks.get(regionId);
      const candidate = isNdArray(live) ? live : legacyFallback?.(regionId);
      if (candidate) mask = copyMask(candidate);
    }
    if (!mask || !sameShape(mask.shape, shape) || !hasPixels(mask)) {
      throw new ValueError(`Recipe override mask is missing or invalid for region ${regionId}`);
    }
    resolved.set(regionId, mask);
  }
  return resolved;
}

/** Return a copy of the selection, or an empty mask if it has another size. */
export function getSelectionMask(sessionData: SessionData, shape: Shape): Mask {
  const value: unknown = sessionData[SELECTION_MASK_KEY];
  if (!isNdArray(value) || !sameShape(value.shape, shape)) {
    return { dtype: "bool", shape: [...shape], data: new Uint8Array(shape[0] * shape[1]) };
  }
  return copyMask(value);
}

/** Save a copy of the selection, together with the region ID that recipe requests use for it. */
export function persistSelectionMask(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  mask: NdArray,
  { content_generation, revision }: { content_generation: number; revision?: number | null },
): number {
  // Prepare everything that can fail. After that, all fields change together.
  const normalized = copyMask(mask);
  const nextRevision = revision === null || revision === undefined
    ? getSelectionRevision(sessionData) + 1
    : Math.max(0, pyIntNumber(revision));
  const contentGeneration = pyIntNumber(content_generation);
  const selected = hasPixels(normalized);
  const regionMasks = regionMap(sessionData[REGION_MASKS_KEY]);

  for (const key of [...regionMasks.keys()]) {
    if (key.startsWith(SELECTION_REGION_PREFIX)) regionMasks.delete(key);
  }
  if (selected) regionMasks.set(selectionRegionId(nextRevision), normalized);
  for (const [key, value] of [
    [SELECTION_MASK_KEY, normalized],
    [SELECTION_REVISION_KEY, nextRevision],
    [SELECTION_CONTENT_GENERATION_KEY, contentGeneration],
    [REGION_MASKS_KEY, regionMasks],
  ] as const) {
    sessionData[key] = value;
    store.put(sessionId, key, value);
  }
  return nextRevision;
}

export function selectionRegionId(revision: number): string {
  return `${SELECTION_REGION_PREFIX}${pyIntNumber(revision)}`;
}

/** Pack a region mask for sessions and history: one bit per pixel. */
export function packAppliedRegionMask(mask: NdArray): PackedRegionMask {
  if (mask.shape.length < 2) throw new IndexError("tuple index out of range");
  const packed = packbits(boolData(mask));
  return {
    shape: [mask.shape[0], mask.shape[1]],
    packed: { dtype: "uint8", shape: [packed.length], data: packed },
  };
}

/**
 * Restore a mask from a packed entry, or copy one from an older session. Returns null if it is invalid,
 * empty or does not have this shape.
 */
export function unpackAppliedRegionMask(value: unknown, shape?: readonly number[] | null): Mask | null {
  let mask: Mask;
  if (isNdArray(value)) {
    mask = copyMask(value);
  } else if (isDict(value)) {
    const packed = getItem(value, "packed");
    const storedShape = getItem(value, "shape");
    if (!isNdArray(packed) || !Array.isArray(storedShape) || storedShape.length !== 2) return null;
    let height: number;
    let width: number;
    try {
      height = pyIntNumber(storedShape[0]);
      width = pyIntNumber(storedShape[1]);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) return null;
      throw error;
    }
    if (height <= 0 || width <= 0) return null;
    if (packed.dtype !== "uint8" || packed.data.length !== Math.ceil((height * width) / 8)) return null;
    mask = { dtype: "bool", shape: [height, width], data: unpackbits(packed.data, height * width) };
  } else {
    return null;
  }
  if (shape && !sameShape(mask.shape, shape)) return null;
  return hasPixels(mask) ? mask : null;
}

/** Return a copy of the selection. It is an error if it is empty or has another revision. */
export function resolveSelectionMask(
  sessionData: SessionData,
  shape: Shape,
  expectedRevision: number | null,
): Mask {
  const revision = getSelectionRevision(sessionData);
  if (expectedRevision !== null && expectedRevision !== revision) {
    throw new ValueError(`Selection revision changed (expected ${expectedRevision}, current ${revision}).`);
  }
  const mask = getSelectionMask(sessionData, shape);
  if (!hasPixels(mask)) throw new KeyError("No shared selection is active.");
  return mask;
}

/** NumPy's check for `array[mask]`. */
function checkIndex(shape: readonly number[], mask: Mask): void {
  mask.shape.forEach((size, axis) => {
    if (shape[axis] !== size) {
      throw new IndexError(
        `boolean index did not match indexed array along axis ${axis}; size of axis is ${shape[axis]} ` +
          `but size of corresponding boolean axis is ${size}`,
      );
    }
  });
}

/** A copy of the selection with the pixels of `group` set to one value. */
function withPixels(current: Mask, group: Mask, value: 0 | 1): Mask {
  checkIndex(current.shape, group);
  const next = copyMask(current);
  for (let i = 0; i < next.data.length; i++) if (group.data[i]) next.data[i] = value;
  return next;
}

/** Remove the group if it is completely selected, otherwise add it. */
function toggled(current: Mask, group: Mask): Mask {
  checkIndex(current.shape, group);
  const complete = group.data.every((inGroup, i) => !inGroup || current.data[i]);
  return withPixels(current, group, complete ? 0 : 1);
}

export function mutatePointToggle(cache: VisibleRegionCache, current: Mask, x: number, y: number): Mask {
  return toggled(current, componentUnionMask(cache, [getComponentAt(cache, x, y).label]));
}

/** Remove the component at a pixel. It never selects it again. */
export function mutatePointRemove(cache: VisibleRegionCache, current: Mask, x: number, y: number): Mask {
  return withPixels(current, componentUnionMask(cache, [getComponentAt(cache, x, y).label]), 0);
}

function referenceColorHex(cache: VisibleRegionCache, { x, y, color_hex }: ColorReference): string {
  if (color_hex) return color_hex;
  if (x === null || x === undefined || y === null || y === undefined) {
    throw new ValueError("Colour selection requires a colour or point.");
  }
  return getComponentAt(cache, x, y).component.color_hex;
}

function toggleComponentGroup(
  cache: VisibleRegionCache,
  current: Mask,
  labels: Iterable<number>,
  referenceHex: string,
): Mask {
  const group = componentUnionMask(cache, labels);
  if (!hasPixels(group)) throw new KeyError(`No visible components found for colour ${referenceHex}.`);
  return toggled(current, group);
}

export function mutateSameColorToggle(
  cache: VisibleRegionCache,
  current: Mask,
  reference: ColorReference,
): Mask {
  const referenceHex = referenceColorHex(cache, reference);
  return toggleComponentGroup(cache, current, componentLabelsForColor(cache, referenceHex), referenceHex);
}

function normalizedHex(value: string, colors: HexColorParser): string {
  const [r, g, b] = colors.parseHexColor(value);
  return colorToHex((r << 16) | (g << 8) | b);
}

/** Remove every component of a colour. It never selects them again. */
export function mutateSameColorRemove(
  cache: VisibleRegionCache,
  current: Mask,
  reference: ColorReference,
  colors: HexColorParser = { parseHexColor },
): Mask {
  const color = normalizedHex(referenceColorHex(cache, reference), colors);
  return withPixels(current, componentUnionMask(cache, componentLabelsForColor(cache, color)), 0);
}

/** Return the selection of all components with these colours. */
export function mutateColorsSet(
  cache: VisibleRegionCache,
  colorHexes: readonly string[],
  colors: HexColorParser = { parseHexColor },
): Mask {
  const wanted = new Set(colorHexes.map((value) => normalizedHex(value, colors)));
  return componentUnionMask(cache, [...wanted].flatMap((color) => componentLabelsForColor(cache, color)));
}

function labelsWithinDeltaE(
  cache: VisibleRegionCache,
  referenceHex: string,
  maxDeltaE00: number,
  colors: ColorSimilarity,
): number[] {
  // Components are sorted by colour, so equal colours are next to each other.
  const parsed: number[] = [];
  const colorIndexes: number[] = [];
  let previous = "";
  let component = getComponent(cache, 1);
  for (let label = 1; component; component = getComponent(cache, ++label)) {
    if (component.color_hex !== previous) {
      previous = component.color_hex;
      parsed.push(...colors.parseHexColor(previous));
    }
    colorIndexes.push(parsed.length / 3 - 1);
  }
  if (colorIndexes.length === 0) return [];
  const candidates: NdArray<"uint8"> = {
    dtype: "uint8", shape: [parsed.length / 3, 3], data: Uint8Array.from(parsed),
  };
  const within = colors.colorsWithinDeltaE(colors.parseHexColor(referenceHex), candidates, maxDeltaE00).data;
  return colorIndexes.flatMap((color, i) => (within[color] ? [i + 1] : []));
}

/** Toggle every component whose colour is within `tolerance` (ΔE00, inclusive) of the reference colour. */
export function mutateColorRangeToggle(
  cache: VisibleRegionCache,
  current: Mask,
  { tolerance, ...reference }: ColorReference & { tolerance: number },
  colors = colorSimilarityNotPorted,
): Mask {
  const referenceHex = referenceColorHex(cache, reference);
  const labels = labelsWithinDeltaE(cache, referenceHex, tolerance, colors);
  return toggleComponentGroup(cache, current, labels, referenceHex);
}

// Python's min() and max() keep the first value if the second one is NaN.
const pyMin = (a: number, b: number) => (b < a ? b : a);
const pyMax = (a: number, b: number) => (b > a ? b : a);

/** Draw the strokes on one mask. Upstream draws each stroke on its own mask and combines them. */
function rasterizeStrokes(
  cv: OpenCV,
  [height, width]: Shape,
  strokes: readonly (readonly BrushPoint[])[],
  radius: number,
): Mask {
  let canvas: Mat | null = null;
  try {
    for (const points of strokes) {
      if (points.length === 0) throw new ValueError("Brush stroke requires at least one point.");
      if (height <= 0 || width <= 0) throw new ValueError("Brush target has invalid dimensions.");
      canvas ??= cv.mat({ data: new Uint8Array(height * width), height, width, channels: 1 });
      // The diameter is the line width in the interface: twice the radius in image pixels.
      const brushRadius = pyMax(0.5, pyMin(radius, Math.max(height, width)));
      const circleRadius = pyRoundInt(brushRadius);
      const thickness = Math.max(1, pyRoundInt(brushRadius * 2));
      const pixels = points.map(([x, y]) => [
        pyRoundInt(pyMin(width - 1, pyMax(0, x))),
        pyRoundInt(pyMin(height - 1, pyMax(0, y))),
      ] as const);
      for (let i = 1; i < pixels.length; i++) cv.line(canvas, pixels[i - 1], pixels[i], 1, thickness, LINE_8);
      cv.circle(canvas, pixels[0], circleRadius, 1, -1);
      if (pixels.length > 1) cv.circle(canvas, pixels[pixels.length - 1], circleRadius, 1, -1);
    }
    return { dtype: "bool", shape: [height, width], data: canvas!.toImage().data };
  } finally {
    canvas?.free();
  }
}

/** Draw a round brush stroke without gaps. */
export function rasterizeBrushStroke(
  cv: OpenCV,
  shape: Shape,
  points: readonly BrushPoint[],
  radius: number,
): Mask {
  return rasterizeStrokes(cv, shape, [points], radius);
}

export function mutateBrushAdd(
  cv: OpenCV,
  cache: VisibleRegionCache,
  current: Mask,
  points: readonly BrushPoint[],
  radius: number,
): [mask: Mask, hits: number] {
  return mutateBrushStrokesAdd(cv, cache, current, [points], radius);
}

/** Add every component that the strokes touch. The strokes are not connected to each other. */
export function mutateBrushStrokesAdd(
  cv: OpenCV,
  cache: VisibleRegionCache,
  current: Mask,
  strokes: readonly (readonly BrushPoint[])[],
  radius: number,
): [mask: Mask, hits: number] {
  if (strokes.length === 0 || strokes.reduce((n, stroke) => n + stroke.length, 0) > 10000) {
    throw new ValueError("Brush selection requires between 1 and 10000 points.");
  }
  const [height, width] = current.shape;
  const labels = componentLabelsForMask(cache, rasterizeStrokes(cv, [height, width], strokes, radius));
  if (labels.length === 0) return [copyMask(current), 0];
  return [withPixels(current, componentUnionMask(cache, labels), 1), labels.length];
}

/** Describe the selection for the interface. */
export function selectionSummary(
  sessionData: SessionData,
  cache: VisibleRegionCache,
  matchedRgb: NdArray,
): SelectionSummary {
  const mask = getSelectionMask(sessionData, [cache.height, cache.width]);
  const revision = getSelectionRevision(sessionData);
  const metadata = componentMetadata(cache, componentLabelsForMask(cache, mask));
  let pixels = 0;
  for (let i = 0; i < mask.data.length; i++) pixels += mask.data[i];
  let colors: string[] = [];
  if (pixels) {
    checkIndex(matchedRgb.shape, mask);
    colors = uniqueColors(uint8Data(matchedRgb), matchedRgb.shape[2], mask.data).map(colorToHex);
  }
  return {
    selection_revision: revision,
    content_revision: cache.generation,
    selected_pixel_count: pixels,
    selected_component_count: metadata.length,
    selected_color_hexes: colors,
    region_ids: pixels ? [selectionRegionId(revision)] : [],
    components: metadata,
    contours: pixels ? unionMaskContours(cache, mask) : [],
  };
}
