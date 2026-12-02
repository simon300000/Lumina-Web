// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/sampling.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Images are (H, W, C) float arrays in C order (Float32Array or Float64Array). The reductions use lib/np_reduce and
// lib/np_stats with NumPy's (n, C) layout, so the order of the additions is NumPy's.
import { ValueError } from "../../engine/errors";
import { fma } from "../../lib/fma";
import { mean, std } from "../../lib/np_reduce";
import { medianColumns, percentile, percentileColumns } from "../../lib/np_stats";
import { pyFloatValue, pyLower, pyRoundInt, pyStr, pyStrip } from "../../lib/py_builtins";
import type { ImageArray } from "../../lib/types";
import { BORDER_REFLECT_101 } from "../../wasm/opencv";
import { sharedOpenCV } from "./image_io";

export interface SamplingFilter {
  strategy: string;
  trim_fraction: number;
  sigma: number;
  gaussian_radius: number;
}

export const DEFAULT_SAMPLING_FILTER: SamplingFilter = {
  strategy: "trimmed_mean",
  trim_fraction: 0.1,
  sigma: 2.5,
  gaussian_radius: 0.0,
};
const LUMINANCE_WEIGHTS = [0.2126, 0.7152, 0.0722];

const clip = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

/** normalize_sampling_filter */
export function normalizeSamplingFilter(config: unknown): SamplingFilter {
  let value = config;
  if (typeof value === "string") value = { strategy: value };
  if (value === null || value === undefined) value = {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ValueError("sampling_filter must be a string or object.");
  const raw = value as Record<string, unknown>;
  const get = (key: string, fallback: unknown) => (Object.hasOwn(raw, key) ? raw[key] : fallback);
  const strategyRaw = raw.strategy;
  const strategy = pyLower(pyStrip(strategyRaw === null || strategyRaw === undefined || strategyRaw === "" || strategyRaw === 0 || strategyRaw === false
    ? DEFAULT_SAMPLING_FILTER.strategy : pyStr(strategyRaw)));
  if (!["none", "median", "trimmed_mean", "sigma_clipping", "gaussian"].includes(strategy)) {
    throw new ValueError("sampling_filter strategy must be none, median, trimmed_mean, sigma_clipping, or gaussian.");
  }
  const trimFraction = pyFloatValue(get("trim_fraction", DEFAULT_SAMPLING_FILTER.trim_fraction));
  const sigma = pyFloatValue(get("sigma", DEFAULT_SAMPLING_FILTER.sigma));
  const gaussianRadius = pyFloatValue(get("gaussian_radius", get("radius", DEFAULT_SAMPLING_FILTER.gaussian_radius)));
  return {
    strategy,
    trim_fraction: clip(trimFraction, 0.0, 0.45),
    sigma: clip(sigma, 0.5, 10.0),
    gaussian_radius: Math.max(0.0, gaussianRadius),
  };
}

export interface Bounds { x0: number; y0: number; x1: number; y1: number }

/** _roi: the pixels as (n, C) float64 rows, and the bounds. */
function roi(image: ImageArray<Float32Array | Float64Array>, point: { x: number; y: number }, radius: number): [Float64Array, number, number, Bounds] {
  const { width: w, height: h, channels } = image;
  const x = pyRoundInt(pyFloatValue(point.x));
  const y = pyRoundInt(pyFloatValue(point.y));
  const safeRadius = Math.max(0, Math.trunc(radius));
  const x0 = Math.max(0, x - safeRadius);
  const y0 = Math.max(0, y - safeRadius);
  const x1 = Math.min(w, x + safeRadius + 1);
  const y1 = Math.min(h, y + safeRadius + 1);
  if (x0 >= x1 || y0 >= y1) throw new ValueError("Patch sampling point is outside the preview.");
  const pw = x1 - x0;
  const ph = y1 - y0;
  const out = new Float64Array(pw * ph * channels);
  for (let r = 0; r < ph; r++) {
    for (let c = 0; c < pw * channels; c++) out[r * pw * channels + c] = image.data[((y0 + r) * w + x0) * channels + c]!;
  }
  return [out, ph, pw, { x0, y0, x1, y1 }];
}

function trimmedMean(values: Float64Array, n: number, channels: number, fraction: number): Float64Array {
  if (n < 3 || fraction <= 0.0) return mean({ data: values, shape: [n, channels] }, 0) as Float64Array;
  const lower = Math.floor(n * fraction);
  const upper = n - lower;
  if (lower >= upper) return mean({ data: values, shape: [n, channels] }, 0) as Float64Array;
  // np.sort(values, axis=0): each column sorted
  const sorted = new Float64Array(values.length);
  const column = new Float64Array(n);
  for (let c = 0; c < channels; c++) {
    for (let r = 0; r < n; r++) column[r] = values[r * channels + c]!;
    column.sort();
    for (let r = 0; r < n; r++) sorted[r * channels + c] = column[r]!;
  }
  const kept = sorted.subarray(lower * channels, upper * channels);
  return mean({ data: kept, shape: [upper - lower, channels] }, 0) as Float64Array;
}

function sigmaClippedMean(values: Float64Array, n: number, channels: number, sigma: number): [Float64Array, number] {
  const meanAll = () => mean({ data: values, shape: [n, channels] }, 0) as Float64Array;
  if (n < 4) return [meanAll(), 0];
  const center = medianColumns(values, n, channels);
  const deviations = values.map((v, i) => Math.abs(v - center[i % channels]!));
  const mad = medianColumns(deviations, n, channels);
  const stds = std({ data: values, shape: [n, channels] }, 0) as Float64Array;
  const robust = Array.from(mad, (m, c) => {
    const s = m > 1e-9 ? 1.4826 * m : stds[c]!;
    return s > 1e-9 ? s : 1.0;
  });
  const keep: number[] = [];
  for (let r = 0; r < n; r++) {
    let ok = true;
    for (let c = 0; c < channels; c++) {
      if (!(Math.abs(values[r * channels + c]! - center[c]!) / robust[c]! <= sigma)) ok = false;
    }
    if (ok) keep.push(r);
  }
  if (keep.length === 0) return [meanAll(), 0];
  const kept = new Float64Array(keep.length * channels);
  keep.forEach((r, i) => kept.set(values.subarray(r * channels, (r + 1) * channels), i * channels));
  return [mean({ data: kept, shape: [keep.length, channels] }, 0) as Float64Array, n - keep.length];
}

export interface PatchSample {
  rgb: number[];
  mean_rgb: number[];
  std_rgb: number[];
  min_rgb: number[];
  max_rgb: number[];
  percentile_1_rgb: number[];
  percentile_99_rgb: number[];
  percentile_1_luminance: number;
  percentile_99_luminance: number;
  black_clipped_ratio: number;
  white_clipped_ratio: number;
  pixel_count: number;
  rejected_pixel_count: number;
  bounds: Bounds;
  filter: SamplingFilter & { gaussian_applied: boolean };
}

/** sample_patch */
export async function samplePatch(
  image: ImageArray<Float32Array | Float64Array>,
  point: { x: number; y: number },
  radius: number,
  samplingFilter: unknown = null,
): Promise<PatchSample> {
  const config = normalizeSamplingFilter(samplingFilter);
  const [original, ph, pw, bounds] = roi(image, point, Math.trunc(radius));
  const channels = image.channels;
  const n = ph * pw;
  let values = original;
  const strategy = config.strategy;
  let gaussianApplied = false;
  let clippedCount = 0;
  let measured: ArrayLike<number>;
  if (strategy === "gaussian") {
    const maxAllowed = Math.max(0.0, Math.trunc(radius) * 0.25);
    const gaussianRadius = Math.min(config.gaussian_radius, maxAllowed);
    if (gaussianRadius > 0.0) {
      const blurred = (await sharedOpenCV()).GaussianBlur(
        { data: Float32Array.from(original), height: ph, width: pw, channels }, [0, 0], gaussianRadius, gaussianRadius,
        BORDER_REFLECT_101,
      );
      values = Float64Array.from(blurred.data);
      gaussianApplied = true;
    }
    measured = mean({ data: values, shape: [n, channels] }, 0) as Float64Array;
  } else if (strategy === "median") {
    measured = medianColumns(values, n, channels);
  } else if (strategy === "trimmed_mean") {
    measured = trimmedMean(values, n, channels, config.trim_fraction);
  } else if (strategy === "sigma_clipping") {
    [measured, clippedCount] = sigmaClippedMean(values, n, channels, config.sigma);
  } else {
    measured = mean({ data: values, shape: [n, channels] }, 0) as Float64Array;
  }
  const meanRgb = mean({ data: values, shape: [n, channels] }, 0) as Float64Array;
  const stdRgb = std({ data: values, shape: [n, channels] }, 0) as Float64Array;
  const luminance = new Float64Array(n);
  let black = 0;
  let white = 0;
  const minRgb = new Array<number>(channels).fill(Infinity);
  const maxRgb = new Array<number>(channels).fill(-Infinity);
  for (let r = 0; r < n; r++) {
    const o = r * channels;
    // original_rgb @ LUMINANCE_WEIGHTS, in lib/np_reduce matmul's order
    luminance[r] = fma(original[o + 2]!, LUMINANCE_WEIGHTS[2]!, fma(original[o + 1]!, LUMINANCE_WEIGHTS[1]!, original[o]! * LUMINANCE_WEIGHTS[0]!));
    if (luminance[r]! <= 0.000001) black++;
    if (original[o]! >= 0.995 || original[o + 1]! >= 0.995 || original[o + 2]! >= 0.995) white++;
    for (let c = 0; c < channels; c++) {
      const v = original[o + c]!;
      if (v < minRgb[c]! || Number.isNaN(v)) minRgb[c] = v;
      if (v > maxRgb[c]! || Number.isNaN(v)) maxRgb[c] = v;
    }
  }
  return {
    rgb: Array.from(measured),
    mean_rgb: Array.from(meanRgb),
    std_rgb: Array.from(stdRgb),
    min_rgb: minRgb,
    max_rgb: maxRgb,
    percentile_1_rgb: Array.from(percentileColumns(original, n, channels, 1)),
    percentile_99_rgb: Array.from(percentileColumns(original, n, channels, 99)),
    percentile_1_luminance: percentile(luminance, 1),
    percentile_99_luminance: percentile(luminance, 99),
    black_clipped_ratio: black / n,
    white_clipped_ratio: white / n,
    pixel_count: n,
    rejected_pixel_count: clippedCount,
    bounds,
    filter: { ...config, gaussian_applied: gaussianApplied },
  };
}
