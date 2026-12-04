// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s03_color_replacement.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The ctx keeps upstream's key names. matched_rgb and height_identity_rgb are ImageArrays; material_matrix
// is { dtype, shape, data }; mask_solid and region masks may be either (a mask is 0 or 1). Paths are paths of
// engine/storage, and np.load is loadNpy. As upstream does, global replacements and the matched_rgb_path
// override write the recipes into the material matrix that was given (in place).
// edit_projection (core/edit_projection) replays preview edits onto a grid of another size; replacement records
// with a source_scope are decoded with core/color_replay_scope.
// recipe_override_masks_path: upstream unpickles {region_id: mask}; here it is converterapi's .npz
// (core/recipe_override_masks.ts). A file that cannot be read gives no masks, as a failed unpickle does.

import { getLogger } from "../../api/structured_logging";
import {
  AttributeError, BadZipFile, ImportError, OSError, OverflowError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors";
import { decodeColorScope } from "../color_replay_scope";
import { EditProjectionGrid } from "../edit_projection";
import { CachedPreviewAnalysisError } from "../errors";
import type { NdArray } from "../ndarray";
import { readFileBytes } from "../../engine/storage";
import { loadNpy, type NpyArray } from "../../lib/npy";
import {
  pyBool, pyFloatValue, pyGet, pyGetItem, pyInt, pyIntNumber, pyIterate, pyLower, pyStr, pyStrip, pyTypeName,
} from "../../lib/py_builtins";
import type { ImageArray, TypedArray } from "../../lib/types";
import { Cv2Error, loadOpenCV, type OpenCV } from "../../wasm/opencv";
import type { LUTMetadata } from "../../config/lut_metadata";
import { predictRecipeColor } from "../predictive_lut";
import { loadRecipeOverrideMasks } from "../recipe_override_masks";
import { convertRecipeBetweenOrders, type MaterialMatrix, padMaterialMatrixLayers, padRecipeToLayerCount } from "../recipe_order";
import { buildVirtualMaterialRegistry, type VirtualMaterial } from "../recipe_virtual_materials";
import type { LuminaImageProcessor } from "../image_processing";
import { DEFAULT_GRID_RESOLUTION } from "../material_cache";
import {
  MITM_MAX_LAYER_COUNT, type MaterialParams, ensureNotWorseThanSmallerN, solveImageColorsOptimal,
} from "../material_color_solver";
import { loadSolverCache, loadSolverRuntime } from "../material_lut_provider";
import { checkTaskCancelled } from "../task_cancellation";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../material_dynamic_errors";
import type { TaskContext } from "../../engine/tasks";
import { isArrayValue, recordDynamicMaterialError, shapedOf, solveDynamicMaterialTargets } from "./material_dynamic_layers";
import { countVisibleRgb } from "./processing_ops/color_histogram";
import { asUint8Image, isDict, toImage } from "./pipeline_context";
import { hexToRgbTuple } from "./pipeline_utils";
import { rgbToLab } from "./processing_ops/lut_color_matcher";

const log = getLogger("core.pipeline.s03_color_replacement");

type SpatialArray = Extract<NpyArray, { data: TypedArray }>;

/**
 * Resizes the first two axes to the nearest pixels, and keeps the dtype and the other axes. Returns the
 * input itself if the size is the same.
 */
export function resizeSpatialNearest<T extends SpatialArray>(values: T, targetHeight: number, targetWidth: number): T {
  if (values.shape.length < 2) throw new ValueError("Authoritative recipe artifact must have spatial axes");
  const [height, width, ...rest] = values.shape;
  if (height <= 0 || width <= 0 || targetHeight <= 0 || targetWidth <= 0) {
    throw new ValueError("Authoritative recipe artifact has an empty spatial grid");
  }
  if (height === targetHeight && width === targetWidth) return values;

  const sourceIndex = (i: number, source: number, target: number): number =>
    Math.min(Math.trunc(((i + 0.5) * source) / target), source - 1);
  const size = rest.reduce((product, n) => product * n, 1);
  const columns = Float64Array.from({ length: targetWidth }, (_, x) => sourceIndex(x, width, targetWidth) * size);
  const source = values.data as unknown as { [index: number]: number };
  const data = new (values.data.constructor as new (length: number) => typeof source)(
    targetHeight * targetWidth * size,
  );
  for (let y = 0, to = 0; y < targetHeight; y++) {
    checkTaskCancelled();
    const row = sourceIndex(y, height, targetHeight) * width * size;
    for (let x = 0; x < targetWidth; x++) {
      for (let i = 0, from = row + columns[x]; i < size; i++) data[to++] = source[from++];
    }
  }
  return { dtype: values.dtype, shape: [targetHeight, targetWidth, ...rest], data } as unknown as T;
}

/** A copy of the image with a new color where the mask is not zero. */
export function applyRegionReplacement(
  imageRgb: ImageArray,
  regionMask: ImageArray,
  replacementRgb: readonly [number, number, number],
): ImageArray {
  const data = imageRgb.data.slice();
  for (let i = 0; i < regionMask.data.length; i++) if (regionMask.data[i]) data.set(replacementRgb, i * 3);
  return { ...imageRgb, data };
}

/**
 * The solid pixels with the same color that are connected to (x, y) through their 4 direct neighbours, as 0 or 1.
 * Empty if the point is outside the image or not solid.
 */
export function computeConnectedRegionMask4n(
  cv: OpenCV,
  quantizedImage: ImageArray,
  maskSolid: ImageArray,
  x: number,
  y: number,
): ImageArray {
  const { data, height, width, channels } = quantizedImage;
  const result = { data: new Uint8Array(height * width), height, width, channels: 1 };
  if (!(x >= 0 && x < width && y >= 0 && y < height) || !maskSolid.data[y * width + x]) return result;

  const target = data.subarray((y * width + x) * channels, (y * width + x + 1) * channels);
  const eligible = new Uint8Array(height * width);
  for (let i = 0; i < eligible.length; i++) {
    let same = maskSolid.data[i] !== 0;
    for (let c = 0; same && c < channels; c++) same = data[i * channels + c] === target[c];
    if (same) eligible[i] = 1;
  }

  try {
    const fill = { ...result, data: eligible.slice() };
    cv.floodFill(fill, null, [x, y], 2, 4);
    for (let i = 0; i < eligible.length; i++) if (fill.data[i] === 2) result.data[i] = 1;
    return result;
  } catch (error) {
    // Upstream then searches the pixels itself.
    if (!(error instanceof Cv2Error)) throw error;
  }

  const queue = [y * width + x];
  result.data[queue[0]] = 1;
  const visit = (pixel: number) => {
    if (!eligible[pixel] || result.data[pixel]) return;
    result.data[pixel] = 1;
    queue.push(pixel);
  };
  for (let next = 0; next < queue.length; next++) {
    const pixel = queue[next];
    const column = pixel % width;
    if (column > 0) visit(pixel - 1);
    if (column < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < eligible.length - width) visit(pixel + width);
  }
  return result;
}

// ========== Replacements ==========

type Values = { [index: number]: number | bigint; length: number };
export type Matrix = { dtype: string; shape: number[]; data: Values & ArrayBufferView };
/** A replacement: the target colour and the pixels (0 or 1) it applies to. */
export type ReplacementJob = [targetHex: string, mask: Uint8Array];

const isBigIntArray = (data: unknown): boolean => data instanceof BigInt64Array || data instanceof BigUint64Array;
const isIntegerDtype = (dtype: string): boolean => /^u?int\d+$/.test(dtype);

/** `values[i] = value` with NumPy's (unsafe) cast for the integer arrays of material matrices. */
function store(data: Values, i: number, value: number | bigint): void {
  if (isBigIntArray(data)) data[i] = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  else data[i] = Number(value);
}

/** The pixels of a mask (an ImageArray or { dtype, shape, data }), as 0 and 1. */
function maskPixels(mask: unknown): Uint8Array {
  const { data } = toImage(mask);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < out.length; i++) if (data[i]) out[i] = 1;
  return out;
}

const anyOf = (mask: Uint8Array): boolean => mask.some((v) => v !== 0);
const countOf = (mask: Uint8Array): number => mask.reduce((n, v) => n + v, 0);

