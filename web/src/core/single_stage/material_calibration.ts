// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_calibration.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The gradient card extraction (extract_stage_a_material_from_gradient_cards) and _fit_component, which
// material_runs (_refit_combined_samples, _cross_val_score_runs) also calls; there is no second copy.
// The kit ZIP and the Stage A JSON are files of the engine's storage (upstream: paths in TEMP_DIR).
import {
  AttributeError, BadZipFile, FileNotFoundError, IndexError, JSONDecodeError, KeyError, ValueError,
} from "../../engine/errors";
import { openFileWriter, readFile, writeFile } from "../../engine/storage";
import { leastSquares, type Pair } from "../../lib/least_squares";
import { rint } from "../../lib/np_round";
import { mean, std } from "../../lib/np_reduce";
import { median, medianColumns } from "../../lib/np_stats";
import { formatFixed, pyBool, pyFloatValue, pyIntNumber, pyLower, pyRepr, pyRound, pyStr, pyStrip, pyTypeName } from "../../lib/py_builtins";
import { pyFloat, pyJsonLoads, toNumber } from "../../lib/python_json";
import type { ImageArray } from "../../lib/types";
import { openZipFile } from "../../lib/zip_file";
import { BORDER_REPLICATE, COLOR_RGB2LAB, INTER_LINEAR, type OpenCV, loadOpenCV } from "../../wasm/opencv";
import {
  SINGLE_STAGE_SPEC_FIELDS, type SingleStageSpec, boardHeightMm, boardWidthMm, singleStageSpec, specAsDict,
} from "./kit";
import { nowIso } from "./material_files";
import { type PyNumber, pyAdd, pyDiv, pyIndex, pyMul, pyNumber, pyRoundToInt, pySub } from "./py_numbers";
import { type Dict, compareCodePoints, decodeUtf8, dumpJson, get, hasKey, isDict, setDefault } from "./python_support";

/** `(E, k, C0_white, C0_black, rmse_linear)` */
export type FitComponentResult = [e: number, k: number, c0White: number, c0Black: number, rmse: number];

const LOWER: Pair = [0, 1e-6];
const UPPER: Pair = [1, 200];

/** np.clip() of a float64 scalar: NaN stays NaN. */
function clip(x: number, lo: number, hi: number): number {
  if (Number.isNaN(x)) return x;
  const y = x > lo ? x : lo;
  return y < hi ? y : hi;
}

/** np.min() and np.max() of a float64 array: NaN if there is one. */
function extreme(a: Float64Array, larger: boolean): number {
  if (a.length === 0) {
    const name = larger ? "maximum" : "minimum";
    throw new ValueError(`zero-size array to reduction operation ${name} which has no identity`);
  }
  let out = a[0];
  for (let i = 1; i < a.length; i++) {
    const v = a[i];
    if (Number.isNaN(v)) return v;
    if (larger ? v > out : v < out) out = v;
  }
  return out;
}

/** a[mask] of a boolean mask with NumPy's IndexError for a mask of another length */
function masked(a: Float64Array, mask: Uint8Array): Float64Array {
  if (a.length !== mask.length) {
    throw new IndexError(
      `boolean index did not match indexed array along axis 0; size of axis is ${a.length} ` +
        `but size of corresponding boolean axis is ${mask.length}`,
    );
  }
  return a.filter((_, i) => mask[i] === 1);
}

/**
 * `_fit_component(thickness_mm, white_obs, black_obs)`: fits `pred(t, C0) = E + (C0 - E) * exp(-k * t)`
 * to one channel with `scipy.optimize.least_squares`. The arrays are float64 of the same length (one
 * channel of the samples). C0 is the measured mean at the smallest thickness, not a fitted value.
 * Errors are those of the original: `ValueError` from least_squares for a start outside the bounds or
 * residuals that are not finite, and for empty input; `IndexError` for arrays of other lengths.
 */
