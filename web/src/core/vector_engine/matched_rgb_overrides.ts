// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py (apply_matched_rgb_overrides_to_analysis,
// _apply_matched_rgb_overrides_to_analysis_impl, _material_stack_rows_for_legacy_vote,
// _unique_material_stacks_exact) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Region edits of the colour workstation (the preview cache's matched_rgb / material_matrix, changed by
// /region-replace) projected back into analysis.matched_shapes before build_mesh: a vote per connected polygon
// component inside its raster ROI, splitting a compound shape only when its components resolve differently.
// The per-shape diagnostics of upstream (debug log only) are not ported.

import { getLogger } from "../../api/structured_logging.ts";
import { AttributeError, IndexError, PyTypeError, ValueError } from "../../engine/errors.ts";
import type { NpyArray } from "../../lib/npy.ts";
import type { Geometry } from "../../wasm/geos.ts";
import type { OpenCV } from "../../wasm/opencv.ts";
import type { MatchedShape, Rgb, VectorAnalysis } from "./analysis.ts";
import { type VectorColorMatcher, normaliseCachedStackForVectorRecipe } from "./processor.ts";
import { type CoordScale, iterRasterPolygonComponents, rasterizeGeometryRoiMask } from "./raster_roi.ts";

const log = getLogger("core.vector_engine");

export interface MatchedRgbOverrideOptions {
  matchedRgb: NpyArray | null;
  originalMatchedRgb?: NpyArray | null;
  heightIdentityRgb?: NpyArray | null;
  materialMatrix?: NpyArray | null;
  originalMaterialMatrix?: NpyArray | null;
  maskSolid: NpyArray | null;
  imgProcessor: Pick<VectorColorMatcher, "lut_rgb" | "ref_stacks" | "kdtree" | "_rgb_to_lab">;
  pixelsPerMm?: number;
  maxWidthPx?: number;
  sourceGridShape?: readonly unknown[] | null;
  strict?: boolean;
  preferCachedMaterialState?: boolean;
  /** Default 1. Generation passes MASK_SUPERSAMPLE of preview_cache.ts. */
  maskSupersample?: number;
}

/** NumPy's `str(shape)`: `(2, 3)`, `(5,)`, `()`. */
const pyShape = (shape: readonly number[]): string =>
  shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;

const INTEGER_DTYPES = new Set(["int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64"]);

/** `int(value)` of a source grid entry. */
function toInt(value: unknown): number {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    if (!/^\s*[+-]?\d+\s*$/.test(value)) throw new ValueError(`invalid literal for int() with base 10: '${value}'`);
    return Number(value.trim());
  }
  if (typeof value !== "number") throw new PyTypeError(`int() argument must be a string, a bytes-like object or a real number, not '${value === null ? "NoneType" : typeof value}'`);
  if (Number.isNaN(value)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(value)) throw new ValueError("cannot convert float infinity to integer"); // OverflowError upstream
  return Math.trunc(value);
}

/** One element of a numeric array as a JS number (bool and integers exact; int64 beyond 2**53 rounded). */
const numberAt = (data: NpyArray["data"], index: number): number => {
  const value = (data as ArrayLike<number | bigint>)[index]!;
  return typeof value === "bigint" ? Number(value) : value;
};

/** `np.asarray(x, dtype=bool)` of a numeric array: nonzero (and NaN) is true. */
function asBoolMask(array: NpyArray): Uint8Array {
  const data = array.data as ArrayLike<number | bigint>;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i]!;
    out[i] = typeof value === "bigint" ? Number(value !== 0n) : Number(value !== 0);
  }
  return out;
}

/** `.astype(np.int32)` of one element: integers wrap to 32 bits, floats truncate (NaN and overflow: INT32_MIN). */
function int32At(data: NpyArray["data"], index: number): number {
  const value = (data as ArrayLike<number | bigint>)[index]!;
  if (typeof value === "bigint") return Number(BigInt.asIntN(32, value));
  if (Number.isInteger(value)) {
    if (value >= -2147483648 && value <= 4294967295) return value | 0;
    return Number(BigInt.asIntN(32, BigInt(value)));
  }
  if (Number.isNaN(value)) return -2147483648;
  const t = Math.trunc(value);
  return t > 2147483647 || t < -2147483648 ? -2147483648 : t;
}

