// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/color_models.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Colours are flat float64 (N, 3) rows. np.linalg.lstsq is lib/lstsq (same minimum-norm problem, not bit-identical).
import { ValueError } from "../../engine/errors";
import { lstsq } from "../../lib/lstsq";
import { matmul, mean } from "../../lib/np_reduce";
import { formatFixed, formatGeneral, pyLower, pyRound, pyStr, pyStrip } from "../../lib/py_builtins";

export type CalibrationMode = "matrix_3x3" | "matrix_3x4" | "root_polynomial" | "auto";

export const MODEL_LABELS: Record<CalibrationMode, string> = {
  matrix_3x3: "3x3 matrix",
  matrix_3x4: "3x4 affine matrix",
  root_polynomial: "degree-2 root-polynomial",
  auto: "Auto / recommended",
};

export const ROOT_POLYNOMIAL_DEGREE2_FEATURES = ["R", "G", "B", "sqrt(R*G)", "sqrt(R*B)", "sqrt(G*B)"];

/** The model dict of fit_color_model. */
export interface ColorModel {
  model_type: CalibrationMode | string;
  display_name?: string;
  coefficients: number[][];
  matrix?: number[][] | null;
  bias?: number[] | null;
  affine_matrix?: number[][] | null;
  feature_definition?: string[];
  regularization?: number;
  fit_metrics?: Record<string, unknown>;
  warnings?: string[];
  gate_failures?: string[];
  [key: string]: unknown;
}

const MODE_ALIASES: Record<string, string> = {
  "3x3": "matrix_3x3",
  linear: "matrix_3x3",
  matrix: "matrix_3x3",
  "3x4": "matrix_3x4",
  affine: "matrix_3x4",
  root_poly: "root_polynomial",
  root_polynomial_degree2: "root_polynomial",
};

/** `str(x or default)` for the values the routes pass (strings, None). */
export const strOr = (value: unknown, fallback: string): string =>
  value === null || value === undefined || value === "" || value === false || value === 0 ? fallback : pyStr(value);

export function normalizeCalibrationMode(mode: unknown): CalibrationMode {
  let value = pyLower(pyStrip(strOr(mode, "matrix_3x3"))).replaceAll("-", "_");
  value = Object.hasOwn(MODE_ALIASES, value) ? MODE_ALIASES[value]! : value;
  if (!["matrix_3x3", "matrix_3x4", "root_polynomial", "auto"].includes(value)) {
    throw new ValueError("calibration_mode must be matrix_3x3, matrix_3x4, root_polynomial, or auto.");
  }
  return value as CalibrationMode;
}

/** root_polynomial_features of (N, 3) rows: (N, 6) rows. */
export function rootPolynomialFeatures(rgb: ArrayLike<number>): Float64Array {
  const n = rgb.length / 3;
  const out = new Float64Array(n * 6);
  for (let i = 0; i < n; i++) {
    const R = Math.max(rgb[i * 3]!, 0.0);
    const G = Math.max(rgb[i * 3 + 1]!, 0.0);
    const B = Math.max(rgb[i * 3 + 2]!, 0.0);
    out.set([R, G, B, Math.sqrt(R * G), Math.sqrt(R * B), Math.sqrt(G * B)], i * 6);
  }
  return out;
}

/** feature_matrix: features (N, width) rows, names, has_bias. */
export function featureMatrix(rgb: ArrayLike<number>, modelType: string): [Float64Array, number, string[], boolean] {
  const n = rgb.length / 3;
  if (modelType === "matrix_3x3") return [Float64Array.from(rgb), 3, ["R", "G", "B"], false];
  if (modelType === "matrix_3x4") {
    const out = new Float64Array(n * 4);
    for (let i = 0; i < n; i++) out.set([rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!, 1.0], i * 4);
    return [out, 4, ["R", "G", "B", "bias"], true];
  }
  if (modelType === "root_polynomial") return [rootPolynomialFeatures(rgb), 6, [...ROOT_POLYNOMIAL_DEGREE2_FEATURES], false];
  throw new ValueError(`Unsupported color model: ${modelType}`);
}

function perceptualWeights(target: Float64Array): Float64Array {
  const n = target.length / 3;
  const weights = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lum = 0.2126 * target[i * 3]! + 0.7152 * target[i * 3 + 1]! + 0.0722 * target[i * 3 + 2]!;
    weights[i] = 1.0 / Math.cbrt(Math.max(lum, 0.05));
  }
  const average = mean(weights);
  return weights.map((w) => w / average);
}