export function fitComponent(thicknessMm: Float64Array, whiteObs: Float64Array, blackObs: Float64Array): FitComponentResult {
  const smallest = extreme(thicknessMm, false);
  const largest = extreme(thicknessMm, true);
  const zeroMask = Uint8Array.from(thicknessMm, (t) => (t === smallest ? 1 : 0));
  const maxMask = Uint8Array.from(thicknessMm, (t) => (t === largest ? 1 : 0));
  // Lock C0 to measured zero-thickness samples (may be multiple; use mean).
  const c0White = clip(mean(masked(whiteObs, zeroMask)), 0, 1);
  const c0Black = clip(mean(masked(blackObs, zeroMask)), 0, 1);
  // Initial E from maximum-thickness samples (closest to equilibrium color).
  const whiteMax = masked(whiteObs, maxMask);
  const blackMax = masked(blackObs, maxMask);
  const joined = new Float64Array(whiteMax.length + blackMax.length);
  joined.set(whiteMax);
  joined.set(blackMax, whiteMax.length);
  const eInit = clip(mean(joined), 0, 1);

  // Initial k: estimate from the closed-form ratio for each positive-thickness sample.
  let kInit = 3.0;
  for (const [c0Value, obs] of [[c0White, whiteObs], [c0Black, blackObs]] as const) {
    const estimates: number[] = [];
    for (let i = 0; i < thicknessMm.length; i++) {
      const t = thicknessMm[i];
      if (!(t > 0 && Math.abs(c0Value - eInit) > 1e-6 && Math.abs(obs[i] - eInit) > 1e-6)) continue;
      const ratio = (obs[i] - eInit) / (c0Value - eInit);
      if (!(Number.isFinite(ratio) && ratio > 1e-6 && ratio < 0.999999)) continue;
      // np.maximum(t_valid, 1e-6); t > 0 here, so t is not NaN
      const estimate = -Math.log(ratio) / (t > 1e-6 ? t : 1e-6);
      if (Number.isFinite(estimate) && estimate > 1e-6) estimates.push(estimate);
    }
    if (estimates.length) {
      kInit = median(Float64Array.from(estimates));
      break;
    }
  }

  const n = thicknessMm.length;
  const residuals = ([e, k]: Pair): Float64Array => {
    const out = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) {
      const decay = Math.exp(-k * thicknessMm[i]);
      out[i] = e + (c0White - e) * decay - whiteObs[i];
      out[n + i] = e + (c0Black - e) * decay - blackObs[i];
    }
    return out;
  };

  const result = leastSquares(residuals, [eInit, clip(kInit, 1e-4, 200)], LOWER, UPPER, 2000);
  const residual = residuals(result.x);
  const rmse = residual.length ? Math.sqrt(mean(residual.map((v) => v * v))) : 0;
  const [e, k] = result.x;
  return [e, k, c0White, c0Black, rmse];
}

// ---------------------------------------------------------------------------------------------- extraction

export const CORNER_ORIENTATION_CANDIDATES: readonly (readonly [string, readonly [number, number, number, number]])[] = [
  ["identity", [0, 1, 2, 3]],
  ["rotate_90_cw", [1, 2, 3, 0]],
  ["rotate_180", [2, 3, 0, 1]],
  ["rotate_90_ccw", [3, 0, 1, 2]],
  ["flip_horizontal", [1, 0, 3, 2]],
  ["flip_vertical", [3, 2, 1, 0]],
  ["transpose", [0, 3, 2, 1]],
  ["transverse", [2, 1, 0, 3]],
];
const WARP_PIXELS_PER_MM: PyNumber = { value: 20, float: true };
const SAMPLE_INSET_RATIO: PyNumber = { value: 0.18, float: true };
const C0_WHITE_OVERBRIGHT_THRESHOLD = 0.95;
const VALID_IMAGE_SOURCES = ["raw", "restored"];
const ORIENTATION_RELIABLE_DELTA_E_GAP = 0.3;
const FLAT_SUBSTRATE_SIGNAL_THRESHOLD = 0.015;
const VALID_ORIENTATION_LABELS: ReadonlySet<string> = new Set(CORNER_ORIENTATION_CANDIDATES.map(([label]) => label));

export interface SampleBox {
  row: number;
  col: number;
  x: number;
  y: number;
  width: number;
  height: number;
  thickness_layers: number;
}

export interface WarpCandidate {
  orientationLabel: string;
  cornerOrder: readonly number[];
  orderedPoints: Float32Array;
  warpedRgb: ImageArray<Uint8Array>;
  sampleBoxes: SampleBox[];
  /** (cells, 3) linear RGB, C order */
  linearSamples: Float64Array;
}

/** `GradientCardStageAResult`. The dicts use the JSON representation of python_json (PyFloat for floats). */
export interface GradientCardStageAResult {
  params_path: string;
  params_payload: Dict;
  fit_summary: Dict;
  material_summary: Dict;
  source_summary: Dict;
  warnings: string[];
  white_warp_rgb: ImageArray<Uint8Array>;
  black_warp_rgb: ImageArray<Uint8Array>;
}