/** Python's ordering of int sequences. */
function compareRows(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
}

/**
 * `_unique_material_stacks_exact` followed by `uniq[argmax(counts)]`: the most frequent row, the smallest
 * (signed lexicographic) of equally frequent rows, and whether the packed uint64 vote was used. Rows are the
 * int32 values that `_material_stack_rows_for_legacy_vote` keeps or wraps to.
 */
function majorityStack(rows: Int32Array, rowCount: number, columns: number): [number[], boolean] {
  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const value of rows) {
    if (value < minValue) minValue = value;
    if (value > maxValue) maxValue = value;
  }
  const radix = BigInt(maxValue - minValue + 1);
  const packed = !(radix ** BigInt(columns) > (1n << 64n));
  const counts = new Map<string, [number[], number]>();
  for (let r = 0; r < rowCount; r += 1) {
    const row = Array.from(rows.subarray(r * columns, (r + 1) * columns));
    const key = row.join(",");
    const entry = counts.get(key);
    if (entry === undefined) counts.set(key, [row, 1]);
    else entry[1] += 1;
  }
  let best: [number[], number] | null = null;
  for (const entry of counts.values()) {
    if (best === null || entry[1] > best[1] || (entry[1] === best[1] && compareRows(entry[0], best[0]) < 0)) best = entry;
  }
  return [best![0], packed];
}

/** `_dominant_rgb`: the most frequent r << 16 | g << 8 | b code, the smallest of equally frequent codes. */
function dominantRgb(codes: Uint32Array): Rgb {
  const counts = new Map<number, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  let best = -1;
  let bestCount = 0;
  for (const [code, count] of counts) {
    if (count > bestCount || (count === bestCount && code < best)) [best, bestCount] = [code, count];
  }
  return [(best >> 16) & 0xff, (best >> 8) & 0xff, best & 0xff];
}

/**
 * `np.unique(column_stack(colour, identity, stack), axis=0)` and argmax of the counts: the index of a pixel with the
 * most frequent combination, the smallest of equally frequent ones.
 */
function dominantCombination(
  colors: Uint32Array, identities: Uint32Array | null, matrix: NpyArray | null, pixels: readonly number[],
): number {
  const depth = matrix?.shape[2] ?? 0;
  const rowOf = (i: number): number[] => {
    const row = [colors[i]!, identities?.[i] ?? 0];
    for (let c = 0; c < depth; c += 1) row.push(numberAt(matrix!.data, pixels[i]! * depth + c));
    return row;
  };
  const counts = new Map<string, { index: number; row: number[]; count: number }>();
  for (let i = 0; i < pixels.length; i += 1) {
    const row = rowOf(i);
    const key = row.join(",");
    const entry = counts.get(key);
    if (entry === undefined) counts.set(key, { index: i, row, count: 1 });
    else entry.count += 1;
  }
  let best: { index: number; row: number[]; count: number } | null = null;
  for (const entry of counts.values()) {
    if (best === null || entry.count > best.count
      || (entry.count === best.count && compareRows(entry.row, best.row) < 0)) best = entry;
  }
  return best!.index;
}

/** `tuple(int(c) for c in rgb)`, or null where Python raises TypeError / ValueError. */
function intTuple(value: unknown): number[] | null {
  if (value === null || value === undefined || typeof value !== "object" || !("length" in value)) return null;
  const out: number[] = [];
  for (const item of Array.from(value as ArrayLike<unknown>)) {
    if (typeof item === "bigint") out.push(Number(item));
    else if (typeof item === "boolean") out.push(Number(item));
    else if (typeof item === "number" && Number.isFinite(item)) out.push(Math.trunc(item));
    else return null;
  }
  return out;
}

const pyTruthy = (value: unknown): boolean =>
  value !== null && value !== undefined && !(typeof value === "object" && "length" in value && (value as ArrayLike<unknown>).length === 0);

/** `_material_state` */
const materialState = (shape: Record<string, unknown>): [number[] | null, number[]] =>
  [intTuple(shape.matched_rgb), ((shape.recipe as unknown[] | undefined) ?? []).map((v) => toInt(v))];

/** `_height_identity_state` */
function heightIdentityState(shape: Record<string, unknown>): number[] | null {
  let rgb = shape.height_identity_rgb;
  if (rgb === null || rgb === undefined) rgb = pyTruthy(shape.matched_rgb) ? shape.matched_rgb : shape.color;
  return intTuple(rgb);
}

