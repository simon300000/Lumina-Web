// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/strict_pipeline.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// calibrate_strict_raw is split in two: the RAW decoding (raw_strict.ts) and calibrateStrictDecoded, which takes
// the decoded linear image (the tests pass a synthetic one, as the reference generator does).
// gaussian_blur_linear_rgb of raw_strict.py is here, with its only caller.
import { ValueError } from "../../engine/errors";
import { medianColumns } from "../../lib/np_stats";
import { floatRepr } from "../../lib/python_json";
import { mean } from "../../lib/np_reduce";
import { formatFixed, pyFloatValue, pyRound, pyRoundInt, pyStr } from "../../lib/py_builtins";
import type { ImageArray, NumberArray } from "../../lib/types";
import { BORDER_REFLECT_101 } from "../../wasm/opencv";
import {
  deltaE2000Pair, deltaE2000Rows, deltaE76, deltaE94, deltaLch, grayPatchMetrics, labToLinearSrgb, linearSrgbToLab,
  linearToSrgb, summarizeValues,
} from "./color_metrics";
import {
  type ColorModel, applyColorModel, checkAffineBiasGate, checkExposureInvariance, fitColorModel, normalizeCalibrationMode,
} from "./color_models";
import {
  InsufficientValidPatchesError, buildLuminanceDiagnostics, clippingReasons, fitPatchDiagnostics, grayAffinePostFitFailures,
  grayReferenceDeltaMetrics, grayReferenceDeltaWarnings, isNonuniform, patchValidityReport, patchValidityWarning, roundList,
} from "./diagnostics";
import {
  applyGrayAffineMode, applyGrayAffineNormalization, disableGrayAffineNormalization, estimateGrayAffineNormalization,
  normalizeGrayAffineMode,
} from "./gray_normalization";
import { sharedOpenCV } from "./image_io";
import { type Detail, type Point, applyModelToPixels, formatPercent4, renderPreviewOverlay, warpColorcheckerPreview } from "./pipeline";
import { type StrictRawDecode, decodeStrictRawBytes } from "./raw_strict";
import type { ReferencePatch, ReferenceSource } from "./reference";
import { normalizeSamplingFilter, samplePatch } from "./sampling";

export interface StrictCalibrationRun {
  calibrated_image: ImageArray;
  preview_image: ImageArray;
  preview_overlay_image: ImageArray;
  report: Detail;
  ordered_corners: Point[];
  patch_details: Detail[];
  model: ColorModel;
}

const FIT_DELTA_E_ATTENTION_LIMITS: Record<string, number> = { mean: 3.0, median: 3.0, P95: 6.0, max: 6.0 };

function fitDeltaEWarning(metric: string, value: number | null): string | null {
  const limit = FIT_DELTA_E_ATTENTION_LIMITS[metric]!;
  if (value === null || value <= limit) return null;
  return `fit ${metric} ΔE00 ${floatRepr(value)} exceeds suggested ${formatFixed(limit, 1)} threshold.`;
}


const clip = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
const clip01 = (rows: ArrayLike<number>) => Float64Array.from(rows, (v) => clip(v, 0.0, 1.0));

function referenceArrays(patches: readonly ReferencePatch[], targetWhitePoint: string): [Float64Array, Float64Array, string[]] {
  const linear: number[] = [];
  const labs: number[] = [];
  const labels: string[] = [];
  const key = targetWhitePoint.toUpperCase() === "D50" ? "Lab_d50" : "Lab_d65";
  for (const patch of patches) {
    const lab = (patch as unknown as Record<string, unknown>)[key];
    if (!Array.isArray(lab) || lab.length < 3) throw new ValueError(`参考色块 ${pyStr(patch.index ?? null)} 缺少 ${key}。`);
    const triplet = lab.slice(0, 3).map(Number);
    labs.push(...triplet);
    linear.push(...labToLinearSrgb(triplet, targetWhitePoint));
    labels.push(pyStr(patch.label || patch.index));
  }
  return [Float64Array.from(linear), Float64Array.from(labs), labels];
}