/** `_srgb_to_linear` of every uint8 value */
const SRGB_TO_LINEAR = Float64Array.from({ length: 256 }, (_, v) => {
  const c = v / 255.0;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

/** `_linear_to_srgb_uint8` of one value */
function linearToSrgbUint8(value: number): number {
  const c = clip(value, 0, 1);
  const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1.0 / 2.4) - 0.055;
  return clip(rint(srgb * 255.0), 0, 255);
}

const float = (value: number) => pyFloat(value);

let openCV: Promise<OpenCV> | null = null;
const sharedOpenCV = (): Promise<OpenCV> => (openCV ??= loadOpenCV());
const round6 = (value: number) => pyFloat(pyRound(value, 6));

/** `_load_manifest_from_zip`; the kit is a file of the engine's storage. */
async function loadManifestFromZip(datasetZipPath: string): Promise<unknown> {
  const file = await readFile(datasetZipPath);
  if (file === null) throw new FileNotFoundError(`[Errno 2] No such file or directory: '${datasetZipPath}'`);
  let text: string;
  try {
    const archive = await openZipFile(file);
    text = decodeUtf8(await archive.read("manifest.json"));
  } catch (error) {
    if (error instanceof KeyError) throw new ValueError("Gradient card kit zip must contain manifest.json", { cause: error });
    if (error instanceof BadZipFile) throw new ValueError("Malformed ZIP archive", { cause: error });
    throw error;
  }
  try {
    return pyJsonLoads(text);
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new ValueError("manifest.json is not valid UTF-8 JSON", { cause: error });
    throw error;
  }
}

/** `manifest.get(key, fallback)`; a manifest that is not a dict has no `get`. */
function manifestGet(manifest: unknown, key: string, fallback: unknown = null): unknown {
  if (!isDict(manifest)) throw new AttributeError(`'${pyTypeName(manifest)}' object has no attribute 'get'`);
  return hasKey(manifest, key) ? get(manifest, key) : fallback;
}

/** `_coerce_spec` */
export function coerceSpec(manifest: unknown): SingleStageSpec {
  const payload = manifestGet(manifest, "spec");
  if (!isDict(payload)) return singleStageSpec();
  const allowed = new Set<string>(SINGLE_STAGE_SPEC_FIELDS);
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!allowed.has(key)) continue;
    normalized[key] = key === "step_layers" && Array.isArray(value)
      ? Object.freeze(value.map((item) => pyIntNumber(item)))
      : value;
  }
  return singleStageSpec(normalized as Partial<SingleStageSpec>);
}

/** `_coerce_points`: float32 (4, 2) */
function coercePoints(points: unknown): Float32Array {
  if (!Array.isArray(points) || points.length !== 4 || !points.every((p) => Array.isArray(p) && p.length === 2)) {
    throw new ValueError("corner points must contain exactly 4 [x, y] pairs");
  }
  return Float32Array.from(points.flat(), (v) => pyFloatValue(v));
}

/** `np.asarray(spec.step_layers, dtype=np.float64)`, flattened */
function stepLayersArray(spec: SingleStageSpec): Float64Array {
  const value = spec.step_layers;
  if (Array.isArray(value)) return Float64Array.from(value, (item) => pyFloatValue(item));
  return Float64Array.of(value === null ? NaN : pyFloatValue(value));
}

/** `_canonical_step_layers(spec)`: the (grid_rows, grid_cols) array, flattened in C order. */
function canonicalStepLayers(spec: SingleStageSpec): { data: Float64Array; rows: number; cols: number } {
  const data = stepLayersArray(spec);
  let [rows, cols] = [pyIndex(spec.grid_rows), pyIndex(spec.grid_cols)];
  const fail = () => new ValueError(`cannot reshape array of size ${data.length} into shape (${rows},${cols})`);
  if ([rows, cols].some((d) => d < -1)) throw new ValueError("negative dimensions not allowed");
  if (rows === -1 && cols === -1) throw new ValueError("can only specify one unknown dimension");
  if (rows === -1 || cols === -1) {
    const known = rows === -1 ? cols : rows;
    if (known === 0 || data.length % known !== 0) throw fail();
    if (rows === -1) rows = data.length / known;
    else cols = data.length / known;
  } else if (rows * cols !== data.length) throw fail();
  return { data, rows, cols };
}

/** `_warp_image` */
function warpImage(cv: OpenCV, image: ImageArray<Uint8Array>, points: Float32Array, spec: SingleStageSpec): ImageArray<Uint8Array> {
  const width = Math.max(pyRoundToInt(pyMul(boardWidthMm(spec), WARP_PIXELS_PER_MM)), 64);
  const height = Math.max(pyRoundToInt(pyMul(boardHeightMm(spec), WARP_PIXELS_PER_MM)), 64);
  const dst = Float32Array.of(0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1);
  const matrix = cv.getPerspectiveTransform(points, dst);
  return cv.warpPerspective(image, matrix, [width, height], INTER_LINEAR, BORDER_REPLICATE);
}