const sameState = (a: [number[] | null, number[]], b: [number[] | null, number[]]): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

interface Projection {
  matched_rgb: Rgb;
  lut_idx: number;
  recipe: number[];
  height_identity_rgb: Rgb;
  original_recipe: number[];
  material_dynamic_recipe: Record<string, unknown> | null;
  changed: boolean;
}

/** `_apply_matched_rgb_overrides_to_analysis_impl` */
function applyImpl(
  cv: OpenCV, analysis: VectorAnalysis, options: MatchedRgbOverrideOptions, metrics: Record<string, unknown>,
): number {
  const {
    matchedRgb, originalMatchedRgb = null, heightIdentityRgb = null, materialMatrix = null,
    originalMaterialMatrix = null, maskSolid, imgProcessor, pixelsPerMm = 10.0, maxWidthPx = 1600,
    sourceGridShape = null, strict = false, preferCachedMaterialState = false, maskSupersample = 1,
  } = options;
  for (const key of Object.keys(metrics)) delete metrics[key];
  Object.assign(metrics, {
    raster_strategy: "roi",
    component_count: 0,
    full_canvas_pixel_work: 0,
    roi_pixel_work: 0,
    max_roi_pixels: 0,
    effective_pixel_count: 0,
    pixel_work_reduction_ratio: 0.0,
    packed_material_vote_count: 0,
    fallback_material_vote_count: 0,
    rewritten_component_count: 0,
    output_shape_count: (analysis.matched_shapes ?? []).length,
  });
  const counter = (name: string, add: number) => { metrics[name] = (metrics[name] as number) + add; };

  if (matchedRgb === null || maskSolid === null) {
    if (strict) throw new ValueError("matched_rgb and mask_solid are required");
    return 0;
  }
  if ((analysis.matched_shapes ?? []).length === 0 && !strict) return 0;
  const realW = Number(analysis.bbox[2]);
  const realH = Number(analysis.bbox[3]);
  const sf = Number(analysis.scale_factor);
  const wMm = realW * sf;
  const hMm = realH * sf;
  if (wMm <= 0 || hMm <= 0) return 0;

  let hPx: number;
  let wPx: number;
  let coordScale: CoordScale;
  if (sourceGridShape !== null) {
    try {
      if (!Array.isArray(sourceGridShape) || sourceGridShape.length < 2) throw new IndexError("tuple index out of range");
      [hPx, wPx] = [toInt(sourceGridShape[0]), toInt(sourceGridShape[1])];
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError || error instanceof IndexError) {
        throw new ValueError("source edit grid must contain two dimensions", { cause: error });
      }
      throw error;
    }
    if (hPx <= 0 || wPx <= 0) throw new ValueError("source edit grid dimensions must be positive");
    coordScale = [wPx / realW, hPx / realH];
  } else {
    let ppm = Number(pixelsPerMm);
    wPx = Math.max(1, roundHalfEven(wMm * ppm));
    hPx = Math.max(1, roundHalfEven(hMm * ppm));
    if (wPx > maxWidthPx) {
      const ratio = maxWidthPx / wPx;
      wPx = maxWidthPx;
      hPx = Math.max(1, roundHalfEven(hPx * ratio));
      ppm = wPx / wMm;
    }
    coordScale = sf * ppm;
  }
  const gridText = `(${hPx}, ${wPx})`;

  const matchedShape = matchedRgb.shape;
  if (matchedShape.length !== 3 || matchedShape[2] !== 3 || matchedRgb.dtype !== "uint8") {
    const message = `matched_rgb shape/dtype ${pyShape(matchedShape)}/${matchedRgb.dtype} is not (H,W,3) uint8`;
    log.warning("Vector matched RGB overrides skipped because input array is invalid", {
      event: "vector_overrides_input_invalid", error_type: "ValueError", error_message: message,
      matched_rgb_shape: [...matchedShape], matched_rgb_dtype: matchedRgb.dtype,
    });
    if (strict) throw new ValueError(message);
    return 0;
  }
  const matched = matchedRgb.data as Uint8Array;

  let identity: Uint8Array | null = null;
  if (heightIdentityRgb !== null) {
    const shape = heightIdentityRgb.shape;
    const valid = shape.length === 3 && shape.every((v, i) => v === matchedShape[i]) && heightIdentityRgb.dtype === "uint8";
    if (!valid) {
      const message = `height_identity_rgb shape/dtype ${pyShape(shape)}/${heightIdentityRgb.dtype} `
        + `does not match matched_rgb ${pyShape(matchedShape)}/uint8`;
      log.warning("Vector height identity projection skipped because input is invalid", {
        event: "vector_height_identity_input_invalid", error_type: "ValueError", error_message: message,
        height_identity_rgb_shape: [...shape], height_identity_rgb_dtype: heightIdentityRgb.dtype,
        matched_rgb_shape: [...matchedShape],
      });
      if (strict) throw new ValueError(message);
    } else {
      identity = heightIdentityRgb.data as Uint8Array;
    }
  }
  if (strict && maskSolid.dtype !== "bool") {
    const message = `mask_solid dtype ${maskSolid.dtype} is not bool`;
    log.warning("Vector matched RGB overrides skipped because mask dtype is invalid", {
      event: "vector_overrides_input_invalid", error_type: "ValueError", error_message: message,
      mask_solid_shape: [...maskSolid.shape], mask_solid_dtype: maskSolid.dtype,
    });
    throw new ValueError(message);
  }
  const maskShape = maskSolid.shape;
  if (matchedShape[0] !== hPx || matchedShape[1] !== wPx || maskShape.length !== 2 || maskShape[0] !== hPx || maskShape[1] !== wPx) {
    const message = `matched_rgb/mask_solid shape ${pyShape(matchedShape.slice(0, 2))}/${pyShape(maskShape)} `
      + `does not match preview grid ${gridText}`;
    log.warning("Vector matched RGB overrides skipped because cache grid mismatched analysis", {
      event: "vector_overrides_grid_mismatch", error_type: "ValueError", error_message: message,
      matched_rgb_shape: matchedShape.slice(0, 2), mask_solid_shape: [...maskShape], expected_shape: [hPx, wPx],
    });
    if (strict) throw new ValueError(message);
    return 0;
  }
  const mask = asBoolMask(maskSolid);

  const numChannels = Math.trunc(Number(analysis.num_channels || 0)) || 0;
  const numLayers = Math.trunc(Number(analysis.num_layers || 0)) || 0;
  if ((numChannels <= 0 || numLayers <= 0) && !strict) return 0;

  let matrix: NpyArray | null = null;
  if (materialMatrix !== null) {
    const shape = materialMatrix.shape;
    const gridValid = shape.length === 3 && shape[0] === hPx && shape[1] === wPx;
    const dtypeValid = INTEGER_DTYPES.has(materialMatrix.dtype);
    const channelsValid = shape.length === 3 && shape[2]! > 0;
    if (gridValid && (!strict || (dtypeValid && channelsValid))) {
      matrix = materialMatrix;
    } else {
      const message = strict
        ? `material_matrix shape/dtype ${pyShape(shape)}/${materialMatrix.dtype} does not match non-empty integer preview grid ${gridText}`
        : `material_matrix shape ${pyShape(shape)} does not match preview grid ${gridText}`;
      log.warning("Vector material matrix overrides skipped because cache grid mismatched analysis", {
        event: "vector_material_matrix_grid_mismatch", error_type: "ValueError", error_message: message,
        material_matrix_shape: [...shape], ...(strict ? { material_matrix_dtype: materialMatrix.dtype } : {}),
        expected_shape: [hPx, wPx],
      });
      if (strict) throw new ValueError(message);
    }
  }

  let editMask: Uint8Array | null = null;
  if (originalMatchedRgb !== null || originalMaterialMatrix !== null) {
    editMask = new Uint8Array(hPx * wPx);
    if (originalMatchedRgb !== null) {
      const shape = originalMatchedRgb.shape;
      if (shape.length !== matchedShape.length || shape.some((v, i) => v !== matchedShape[i]) || originalMatchedRgb.dtype !== "uint8") {
        const message = "original_matched_rgb must match cached matched_rgb shape/dtype";
        if (strict) throw new ValueError(message);
        log.warning("Vector pristine RGB artifact is invalid; edit projection skipped", {
          event: "vector_original_matched_rgb_invalid", error_type: "ValueError", error_message: message,
        });
        return 0;
      }
      const pristine = originalMatchedRgb.data as Uint8Array;
      for (let p = 0; p < hPx * wPx; p += 1) {
        const at = 3 * p;
        if (matched[at] !== pristine[at] || matched[at + 1] !== pristine[at + 1] || matched[at + 2] !== pristine[at + 2]) editMask[p] = 1;
      }
    }
    if (originalMaterialMatrix !== null) {
      const shape = originalMaterialMatrix.shape;
      if (matrix === null || shape.length !== 3 || shape[0] !== hPx || shape[1] !== wPx
        || !INTEGER_DTYPES.has(originalMaterialMatrix.dtype)) {
        const message = "original_material_matrix must match the cached material grid";
        if (strict) throw new ValueError(message);
        log.warning("Vector pristine material artifact is invalid; edit projection skipped", {
          event: "vector_original_material_matrix_invalid", error_type: "ValueError", error_message: message,
        });
        return 0;
      }
      const [depth, pristineDepth] = [matrix.shape[2]!, shape[2]!];
      const common = Math.min(depth, pristineDepth);
      if (common > 0) {
        const [current, pristine] = [matrix.data, originalMaterialMatrix.data];
        for (let p = 0; p < hPx * wPx; p += 1) {
          if (editMask[p]) continue;
          for (let c = 0; c < common; c += 1) {
            if (numberAt(current, p * depth + c) !== numberAt(pristine, p * pristineDepth + c)) {
              editMask[p] = 1;
              break;
            }
          }
        }
      }
    }
    for (let p = 0; p < hPx * wPx; p += 1) editMask[p] &= mask[p]!;
  }

  if ((analysis.matched_shapes ?? []).length === 0) return 0;
  if (numChannels <= 0 || numLayers <= 0) return 0;

  const lutRgb = imgProcessor.lut_rgb;
  const lutData = lutRgb.data as ArrayLike<number | bigint>;
  const lutColumns = lutRgb.shape[1] ?? 0;
  const refStacks = imgProcessor.ref_stacks;
  const stackWidth = refStacks.shape[1] ?? 0;
  const refStackRow = (index: number): ArrayLike<number | bigint> => {
    if (index < 0 || index >= (refStacks.shape[0] ?? 0)) throw new IndexError(`index ${index} is out of bounds for axis 0`);
    return (refStacks.data as unknown as { subarray(a: number, b: number): ArrayLike<number | bigint> })
      .subarray(index * stackWidth, (index + 1) * stackWidth);
  };

  let changed = 0;
  const lutIndexCache = new Map<number, number>();
  const queryLutIndex = (rgb: Rgb): number => {
    const code = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
    const cached = lutIndexCache.get(code);
    if (cached !== undefined) return cached;
    const queryLab = imgProcessor._rgb_to_lab(Uint8Array.from(rgb));
    // A material archive without colours has no KDTree; upstream's kdtree.query raises AttributeError then.
    if (imgProcessor.kdtree === null) throw new AttributeError("'NoneType' object has no attribute 'query'");
    const { indices } = imgProcessor.kdtree.query(queryLab);
    const lutIndex = Math.trunc(indices[0]!);
    lutIndexCache.set(code, lutIndex);
    return lutIndex;
  };

  /** `_dynamic_metadata_for_cached_assignment` */
  const dynamicMetadataForCachedAssignment = (shape: MatchedShape, matchedColor: Rgb, recipe: number[]): Record<string, unknown> | null => {
    const dynamicInfo = analysis.material_dynamic_layer_info;
    if (dynamicInfo === null || typeof dynamicInfo !== "object" || Array.isArray(dynamicInfo) || !dynamicInfo.enabled) return null;
    const recipeKey = JSON.stringify(recipe);
    const colors = dynamicInfo.colors;
    for (const entry of Array.isArray(colors) ? colors : []) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      let entryMatched: number[];
      let entryRecipe: number[];
      try {
        if (!("matched_srgb" in entry) || !("print_recipe_top_to_bottom" in entry)) continue;
        const m = intTuple(entry.matched_srgb);
        const r = intTuple(entry.print_recipe_top_to_bottom);
        if (m === null || r === null) continue;
        [entryMatched, entryRecipe] = [m, r];
      } catch {
        continue;
      }
      if (JSON.stringify(entryMatched) === JSON.stringify(matchedColor) && JSON.stringify(entryRecipe) === recipeKey) {
        return structuredClone(entry) as Record<string, unknown>;
      }
    }
    const existing = shape.material_dynamic_recipe;
    if (existing !== null && existing !== undefined && typeof existing === "object" && !Array.isArray(existing)) {
      const values = intTuple(existing.print_recipe_top_to_bottom ?? []);
      if (values !== null && JSON.stringify(values) === recipeKey) {
        const result = structuredClone(existing) as Record<string, unknown>;
        result.matched_srgb = [...matchedColor];
        return result;
      }
    }
    // Custom recipe edits may no longer match an exact-solver candidate: keep the full physical stack.
    return {
      matched_srgb: [...matchedColor],
      actual_layer_count: recipe.length,
      padding_layer_count: 0,
      actual_recipe_top_to_bottom: [...recipe],
      print_recipe_top_to_bottom: [...recipe],
      source: "cached_material_matrix",
    };
  };

  const projectComponent = (shape: MatchedShape, geometry: Geometry): Projection | null => {
    counter("component_count", 1);
    counter("full_canvas_pixel_work", hPx * wPx);
    const roi = rasterizeGeometryRoiMask(cv, geometry, hPx, wPx, coordScale, maskSupersample);
    if (roi === null) return null;
    const [rw, rh] = [roi.x1 - roi.x0, roi.y1 - roi.y0];
    const rasterPixelWork = roi.mask.length;
    counter("roi_pixel_work", rasterPixelWork);
    metrics.max_roi_pixels = Math.max(metrics.max_roi_pixels as number, rasterPixelWork);
    // The canvas indices of the effective pixels, in row-major order of the ROI.
    let pixels: number[] = [];
    for (let y = 0; y < rh; y += 1) {
      for (let x = 0; x < rw; x += 1) {
        if (!roi.mask[y * rw + x]) continue;
        const p = (roi.y0 + y) * wPx + roi.x0 + x;
        if (!mask[p]) continue;
        if (editMask !== null && !editMask[p]) continue;
        pixels.push(p);
      }
    }
    if (pixels.length === 0) return null;
    counter("effective_pixel_count", pixels.length);

    const codesOf = (image: Uint8Array) =>
      Uint32Array.from(pixels, (p) => image[3 * p]! * 65536 + image[3 * p + 1]! * 256 + image[3 * p + 2]!);
    // The colour, height identity and stack of a component come from one observed combination of the pixels.
    const colorCodes = codesOf(matched);
    const identityCodes = identity !== null ? codesOf(identity) : null;
    if (colorCodes.some((v) => v !== colorCodes[0]) || identityCodes?.some((v) => v !== identityCodes[0])) {
      const winner = dominantCombination(colorCodes, identityCodes, matrix, pixels);
      pixels = pixels.filter((_, i) =>
        colorCodes[i] === colorCodes[winner] && identityCodes?.[i] === identityCodes?.[winner]);
    }
    const dominant = dominantRgb(codesOf(matched));
    let dominantHeightIdentity: Rgb;
    if (identity !== null) {
      dominantHeightIdentity = dominantRgb(codesOf(identity));
    } else {
      dominantHeightIdentity = (heightIdentityState(shape) as Rgb | null) ?? dominant;
    }

    let lutIdx: number;
    try {
      lutIdx = queryLutIndex(dominant);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError || error instanceof IndexError) return null;
      throw error;
    }
    const newMatchedRgb: Rgb = preferCachedMaterialState && matrix !== null
      ? dominant
      : [0, 1, 2].map((c) => numberAt(lutData as NpyArray["data"], lutIdx * lutColumns + c)) as Rgb;

    let stack: ArrayLike<number | bigint>;
    if (matrix !== null && matrix.shape[2]! > 0) {
      const depth = matrix.shape[2]!;
      const rows = new Int32Array(pixels.length * depth);
      pixels.forEach((p, r) => {
        for (let c = 0; c < depth; c += 1) rows[r * depth + c] = int32At(matrix.data, p * depth + c);
      });
      const [row, packed] = majorityStack(rows, pixels.length, depth);
      counter(packed ? "packed_material_vote_count" : "fallback_material_vote_count", 1);
      stack = row;
    } else {
      stack = refStackRow(lutIdx);
    }
    const newRecipe = normaliseCachedStackForVectorRecipe(stack, numLayers, numChannels);
    const dynamicRecipe = dynamicMetadataForCachedAssignment(shape, newMatchedRgb, newRecipe);
    const assignmentChanged = !sameState(materialState(shape), [newMatchedRgb, newRecipe]);
    const identityLutIdx = queryLutIndex(dominantHeightIdentity);
    const originalRecipe = normaliseCachedStackForVectorRecipe(refStackRow(identityLutIdx), numLayers, numChannels);
    return {
      matched_rgb: newMatchedRgb,
      lut_idx: lutIdx,
      recipe: newRecipe,
      height_identity_rgb: dominantHeightIdentity,
      original_recipe: originalRecipe,
      material_dynamic_recipe: dynamicRecipe,
      changed: assignmentChanged,
    };
  };

  const projected: MatchedShape[] = [];
  for (const shape of analysis.matched_shapes) {
    const geometry = shape.geometry as Geometry | null | undefined;
    if (geometry === null || geometry === undefined || geometry.isEmpty) {
      projected.push(shape);
      continue;
    }
    const components = iterRasterPolygonComponents(geometry);
    if (components.length === 0) {
      projected.push(shape);
      continue;
    }
    const records: MatchedShape[] = [];
    let changedComponents = 0;
    for (const component of components) {
      const record = { ...shape, geometry: component } as MatchedShape;
      const projection = projectComponent(shape, component);
      if (projection !== null) {
        record.matched_rgb = projection.matched_rgb;
        record.lut_idx = projection.lut_idx;
        record.recipe = projection.recipe;
        record.height_identity_rgb = projection.height_identity_rgb;
        record.original_recipe = projection.original_recipe;
        if (projection.material_dynamic_recipe !== null) record.material_dynamic_recipe = projection.material_dynamic_recipe;
        if (projection.changed) changedComponents += 1;
      }
      records.push(record);
    }
    const states = new Set(records.map((record) => JSON.stringify([materialState(record), heightIdentityState(record)])));
    if (states.size <= 1) {
      // Keep the compound geometry when every component resolves to the same assignment.
      const uniform = records[0]!;
      if (changedComponents) {
        shape.matched_rgb = uniform.matched_rgb;
        shape.lut_idx = uniform.lut_idx;
        shape.recipe = [...(uniform.recipe ?? [])];
      }
      shape.height_identity_rgb = uniform.height_identity_rgb ?? (null as unknown as Rgb);
      shape.original_recipe = [...(uniform.original_recipe ?? [])];
      if (uniform.material_dynamic_recipe !== null && uniform.material_dynamic_recipe !== undefined) {
        shape.material_dynamic_recipe = uniform.material_dynamic_recipe;
      }
      projected.push(shape);
    } else {
      projected.push(...records);
    }
    changed += changedComponents;
  }

  analysis.matched_shapes = projected;
  metrics.rewritten_component_count = changed;
  metrics.output_shape_count = projected.length;
  const roiPixelWork = metrics.roi_pixel_work as number;
  if (roiPixelWork > 0) metrics.pixel_work_reduction_ratio = (metrics.full_canvas_pixel_work as number) / roiPixelWork;
  if (changed) {
    log.debug("Vector matched RGB overrides applied", {
      event: "vector_overrides_applied", shape_count: analysis.matched_shapes.length, rewritten_count: changed,
    });
  }
  return changed;
}

/**
 * `apply_matched_rgb_overrides_to_analysis`: mutates `analysis` and returns the number of connected components
 * whose material assignment changed. Without pristine artifacts this is the legacy full-cache replay; with them only
 * the edited pixels vote. analysis.matched_rgb_override_metrics is set even when it throws.
 */
export function applyMatchedRgbOverridesToAnalysis(
  cv: OpenCV, analysis: VectorAnalysis, options: MatchedRgbOverrideOptions,
): number {
  const metrics: Record<string, unknown> = {};
  try {
    return applyImpl(cv, analysis, options, metrics);
  } finally {
    analysis.matched_rgb_override_metrics = { ...metrics };
  }
}

/** Python's `round()` of a float to an int (half to even). */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}