/** _image_to_bgr8: float linear RGB rows to BGR uint8 (rounded by + 0.5 and truncation). */
function imageToBgr8(linear: ArrayLike<number>, width: number, height: number): ImageArray {
  const srgb = linearToSrgb(clip01(linear));
  const out = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < 3; c++) {
      const value = clip(srgb[p * 3 + c]!, 0.0, 1.0) * 255.0 + 0.5;
      out[p * 3 + 2 - c] = Number.isNaN(value) ? 0 : Math.trunc(value) & 255;
    }
  }
  return { data: out, width, height, channels: 3 };
}

/** gaussian_blur_linear_rgb (raw_strict.py) */
export async function gaussianBlurLinearRgb(linear: ImageArray<NumberArray>, radius: number): Promise<ImageArray<NumberArray>> {
  const sigma = radius;
  if (sigma <= 0.0) return linear;
  return (await sharedOpenCV()).GaussianBlur(
    { ...linear, data: Float32Array.from(linear.data) }, [0, 0], sigma, sigma, BORDER_REFLECT_101,
  );
}

function estimateWhiteBalance(measured: Float64Array, referenceLinear: Float64Array, details: Detail[]): [Float64Array, number[], Detail[]] {
  const used: number[] = [];
  const excluded: Detail[] = [];
  details.forEach((detail, row) => {
    const patchIndex = Math.trunc(detail.index);
    if (patchIndex < 19 || patchIndex > 24) return;
    const reasons: string[] = [...(detail.exclude_reasons || [])];
    const luminance = mean(measured.subarray(row * 3, row * 3 + 3));
    if (luminance < 1e-5 && !reasons.includes("too_dark")) reasons.push("too_dark");
    if (reasons.length) {
      excluded.push({ index: patchIndex, label: detail.label, reasons });
      return;
    }
    used.push(row);
  });
  if (used.length < 2) throw new ValueError("RAW strict 模式可用灰阶色块不足，无法估计 white balance。");
  const k = used.length;
  const ratios = new Float64Array(k * 3);
  used.forEach((row, i) => {
    const m = measured.subarray(row * 3, row * 3 + 3);
    const r = Array.from(referenceLinear.subarray(row * 3, row * 3 + 3), (v) => Math.max(v, 1e-8));
    const mMean = Math.max(mean(m), 1e-8);
    const rMean = Math.max(mean(Float64Array.from(r)), 1e-8);
    for (let c = 0; c < 3; c++) ratios[i * 3 + c] = (r[c]! / rMean) / Math.max(m[c]! / mMean, 1e-8);
  });
  const wb = Float64Array.from(medianColumns(ratios, k, 3));
  const product = Math.max(wb[0]!, 1e-8) * Math.max(wb[1]!, 1e-8) * Math.max(wb[2]!, 1e-8);
  const divisor = Math.max(Math.pow(product, 1.0 / 3.0), 1e-8);
  return [wb.map((v) => v / divisor), used.map((row) => Math.trunc(details[row]!.index)), excluded];
}

function modelWithGates(
  input: Float64Array, referenceLinear: Float64Array, mode: string, forced: boolean, baseModel: ColorModel | null, grayAffineEnabled = false,
): ColorModel {
  const selected = fitColorModel(input, referenceLinear, { modelType: mode, weights: "perceptual", regularization: 1e-3 });
  const gateFailures: string[] = [];
  if (mode === "matrix_3x4") {
    gateFailures.push(...checkAffineBiasGate(selected, { threshold: grayAffineEnabled ? 0.01 : 0.025 }));
    if (grayAffineEnabled && gateFailures.length) {
      gateFailures.push("3x4 affine bias remains active after gray affine normalization; treat this expert result as untrusted unless the bias gate is resolved.");
    }
    gateFailures.push(...checkExposureInvariance(input, selected));
  } else if (mode === "root_polynomial") {
    gateFailures.push(...checkExposureInvariance(input, selected, { threshold: 0.04 }));
  }
  selected.gate_failures = gateFailures;
  if (gateFailures.length) selected.warnings = [...(selected.warnings || []), ...gateFailures];
  if (gateFailures.length && !forced && baseModel !== null) {
    return {
      ...baseModel,
      warnings: [...(baseModel.warnings || []), `Auto fallback to 3x3 because ${mode} failed model gates.`],
      gate_failures: gateFailures,
    };
  }
  return selected;
}