/** `_build_sample_boxes` */
function buildSampleBoxes(warped: ImageArray<Uint8Array>, spec: SingleStageSpec): SampleBox[] {
  const boxes: SampleBox[] = [];
  const perMmX = pyDiv(pyNumber(warped.width), boardWidthMm(spec));
  const perMmY = pyDiv(pyNumber(warped.height), boardHeightMm(spec));
  const stepLayers = canonicalStepLayers(spec);
  const [rows, cols] = [pyIndex(spec.grid_rows), pyIndex(spec.grid_cols)];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const block = pyNumber(spec.block_mm);
      const pitch = pyAdd(block, pyNumber(spec.gap_mm));
      const margin = pyNumber(spec.margin_mm);
      const x0 = pyAdd(margin, pyMul(pyNumber(col), pitch));
      const y0 = pyAdd(margin, pyMul(pyNumber(row), pitch));
      const x1 = pyAdd(x0, block);
      const y1 = pyAdd(y0, block);
      const inset = pyMul(block, SAMPLE_INSET_RATIO);
      let sx0 = pyRoundToInt(pyMul(pyAdd(x0, inset), perMmX));
      let sy0 = pyRoundToInt(pyMul(pyAdd(y0, inset), perMmY));
      let sx1 = pyRoundToInt(pyMul(pySub(x1, inset), perMmX));
      let sy1 = pyRoundToInt(pyMul(pySub(y1, inset), perMmY));
      sx0 = Math.max(0, Math.min(sx0, warped.width - 1));
      sy0 = Math.max(0, Math.min(sy0, warped.height - 1));
      sx1 = Math.max(sx0 + 1, Math.min(sx1, warped.width));
      sy1 = Math.max(sy0 + 1, Math.min(sy1, warped.height));
      boxes.push({
        row, col, x: sx0, y: sy0, width: sx1 - sx0, height: sy1 - sy0,
        thickness_layers: pyIntNumber(stepLayers.data[row * stepLayers.cols + col]),
      });
    }
  }
  return boxes;
}

/** `_sample_grid_linear_means`: (grid_rows * grid_cols, 3) medians of the linearized cells */
function sampleGridLinearMeans(warped: ImageArray<Uint8Array>, spec: SingleStageSpec, sampleBoxes: SampleBox[] | null): Float64Array {
  const [rows, cols] = [pyIndex(spec.grid_rows), pyIndex(spec.grid_cols)];
  if (rows < 0 || cols < 0) throw new ValueError("negative dimensions are not allowed");
  const samples = new Float64Array(rows * cols * 3);
  const boxes = sampleBoxes?.length ? sampleBoxes : buildSampleBoxes(warped, spec);
  for (const box of boxes) {
    const [x0, y0] = [box.x, box.y];
    const x1 = Math.min(x0 + box.width, warped.width);
    const y1 = Math.min(y0 + box.height, warped.height);
    if (x1 <= x0 || y1 <= y0) continue;
    const roi = new Float64Array((x1 - x0) * (y1 - y0) * 3);
    let i = 0;
    for (let y = y0; y < y1; y++) {
      for (let p = (y * warped.width + x0) * 3, end = (y * warped.width + x1) * 3; p < end; p++) {
        roi[i++] = SRGB_TO_LINEAR[warped.data[p]!]!;
      }
    }
    samples.set(medianColumns(roi, roi.length / 3, 3), (box.row * cols + box.col) * 3);
  }
  return samples;
}

/** `_build_warp_candidates` */
function buildWarpCandidates(cv: OpenCV, image: ImageArray<Uint8Array>, points: Float32Array, spec: SingleStageSpec): WarpCandidate[] {
  return CORNER_ORIENTATION_CANDIDATES.map(([orientationLabel, cornerOrder]) => {
    const orderedPoints = new Float32Array(8);
    cornerOrder.forEach((source, i) => orderedPoints.set(points.subarray(2 * source, 2 * source + 2), 2 * i));
    const warpedRgb = warpImage(cv, image, orderedPoints, spec);
    const sampleBoxes = buildSampleBoxes(warpedRgb, spec);
    const linearSamples = sampleGridLinearMeans(warpedRgb, spec, sampleBoxes);
    return { orientationLabel, cornerOrder, orderedPoints, warpedRgb, sampleBoxes, linearSamples };
  });
}