/** `matrix[mask] = row` (row has one value per layer), with NumPy's error for another number of layers. */
function assignRow(matrix: Matrix, mask: Uint8Array, row: ArrayLike<number | bigint>): void {
  const layers = matrix.shape[2] ?? 1;
  if (row.length !== layers && row.length !== 1) {
    throw new ValueError(
      `shape mismatch: value array of shape (${row.length},) could not be broadcast to indexing result of ` +
        `shape (${countOf(mask)},${layers})`,
    );
  }
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    for (let l = 0; l < layers; l++) store(matrix.data, p * layers + l, row[row.length === 1 ? 0 : l]!);
  }
}

/** `matched[mask] = rgb` for an RGB ImageArray. */
function paint(matched: ImageArray, mask: Uint8Array, rgb: readonly number[]): void {
  for (let p = 0; p < mask.length; p++) if (mask[p]) matched.data.set(rgb, p * 3);
}

/** Row `index` of the processor's ref_stacks. */
function refStack(processor: LuminaImageProcessor, index: number): ArrayLike<number | bigint> {
  const stacks = processor.ref_stacks;
  const layers = stacks.shape[1] ?? 1;
  return (stacks.data as unknown as { subarray(a: number, b: number): ArrayLike<number | bigint> })
    .subarray(index * layers, (index + 1) * layers);
}

/** `processor.kdtree.query(processor._rgb_to_lab(rgb))[1][0]`: the LUT entry nearest to a colour. */
function nearestLutIndex(processor: LuminaImageProcessor, rgb: ArrayLike<number>): number {
  const tree = processor.lut.kdtree;
  if (tree === null) throw new AttributeError("'NoneType' object has no attribute 'query'");
  return tree.query(rgbToLab(processor.cv, Uint8Array.from(rgb))).indices[0]!;
}

/**
 * The replacements of P03 and S03 with a LUT processor: a copy of matched_rgb with the new colours, and the
 * recipe of the nearest LUT entry written into `material` (in place). Returns the new matched_rgb.
 */
export function applyLutColorReplacements(
  processor: LuminaImageProcessor,
  matchedRgb: ImageArray,
  materialMatrix: Matrix,
  jobs: readonly ReplacementJob[],
): ImageArray {
  const matched = { ...matchedRgb, data: matchedRgb.data.slice() };
  for (const [hex, mask] of jobs) {
    const rgb = hexToRgbTuple(hex);
    paint(matched, mask, rgb);
    assignRow(materialMatrix, mask, refStack(processor, nearestLutIndex(processor, rgb)));
  }
  return matched;
}