const maskRows = (rows: ArrayLike<number>, mask: readonly boolean[]) => {
  const out: number[] = [];
  mask.forEach((used, r) => {
    if (used) out.push(rows[r * 3]!, rows[r * 3 + 1]!, rows[r * 3 + 2]!);
  });
  return Float64Array.from(out);
};
const pickRows = (rows: ArrayLike<number>, indices: readonly number[]) => {
  const out = new Float64Array(indices.length * 3);
  indices.forEach((r, i) => out.set([rows[r * 3]!, rows[r * 3 + 1]!, rows[r * 3 + 2]!], i * 3));
  return out;
};

export interface StrictOptions {
  fileName?: string;
  corners: Point[];
  patchPoints: Point[];
  referencePatches: ReferencePatch[];
  referenceSource: ReferenceSource | Record<string, unknown>;
  previewWidth?: number;
  previewHeight?: number;
  sampleRadius?: number;
  samplingFilter?: unknown;
  calibrationMode?: unknown;
  grayAffineMode?: unknown;
  blurRadius?: number;
  targetWhitePoint?: string;
}

/** calibrate_strict_raw */
export async function calibrateStrictRaw(rawBytes: Uint8Array, options: StrictOptions): Promise<StrictCalibrationRun> {
  checkInputs(options);
  return calibrateStrictDecoded(await decodeStrictRawBytes(rawBytes, options.fileName ?? ""), options);
}

function checkInputs({ corners, patchPoints, referencePatches }: StrictOptions): void {
  if (corners.length !== 4) throw new ValueError("请先点击 4 个角点。");
  if (patchPoints.length !== referencePatches.length) throw new ValueError(`请按顺序完成 ${referencePatches.length} 个色块点击。`);
}