/** `_rgb_to_lab_float` of (m, 3) uint8 values */
function rgbToLabFloat(cv: OpenCV, srgb: Uint8Array): Float64Array {
  const data = Float32Array.from(srgb, (v) => v / 255.0);
  return Float64Array.from(cv.cvtColor({ data, height: srgb.length / 3, width: 1, channels: 3 }, COLOR_RGB2LAB).data);
}

/** One column of a (rows, 3) array */
const column = (a: Float64Array, channel: number) => Float64Array.from({ length: a.length / 3 }, (_, i) => a[3 * i + channel]!);

/** `_build_fit_payload` */
export function buildFitPayload(cv: OpenCV, input: {
  materialLabel: string;
  thicknessMm: Float64Array;
  whiteLinear: Float64Array;
  blackLinear: Float64Array;
  sampleBoxes: SampleBox[];
  warpWidthPx: number;
  warpHeightPx: number;
  manifest: unknown;
  spec: SingleStageSpec;
}): [paramsPayload: Dict, fitSummary: Dict, materialSummary: Dict, warnings: string[]] {
  const { materialLabel, thicknessMm, whiteLinear, blackLinear, spec, manifest } = input;
  const e: number[] = [];
  const k: number[] = [];
  const c0White: number[] = [];
  const c0Black: number[] = [];
  const channelRmse: number[] = [];
  const warnings: string[] = [];
  for (let channel = 0; channel < 3; channel++) {
    const [eValue, kValue, c0w, c0b, rmse] = fitComponent(thicknessMm, column(whiteLinear, channel), column(blackLinear, channel));
    e.push(eValue);
    k.push(kValue);
    c0White.push(c0w);
    c0Black.push(c0b);
    channelRmse.push(rmse);
  }
  const n = thicknessMm.length;
  const observed = new Float64Array(2 * n * 3);
  observed.set(whiteLinear);
  observed.set(blackLinear, 3 * n);
  const predicted = new Float64Array(2 * n * 3);
  for (const [substrate, c0] of [[0, c0White], [1, c0Black]] as const) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < 3; j++) {
        predicted[(substrate * n + i) * 3 + j] = e[j]! + (c0[j]! - e[j]!) * Math.exp(-(thicknessMm[i]! * k[j]!));
      }
    }
  }
  const observedSrgb = Uint8Array.from(observed, linearToSrgbUint8);
  const predictedSrgb = Uint8Array.from(predicted, linearToSrgbUint8);
  const labObserved = rgbToLabFloat(cv, observedSrgb);
  const labPredicted = rgbToLabFloat(cv, predictedSrgb);
  const deltaE = Float64Array.from({ length: 2 * n }, (_, i) => {
    const d = [0, 1, 2].map((j) => labObserved[3 * i + j]! - labPredicted[3 * i + j]!);
    return Math.sqrt(d[0]! * d[0]! + d[1]! * d[1]! + d[2]! * d[2]!);
  });
  const meanDeltaE = deltaE.length ? mean(deltaE) : 0.0;
  const maxDeltaE = deltaE.length ? npMax(deltaE) : 0.0;
  const rmseLinear = observed.length ? Math.sqrt(mean(predicted.map((v, i) => (v - observed[i]!) ** 2))) : 0.0;
  const overallValidation: Dict = {
    mean_delta_e: float(meanDeltaE),
    max_delta_e: float(maxDeltaE),
    rmse_linear: float(rmseLinear),
    channel_rmse: channelRmse.map(float),
  };
  if (meanDeltaE > 3.0) warnings.push("Stage A 拟合误差较高，请检查图像方向和角点选择。");
  const c0WhiteMean = mean(Float64Array.from(c0White));
  if (c0WhiteMean > C0_WHITE_OVERBRIGHT_THRESHOLD) {
    warnings.push(
      "零厚度白底采样接近纯白（C0_white 均值 " +
        `${formatFixed(c0WhiteMean, 3)} > ${formatFixed(C0_WHITE_OVERBRIGHT_THRESHOLD, 2)}），` +
        "说明 Stage A 采样区域可能发生高光裁切或过亮归一化。" +
        "裁切会让拟合得到的 (E, k) 偏离真实物理值；" +
        "请重新拍摄或调整曝光/校色设置，使用未裁切的输入重新提取。",
    );
  }
  const paramsPayload: Dict = {
    param_type: "stage_A",
    meta: {
      schema_version: "1.0",
      generated_at: nowIso(),
      source: "lumina_gradient_card_extract",
      workflow: pyStr(manifestGet(manifest, "workflow", "single-stage-kit")),
      warnings,
    },
    parameters: {
      channels: [{ channel_index: 0, color_name: materialLabel, E: e.map(round6), k: k.map(round6) }],
      substrates: [
        { substrate_idx: 0, substrate_id: "white", display_name: "White", C0: c0White.map(round6) },
        { substrate_idx: 1, substrate_id: "black", display_name: "Black", C0: c0Black.map(round6) },
      ],
    },
    fitted_substrates: {
      white: { C0: c0White.map(round6) },
      black: { C0: c0Black.map(round6) },
    },
    validation: { overall: overallValidation },
    source: {
      spec: specAsDict(spec),
      manifest: {
        schema_version: manifestGet(manifest, "schema_version"),
        workflow: manifestGet(manifest, "workflow"),
        material_default: manifestGet(manifest, "material_default"),
        substrate_id: manifestGet(manifest, "substrate_id"),
        substrate_display_name: manifestGet(manifest, "substrate_display_name"),
      },
    },
  };
  const fitSummary: Dict = {
    substrate_count: 2,
    channel_count: 1,
    substrates: ["black", "white"],
    colors: [materialLabel],
    overall_validation: overallValidation,
    warnings,
  };
  const layerHeight = pyNumber(spec.layer_height_mm);
  const rows = (a: Float64Array) => Array.from({ length: a.length / 3 }, (_, i) => [0, 1, 2].map((j) => float(a[3 * i + j]!)));
  const materialSummary: Dict = {
    sample_count: n * 2,
    per_substrate_sample_count: n,
    grid_rows: pyIntNumber(spec.grid_rows),
    grid_cols: pyIntNumber(spec.grid_cols),
    layer_height_mm: float(pyFloatValue(spec.layer_height_mm)),
    warp_width_px: input.warpWidthPx,
    warp_height_px: input.warpHeightPx,
    thickness_layers: Array.from(thicknessMm, (value) => pyRoundToInt(pyDiv({ value, float: true }, layerHeight))),
    sample_boxes: input.sampleBoxes,
    white_zero_rgb: c0White.map(linearToSrgbUint8),
    black_zero_rgb: c0Black.map(linearToSrgbUint8),
    estimated_rgb: e.map(linearToSrgbUint8),
    estimated_k: k.map(round6),
    fit_samples: {
      schema_version: "1.0",
      thickness_mm: Array.from(thicknessMm, float),
      white_linear: rows(whiteLinear),
      black_linear: rows(blackLinear),
    },
  };
  return [paramsPayload, fitSummary, materialSummary, warnings];
}