/** fit_color_model: `measured` and `target` are (N, 3) rows. */
export function fitColorModel(
  measuredLinearRgb: ArrayLike<number>,
  targetLinearRgb: ArrayLike<number>,
  { modelType, weights = "perceptual", regularization = 1e-3 }: {
    modelType: string; weights?: "perceptual" | "uniform" | Float64Array | null; regularization?: number;
  },
): ColorModel {
  let mode = normalizeCalibrationMode(modelType);
  if (mode === "auto") mode = "matrix_3x3";
  const measured = Float64Array.from(measuredLinearRgb);
  const target = Float64Array.from(targetLinearRgb);
  const n = measured.length / 3;
  if (!Number.isInteger(n)) throw new ValueError("measured_linear_rgb must have shape Nx3.");
  if (target.length !== measured.length) throw new ValueError("target_linear_rgb must have the same Nx3 shape.");
  if (n < 3) throw new ValueError("At least 3 patches are required to fit a color model.");
  if (regularization < 0.0) throw new ValueError("regularization must be non-negative.");

  const [features, width, featureNames, hasBias] = featureMatrix(measured, mode);
  let weightVec: Float64Array;
  if (typeof weights === "string") {
    if (weights === "perceptual") weightVec = perceptualWeights(target);
    else if (weights === "uniform") weightVec = new Float64Array(n).fill(1.0);
    else throw new ValueError("weights must be perceptual, uniform, an array, or None.");
  } else if (weights === null) {
    weightVec = new Float64Array(n).fill(1.0);
  } else {
    if (weights.length !== n) throw new ValueError("weights array must have shape N.");
    weightVec = weights;
  }

  const extra = regularization > 0.0 ? width : 0;
  const rows = n + extra;
  const design = new Float64Array(rows * width);
  const rhs = new Float64Array(rows * 3);
  for (let i = 0; i < n; i++) {
    const w = Math.sqrt(weightVec[i]!);
    for (let j = 0; j < width; j++) design[i * width + j] = features[i * width + j]! * w;
    for (let j = 0; j < 3; j++) rhs[i * 3 + j] = target[i * 3 + j]! * w;
  }
  if (extra) {
    const reg = Math.sqrt(regularization);
    for (let j = 0; j < width; j++) design[(n + j) * width + j] = hasBias && j === width - 1 ? 0.0 : reg * 1.0;
  }
  const coefficients = lstsq(design, rows, width, rhs, 3);
  const fitted = matmul(features, coefficients, width);
  const squares = new Float64Array(fitted.length);
  for (let i = 0; i < fitted.length; i++) {
    const residual = fitted[i]! - target[i]!;
    squares[i] = residual * residual;
  }
  const rms = Math.sqrt(mean({ data: squares, shape: [n, 3] }));
  const coefficientRows = Array.from({ length: width }, (_, r) => Array.from(coefficients.subarray(r * 3, r * 3 + 3)));
  const affineMatrix = mode === "matrix_3x4"
    ? [0, 1, 2].map((c) => coefficientRows.map((row) => row[c]!))
    : null;
  return {
    model_type: mode,
    display_name: MODEL_LABELS[mode],
    coefficients: coefficientRows,
    matrix: mode === "matrix_3x3" ? coefficientRows.slice(0, 3) : null,
    bias: mode === "matrix_3x4" ? coefficientRows[3]! : null,
    affine_matrix: affineMatrix,
    feature_definition: featureNames,
    regularization,
    fit_metrics: { linear_rgb_rms: pyRound(rms, 8), patch_count: n },
    warnings: [],
    gate_failures: [],
  };
}

/** apply_color_model on (N, 3) rows (any leading shape, flattened). */
export function applyColorModel(linearRgb: ArrayLike<number>, model: ColorModel): Float64Array {
  const modelType = strOr(model.model_type, "matrix_3x3");
  const coefficients = model.coefficients;
  if (!Array.isArray(coefficients) || coefficients.some((row) => !Array.isArray(row) || row.length !== 3)) {
    throw new ValueError("Invalid model coefficients.");
  }
  const [features, width] = featureMatrix(linearRgb, modelType);
  if (coefficients.length !== width) {
    // numpy: matmul: Input operand 1 has a mismatch in its core dimension 0
    throw new ValueError(`matmul: Input operand 1 has a mismatch in its core dimension 0, with gufunc signature (n?,k),(k,m?)->(n?,m?) (size ${coefficients.length} is different from ${width})`);
  }
  return matmul(features, Float64Array.from(coefficients.flat()), width) as Float64Array;
}

/** check_affine_bias_gate */
export function checkAffineBiasGate(model: ColorModel, { threshold = 0.025 }: { threshold?: number } = {}): string[] {
  if (pyStr(model.model_type) !== "matrix_3x4") return [];
  const bias = Array.isArray(model.bias) && model.bias.length ? model.bias : [0.0, 0.0, 0.0];
  const failures: string[] = [];
  const maxAbs = Math.max(...bias.map(Math.abs));
  if (maxAbs > threshold) {
    failures.push(
      `3x4 affine bias max_abs=${formatFixed(maxAbs, 4)} exceeds ${formatFixed(threshold, 4)}; black point may drift.`,
    );
  }
  return failures;
}

/** check_exposure_invariance */
export function checkExposureInvariance(
  samples: ArrayLike<number>,
  model: ColorModel,
  { scales = [0.5, 2.0], threshold = 0.035 }: { scales?: readonly number[]; threshold?: number } = {},
): string[] {
  const modelType = strOr(model.model_type, "");
  if (modelType === "matrix_3x3") return [];
  const arr = Float64Array.from(samples);
  const n = arr.length / 3;
  const failures: string[] = [];
  const base = applyColorModel(arr, model);
  for (const scale of scales) {
    const scaledOut = applyColorModel(arr.map((v) => v * scale), model);
    const divisor = Math.max(scale, 1e-9);
    const norms = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let total = 0;
      for (let c = 0; c < 3; c++) {
        const d = base[i * 3 + c]! - scaledOut[i * 3 + c]! / divisor;
        total += d * d;
      }
      norms[i] = Math.sqrt(total);
    }
    const drift = mean(norms);
    if (drift > threshold) {
      failures.push(
        `${modelType} exposure-scale drift=${formatFixed(drift, 4)} at scale=${formatGeneral(scale)}; hue/chroma may change with exposure.`,
      );
    }
  }
  return failures;
}