/** calibrate_strict_raw after decode_strict_raw_bytes. */
export async function calibrateStrictDecoded(
  strict: Pick<StrictRawDecode, "linear_rgb" | "metadata">,
  options: StrictOptions,
): Promise<StrictCalibrationRun> {
  const {
    corners, patchPoints, referencePatches, referenceSource, previewWidth = 720, previewHeight = 480, sampleRadius = 12,
    samplingFilter = null, calibrationMode = "matrix_3x3", grayAffineMode = "auto", targetWhitePoint = "D50",
  } = options;
  checkInputs(options);
  const mode = normalizeCalibrationMode(calibrationMode);
  const grayAffineModeValue = normalizeGrayAffineMode(grayAffineMode);
  const blurRadius = Math.max(0.0, pyFloatValue(options.blurRadius ?? 0.0));
  const samplingConfig = normalizeSamplingFilter(samplingFilter);
  const metadata = strict.metadata as unknown as Record<string, unknown>;

  const pw = Math.trunc(previewWidth);
  const ph = Math.trunc(previewHeight);
  const [chartLinear, , ordered] = await warpColorcheckerPreview(strict.linear_rgb, corners, pw, ph);
  const chartPreviewBgr = imageToBgr8(chartLinear.data, pw, ph);
  const [referenceLinear, referenceLab] = referenceArrays(referencePatches, targetWhitePoint);

  const measuredRows: number[] = [];
  const patchDetails: Detail[] = [];
  const count = Math.min(patchPoints.length, referencePatches.length);
  for (let i = 0; i < count; i++) {
    const point = patchPoints[i]!;
    const reference = referencePatches[i]!;
    const sample = await samplePatch(chartLinear, point, Math.trunc(sampleRadius), samplingConfig);
    const rgb = sample.rgb.slice(0, 3);
    const reasons = clippingReasons(sample);
    if (isNonuniform(sample)) reasons.push("nonuniform_or_too_dark");
    measuredRows.push(...rgb);
    const measuredSrgb = Array.from(linearToSrgb(clip01(rgb)), (v) => clip(v, 0.0, 1.0));
    patchDetails.push({
      index: Math.trunc(reference.index),
      label: pyStr(reference.label),
      point: { x: pyFloatValue(point.x), y: pyFloatValue(point.y) },
      measured_linear_camera_rgb: roundList(rgb),
      measured_sRGB: measuredSrgb.map((v) => pyRoundInt(v * 255.0)),
      sample_mean_linear_camera_rgb: roundList(sample.mean_rgb),
      sample_min_linear_camera_rgb: roundList(sample.min_rgb),
      sample_max_linear_camera_rgb: roundList(sample.max_rgb),
      sample_percentile_1_linear_camera_rgb: roundList(sample.percentile_1_rgb),
      sample_percentile_99_linear_camera_rgb: roundList(sample.percentile_99_rgb),
      sample_percentile_1_luminance: pyRound(sample.percentile_1_luminance, 8),
      sample_percentile_99_luminance: pyRound(sample.percentile_99_luminance, 8),
      sample_black_clipped_ratio: pyRound(sample.black_clipped_ratio, 8),
      sample_white_clipped_ratio: pyRound(sample.white_clipped_ratio, 8),
      sample_std_linear_camera_rgb: roundList(sample.std_rgb),
      sample_bounds: sample.bounds,
      sample_pixel_count: sample.pixel_count,
      sample_rejected_pixel_count: sample.rejected_pixel_count,
      reference_sRGB: [...reference.sRGB],
      reference_Lab_d50: [...reference.Lab_d50],
      reference_Lab_d65: [...reference.Lab_d65],
      exclude_reasons: reasons,
      fit_used: reasons.length === 0,
    });
  }
  const measuredArr = Float64Array.from(measuredRows);
  const fitMask = patchDetails.map((detail) => detail.exclude_reasons.length === 0);
  const patchValidity = patchValidityReport(patchDetails);
  const minimumValidPatchCount = 6;
  if (fitMask.filter(Boolean).length < minimumValidPatchCount) {
    const diagnostics = fitPatchDiagnostics(patchDetails, { minimumValidPatchCount });
    diagnostics.pipeline = "raw_strict";
    diagnostics.sampling_filter = samplingConfig;
    diagnostics.sample_radius = Math.trunc(sampleRadius);
    diagnostics.raw_decoder = metadata;
    throw new InsufficientValidPatchesError(diagnostics);
  }

  const [wbMultipliers, usedGrayIndices, excludedGray] = estimateWhiteBalance(measuredArr, referenceLinear, patchDetails);
  const measuredWb = measuredArr.map((v, i) => v * wbMultipliers[i % 3]!);
  const grayRows = usedGrayIndices.map((idx) => idx - 1);
  let grayAffine = estimateGrayAffineNormalization(measuredWb, referenceLinear, {
    patchDetails, usedGrayRows: grayRows, minValidGrayPatches: 4,
  });
  grayAffine = applyGrayAffineMode(grayAffine, grayAffineModeValue);
  const { width, height } = strict.linear_rgb;
  const legacyExposureScale = pyFloatValue(grayAffine.legacy_exposure_scale || 1.0);
  const legacyModelInput = measuredWb.map((v) => v * legacyExposureScale);
  let measuredModelInput = applyGrayAffineNormalization(measuredWb, grayAffine);
  // image_model_input uses the affine as it is here, or image_wb * legacy_exposure_scale after a fallback.
  const imageAffine = grayAffine;
  const grayInputRows = grayRows.filter((row) => row >= 0 && row < measuredModelInput.length / 3);
  const grayValues = Array.from(pickRows(measuredModelInput, grayInputRows));
  const grayNegativeRatio = grayInputRows.length ? grayValues.filter((v) => v < -1e-8).length / grayValues.length : 0.0;
  grayAffine.gray_patch_negative_channel_ratio = pyRound(grayNegativeRatio, 8);
  let imageUsesLegacy = false;
  if (grayAffine.enabled && grayNegativeRatio > 0.0) {
    const failure = `gray affine creates negative channels in gray patches ratio=${formatPercent4(grayNegativeRatio)}`;
    if (grayAffineModeValue === "auto") {
      grayAffine = disableGrayAffineNormalization(grayAffine, [failure]);
      measuredModelInput = legacyModelInput;
      imageUsesLegacy = true;
    } else {
      grayAffine.forced_negative_channel_failures = [failure];
    }
  }

  const referenceFit = maskRows(referenceLinear, fitMask);
  const legacyBaseModel = fitColorModel(maskRows(legacyModelInput, fitMask), referenceFit, {
    modelType: "matrix_3x3", weights: "perceptual", regularization: 1e-3,
  });
  let baseModel = fitColorModel(maskRows(measuredModelInput, fitMask), referenceFit, {
    modelType: "matrix_3x3", weights: "perceptual", regularization: 1e-3,
  });
  if (grayAffine.enabled) {
    const postFitFailures = grayAffinePostFitFailures({
      legacyModelInput, affineModelInput: measuredModelInput, referenceLinear, referenceLab, fitMask, usedGrayIndices,
      legacyModel: legacyBaseModel, affineModel: baseModel, targetWhitePoint,
    });
    if (postFitFailures.length) {
      if (grayAffineModeValue === "auto") {
        grayAffine = disableGrayAffineNormalization(grayAffine, postFitFailures);
        measuredModelInput = legacyModelInput;
        imageUsesLegacy = true;
        baseModel = legacyBaseModel;
      } else {
        grayAffine.forced_post_fit_failures = postFitFailures;
      }
    }
  }

  let model: ColorModel;
  if (mode === "auto") {
    model = { ...baseModel, warnings: [...(baseModel.warnings || []), "Auto mode currently uses the recommended 3x3 matrix baseline."] };
  } else if (mode === "matrix_3x3") {
    model = baseModel;
  } else {
    model = modelWithGates(maskRows(measuredModelInput, fitMask), referenceFit, mode, true, baseModel, Boolean(grayAffine.enabled));
  }

  const correctedPatches = applyColorModel(measuredModelInput, model);
  const correctedLab = linearSrgbToLab(clip01(correctedPatches), targetWhitePoint);
  const fitLab = maskRows(correctedLab, fitMask);
  const fitReference = maskRows(referenceLab, fitMask);
  const fitSummary = summarizeValues(deltaE2000Rows(fitLab, fitReference));
  const fitSummary76 = summarizeValues(deltaE76(fitLab, fitReference));
  const fitSummary94 = summarizeValues(deltaE94(fitReference, fitLab));
  const lch = deltaLch(referenceLab, correctedLab);
  const grayLab = pickRows(correctedLab, grayRows);
  const grayMetrics: Detail = grayPatchMetrics(grayLab, usedGrayIndices);
  const grayDeltaMetrics = grayReferenceDeltaMetrics(
    grayLab, pickRows(referenceLab, grayRows), usedGrayIndices,
    grayRows.map((row, pos) => pyStr(patchDetails[row]!.label || usedGrayIndices[pos])),
  );
  grayMetrics.reference_delta = grayDeltaMetrics;
  const luminanceDiagnostics = buildLuminanceDiagnostics({
    patchDetails, referenceLinear, measuredWb, measuredModelInput, correctedPatches, fitMask, grayRows, grayAffine,
  });

  const warnings: string[] = [...(model.warnings || [])];
  const validityWarning = patchValidityWarning(patchValidity, { exposureLabel: "RAW exposure" });
  if (validityWarning) warnings.push(validityWarning);
  for (const metric of ["mean", "median", "P95", "max"]) {
    const key = (metric === "P95" ? "p95" : metric) as keyof typeof fitSummary;
    const fitWarning = fitDeltaEWarning(metric, fitSummary[key]);
    if (fitWarning) warnings.push(fitWarning);
  }
  if (grayMetrics.l_monotonic === false) warnings.push("Neutral gray L* values are not monotonic.");
  warnings.push(...grayReferenceDeltaWarnings(grayDeltaMetrics));

  // corrected_linear = apply_color_model(image_model_input, model), in chunks so that only the clipped output is
  // kept for the whole image. image_wb = linear * wb; image_model_input = gray affine of it, or * legacy scale.
  const linearData = strict.linear_rgb.data;
  const total = linearData.length;
  const clipped = new Float64Array(total);
  const imageScale = pyFloatValue(imageAffine.scale || 1.0);
  const imageOffset = pyFloatValue(imageAffine.offset || 0.0);
  const chunk = 3 * 65536;
  const input = new Float64Array(chunk);
  let negative = 0;
  let over = 0;
  for (let start = 0; start < total; start += chunk) {
    const n = Math.min(chunk, total - start);
    for (let i = 0; i < n; i++) {
      const wbValue = linearData[start + i]! * wbMultipliers[(start + i) % 3]!;
      input[i] = imageUsesLegacy ? wbValue * legacyExposureScale : imageScale * (wbValue - imageOffset);
    }
    const corrected = applyModelToPixels(input.subarray(0, n), model);
    for (let i = 0; i < n; i++) {
      const v = corrected[i]!;
      if (v < 0.0) negative++;
      if (v > 1.0) over++;
      clipped[start + i] = clip(v, 0.0, 1.0);
    }
  }
  const negativeRatio = negative / total;
  const overRatio = over / total;
  if (negativeRatio > 0.01) warnings.push(`Corrected image negative channel ratio is ${formatPercent4(negativeRatio)}.`);
  if (overRatio > 0.01) warnings.push(`Corrected image gamut clipping ratio is ${formatPercent4(overRatio)}.`);
  let outputLinear: ImageArray<NumberArray> = { data: clipped, width, height, channels: 3 };
  if (blurRadius > 0.0) {
    const blurred = await gaussianBlurLinearRgb(outputLinear, blurRadius);
    outputLinear = { ...blurred, data: Float32Array.from(blurred.data, (v) => clip(v, 0.0, 1.0)) };
  }
  const calibratedBgr = imageToBgr8(outputLinear.data, width, height);

  patchDetails.forEach((detail, row) => {
    const corrected = clip01(correctedPatches.subarray(row * 3, row * 3 + 3));
    const correctedSrgb = Array.from(linearToSrgb(corrected), (v) => clip(v, 0.0, 1.0));
    const lab = correctedLab.subarray(row * 3, row * 3 + 3);
    const ref = referenceLab.subarray(row * 3, row * 3 + 3);
    detail.white_balanced_linear_rgb = roundList(measuredWb.subarray(row * 3, row * 3 + 3));
    detail.exposure_normalized_linear_rgb = roundList(measuredModelInput.subarray(row * 3, row * 3 + 3));
    detail.gray_affine_normalized_linear_rgb = roundList(measuredModelInput.subarray(row * 3, row * 3 + 3));
    detail.corrected_linear_rgb = roundList(corrected);
    detail.corrected_sRGB = correctedSrgb.map((v) => pyRoundInt(v * 255.0));
    detail[`corrected_Lab_${targetWhitePoint.toLowerCase()}`] = roundList(lab, 4);
    detail.deltaE76 = pyRound(deltaE76(lab, ref)[0]!, 4);
    detail.deltaE94 = pyRound(deltaE94(ref, lab)[0]!, 4);
    detail.deltaE00 = pyRound(deltaE2000Pair(lab[0]!, lab[1]!, lab[2]!, ref[0]!, ref[1]!, ref[2]!), 4);
    detail.deltaL = pyRound(lch.delta_l[row]!, 4);
    detail.deltaC = pyRound(lch.delta_c[row]!, 4);
    detail.deltaH = pyRound(lch.delta_h[row]!, 4);
  });

  const [calibratedChartLinear] = await warpColorcheckerPreview(outputLinear, corners, pw, ph);
  const calibratedChartBgr = imageToBgr8(calibratedChartLinear.data, pw, ph);
  const overlay = await renderPreviewOverlay(calibratedChartBgr, patchDetails, Math.trunc(sampleRadius));
  const orderedCorners = [0, 1, 2, 3].map((i) => ({ x: pyRound(ordered[i * 2]!, 2), y: pyRound(ordered[i * 2 + 1]!, 2) }));
  const scaleOr = pyFloatValue(grayAffine.scale || legacyExposureScale);
  const source = referenceSource as Record<string, unknown>;
  const report: Detail = {
    pipeline: "raw_strict",
    patch_count: patchDetails.length,
    sample_radius: Math.trunc(sampleRadius),
    method: "strict_raw_linear",
    sampling_filter: samplingConfig,
    blur_radius: blurRadius,
    gray_affine_mode: grayAffineModeValue,
    corners: orderedCorners,
    raw_decoder: metadata,
    reference_source: referenceSource,
    reference_serial_number: source.serial_number ?? null,
    target_white_point: targetWhitePoint.toUpperCase(),
    black_level: metadata.black_level_per_channel ?? null,
    white_level: metadata.white_level ?? null,
    clipping: metadata.clipping ?? null,
    white_balance: {
      multipliers: roundList(wbMultipliers, 8),
      used_gray_patches: usedGrayIndices,
      excluded_gray_patches: excludedGray,
    },
    wb_multipliers: roundList(wbMultipliers, 8),
    exposure_scale: pyRound(scaleOr, 8),
    legacy_exposure_scale: pyRound(legacyExposureScale, 8),
    gray_affine_normalization: grayAffine,
    selected_model: model.model_type ?? null,
    model,
    model_coefficients: model.coefficients ?? null,
    feature_definition: model.feature_definition ?? null,
    combined_transform: {
      wb_multipliers: roundList(wbMultipliers, 8),
      exposure_scale: pyRound(scaleOr, 8),
      gray_affine_normalization: {
        enabled: Boolean(grayAffine.enabled),
        mode: grayAffineModeValue,
        scale: scaleOr,
        offset: pyFloatValue(grayAffine.offset || 0.0),
      },
      model_type: model.model_type ?? null,
      coefficients: model.coefficients ?? null,
      affine_matrix: model.affine_matrix ?? null,
    },
    fit_metrics: {
      delta_e00: fitSummary,
      delta_e76: fitSummary76,
      delta_e94: fitSummary94,
      patch_count: fitMask.filter(Boolean).length,
    },
    patch_validity: patchValidity,
    stats: {
      mean_delta_e: fitSummary.mean,
      median_delta_e: fitSummary.median,
      p95_delta_e: fitSummary.p95,
      max_delta_e: fitSummary.max,
      mean_delta_e76: fitSummary76.mean,
      median_delta_e76: fitSummary76.median,
      p95_delta_e76: fitSummary76.p95,
      max_delta_e76: fitSummary76.max,
      mean_delta_e94: fitSummary94.mean,
      median_delta_e94: fitSummary94.median,
      p95_delta_e94: fitSummary94.p95,
      max_delta_e94: fitSummary94.max,
    },
    gray_patch_metrics: grayMetrics,
    luminance_diagnostics: luminanceDiagnostics,
    gamut_clipping: { negative_channel_ratio: pyRound(negativeRatio, 8), over_one_channel_ratio: pyRound(overRatio, 8) },
    highlight_rolloff: {
      method: "none",
      reason: "strict_raw_output_preserves_linear_calibration; bounded PNG export clips out-of-range values",
    },
    warnings,
    degradation_reason: warnings.length ? warnings.join("; ") : null,
    output_generated: true,
    patches: patchDetails,
  };
  return {
    calibrated_image: calibratedBgr,
    preview_image: chartPreviewBgr,
    preview_overlay_image: overlay,
    report,
    ordered_corners: orderedCorners,
    patch_details: patchDetails,
    model,
  };
}