/** `np.max` of a float64 array: NaN if there is one */
function npMax(a: Float64Array): number {
  let out = a[0]!;
  for (const v of a) {
    if (Number.isNaN(v)) return v;
    if (v > out) out = v;
  }
  return out;
}

type Score = [anchor: number, meanDeltaE: number, rmseLinear: number, maxDeltaE: number];

/** `_fit_score` */
function fitScore(fitSummary: Dict): [number, number, number] {
  const validation = isDict(fitSummary.overall_validation) ? fitSummary.overall_validation : {};
  const value = (key: string) => (hasKey(validation, key) ? pyFloatValue(get(validation, key)) : Infinity);
  return [value("mean_delta_e"), value("rmse_linear"), value("max_delta_e")];
}

/** `_substrate_anchor_penalty` */
function substrateAnchorPenalty(candidate: WarpCandidate, spec: SingleStageSpec, substrate: "white" | "black"): number {
  const stepLayers = stepLayersArray(spec);
  if (!stepLayers.some((v) => v === 0)) return 0.0;
  const rows = candidate.linearSamples.length / 3;
  if (stepLayers.length !== rows) {
    throw new IndexError(
      `boolean index did not match indexed array along axis 0; size of axis is ${rows} ` +
        `but size of corresponding boolean axis is ${stepLayers.length}`,
    );
  }
  const target = substrate === "white" ? 1.0 : 0.0;
  const squares: number[] = [];
  stepLayers.forEach((v, i) => {
    if (v === 0) for (let j = 0; j < 3; j++) squares.push((candidate.linearSamples[3 * i + j]! - target) ** 2);
  });
  return mean(Float64Array.from(squares));
}

/** `_candidate_signal_strength` */
function candidateSignalStrength(candidate: WarpCandidate): number {
  return candidate.linearSamples.length === 0 ? 0.0 : std(candidate.linearSamples);
}