/** str.strip().lower() of a value that upstream calls .strip() on. */
function stripLower(value: unknown): string {
  if (typeof value !== "string") throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'strip'`);
  return pyLower(pyStrip(value));
}

/** `a or b or ...`: the first truthy value, or the last one. */
const or = (...values: unknown[]): unknown => values.find((v) => pyBool(v)) ?? values[values.length - 1];

/** _normalize_color_replacements_input: a dict or a list of records as {source hex: target hex}. */
export function normalizeColorReplacementsInput(colorReplacements: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!pyBool(colorReplacements)) return out;
  if (colorReplacements instanceof Map || isDict(colorReplacements)) {
    const entries = colorReplacements instanceof Map
      ? [...colorReplacements.entries()]
      : Object.entries(colorReplacements as Record<string, unknown>);
    for (const [src, dst] of entries) {
      if (typeof src !== "string" || typeof dst !== "string") continue;
      const s = pyLower(pyStrip(src));
      const d = pyLower(pyStrip(dst));
      if (s && d) out.set(s, d);
    }
    return out;
  }
  if (Array.isArray(colorReplacements)) {
    for (const item of colorReplacements) {
      if (!isDict(item)) continue;
      const src = stripLower(or(
        pyGet(item, "matched"), pyGet(item, "matched_hex"), pyGet(item, "source"), pyGet(item, "quantized"),
        pyGet(item, "quantized_hex"), pyGet(item, "selected_color"), "",
      ));
      const dst = stripLower(or(
        pyGet(item, "replacement"), pyGet(item, "replacement_hex"), pyGet(item, "replacement_color"), "",
      ));
      if (src && dst) out.set(src, dst);
    }
  }
  return out;
}

/** The pixels of an RGB image that have this colour and are solid. */
function colorMask(image: ImageArray<any>, rgb: readonly number[], solid: Uint8Array): Uint8Array {
  const out = new Uint8Array(solid.length);
  const { data } = image;
  for (let p = 0; p < out.length; p++) {
    if (solid[p] && data[p * 3] == rgb[0] && data[p * 3 + 1] == rgb[1] && data[p * 3 + 2] == rgb[2]) out[p] = 1;
  }
  return out;
}

/** _color_replacement_jobs: all masks are found before anything is written, so replacements do not cascade. */
export function colorReplacementJobs(
  replacements: Map<string, string>,
  matchedRgb: ImageArray<any>,
  solid: Uint8Array,
): ReplacementJob[] {
  const jobs: ReplacementJob[] = [];
  for (const [sourceHex, targetHex] of replacements) {
    let sourceRgb: [number, number, number];
    try {
      sourceRgb = hexToRgbTuple(sourceHex);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      log.warning("Invalid replacement source skipped", {
        event: "color_replacement_invalid_source", source_hex: sourceHex,
        error_type: error.name, error_message: error.message,
      });
      continue;
    }
    const mask = colorMask(matchedRgb, sourceRgb, solid);
    if (anyOf(mask)) jobs.push([targetHex, mask]);
  }
  return jobs;
}

/**
 * _resolve_replayed_color_replacement_jobs: the masks of replacement records (a record with a source_scope selects
 * the pixels it captured).
 */
export function resolveReplayedColorReplacementJobs(
  replacementRecords: unknown,
  matchedRgb: ImageArray<any> | null,
  quantizedImage: ImageArray<any> | null,
  maskSolid: unknown,
): ReplacementJob[] {
  const fallback = normalizeColorReplacementsInput(replacementRecords);
  if (matchedRgb === null || matchedRgb === undefined) return [];
  const matched = toImage(matchedRgb);
  if (matched.channels !== 3) return [];
  let solid: Uint8Array;
  const mask = maskSolid === null || maskSolid === undefined ? null : toImage(maskSolid);
  if (mask && mask.height === matched.height && mask.width === matched.width && mask.channels === 1) {
    solid = maskPixels(mask);
  } else {
    solid = new Uint8Array(matched.height * matched.width).fill(1);
  }
  if (!Array.isArray(replacementRecords)) return colorReplacementJobs(fallback, matched, solid);

  const quantized = quantizedImage === null || quantizedImage === undefined ? null : toImage(quantizedImage);
  const sameShape = quantized !== null && quantized.height === matched.height && quantized.width === matched.width &&
    quantized.channels === 3;
  const resolved: ReplacementJob[] = [];
  for (const item of replacementRecords) {
    if (!isDict(item)) continue;
    const itemFallback = normalizeColorReplacementsInput([item]);
    if (itemFallback.size === 0) continue;
    const [fallbackSource, replacementHex] = itemFallback.entries().next().value!;
    let sourceRgb: [number, number, number];
    try {
      sourceRgb = hexToRgbTuple(fallbackSource);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) continue;
      throw error;
    }
    const sourceScope = pyGet(item, "source_scope");
    if (sourceScope !== null && sourceScope !== undefined) {
      // Captured scopes keep the original pixel ownership across material and size changes.
      const selected = decodeColorScope(
        sourceScope as Record<string, unknown>, { dtype: "bool", shape: [matched.height, matched.width], data: solid },
      );
      if (anyOf(selected.data)) resolved.push([replacementHex, selected.data]);
      continue;
    }
    const matchedMask = colorMask(matched, sourceRgb, solid);
    const quantizedHex = or(pyGet(item, "quantized"), pyGet(item, "quantized_hex"));
    let sourceMask: Uint8Array | null = null;
    if (typeof quantizedHex === "string" && sameShape) {
      let quantizedRgb: [number, number, number] | null = null;
      try {
        quantizedRgb = hexToRgbTuple(quantizedHex);
      } catch (error) {
        if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      }
      if (quantizedRgb !== null) {
        const candidate = colorMask(quantized!, quantizedRgb, solid);
        if (anyOf(candidate)) sourceMask = candidate;
      }
    }
    if (sourceMask === null || sourceMask.some((v, i) => v && matchedMask[i])) sourceMask = matchedMask;
    if (anyOf(sourceMask)) resolved.push([replacementHex, sourceMask]);
  }
  return resolved;
}

/**
 * _apply_regions_to_raster_outputs: copies of matched_rgb and material_matrix with each region (a dict with
 * "mask" and "replacement") painted in order, with the recipe of the LUT index that `resolveLutIndex` gives.
 */
export function applyRegionsToRasterOutputs(
  matchedRgb: ImageArray,
  materialMatrix: Matrix,
  maskSolid: unknown,
  replacementRegions: unknown,
  resolveLutIndex: (rgb: [number, number, number]) => number,
  refStacks: Matrix,
): [ImageArray, Matrix] {
  const outRgb = { ...matchedRgb, data: matchedRgb.data.slice() };
  const outMat = { ...materialMatrix, shape: [...materialMatrix.shape], data: (materialMatrix.data as any).slice() };
  const solid = maskPixels(maskSolid);
  const layers = refStacks.shape[1] ?? 1;
  for (const item of pyBool(replacementRegions) ? pyIterate(replacementRegions) : []) {
    const regionMask = pyGet(item, "mask");
    const replacementHex = pyGet(item, "replacement");
    if (regionMask === null || regionMask === undefined || !pyBool(replacementHex)) continue;
    const region = maskPixels(regionMask);
    const effective = region.map((v, i) => (v && solid[i] ? 1 : 0));
    if (!anyOf(effective)) continue;
    const rgb = hexToRgbTuple(replacementHex);
    paint(outRgb, effective, rgb);
    const index = Math.trunc(resolveLutIndex(rgb));
    const stacks = refStacks.data as unknown as { subarray(a: number, b: number): ArrayLike<number | bigint> };
    assignRow(outMat, effective, stacks.subarray(index * layers, (index + 1) * layers));
  }
  return [outRgb, outMat];
}

/** np.load(path, allow_pickle=False) of a file in engine/storage. */
async function loadArray(path: unknown): Promise<NpyArray> {
  return loadNpy(await readFileBytes(String(path)));
}

const isLoadError = (error: unknown): error is Error =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError;

/** _load_required_edit_array: one fail-closed preview edit artifact. */
async function loadRequiredEditArray(path: unknown, fieldName: string): Promise<NpyArray> {
  if (typeof path !== "string" || path === "") {
    throw new CachedPreviewAnalysisError(`Required preview edit artifact is missing: ${fieldName}`);
  }
  try {
    return await loadArray(path);
  } catch (error) {
    if (!isLoadError(error)) throw error;
    throw new CachedPreviewAnalysisError(`Required preview edit artifact is unreadable: ${fieldName}`);
  }
}

/** _resolve_edit_projection_grid: the validated edit projection metadata as a grid, and its mode. */
function resolveEditProjectionGrid(
  ctx: Record<string, any>, targetShape: [number, number],
): [EditProjectionGrid, "delta" | "recipe_masks"] {
  const projection = pyGet(ctx, "edit_projection");
  if (!isDict(projection)) throw new CachedPreviewAnalysisError("Required edit projection metadata is invalid");
  const sourceShapeRaw = pyGet(projection, "source_shape");
  const mode = pyStr(or(pyGet(projection, "mode"), ""));
  if (!Array.isArray(sourceShapeRaw) || sourceShapeRaw.length !== 2 || (mode !== "delta" && mode !== "recipe_masks")) {
    throw new CachedPreviewAnalysisError("Required edit projection source grid is invalid");
  }
  try {
    const sourceShape: [number, number] = [Number(pyInt(sourceShapeRaw[0])), Number(pyInt(sourceShapeRaw[1]))];
    return [new EditProjectionGrid(sourceShape, targetShape), mode];
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError || error instanceof OverflowError)) throw error;
    throw new CachedPreviewAnalysisError("Required edit projection grid is invalid");
  }
}

const boolMask = (data: Uint8Array, shape: number[]): NdArray<"bool"> => ({ dtype: "bool", shape, data });

/**
 * _replay_projected_preview_edits: only the committed preview deltas (edited vs original preview arrays) are
 * projected onto the fresh analysis of the current size. Returns matched RGB, material matrix, the height
 * identity (a copy of the fresh matched RGB) and the grid.
 */
async function replayProjectedPreviewEdits(
  ctx: Record<string, any>, freshRgb: ImageArray, freshMaterial: Matrix, targetMaskSolid: ImageArray,
): Promise<[ImageArray, Matrix, ImageArray, EditProjectionGrid]> {
  const [grid, mode] = resolveEditProjectionGrid(ctx, [targetMaskSolid.height, targetMaskSolid.width]);
  if (mode !== "delta") throw new CachedPreviewAnalysisError("Preview edit projection mode is not delta");
  const [sh, sw] = grid.sourceShape;
  const [th, tw] = grid.targetShape;
  const editedRgb = await loadRequiredEditArray(pyGet(ctx, "matched_rgb_path"), "matched_rgb");
  const pristineRgb = await loadRequiredEditArray(pyGet(ctx, "original_matched_rgb_path"), "original_matched_rgb");
  const sourceSolidRaw = await loadRequiredEditArray(pyGet(ctx, "mask_solid_path"), "mask_solid");
  const editedMaterial = await loadRequiredEditArray(pyGet(ctx, "material_matrix_path"), "material_matrix");
  const pristineMaterial = await loadRequiredEditArray(
    pyGet(ctx, "original_material_matrix_path"), "original_material_matrix",
  );
  const same = (shape: readonly number[], want: readonly number[]) =>
    shape.length === want.length && shape.every((n, i) => n === want[i]);
  const materialFits = (m: { shape: readonly number[]; dtype: string }, h: number, w: number) =>
    m.shape.length === 3 && m.shape[0] === h && m.shape[1] === w && m.shape[2]! > 0;
  const valid =
    same(editedRgb.shape, [sh, sw, 3]) && same(pristineRgb.shape, editedRgb.shape) &&
    editedRgb.dtype === "uint8" && pristineRgb.dtype === "uint8" &&
    same(sourceSolidRaw.shape, [sh, sw]) && sourceSolidRaw.dtype === "bool" &&
    materialFits(editedMaterial, sh, sw) && materialFits(pristineMaterial, sh, sw) &&
    isIntegerDtype(editedMaterial.dtype) && isIntegerDtype(pristineMaterial.dtype) &&
    freshRgb.channels === 3 && freshRgb.height === th && freshRgb.width === tw &&
    materialFits(freshMaterial, th, tw) &&
    targetMaskSolid.channels === 1;
  if (!valid) throw new CachedPreviewAnalysisError("Required preview edit artifacts are structurally incompatible");

  const sourceSolid = boolMask(maskPixels(sourceSolidRaw), [sh, sw]);
  const targetSolid = boolMask(maskPixels(targetMaskSolid), [th, tw]);
  const fresh = { dtype: "uint8", shape: [th, tw, 3], data: freshRgb.data } as unknown as NdArray;
  const [replayedRgb, rgbChanged] = grid.replay(
    editedRgb as unknown as NdArray, pristineRgb as unknown as NdArray, fresh, { sourceSolid, targetSolid },
  );
  const metadata = pyGet(ctx, "lut_metadata") ?? null;
  const baseChannelIdx = metadata !== null && "base_channel_idx" in metadata
    ? metadata.base_channel_idx : pyGet(ctx, "material_base_channel_idx", 0);
  const layerOrder = metadata !== null && "layer_order" in metadata ? metadata.layer_order : "Top2Bottom";
  const [replayedMaterial, materialChanged] = grid.replayMaterials(
    editedMaterial as unknown as MaterialMatrix, pristineMaterial as unknown as MaterialMatrix,
    freshMaterial as unknown as MaterialMatrix, {
      sourceSolid, targetSolid, baseChannelIdx: pyIntNumber(or(baseChannelIdx, 0)), layerOrder,
      targetLayers: freshMaterial.shape[2]!,
    },
  );
  log.debug("Preview edit deltas projected onto fresh analysis", {
    event: "preview_edit_projection_applied", source_shape: [sh, sw], target_shape: [th, tw],
    rgb_changed_pixels: countOf(rgbChanged.data), material_changed_pixels: countOf(materialChanged.data),
  });
  return [
    { data: replayedRgb.data as Uint8Array, height: th, width: tw, channels: 3 },
    replayedMaterial as unknown as Matrix,
    { data: freshRgb.data.slice(), height: th, width: tw, channels: 3 },
    grid,
  ];
}

const shapeText = (shape: readonly number[]): string =>
  `(${shape.join(", ")}${shape.length === 1 ? "," : ""})`;

/** _prepare_authoritative_material_override: the final matrix (a copy) on S02's grid, and its authority mask. */
async function prepareAuthoritativeMaterialOverride(
  override: NpyArray,
  processed: Matrix,
  solid: ImageArray<any>,
  authorityMaskPath: unknown,
): Promise<[Matrix, Uint8Array | null]> {
  if (override.shape.length !== 3 || processed.shape.length !== 3) {
    throw new ValueError("Authoritative material matrix must be 3-dimensional");
  }
  if (!isIntegerDtype(override.dtype)) throw new ValueError("Authoritative material matrix must use an integer dtype");
  if (override.shape[2] !== processed.shape[2]) {
    throw new ValueError("Authoritative material matrix layer count does not match processed material matrix");
  }
  if (solid.channels !== 1 || solid.height !== processed.shape[0] || solid.width !== processed.shape[1]) {
    throw new ValueError("Processed solid mask shape does not match processed material matrix");
  }
  const copy = (a: SpatialArray): Matrix => ({ dtype: a.dtype, shape: [...a.shape], data: (a.data as any).slice() });
  if (authorityMaskPath === null || authorityMaskPath === undefined) {
    if (override.shape.some((n, i) => n !== processed.shape[i])) {
      throw new ValueError("Complete authoritative material matrix shape does not match processed material matrix");
    }
    return [copy(override as SpatialArray), null];
  }
  let authority: NpyArray;
  try {
    authority = await loadArray(authorityMaskPath);
  } catch (error) {
    if (isLoadError(error)) throw new ValueError("Failed to load final material matrix authority mask", { cause: error });
    throw error;
  }
  if (authority.shape.length !== 2) throw new ValueError("Final material matrix authority mask must be 2-dimensional");
  if (authority.shape[0] !== override.shape[0] || authority.shape[1] !== override.shape[1]) {
    throw new ValueError("Final material matrix authority mask shape does not match authoritative material matrix");
  }
  const [height, width] = processed.shape as [number, number];
  const aligned = resizeSpatialNearest(override as SpatialArray, height, width);
  const alignedMask = resizeSpatialNearest(authority as SpatialArray, height, width);
  const solidPixels = maskPixels(solid);
  const mask = new Uint8Array(height * width);
  for (let i = 0; i < mask.length; i++) if (alignedMask.data[i] && solidPixels[i]) mask[i] = 1;
  return [copy(aligned), mask];
}

/** The settings of `_apply_material_archive_color_replacements` after its arrays. */
export interface MaterialArchiveReplacementSettings {
  materials: readonly MaterialParams[];
  layerCount: number;
  layerHeightMm: number;
  substrate: string;
  gridResolution?: number | null;
}

/** `matrix` with `layers` layers: padded with zeros or trimmed (a copy of the same dtype). */
function resizeLayers(matrix: Matrix, layers: number): Matrix {
  const [height, width, current] = matrix.shape as [number, number, number];
  const Ctor = (matrix.data as unknown as { constructor: new (n: number) => Values & ArrayBufferView }).constructor;
  const data = new Ctor(height * width * layers);
  const keep = Math.min(current, layers);
  for (let p = 0; p < height * width; p++) {
    for (let l = 0; l < keep; l++) data[p * layers + l] = matrix.data[p * current + l]!;
  }
  return { dtype: matrix.dtype, shape: [height, width, layers], data };
}

/**
 * _apply_material_archive_color_replacements: each replacement target is solved again against the archive's
 * materials (persisted cache, else the candidate runtime above MITM_MAX_LAYER_COUNT layers, else the strict MITM
 * solver), the not-worse fallback is applied, and the achieved colour and Top2Bottom recipe are written to copies of
 * matched_rgb and material_matrix (resized to the solver's layer count). `colorReplacements` is a list of jobs or a
 * {source hex: target hex} map. Returns the inputs themselves when no replacement applies.
 */
export async function applyMaterialArchiveColorReplacements(
  cv: OpenCV,
  matchedRgb: ImageArray,
  materialMatrix: Matrix,
  maskSolid: unknown,
  colorReplacements: readonly ReplacementJob[] | Map<string, string>,
  { materials, layerCount, layerHeightMm, substrate, gridResolution = null }: MaterialArchiveReplacementSettings,
): Promise<[ImageArray, Matrix, number]> {
  const size = colorReplacements instanceof Map ? colorReplacements.size : colorReplacements.length;
  if (size === 0 || materials.length === 0) return [matchedRgb, materialMatrix, 0];

  const jobs: [string, [number, number, number], Uint8Array][] = [];
  const sourceJobs = colorReplacements instanceof Map
    ? colorReplacementJobs(colorReplacements, matchedRgb, maskPixels(maskSolid))
    : colorReplacements;
  for (const [replacementHex, mask] of sourceJobs) {
    let rgb: [number, number, number];
    try {
      rgb = hexToRgbTuple(replacementHex);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      log.warning("Invalid replacement target skipped", {
        event: "color_replacement_invalid_target", replacement_hex: String(replacementHex),
        error_type: error.name, error_message: error.message,
      });
      continue;
    }
    jobs.push([replacementHex, rgb, mask]);
  }
  if (jobs.length === 0) return [matchedRgb, materialMatrix, 0];

  const targets = { data: Uint8Array.from(jobs.flatMap(([, rgb]) => rgb)), shape: [jobs.length, 3] };
  const effectiveGrid = Math.trunc(pyBool(gridResolution) ? gridResolution! : DEFAULT_GRID_RESOLUTION);
  const [cache] = await loadSolverCache(materials, layerCount, layerHeightMm, substrate, { gridResolution: effectiveGrid });
  let matchedUnique: Uint8Array;
  let recipesUnique: Int32Array;
  let deltaE: Float64Array;
  let solverPath: string;
  try {
    if (cache !== null) {
      [matchedUnique, recipesUnique, deltaE] = await cache.lookup(cv, targets, materials);
      solverPath = "cache";
    } else if (Math.trunc(layerCount) > MITM_MAX_LAYER_COUNT) {
      // Deep stacks: MITM is infeasible; the candidate runtime (layer-wise DP) is used.
      const [runtime] = await loadSolverRuntime(cv, materials, layerCount, layerHeightMm, substrate, {
        gridResolution: effectiveGrid,
      });
      [matchedUnique, recipesUnique, deltaE] = await runtime!.lookup(cv, targets, materials);
      solverPath = "runtime";
    } else {
      [matchedUnique, recipesUnique, deltaE] = solveImageColorsOptimal(
        cv, targets.data, materials, layerCount, layerHeightMm, substrate,
      );
      solverPath = "mitm";
    }
  } catch (error) {
    if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof RuntimeError ||
      error instanceof OSError)) throw error;
    log.warning(`Solver call failed (${error.message}); ${jobs.length} replacements skipped`);
    return [matchedRgb, materialMatrix, 0];
  }

  // The not-worse guarantee of P03; a failure keeps the baseline recipes.
  try {
    let stats;
    [matchedUnique, recipesUnique, deltaE, stats] = ensureNotWorseThanSmallerN(
      cv, targets.data, materials, matchedUnique, recipesUnique, deltaE,
      { targetLayerCount: layerCount, layerHeightMm, substrate },
    );
    if (stats.applied && stats.improved_pixels > 0) {
      log.debug(
        `Not-worse fallback replaced ${stats.improved_pixels}/${jobs.length} replacement colours ` +
          `(mean ΔE ${stats.mean_delta_e_before.toFixed(2)}→${stats.mean_delta_e_after.toFixed(2)}, ` +
          `max ΔE ${stats.max_delta_e_before.toFixed(2)}→${stats.max_delta_e_after.toFixed(2)})`,
      );
    }
  } catch (error) {
    if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof RuntimeError)) throw error;
    log.warning(`Not-worse fallback failed (${error.message}); keeping baseline recipes`);
  }

  // Solver output is Bottom2Top; the pipeline stores Top2Bottom.
  const recipeLayers = recipesUnique.length / jobs.length;
  const newMatchedRgb = { ...matchedRgb, data: matchedRgb.data.slice() };
  const newMaterialMatrix = materialMatrix.shape[2] === recipeLayers
    ? { ...materialMatrix, shape: [...materialMatrix.shape], data: (materialMatrix.data as any).slice() as Matrix["data"] }
    : resizeLayers(materialMatrix, recipeLayers);
  let applied = 0;
  for (let j = 0; j < jobs.length; j++) {
    const [targetHex, , mask] = jobs[j]!;
    const achieved = [...matchedUnique.subarray(j * 3, j * 3 + 3)];
    const recipe = Int32Array.from(recipesUnique.subarray(j * recipeLayers, (j + 1) * recipeLayers)).reverse();
    paint(newMatchedRgb, mask, achieved);
    assignRow(newMaterialMatrix, mask, recipe);
    applied++;
    log.debug(
      `${solverPath} ${targetHex} → rgb(${achieved.join(",")}) ΔE=${deltaE[j]!.toFixed(2)} recipe=[${recipe.join(", ")}]`,
    );
  }
  return [newMatchedRgb, newMaterialMatrix, applied];
}

/** The errors that upstream turns into material_dynamic_layer_error (_record_dynamic_material_error). */
const sameShapeOf = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((n, i) => n === b[i]);

export const isDynamicMaterialError = (error: unknown): error is Error =>
  error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError ||
  error instanceof PyTypeError || error instanceof ValueError;

/** The keyword arguments of `_apply_dynamic_material_archive_color_replacements` after the materials. */
export interface DynamicArchiveReplacementSettings {
  backingMaterialIndex: number;
  minLayerCount: number;
  maxLayerCount: number;
  deltaE00Tolerance: number;
  layerHeightMm: number;
  substrate: string;
  dynamicLayerInfo: Record<string, any> | null | undefined;
  materialSolverInfo: Record<string, any> | null | undefined;
}

/**
 * _apply_dynamic_material_archive_color_replacements: the replacement targets are written into a copy of the
 * target map, the complete current target set is solved again with the exact dynamic solver, and every target is
 * rebuilt from that solve (matched RGB and padded print recipes). Returns matched_rgb, material_matrix, the number of
 * jobs, the dynamic layer info, the merged solver info and the target map (the given objects when nothing applies).
 * Inconsistent inputs are a DynamicMaterialCandidateError.
 */
export async function applyDynamicMaterialArchiveColorReplacements(
  cv: OpenCV,
  matchedRgb: ImageArray,
  materialMatrix: Matrix,
  maskSolid: unknown,
  targetRgbMap: unknown,
  colorReplacements: readonly ReplacementJob[] | Map<string, string>,
  materials: readonly MaterialParams[],
  settings: DynamicArchiveReplacementSettings,
  context?: TaskContext,
): Promise<[ImageArray, Matrix, number, Record<string, any>, Record<string, any>, ImageArray]> {
  const maxLayerCount = Math.trunc(settings.maxLayerCount);
  const fail = (message: string, phase: string, target?: readonly number[]) =>
    new DynamicMaterialCandidateError(message, { layer_count: maxLayerCount, phase, target_srgb: target ?? null });
  const currentInfo: Record<string, any> = structuredClone(pyBool(settings.dynamicLayerInfo) ? settings.dynamicLayerInfo! : {});
  const currentSolverInfo: Record<string, any> =
    structuredClone(pyBool(settings.materialSolverInfo) ? settings.materialSolverInfo! : {});
  if (!isArrayValue(targetRgbMap)) throw fail("dynamic target RGB map is unavailable or inconsistent", "target_map");
  const shaped = shapedOf(targetRgbMap)!;
  if (!sameShapeOf(shaped.shape as number[], [matchedRgb.height, matchedRgb.width, matchedRgb.channels])) {
    throw fail("dynamic target RGB map is unavailable or inconsistent", "target_map");
  }
  const targetMap: ImageArray = asUint8Image(targetRgbMap);
  const size = colorReplacements instanceof Map ? colorReplacements.size : colorReplacements.length;
  if (size === 0) return [matchedRgb, materialMatrix, 0, currentInfo, currentSolverInfo, targetMap];
  if (materials.length === 0) throw fail("selected material parameters are unavailable", "runtime_load");
  if (materialMatrix.shape.length !== 3 || materialMatrix.shape[2] !== maxLayerCount) {
    throw fail("dynamic material matrix width does not match configured maximum", "result_validation");
  }

  const solid = maskPixels(maskSolid);
  const updated: ImageArray = { ...targetMap, data: targetMap.data.slice() };
  const jobs: [number[], Uint8Array][] = [];
  const sourceJobs = colorReplacements instanceof Map
    ? colorReplacementJobs(colorReplacements, matchedRgb, solid)
    : colorReplacements;
  for (const [replacementHex, mask] of sourceJobs) {
    let target: [number, number, number];
    try {
      target = hexToRgbTuple(replacementHex);
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      log.warning("Invalid dynamic material replacement skipped", {
        event: "dynamic_material_replacement_invalid_hex", error_type: error.name, error_message: error.message,
        replacement_hex: String(replacementHex),
      });
      continue;
    }
    jobs.push([target, mask]);
    paint(updated, mask, target);
  }
  if (jobs.length === 0) return [matchedRgb, materialMatrix, 0, currentInfo, currentSolverInfo, targetMap];

  const maskImage: ImageArray = { data: solid, height: matchedRgb.height, width: matchedRgb.width, channels: 1 };
  const { colors: targetRows, counts: targetCounts } = countVisibleRgb(updated, maskImage);
  const rowCount = targetRows.length / 3;
  if (rowCount === 0) {
    throw fail("dynamic replacement target image contains no printable colours", "target_map", jobs[0]![0]);
  }
  const [, , , newInfo, newSolverInfo] = await solveDynamicMaterialTargets(cv, {
    uniqueColors: { data: targetRows, shape: [rowCount, 3] }, pixelCounts: targetCounts, materials,
    backingMaterialIndex: Math.trunc(settings.backingMaterialIndex), layerHeightMm: settings.layerHeightMm,
    substrate: settings.substrate, minLayerCount: Math.trunc(settings.minLayerCount), maxLayerCount,
    deltaE00Tolerance: settings.deltaE00Tolerance,
  }, context);
  const entries = new Map<number, Record<string, any>>();
  const solvedColors = isDict(newInfo) ? newInfo.colors : null;
  for (const entry of Array.isArray(solvedColors) ? solvedColors : []) {
    if (!isDict(entry)) continue;
    const target = entry.target_srgb;
    if (Array.isArray(target) && target.length === 3) {
      const [r, g, b] = target.map((v: unknown) => pyIntNumber(v));
      entries.set(((r! << 16) | (g! << 8) | b!) >>> 0, entry);
    }
  }

  const newRgb: ImageArray = { ...matchedRgb, data: matchedRgb.data.slice() };
  const newMatrix = { ...materialMatrix, shape: [...materialMatrix.shape], data: (materialMatrix.data as any).slice() } as Matrix;
  for (let row = 0; row < rowCount; row++) {
    const target = [...targetRows.subarray(row * 3, row * 3 + 3)];
    const entry = entries.get(((target[0]! << 16) | (target[1]! << 8) | target[2]!) >>> 0);
    if (entry === undefined) {
      throw fail("no dynamic metadata entry is available for a replacement target", "exact_search", target);
    }
    const achieved = entry.matched_srgb;
    const printRecipe = entry.print_recipe_top_to_bottom;
    if (!Array.isArray(achieved) || achieved.length !== 3 || !Array.isArray(printRecipe) ||
      printRecipe.length !== maxLayerCount) {
      throw fail("dynamic replacement metadata is inconsistent", "result_validation", target);
    }
    const mask = colorMask(updated, target, solid);
    paint(newRgb, mask, achieved.map((v: unknown) => pyIntNumber(v) & 255));
    assignRow(newMatrix, mask, printRecipe.map((v: unknown) => pyIntNumber(v)));
  }
  Object.assign(currentSolverInfo, newSolverInfo);
  return [newRgb, newMatrix, jobs.length, newInfo, currentSolverInfo, updated];
}

/**
 * S03 run(): global and region replacements, and the matched_rgb, height identity and material matrix
 * overrides of a cached analysis. The ctx is changed and returned.
 */
/** _resolve_recipe_native_palette_length: the real source channels before virtual materials. */
function resolveRecipeNativePaletteLength(ctx: Record<string, any>, lutMetadata: LUTMetadata | null): number {
  const palette = lutMetadata?.palette;
  if (pyBool(palette)) return palette!.length;
  for (const key of ["_material_params", "selected_materials"]) {
    const value = pyGet(ctx, key);
    if (Array.isArray(value) && value.length > 0) return value.length;
  }
  const slotNames = pyGet(ctx, "slot_names");
  return Array.isArray(slotNames) ? slotNames.length : 0;
}

/** `dict(src) if isinstance(src, dict) else {}` for a dict with int keys (a Map or a plain object). */
const copyIntDict = (value: unknown): Map<number, unknown> | Record<number, unknown> =>
  value instanceof Map ? new Map(value) : isDict(value) ? { ...value } : {};
const setIntKey = (dict: Map<number, unknown> | Record<number, unknown>, key: number, value: unknown): void => {
  if (dict instanceof Map) dict.set(key, value);
  else dict[key] = value;
};

/**
 * _extend_ctx_palette_with_virtuals: appends the virtual materials to slot_names, preview_colors and
 * color_conf (copies, so that ColorSystem's shared objects are not changed).
 */
function extendCtxPaletteWithVirtuals(
  ctx: Record<string, any>, lutPaletteLength: number, virtualRegistry: readonly VirtualMaterial[],
): void {
  if (virtualRegistry.length === 0) return;
  const slotSource = pyGet(ctx, "slot_names");
  const slotNames: string[] = Array.isArray(slotSource) ? [...slotSource] : [];
  ctx.slot_names = slotNames;
  const previewColors = copyIntDict(pyGet(ctx, "preview_colors"));
  ctx.preview_colors = previewColors;
  const colorConf: Record<string, any> = isDict(pyGet(ctx, "color_conf")) ? { ...pyGet(ctx, "color_conf") } : {};
  ctx.color_conf = colorConf;
  const confPreview = copyIntDict(colorConf.preview);
  colorConf.preview = confPreview;
  const confSlots: string[] = Array.isArray(colorConf.slots) ? [...colorConf.slots] : [];
  colorConf.slots = confSlots;

  virtualRegistry.forEach((material, offset) => {
    const cacheIndex = lutPaletteLength + offset;
    let rgb: [number, number, number];
    try {
      rgb = hexToRgbTuple(material.hex);
    } catch (error) {
      if (error instanceof ValueError || error instanceof PyTypeError) return;
      throw error;
    }
    const rgba = [...rgb, 255];
    setIntKey(previewColors, cacheIndex, rgba);
    setIntKey(confPreview, cacheIndex, rgba);
    const name = material.name || `Virtual_${offset}`;
    for (const slots of [slotNames, confSlots]) {
      while (slots.length < cacheIndex) slots.push(`Slot_${slots.length}`);
      if (slots.length === cacheIndex) slots.push(name);
      else slots[cacheIndex] = name;
    }
  });
}

const INTEGER_MAX: Record<string, bigint> = {
  uint8: 255n, int8: 127n, uint16: 65535n, int16: 32767n, uint32: 4294967295n, int32: 2147483647n,
  uint64: 18446744073709551615n, int64: 9223372036854775807n,
};

/** `matrix.astype(np.int32)`. */
function asInt32(matrix: Matrix): Matrix {
  const data = Int32Array.from(matrix.data as ArrayLike<number | bigint>, (v) =>
    typeof v === "bigint" ? Number(BigInt.asIntN(32, v)) : v | 0);
  return { dtype: "int32", shape: [...matrix.shape], data } as Matrix;
}

/** The recipe overrides by region_id (the LUT path and material archives with fixed or dynamic layer counts). */
async function applyRecipeOverrides(
  ctx: Record<string, any>, recipeOverrides: unknown, masksPath: unknown, matchedRgb: ImageArray,
  materialMatrix: Matrix, solid: Uint8Array, maskSolid: ImageArray, editProjectionGrid: EditProjectionGrid | null,
): Promise<Matrix> {
  let regionMasks: Map<string, NpyArray>;
  try {
    regionMasks = loadRecipeOverrideMasks(await readFileBytes(pyStr(masksPath)));
  } catch (error) {
    // Upstream catches OSError, ValueError, TypeError and pickle.PickleError; a file that is not an npz
    // (BadZipFile) takes the place of the last.
    if (!(error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof BadZipFile)) throw error;
    log.warning(`Failed to load recipe override masks: ${error.message}`);
    regionMasks = new Map();
  }
  if (editProjectionGrid !== null) {
    // Masks of the preview grid, projected onto the current grid.
    const targetSolid = boolMask(solid, [maskSolid.height, maskSolid.width]);
    const projected = new Map<string, NpyArray>();
    try {
      for (const [regionId, regionMask] of regionMasks) {
        const mask = boolMask(maskPixels(regionMask), regionMask.shape.slice());
        projected.set(regionId, editProjectionGrid.projectMask(mask, targetSolid) as unknown as NpyArray);
      }
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
      throw new CachedPreviewAnalysisError("Required recipe edit mask could not be projected");
    }
    regionMasks = projected;
  }
  const lutMetadata: LUTMetadata | null = pyGet(ctx, "lut_metadata") ?? null;
  const targetOrder = lutMetadata !== null ? (lutMetadata.layer_order ?? "Top2Bottom") : "Top2Bottom";
  const baseChannelIdx = lutMetadata !== null
    ? pyIntNumber(or(lutMetadata.base_channel_idx, 0))
    : pyIntNumber(or(pyGet(ctx, "material_base_channel_idx", 0), 0));
  const dynamic = pyBool(pyGet(ctx, "material_dynamic_layer_count_enabled", false));
  const overrides = pyIterate(recipeOverrides) as unknown[];
  let targetLayers: number;
  if (dynamic) {
    // Dynamic matrices already have the configured print width; overrides must keep it.
    targetLayers = pyIntNumber(or(pyGet(ctx, "material_max_layer_count"), 10));
    if (materialMatrix.shape[2] !== targetLayers) {
      throw new DynamicMaterialCandidateError("dynamic material matrix width does not match configured maximum", {
        layer_count: targetLayers, phase: "recipe_overrides",
      });
    }
  } else {
    targetLayers = Math.max(
      materialMatrix.shape[2]!,
      ...overrides.filter(isDict).map((item) => pyIterate(pyGet(item, "recipe", [])).length),
      0,
    );
    const requestedColorLayers = pyGet(ctx, "color_layers");
    if (requestedColorLayers != null) targetLayers = Math.max(targetLayers, pyIntNumber(requestedColorLayers));
    materialMatrix = padMaterialMatrixLayers(
      materialMatrix as unknown as MaterialMatrix, targetLayers, baseChannelIdx, targetOrder,
      { dtype: "uint8", shape: [maskSolid.height, maskSolid.width], data: solid },
    ) as unknown as Matrix;
  }

  const lutPaletteLength = resolveRecipeNativePaletteLength(ctx, lutMetadata);
  const [virtualRegistry, perRegionVirtualMaps] = buildVirtualMaterialRegistry(overrides, lutPaletteLength);
  if (virtualRegistry.length > 0) extendCtxPaletteWithVirtuals(ctx, lutPaletteLength, virtualRegistry);
  const requestedLayerHeight = pyGet(ctx, "layer_height_mm");

  for (const item of overrides) {
    if (!isDict(item)) continue;
    const regionId = pyStrip(pyStr(pyGet(item, "region_id", "")));
    const regionMask = regionMasks.get(regionId);
    if (regionMask === undefined) continue;
    const effective = maskPixels(regionMask);
    for (let p = 0; p < effective.length; p++) effective[p] &= solid[p]!;
    if (!anyOf(effective)) continue;

    let recipeRaw = pyIterate(pyGet(item, "recipe", [])).map((v: unknown) => pyIntNumber(v));
    let dynamicPrintRecipe: number[] | null = null;
    if (dynamic) {
      // The saved print recipe must be the actual recipe padded with the backing material to the print width.
      const actual = pyGet(item, "actual_recipe_top_to_bottom");
      const savedPrint = pyGet(item, "print_recipe_top_to_bottom");
      const actualCount = pyGet(item, "actual_layer_count");
      const paddingCount = pyGet(item, "padding_layer_count");
      const minimumLayers = pyIntNumber(or(pyGet(ctx, "material_min_layer_count"), 5));
      let backingIndex = pyGet(ctx, "material_backing_material_index");
      if (backingIndex === null || backingIndex === undefined) backingIndex = pyGet(ctx, "material_base_channel_idx", 0);
      const actualLength = Array.isArray(actual) ? actual.length : -1;
      const inconsistent = () =>
        !Array.isArray(actual) ||
        pyIntNumber(or(actualCount, -1)) !== actualLength ||
        !(minimumLayers <= actualLength && actualLength <= targetLayers) ||
        !Array.isArray(savedPrint) ||
        savedPrint.length !== targetLayers ||
        pyIntNumber(or(paddingCount, 0)) !== targetLayers - actualLength ||
        savedPrint.slice(0, actualLength).some((v: unknown, i: number) => pyIntNumber(v) !== pyIntNumber(actual[i])) ||
        savedPrint.slice(actualLength).some((v: unknown) => pyIntNumber(v) !== pyIntNumber(backingIndex));
      if (inconsistent()) {
        throw new DynamicMaterialCandidateError("dynamic recipe override metadata is inconsistent", {
          layer_count: targetLayers, phase: "recipe_overrides",
        });
      }
      recipeRaw = (actual as unknown[]).map((v) => pyIntNumber(v));
      dynamicPrintRecipe = (savedPrint as unknown[]).map((v) => pyIntNumber(v));
    }
    const localMap = perRegionVirtualMaps.get(regionId);
    if (localMap !== undefined && localMap.size > 0) {
      recipeRaw = recipeRaw.map((v) => localMap.get(v) ?? v);
      if (dynamicPrintRecipe !== null) dynamicPrintRecipe = dynamicPrintRecipe.map((v) => localMap.get(v) ?? v);
    }
    let recipeOrder = pyStr(pyGet(item, "layer_order", targetOrder));
    let normalized: number[];
    if (dynamicPrintRecipe !== null) {
      normalized = dynamicPrintRecipe;
      recipeOrder = "Top2Bottom";
    } else {
      normalized = padRecipeToLayerCount(
        convertRecipeBetweenOrders(recipeRaw, recipeOrder, targetOrder), materialMatrix.shape[2]!, baseChannelIdx,
        targetOrder === "Bottom2Top" ? "Bottom2Top" : "Top2Bottom",
      );
    }
    const maxIndex = normalized.length ? Math.max(...normalized) : 0;
    const limit = INTEGER_MAX[materialMatrix.dtype];
    if (limit !== undefined && BigInt(maxIndex) > limit) materialMatrix = asInt32(materialMatrix);
    assignRow(materialMatrix, effective, normalized);

    // The forward model only knows real LUT channels.
    const recipeHasVirtual = recipeRaw.some((ch) => ch >= lutPaletteLength);
    if (lutMetadata !== null && !recipeHasVirtual) {
      try {
        const layerHeight = pyFloatValue(or(requestedLayerHeight, lutMetadata.layer_height_mm ?? 0.08));
        const predicted = await predictRecipeColor(
          await loadOpenCV(), lutMetadata, recipeRaw, layerHeight, materialMatrix.shape[2]!, recipeOrder,
        );
        const rgb = predicted.rgb ?? [];
        if (rgb.length === 3) paint(matchedRgb, effective, rgb.map((v) => v & 255));
      } catch (error) {
        if (!(error instanceof AttributeError || error instanceof ImportError ||
          error instanceof PyTypeError || error instanceof ValueError)) throw error;
        log.warning(`Recipe color prediction failed for ${regionId}: ${error.message}`);
      }
    } else if (recipeHasVirtual) {
      // Paint the region with the topmost virtual material, so that the preview shows the user's intent.
      const topChannel = targetOrder === "Top2Bottom" ? recipeRaw[0]! : recipeRaw[recipeRaw.length - 1]!;
      if (topChannel >= lutPaletteLength && virtualRegistry.length > 0) {
        const offset = topChannel - lutPaletteLength;
        if (offset >= 0 && offset < virtualRegistry.length) {
          const intentHex = virtualRegistry[offset]!.hex;
          try {
            paint(matchedRgb, effective, hexToRgbTuple(intentHex));
          } catch (error) {
            if (!(error instanceof ValueError || error instanceof PyTypeError)) throw error;
            log.warning(`Virtual material hex ${intentHex} unreadable for ${regionId}: ${error.message}`);
          }
        }
      }
    }
  }
  return materialMatrix;
}

export async function run<T extends Record<string, any>>(ctx: T): Promise<T> {
  const t0 = performance.now();
  let matchedRgb: ImageArray = asUint8Image(pyGetItem(ctx, "matched_rgb"));
  let materialMatrix: Matrix = pyGetItem(ctx, "material_matrix");
  const maskSolidValue = pyGetItem(ctx, "mask_solid");
  const maskSolid = toImage(maskSolidValue);
  const solid = maskPixels(maskSolid);
  const processor: LuminaImageProcessor | null = pyGet(ctx, "processor") ?? null;
  const colorReplacements = pyGet(ctx, "color_replacements");
  let replacementRegions = pyGet(ctx, "replacement_regions");
  const matchedRgbPath = pyGet(ctx, "matched_rgb_path");
  const heightIdentityRgbPath = pyGet(ctx, "height_identity_rgb_path");
  const materialMatrixPath = pyGet(ctx, "material_matrix_path");
  const authoritative = pyBool(pyGet(ctx, "final_material_matrix_is_authoritative", false));
  const authorityMaskPath = pyGet(ctx, "final_material_matrix_authority_mask_path");
  let authoritativeMatrix: Matrix | null = null;
  let authoritativeMask: Uint8Array | null = null;
  const recipeOverrides = or(pyGet(ctx, "recipe_overrides"), []);
  const recipeOverrideMasksPath = pyGet(ctx, "recipe_override_masks_path");

  let heightIdentityRgb: ImageArray | null = null;
  let editProjectionGrid: EditProjectionGrid | null = null;
  const editProjection = pyGet(ctx, "edit_projection");
  if (editProjection !== null && editProjection !== undefined) {
    const [grid, mode] = resolveEditProjectionGrid(ctx, [maskSolid.height, maskSolid.width]);
    editProjectionGrid = grid;
    if (mode === "delta") {
      [matchedRgb, materialMatrix, heightIdentityRgb, editProjectionGrid] = await replayProjectedPreviewEdits(
        ctx, matchedRgb, materialMatrix, maskSolid,
      );
    } else {
      // Recipe masks are self-describing edit deltas; they need only the source grid.
      heightIdentityRgb = { ...matchedRgb, data: matchedRgb.data.slice() };
    }
  }

  // ---- Override matched_rgb with a pre-computed array ----
  if (matchedRgbPath !== null && editProjectionGrid === null) {
    try {
      const loaded = await loadArray(matchedRgbPath);
      const shape = loaded.shape;
      const matchesGrid = shape.length === 3 && shape[2] === 3 && shape[0] === maskSolid.height &&
        shape[1] === maskSolid.width && shape[0] === materialMatrix.shape[0] && shape[1] === materialMatrix.shape[1];
      if (!matchesGrid) {
        log.warning("Ignoring matched RGB artifact with an incompatible grid", {
          event: "matched_rgb_artifact_shape_mismatch",
          error_type: "ValueError",
          error_message: `matched_rgb_path shape ${shapeText(shape)} does not match the material/mask grid`,
          path: String(matchedRgbPath),
        });
      } else {
        const override = asUint8Image(loaded);
        if (override.height === matchedRgb.height && override.width === matchedRgb.width && matchedRgb.channels === 3) {
          const diff = new Uint8Array(solid.length);
          for (let p = 0; p < diff.length; p++) {
            if (!solid[p]) continue;
            for (let c = 0; c < 3; c++) if (override.data[p * 3 + c] !== matchedRgb.data[p * 3 + c]) diff[p] = 1;
          }
          if (anyOf(diff) && processor !== null) {
            // np.unique(rows, axis=0): sorted colours.
            const codes = new Set<number>();
            for (let p = 0; p < diff.length; p++) {
              if (diff[p]) codes.add((override.data[p * 3]! << 16) | (override.data[p * 3 + 1]! << 8) | override.data[p * 3 + 2]!);
            }
            const colors = [...codes].sort((a, b) => a - b);
            for (const code of colors) {
              const rgb = [code >> 16, (code >> 8) & 255, code & 255];
              const mask = colorMask(override, rgb, diff);
              assignRow(materialMatrix, mask, refStack(processor, nearestLutIndex(processor, rgb)));
            }
            log.debug(`matched_rgb override applied: ${countOf(diff)} pixels updated across ${colors.length} colors`);
          } else if (anyOf(diff)) {
            log.debug(`matched_rgb override: ${countOf(diff)} differing pixels skipped (no LUT processor in material-archive mode)`);
          }
        } else {
          log.debug("matched_rgb override replaced the provisional S02 grid");
        }
        matchedRgb = override;
      }
    } catch (error) {
      if (!isLoadError(error)) throw error;
      log.warning("Failed to load matched RGB artifact; using S02 result", {
        event: "matched_rgb_artifact_load_failed", error_type: error.name, error_message: error.message,
        path: String(matchedRgbPath),
      });
    }
  }

  // ---- Height identity: the given one, or a snapshot of the final matched RGB ----
  if (heightIdentityRgbPath !== null && editProjectionGrid === null) {
    try {
      const loaded = await loadArray(heightIdentityRgbPath);
      const shape = [matchedRgb.height, matchedRgb.width, matchedRgb.channels];
      if (loaded.shape.length !== 3 || loaded.shape.some((n, i) => n !== shape[i])) {
        throw new ValueError("height identity shape does not match final matched RGB");
      }
      heightIdentityRgb = asUint8Image(loaded);
    } catch (error) {
      if (!isLoadError(error)) throw error;
      log.warning("Failed to load height identity artifact; using final matched RGB", {
        event: "height_identity_artifact_load_failed", error_type: error.name, error_message: error.message,
        path: String(heightIdentityRgbPath),
      });
    }
  }
  if (heightIdentityRgb === null) heightIdentityRgb = { ...matchedRgb, data: matchedRgb.data.slice() };

  // ---- Override the material matrix ----
  if (materialMatrixPath !== null && editProjectionGrid === null) {
    try {
      const loaded = await loadArray(materialMatrixPath);
      if (authoritative) {
        [authoritativeMatrix, authoritativeMask] = await prepareAuthoritativeMaterialOverride(
          loaded, materialMatrix, maskSolid, authorityMaskPath,
        );
        materialMatrix = { ...authoritativeMatrix, shape: [...authoritativeMatrix.shape], data: (authoritativeMatrix.data as any).slice() };
      } else if (loaded.shape.length !== materialMatrix.shape.length || loaded.shape.some((n, i) => n !== materialMatrix.shape[i])) {
        log.warning(
          `material_matrix_path shape ${shapeText(loaded.shape)} does not match processed shape ` +
            `${shapeText(materialMatrix.shape)}, ignoring override`,
        );
      } else {
        materialMatrix = loaded as Matrix;
      }
    } catch (error) {
      if (!isLoadError(error)) throw error;
      if (authoritative) {
        throw new ValueError(`Invalid authoritative material matrix artifact: ${error.message}`, { cause: error });
      }
      log.warning(`Failed to load material_matrix_path '${String(materialMatrixPath)}': ${error.message}, using original processed result`);
    }
  }

  // ---- Global colour replacements ----
  let jobs = colorReplacementJobs(normalizeColorReplacementsInput(colorReplacements), matchedRgb, solid);
  if (pyBool(replacementRegions)) {
    const apiFormat = resolveReplayedColorReplacementJobs(
      replacementRegions, matchedRgb, pyGet(ctx, "quantized_image"), maskSolid,
    );
    if (apiFormat.length > 0) {
      jobs.push(...apiFormat);
      // Records without a mask are applied above; only masked regions remain.
      replacementRegions = pyIterate(replacementRegions).filter((r) => {
        const mask = pyGet(r, "mask");
        return mask !== null && mask !== undefined;
      });
    }
  }
  const isMaterialArchive = pyGet(ctx, "material_source") === "material_archive" && pyBool(pyGet(ctx, "_material_params"));
  if (jobs.length > 0 && processor === null && !isMaterialArchive) {
    log.warning(`${jobs.length} color replacements skipped (no LUT processor in material-archive mode)`);
    jobs = [];
  }
  if (jobs.length > 0 && isMaterialArchive) {
    // Every replacement target is solved again against the archive's materials (cache first, MITM otherwise).
    const materials = or(pyGet(ctx, "_material_params"), []) as readonly MaterialParams[];
    const layerCount = pyIntNumber(or(pyGet(ctx, "color_layers"), materialMatrix.shape[2]));
    const layerHeightMm = pyFloatValue(or(pyGet(ctx, "layer_height_mm"), 0.08));
    const substrate = pyStr(or(pyGet(ctx, "material_substrate"), "white"));
    const gridResolution = pyGet(ctx, "grid_resolution");
    let applied: number;
    if (pyBool(pyGet(ctx, "material_dynamic_layer_count_enabled", false))) {
      let backingIndex = pyGet(ctx, "material_backing_material_index");
      if (backingIndex === null || backingIndex === undefined) backingIndex = pyGet(ctx, "material_base_channel_idx", 0);
      let dynamicLayerInfo: Record<string, any>;
      let materialSolverInfo: Record<string, any>;
      let quantizedImage: ImageArray;
      try {
        [matchedRgb, materialMatrix, applied, dynamicLayerInfo, materialSolverInfo, quantizedImage] =
          await applyDynamicMaterialArchiveColorReplacements(
            await loadOpenCV(), matchedRgb, materialMatrix, maskSolid, pyGet(ctx, "quantized_image"), jobs, materials, {
              backingMaterialIndex: pyIntNumber(backingIndex),
              minLayerCount: pyIntNumber(or(pyGet(ctx, "material_min_layer_count"), 5)),
              maxLayerCount: pyIntNumber(or(pyGet(ctx, "material_max_layer_count"), 10)),
              deltaE00Tolerance: pyFloatValue(pyGet(ctx, "material_delta_e00_tolerance", 0.5)),
              layerHeightMm, substrate,
              dynamicLayerInfo: pyGet(ctx, "material_dynamic_layer_info"),
              materialSolverInfo: pyGet(ctx, "material_solver_info"),
            },
          );
      } catch (error) {
        if (!isDynamicMaterialError(error)) throw error;
        return recordDynamicMaterialError(ctx, error);
      }
      (ctx as Record<string, any>).material_dynamic_layer_info = dynamicLayerInfo;
      (ctx as Record<string, any>).material_solver_info = materialSolverInfo;
      (ctx as Record<string, any>).quantized_image = quantizedImage;
      (ctx as Record<string, any>).color_layers = materialMatrix.shape[2];
    } else {
      [matchedRgb, materialMatrix, applied] = await applyMaterialArchiveColorReplacements(
        await loadOpenCV(), matchedRgb, materialMatrix, maskSolid, jobs,
        { materials, layerCount, layerHeightMm, substrate, gridResolution },
      );
    }
    log.debug(`Applied ${applied} material-archive color replacements`);
  } else if (jobs.length > 0) {
    log.debug(`Applying ${jobs.length} color replacements`);
    matchedRgb = applyLutColorReplacements(processor!, matchedRgb, materialMatrix, jobs);
  }

  // ---- Recipe overrides by region_id ----
  if (pyBool(recipeOverrides) && pyBool(recipeOverrideMasksPath)) {
    materialMatrix = await applyRecipeOverrides(
      ctx, recipeOverrides, recipeOverrideMasksPath, matchedRgb, materialMatrix, solid, maskSolid, editProjectionGrid,
    );
  }

  // ---- Region replacements, in order ----
  if (pyBool(replacementRegions) && processor === null) {
    log.warning("replacement regions skipped (no LUT processor in material-archive mode)");
  } else if (pyBool(replacementRegions)) {
    [matchedRgb, materialMatrix] = applyRegionsToRasterOutputs(
      matchedRgb, materialMatrix, maskSolid, replacementRegions,
      (rgb) => nearestLutIndex(processor!, rgb), processor!.ref_stacks as Matrix,
    );
  }

  if (authoritativeMatrix !== null) {
    // A complete cached analysis owns the whole matrix; recipe-only inputs own only their recipe regions.
    if (authoritativeMask === null) {
      materialMatrix = authoritativeMatrix;
    } else {
      const layers = materialMatrix.shape[2]!;
      for (let p = 0; p < authoritativeMask.length; p++) {
        if (!authoritativeMask[p]) continue;
        for (let l = 0; l < layers; l++) store(materialMatrix.data, p * layers + l, authoritativeMatrix.data[p * layers + l]!);
      }
    }
  }

  (ctx as Record<string, any>).matched_rgb = matchedRgb;
  (ctx as Record<string, any>).material_matrix = materialMatrix;
  (ctx as Record<string, any>).height_identity_rgb = heightIdentityRgb;
  const elapsed = (performance.now() - t0) / 1000;
  const timings = pyGet(ctx, "_hifi_timings", {});
  timings.color_replace_s = elapsed;
  (ctx as Record<string, any>)._hifi_timings = timings;
  log.debug(`color_replace done: ${elapsed.toFixed(3)}s`);
  return ctx;
}
