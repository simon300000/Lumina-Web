// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s03_color_replacement.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The ctx keeps upstream's key names. matched_rgb and height_identity_rgb are ImageArrays; material_matrix
// is { dtype, shape, data }; mask_solid and region masks may be either (a mask is 0 or 1). Paths are paths of
// engine/storage, and np.load is loadNpy. As upstream does, global replacements and the matched_rgb_path
// override write the recipes into the material matrix that was given (in place).
// Not ported yet (they throw NotPortedError): edit_projection (needs core/edit_projection of converterapi),
// replacements in a material archive (and its dynamic layers), recipe_overrides with
// recipe_override_masks_path (upstream reads that file with pickle, which has no reader here), and
// replacement records with a source_scope (needs core/color_replay_scope).

import { getLogger } from "../../api/structured_logging";
import { AttributeError, OSError, PyTypeError, ValueError } from "../../engine/errors";
import { readFileBytes } from "../../engine/storage";
import { loadNpy, type NpyArray } from "../../lib/npy";
import { pyBool, pyGet, pyGetItem, pyIterate, pyLower, pyStrip, pyTypeName } from "../../lib/py_builtins";
import type { ImageArray, TypedArray } from "../../lib/types";
import { Cv2Error, type OpenCV } from "../../wasm/opencv";
import type { LuminaImageProcessor } from "../image_processing";
import { checkTaskCancelled } from "../task_cancellation";
import { NotPortedError } from "./not_ported";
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
type Matrix = { dtype: string; shape: number[]; data: Values & ArrayBufferView };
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
 * _resolve_replayed_color_replacement_jobs: the masks of replacement records. Records with a source_scope
 * throw NotPortedError (color_replay_scope).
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
    if (pyGet(item, "source_scope") !== null) {
      throw new NotPortedError("Replacement records with a source_scope need color_replay_scope, which is not ported yet");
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

/**
 * S03 run(): global and region replacements, and the matched_rgb, height identity and material matrix
 * overrides of a cached analysis. The ctx is changed and returned.
 */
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

  if (pyGet(ctx, "edit_projection") !== null) {
    throw new NotPortedError("S03 with edit_projection is not ported yet: it needs core/edit_projection (converterapi)");
  }
  let heightIdentityRgb: ImageArray | null = null;

  // ---- Override matched_rgb with a pre-computed array ----
  if (matchedRgbPath !== null) {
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
  if (heightIdentityRgbPath !== null) {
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
  if (materialMatrixPath !== null) {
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
    throw new NotPortedError(
      "Colour replacements in a material archive are not ported yet: they need material_lut_provider, " +
        "material_lut_synthesis and material_dynamic_*",
    );
  } else if (jobs.length > 0) {
    log.debug(`Applying ${jobs.length} color replacements`);
    matchedRgb = applyLutColorReplacements(processor!, matchedRgb, materialMatrix, jobs);
  }

  // ---- Recipe overrides by region_id ----
  if (pyBool(recipeOverrides) && pyBool(recipeOverrideMasksPath)) {
    throw new NotPortedError(
      "recipe_overrides are not ported yet: upstream reads recipe_override_masks_path with pickle",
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