/** `_select_candidates` */
function selectCandidates(candidates: WarpCandidate[], manualLabel: string | null): [WarpCandidate[], Dict] {
  if (!candidates.length) return [[], { signal_strength: float(0), flat: false, manual_override: null, locked_to: null }];
  let signal = 0.0;
  candidates.forEach((c, i) => {
    const s = candidateSignalStrength(c);
    if (i === 0 || s > signal) signal = s;
  });
  const flat = signal < FLAT_SUBSTRATE_SIGNAL_THRESHOLD;
  const info: Dict = { signal_strength: round6(signal), flat, manual_override: null, locked_to: null };
  if (manualLabel) {
    if (!VALID_ORIENTATION_LABELS.has(manualLabel)) {
      const valid = [...VALID_ORIENTATION_LABELS].sort(compareCodePoints).join(", ");
      throw new ValueError(`Invalid orientation label ${pyRepr(manualLabel)}; expected one of: ${valid}`);
    }
    const chosen = candidates.filter((c) => c.orientationLabel === manualLabel);
    if (chosen.length) {
      info.manual_override = manualLabel;
      info.locked_to = manualLabel;
      return [chosen, info];
    }
  }
  return [candidates, info];
}

export interface CandidateResult {
  score: Score;
  white: WarpCandidate;
  black: WarpCandidate;
  paramsPayload: Dict;
  fitSummary: Dict;
  materialSummary: Dict;
  warnings: string[];
}

/** `_build_orientation_ranking` */
function buildOrientationRanking(sortedResults: CandidateResult[], topN = 5): Dict {
  const entries = sortedResults.slice(0, topN).map(({ score, white, black }) => ({
    white_orientation: white.orientationLabel,
    black_orientation: black.orientationLabel,
    anchor_penalty: float(pyRound(score[0], 6)),
    mean_delta_e: float(pyRound(score[1], 4)),
    rmse_linear: float(pyRound(score[2], 6)),
    max_delta_e: float(pyRound(score[3], 4)),
  }));
  const value = (entry: Dict | undefined) => (entry ? toNumber(entry.mean_delta_e) : Infinity);
  const gap = pyRound(value(entries[1]) - value(entries[0]), 4);
  return { orientation_reliable: gap >= ORIENTATION_RELIABLE_DELTA_E_GAP, delta_e_gap: float(gap), top_candidates: entries };
}

/** Python's `<` for tuples of floats */
function tupleLess(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/**
 * `extract_stage_a_material_from_gradient_cards(...)`. The images are RGB uint8; the kit and the output
 * are files of the engine's storage. `outputPath` defaults to a new temporary file.
 */
export async function extractStageAMaterialFromGradientCards(input: {
  whiteImageRgb: ImageArray<Uint8Array>;
  blackImageRgb: ImageArray<Uint8Array>;
  whiteCornerPoints: unknown;
  blackCornerPoints: unknown;
  datasetZipPath: string;
  outputPath?: string | null;
  manualWhiteOrientation?: string | null;
  manualBlackOrientation?: string | null;
  imageSource?: unknown;
  cv?: OpenCV;
  /** For tests: receives the candidates of both photos and all results after sorting. */
  trace?: { candidates?: WarpCandidate[][]; ranked?: CandidateResult[] };
}): Promise<GradientCardStageAResult> {
  const imageSource = input.imageSource ?? null;
  const imageSourceTag = imageSource === null ? "raw" : pyLower(pyStrip(pyStr(imageSource)));
  if (!VALID_IMAGE_SOURCES.includes(imageSourceTag)) {
    throw new ValueError(`image_source must be one of ['raw', 'restored'], got ${pyRepr(imageSource)}`);
  }
  const manifest = await loadManifestFromZip(input.datasetZipPath);
  const spec = coerceSpec(manifest);
  const whitePoints = coercePoints(input.whiteCornerPoints);
  const blackPoints = coercePoints(input.blackCornerPoints);
  const cv = input.cv ?? await sharedOpenCV();
  const allWhite = buildWarpCandidates(cv, input.whiteImageRgb, whitePoints, spec);
  const allBlack = buildWarpCandidates(cv, input.blackImageRgb, blackPoints, spec);
  input.trace?.candidates?.push(allWhite, allBlack);
  const [whiteCandidates, whiteInfo] = selectCandidates(allWhite, input.manualWhiteOrientation ?? null);
  const [blackCandidates, blackInfo] = selectCandidates(allBlack, input.manualBlackOrientation ?? null);
  const stepLayers = canonicalStepLayers(spec).data;
  const layerHeight = pyFloatValue(spec.layer_height_mm);
  const thicknessMm = stepLayers.map((v) => v * layerHeight);
  const materialDefault = manifestGet(manifest, "material_default");
  const materialLabel = pyStr(pyBool(materialDefault) ? materialDefault : "Sample");

  const allResults: CandidateResult[] = [];
  for (const white of whiteCandidates) {
    for (const black of blackCandidates) {
      const [paramsPayload, fitSummary, materialSummary, warnings] = buildFitPayload(cv, {
        materialLabel,
        thicknessMm,
        whiteLinear: white.linearSamples,
        blackLinear: black.linearSamples,
        sampleBoxes: white.sampleBoxes,
        warpWidthPx: white.warpedRgb.width,
        warpHeightPx: white.warpedRgb.height,
        manifest,
        spec,
      });
      const fit = fitScore(fitSummary);
      const anchor = substrateAnchorPenalty(white, spec, "white") + substrateAnchorPenalty(black, spec, "black");
      allResults.push({ score: [anchor, fit[0], fit[1], fit[2]], white, black, paramsPayload, fitSummary, materialSummary, warnings });
    }
  }
  if (!allResults.length) throw new ValueError("Unable to determine gradient card orientation");
  // list.sort() is stable and uses only <
  allResults.sort((a, b) => (tupleLess(a.score, b.score) ? -1 : tupleLess(b.score, a.score) ? 1 : 0));
  input.trace?.ranked?.push(...allResults);
  const best = allResults[0]!;
  const { white, black, paramsPayload, fitSummary, materialSummary, warnings } = best;
  const ranking = buildOrientationRanking(allResults);
  ranking.white_signal_strength = whiteInfo.signal_strength;
  ranking.black_signal_strength = blackInfo.signal_strength;
  ranking.white_orientation_info = whiteInfo;
  ranking.black_orientation_info = blackInfo;
  if (allResults.length >= 2 && ranking.orientation_reliable === false) {
    warnings.push("方向检测置信度较低，最优与次优方向的 ΔE 差距很小，请确认角点和图片方向。");
  }
  if (whiteInfo.flat && whiteInfo.manual_override === null) {
    warnings.push(
      "白底采样格颜色变化极小（疑似白色耗材打白底），自动方向检测可能不可靠；" +
        "如发现拟合误差偏高，请使用界面的“纯色块位置”选项手动指定方向。",
    );
  }
  if (blackInfo.flat && blackInfo.manual_override === null) {
    warnings.push(
      "黑底采样格颜色变化极小，自动方向检测可能不可靠；" +
        "如发现拟合误差偏高，请使用界面的“纯色块位置”选项手动指定方向。",
    );
  }
  fitSummary.orientation_ranking = ranking;
  if (imageSourceTag === "restored") {
    warnings.push(
      "已选择 ColorChecker 校正/还原后的梯度卡图作为 Stage A 输入。" +
        "色卡校正可减少相机色差，通常有利于拟合；请保持白底图、黑底图" +
        "来自同一相机、曝光、白平衡和校色设置，并确认 Stage A 采样区域" +
        "未发生高光/阴影裁切。风险判断以“零厚度白底采样接近纯白”" +
        "等已有采样警告为准；若出现该类警告，请重新拍摄或调整曝光/校色" +
        "设置后再提取。",
    );
  }
  const meta = setDefault(paramsPayload, "meta", {}) as Dict;
  meta.image_source = imageSourceTag;
  const text = dumpJson(paramsPayload);
  const paramsPath = await writeText(input.outputPath ?? null, text);
  const corners = (points: Float32Array) =>
    Array.from({ length: 4 }, (_, i) => [0, 1].map((j) => pyRoundToInt({ value: points[2 * i + j]!, float: true })));
  const sourceSummary: Dict = {
    kit_manifest: manifest,
    white_corner_points: corners(whitePoints),
    black_corner_points: corners(blackPoints),
    white_detected_orientation: white.orientationLabel,
    black_detected_orientation: black.orientationLabel,
    white_detected_corner_order: [...white.cornerOrder],
    black_detected_corner_order: [...black.cornerOrder],
    white_orientation_info: whiteInfo,
    black_orientation_info: blackInfo,
    orientation_ranking: ranking,
    spec: specAsDict(spec),
    image_source: imageSourceTag,
  };
  return {
    params_path: paramsPath,
    params_payload: paramsPayload,
    fit_summary: fitSummary,
    material_summary: materialSummary,
    source_summary: sourceSummary,
    warnings,
    white_warp_rgb: white.warpedRgb,
    black_warp_rgb: black.warpedRgb,
  };
}

/** `Path(path).write_text(text)`, or a new temporary file */
async function writeText(path: string | null, text: string): Promise<string> {
  if (path === null) return writeFile(text, ".json");
  const writer = await openFileWriter(path);
  try {
    writer.write(new TextEncoder().encode(text));
  } catch (error) {
    await writer.abort();
    throw error;
  }
  await writer.close();
  return writer.path;
}
