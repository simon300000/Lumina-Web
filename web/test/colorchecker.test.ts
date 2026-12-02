// SPDX-License-Identifier: AGPL-3.0-only
// The ColorChecker calibration (core/colorchecker/* and core/colorchecker_adapter) against upstream
// (tests/fixtures/colorchecker: rules 5d79b655, references b8151387, both committed before this code).
//
// Tolerances (from rules.json, fixed before the web results were seen):
// - lstsq / fit_color_model, color_metrics, gray_normalization: |a - b| <= 1e-9 * max(1, |b|)
// - calibration_core float32 srgb_to_linear / linear_to_srgb: equal or 1 float32 ulp
// - sample_patch floats: |a - b| <= 1e-12 * max(1, |b|); counts and bounds equal
// - detection: corners |d| <= 0.02 px, confidence |d| <= 2e-4, score |d| <= 2e-6; the rest equal
// - report / display summary numbers: |a - b| <= 2e-4 + 1e-6 * |b|; measured_sRGB and corrected_sRGB |d| <= 1;
//   strings, booleans, key sets and list lengths equal
// - warped preview: max channel difference 1, at most 0.1% of channels differ
// - calibrated image: max channel difference 1, at most 0.5% of channels differ
// - overlay: at most 1% of channels differ
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  applyColorcheckerCalibration, chartDetectionResponse, detectColorcheckerChart as adapterDetect, warpColorcheckerPreview,
} from "../src/core/colorchecker_adapter";
import { srgbToLinear32Value, linearToSrgb32Value, EXPOSURE_ANCHOR_PATCH_INDEX, EXPOSURE_ANCHOR_TARGET_SRGB } from "../src/core/colorchecker/calibration_core";
import {
  deltaE2000Rows, deltaE76, deltaE94, deltaLch, grayPatchMetrics, labToLinearSrgb, linearSrgbToLab, linearToSrgb, srgbToLinear,
  summarizeValues,
} from "../src/core/colorchecker/color_metrics";
import {
  checkAffineBiasGate, checkExposureInvariance, fitColorModel, normalizeCalibrationMode,
} from "../src/core/colorchecker/color_models";
import { detectColorcheckerChart } from "../src/core/colorchecker/detection";
import {
  applyGrayAffineMode, estimateGrayAffineNormalization, normalizeGrayAffineMode,
} from "../src/core/colorchecker/gray_normalization";
import { generatePatchPoints, orientPatchPoints, calibrateImageBgr } from "../src/core/colorchecker/pipeline";
import {
  DEFAULT_REFERENCE_ID, getBrand, listBrandSummaries, normalizeReference, sanitizeExposureAnchorTarget,
} from "../src/core/colorchecker/reference";
import { normalizeSamplingFilter, samplePatch } from "../src/core/colorchecker/sampling";
import { calibrateStrictDecoded } from "../src/core/colorchecker/strict_pipeline";
import { decodeUploadedFile } from "../src/core/colorchecker/image_io";
import { lstsq } from "../src/lib/lstsq";
import { loadNpz, type NpyArray } from "../src/lib/npy";
import { writeFile } from "../src/engine/storage";
import type { NdArray } from "../src/core/ndarray";

const FIXTURES = new URL("../../tests/fixtures/colorchecker/", import.meta.url);
const ref = JSON.parse(readFileSync(new URL("cases.json", FIXTURES), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", FIXTURES))));
const array = (name: string): NpyArray => arrays.get(name);
const nd = (name: string) => array(name) as unknown as NdArray;
const flat = (value: unknown): number[] => (Array.isArray(value) ? value.flat(Infinity) as number[] : [value as number]);

/** Plain JSON-like copy: typed arrays become lists. */
function plain(value: unknown): unknown {
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

type Tolerance = (path: string, expected: number) => number;
const reportTolerance: Tolerance = (path, b) => (/(measured|corrected)_sRGB/.test(path) ? 1 : 2e-4 + 1e-6 * Math.abs(b));
const relTolerance = (rel: number): Tolerance => (_path, b) => rel * Math.max(1, Math.abs(b));

/** Differences between `actual` and `expected` (paths), with numbers compared within `tolerance`. */
function differences(actual: unknown, expected: unknown, tolerance: Tolerance, path = ""): string[] {
  const a = plain(actual);
  if (typeof expected === "number") {
    if (typeof a !== "number" || !(Math.abs(a - expected) <= tolerance(path, expected))) return [`${path}: ${String(a)} != ${expected}`];
    return [];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(a) || a.length !== expected.length) return [`${path}: length ${Array.isArray(a) ? a.length : typeof a} != ${expected.length}`];
    return expected.flatMap((item, i) => differences(a[i], item, tolerance, `${path}[${i}]`));
  }
  if (expected !== null && typeof expected === "object") {
    if (a === null || typeof a !== "object" || Array.isArray(a)) return [`${path}: not an object`];
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(expected).sort();
    if (keysA.join() !== keysB.join()) return [`${path}: keys ${keysA.filter((k) => !keysB.includes(k))} / missing ${keysB.filter((k) => !keysA.includes(k))}`];
    return keysB.flatMap((key) => differences((a as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], tolerance, `${path}.${key}`));
  }
  return a === expected ? [] : [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(expected)}`];
}

const expectClose = (actual: unknown, expected: unknown, tolerance: Tolerance) => expect(differences(actual, expected, tolerance)).toEqual([]);

/** Pixel comparison: [max channel difference, fraction of channels that differ]. */
function pixelDiff(actual: ArrayLike<number>, expected: ArrayLike<number>): [number, number] {
  expect(actual.length).toBe(expected.length);
  let max = 0;
  let count = 0;
  for (let i = 0; i < expected.length; i++) {
    const d = Math.abs(actual[i]! - expected[i]!);
    if (d) count++;
    if (d > max) max = d;
  }
  return [max, count / expected.length];
}

async function caught<T>(run: () => Promise<T> | T): Promise<T | { error: string; message: string }> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error.name, message: error.message };
  }
}

const points = (corners: number[][]) => corners.map(([x, y]) => ({ x: x!, y: y! }));

describe("references", () => {
  test("summaries and the default brand", async () => {
    expect(DEFAULT_REFERENCE_ID).toBe(ref.references.default_id);
    expect(plain(await listBrandSummaries())).toEqual(ref.references.summaries);
    expectClose(await getBrand("dafan"), ref.references.dafan, relTolerance(0));
    expect(await caught(() => getBrand("nope"))).toEqual(ref.references.unknown_brand);
  });

  test("normalize_reference", () => {
    const patches = ref.references.dafan.patches;
    const srgbOnly = patches.map((p: any) => ({ index: p.index, name: p.label, rgb: p.sRGB }));
    const d50Only = [...patches].reverse().map((p: any) => ({ no: p.index, label: p.label, labD50: p.Lab_d50 }));
    const saturated = d50Only.map((p: any) => ({ ...p }));
    saturated[0] = { no: saturated[0].no, label: "Out", lab_d50: [50.0, 140.0, -140.0] };
    const cases: Record<string, () => unknown> = {
      srgb_only: () => normalizeReference(srgbOnly, { sourceName: "S", serialNumber: " 12 " }),
      d50_only: () => normalizeReference(d50Only, null),
      saturated: () => normalizeReference(saturated, { labWhitePoint: "D65" }),
    };
    for (const [key, run] of Object.entries(cases)) {
      // Lab values are rounded to 4 digits; a last-digit flip is allowed (report rule).
      expectClose(run(), ref.references.normalize[key], reportTolerance);
    }
  });

  test("normalize_reference errors and the exposure anchor", async () => {
    const patches = ref.references.dafan.patches;
    const head = patches.slice(0, 23);
    const bad: Record<string, unknown> = {
      count: head,
      duplicate_index: [...head, { ...patches[0] }],
      missing_index: [...head, { ...patches[0], index: 25 }],
      no_index: [...head, { label: "x", sRGB: [1, 2, 3] }],
      no_color: [...head, { index: 24, label: "y" }],
      partial: [...head, { index: 24, sRGB: [1, null, 3] }],
      text: [...head, { index: 24, sRGB: [1, "a", 3] }],
      range_srgb: [...head, { index: 24, sRGB: [1, 2, 300] }],
      range_l: [...head, { index: 24, Lab_d65: [120, 0, 0] }],
      range_ab: [...head, { index: 24, Lab_d65: [50, 0, 200] }],
      short: [...head, { index: 24, sRGB: [1, 2] }],
      string_triplet: [...head, { index: 24, sRGB: "1,2,3" }],
      duplicate_label: [...head, { ...patches[23], label: patches[0].label }],
      not_object: [...head, [1, 2, 3]],
    };
    for (const [key, value] of Object.entries(bad)) {
      expect(await caught(() => normalizeReference(value)), key).toEqual(ref.references.errors[key]);
    }
    const anchors = [];
    for (const raw of [null, "", 1, 254, "100", 0, 255, "x"]) anchors.push(await caught(() => sanitizeExposureAnchorTarget(raw)));
    expect(anchors).toEqual(ref.references.anchor);
  });
});

describe("units", () => {
  test("patch points", () => {
    for (const layout of ["4x6", "3x8"]) {
      for (const orientation of ["normal", "rotate_180", "flip_horizontal", "flip_vertical"]) {
        const result = orientPatchPoints(generatePatchPoints(720, 480, { patchLayout: layout }), { patchLayout: layout, orientation });
        expect(result).toEqual(ref.units.patch_points[layout][orientation]);
      }
    }
    expect(generatePatchPoints(701, 467, { patchLayout: "3x8", patchCount: 20 })).toEqual(ref.units.patch_points_odd);
  });

  test("lstsq and fit_color_model", () => {
    const tolerance = relTolerance(1e-9);
    const deficient = array("rank_deficient").data as Float64Array;
    const rhs = Float64Array.from({ length: 10 }, (_, i) => deficient[Math.floor(i / 2) * 3 + (i % 2)]! * 2.0);
    expectClose(Array.from(lstsq(deficient, 5, 3, rhs, 2)), flat(ref.units.lstsq_rank_deficient), tolerance);
    const measured = array("fit_measured").data as Float64Array;
    const target = array("fit_target").data as Float64Array;
    for (const mode of ["matrix_3x3", "matrix_3x4", "root_polynomial"]) {
      for (const weights of ["perceptual", "uniform"] as const) {
        for (const reg of [0.0, 1e-3]) {
          const key = `${mode}|${weights}|${reg === 0 ? "0.0" : "0.001"}`;
          expectClose(fitColorModel(measured, target, { modelType: mode, weights, regularization: reg }), ref.units.fits[key], tolerance);
        }
      }
    }
    const model = fitColorModel(measured, target, { modelType: "root_polynomial", weights: "perceptual", regularization: 1e-3 });
    expect(checkExposureInvariance(measured, model, { threshold: 0.0001 })).toEqual(ref.units.exposure_invariance);
    const affine = fitColorModel(measured, target, { modelType: "matrix_3x4", weights: "perceptual", regularization: 0.0 });
    expect(checkAffineBiasGate(affine, { threshold: 0.001 })).toEqual(ref.units.bias_gate);
  });

  test("color metrics", () => {
    const tolerance = relTolerance(1e-9);
    const lab1 = array("lab1").data as Float64Array;
    const lab2 = array("lab2").data as Float64Array;
    const linear = array("linear").data as Float64Array;
    const m = ref.units.metrics;
    expectClose(deltaE76(lab1, lab2), m.de76, tolerance);
    expectClose(deltaE94(lab1, lab2), m.de94, tolerance);
    expectClose(deltaE2000Rows(lab1, lab2), m.de00, tolerance);
    expectClose(deltaLch(lab1, lab2), m.lch, tolerance);
    expectClose(linearSrgbToLab(linear, "D65"), flat(m.lab_d65), tolerance);
    expectClose(linearSrgbToLab(linear, "D50"), flat(m.lab_d50), tolerance);
    expectClose(labToLinearSrgb(lab1, "D50"), flat(m.back_d50), tolerance);
    expectClose(srgbToLinear(linear), flat(m.srgb_to_linear), tolerance);
    expectClose(linearToSrgb(linear), flat(m.linear_to_srgb), tolerance);
    expect(summarizeValues(Array.from({ length: 40 }, (_, i) => lab1[i * 3]!))).toEqual(m.summary);
    expect(summarizeValues([])).toEqual(m.summary_empty);
    expectClose(grayPatchMetrics(lab1.subarray(0, 18), [19, 20, 21, 22, 23, 24]), m.gray, reportTolerance);
  });

  test("calibration_core float32 conversions", () => {
    const values = array("values32").data as Float32Array;
    const ulp = (x: number) => Math.max(Math.abs(Math.fround(x * (1 + 2 ** -23)) - x), 2 ** -149);
    const check = (fn: (v: number) => number, expected: number[]) => {
      const bad = Array.from(values).flatMap((v, i) => (Math.abs(fn(v) - expected[i]!) <= ulp(expected[i]!) ? [] : [i]));
      expect(bad).toEqual([]);
    };
    check(srgbToLinear32Value, ref.units.core32.srgb_to_linear);
    check(linearToSrgb32Value, ref.units.core32.linear_to_srgb);
    expect([EXPOSURE_ANCHOR_PATCH_INDEX, EXPOSURE_ANCHOR_TARGET_SRGB]).toEqual(ref.units.core32.anchor);
  });

  test("sample_patch and sampling filters", async () => {
    const image = array("patch_image");
    const img = { data: image.data as Float32Array, height: image.shape[0]!, width: image.shape[1]!, channels: 3 };
    for (const strategy of ["none", "median", "trimmed_mean", "sigma_clipping", { strategy: "gaussian", radius: 2.0 }]) {
      for (const [point, radius] of [[{ x: 12.4, y: 11.6 }, 6], [{ x: 1.5, y: 38.5 }, 5]] as const) {
        const key = `${typeof strategy === "string" ? strategy : "gaussian"}|${point.x}|${radius}`;
        expectClose(await samplePatch(img, point, radius, strategy), ref.units.samples[key], relTolerance(1e-12));
      }
    }
    const filters = [];
    for (const config of [null, "median", { trim_fraction: 0.9, sigma: 0.1, radius: -1 }, "bad", 3]) {
      filters.push(await caught(() => normalizeSamplingFilter(config)));
    }
    expect(filters).toEqual(ref.units.sampling_filters);
  });

  test("gray affine normalization and mode names", async () => {
    const measured = array("gray_measured").data as Float64Array;
    const reference = array("gray_reference").data as Float64Array;
    const details = Array.from({ length: 24 }, (_, i) => ({ index: i + 1, exclude_reasons: i === 20 ? ["x"] : [] }));
    const g = ref.units.gray_affine;
    const tolerance = relTolerance(1e-9);
    const estimated = estimateGrayAffineNormalization(measured, reference, { patchDetails: details });
    expectClose(estimated, g.estimate, tolerance);
    expectClose(estimateGrayAffineNormalization(measured, reference, { usedGrayRows: [18, 19] }), g.few, tolerance);
    expectClose(estimateGrayAffineNormalization(measured, reference, { usedGrayRows: [] }), g.none, tolerance);
    for (const mode of ["auto", "enabled", "fallback"] as const) expectClose(applyGrayAffineMode(estimated, mode), g.modes[mode], tolerance);
    const aliases = [];
    for (const m of [null, "on", "回退", "Force-Fallback", "bad"]) aliases.push(await caught(() => normalizeGrayAffineMode(m)));
    expect(aliases).toEqual(g.aliases);
    const modes = [];
    for (const m of [null, "3x4", "Root-Poly", "AUTO", "bad"]) modes.push(await caught(() => normalizeCalibrationMode(m)));
    expect(modes).toEqual(g.calibration_modes);
  });
});

describe("detection", () => {
  for (const item of ref.detection) {
    const name = `${item.scene} ${item.layout}${item.assist ? " assist" : ""}${item.adapter_custom ? " (adapter, custom Lab reference)" : ""}`;
    test(name, async () => {
      const key = item.scene === "blank" ? "blank" : `scene_${item.scene}`;
      let result: Record<string, any>;
      if (item.adapter_custom) {
        const brand = await getBrand("dafan");
        const custom = brand.patches.map((p) => ({ index: p.index, label: p.label, Lab_d65: p.Lab_d65 }));
        result = chartDetectionResponse(await adapterDetect(nd(key), {
          patchLayout: item.layout, referencePatches: custom, referenceSource: { name: "lab only" },
        }));
      } else {
        const image = array(key);
        const brand = await getBrand("dafan");
        result = (await detectColorcheckerChart(
          { data: image.data as Uint8Array, height: image.shape[0]!, width: image.shape[1]!, channels: 3 },
          brand.patches, { patchLayout: item.layout, assistPoint: item.assist },
        )).toDict();
      }
      const expected = item.result;
      expectClose(result, expected, (path) => (path.startsWith(".corners") ? 0.02 : path === ".confidence" ? 2e-4 : 2e-6));
    });
  }
});

describe("warp preview", () => {
  for (const item of ref.warp) {
    test(`scene ${item.scene}`, async () => {
      const spec = ref.scenes[item.scene];
      const result = await warpColorcheckerPreview(nd(`scene_${item.scene}`), points(spec.corners), spec.layout, spec.orientation);
      expect([result.preview_width, result.preview_height]).toEqual([item.preview_width, item.preview_height]);
      expect(result.auto_patch_points).toEqual(item.auto_patch_points);
      if (!arrays.has(`warp_${item.scene}`)) return;
      const path = await writeFile(result.preview_png, ".png");
      const [decoded] = await decodeUploadedFile(path, "preview.png", "image/png");
      const [max, fraction] = pixelDiff(decoded.data, array(`warp_${item.scene}`).data as Uint8Array);
      expect(max).toBeLessThanOrEqual(1);
      expect(fraction).toBeLessThanOrEqual(0.001);
    });
  }
});

describe("calibration", () => {
  ref.calibration.forEach((item: any, number: number) => {
    test(`${number}: scene ${item.scene} ${JSON.stringify(item.options)}`, async () => {
      const spec = ref.scenes[item.scene];
      const o = item.options;
      const result = await applyColorcheckerCalibration(nd(`scene_${item.scene}`), points(spec.corners), {
        patchLayout: spec.layout, patchOrientation: spec.orientation, calibrationMode: o.calibration_mode,
        grayAffineMode: o.gray_affine_mode, blurRadius: o.blur_radius, method: o.method, sampleRadius: o.sample_radius,
      });
      expect(result.patch_points).toEqual(item.patch_points);
      expectClose(result.report, item.report, reportTolerance);
      expectClose(result.display_summary, item.display_summary, reportTolerance);
      const image = result.calibrated_image;
      expect([image.height, image.width, image.channels]).toEqual(item.calibrated_shape);
      if (!item.keep_images) return;
      const [max, fraction] = pixelDiff(image.data, array(`calibrated_${number}`).data as Uint8Array);
      expect(max).toBeLessThanOrEqual(1);
      expect(fraction).toBeLessThanOrEqual(0.005);
      const overlay = array(`overlay_${number}`).data as Uint8Array;
      expect(pixelDiff(result.overlay_image.data, overlay)[1]).toBeLessThanOrEqual(0.01);
    });
  });

  test("errors", async () => {
    const spec = ref.scenes.a;
    const corners = points(spec.corners);
    const scene = nd("scene_a");
    const dark: NdArray = { ...scene, data: new Uint8Array(scene.data.length) } as NdArray;
    const board = Array.from({ length: 24 }, (_, i) => ({ x: 4.0 + (i % 6), y: 4.0 }));
    const cases: Record<string, [NdArray, Record<string, unknown>]> = {
      insufficient_patches: [dark, {}],
      board_points: [scene, { patchPoints: board }],
      bad_mode: [scene, { calibrationMode: "cubic" }],
      bad_radius: [scene, { sampleRadius: 1 }],
      bad_blur: [scene, { blurRadius: 11.0 }],
      bad_layout: [scene, { patchLayout: "5x5" }],
      bad_orientation: [scene, { patchOrientation: "sideways" }],
    };
    for (const [key, [image, options]] of Object.entries(cases)) {
      const result = await caught(async () => {
        const run = await applyColorcheckerCalibration(image, corners, options);
        return { ok: true, display_summary: run.display_summary };
      });
      expectClose(result, ref.calibration_errors[key], reportTolerance);
    }
    const brand = await getBrand("dafan");
    let core: Record<string, unknown> = {};
    try {
      await calibrateImageBgr({ data: dark.data as Uint8Array, height: dark.shape[0]!, width: dark.shape[1]!, channels: 3 },
        corners, generatePatchPoints(720, 480), brand.patches, brand.color_map);
    } catch (error) {
      core = { error: (error as Error).name, message: (error as Error).message, diagnostics: (error as { diagnostics?: unknown }).diagnostics ?? null };
    }
    expectClose(core, ref.calibration_errors.core_insufficient, reportTolerance);
  });
});

describe("RAW strict pipeline (synthetic linear input)", () => {
  ref.strict.runs.forEach((item: any, number: number) => {
    test(`${number}: ${JSON.stringify(item.options)}`, async () => {
      const spec = ref.scenes.c;
      const scene = array("scene_c");
      const [height, width] = scene.shape as [number, number];
      const gains = Float32Array.from(ref.strict.gains);
      const f = Math.fround;
      const linear = new Float32Array(width * height * 3);
      for (let p = 0; p < width * height; p++) {
        for (let c = 0; c < 3; c++) linear[p * 3 + c] = f(f(f(scene.data[p * 3 + 2 - c] as number) / f(255.0)) * gains[c]!);
      }
      const metadata = ref.strict.runs[0].report.raw_decoder;
      const brand = await getBrand("dafan");
      const o = item.options;
      const run = await calibrateStrictDecoded({ linear_rgb: { data: linear, width, height, channels: 3 }, metadata }, {
        corners: points(spec.corners), patchPoints: generatePatchPoints(720, 480, { patchLayout: "3x8" }),
        referencePatches: brand.patches, referenceSource: brand.reference_source, calibrationMode: o.calibration_mode,
        samplingFilter: o.sampling_filter ?? null, grayAffineMode: o.gray_affine_mode, blurRadius: o.blur_radius,
      });
      expectClose(run.report, item.report, reportTolerance);
      expectClose(run.model, item.model, reportTolerance);
      if (number !== 0) return;
      const [max, fraction] = pixelDiff(run.calibrated_image.data, array("strict_calibrated_0").data as Uint8Array);
      expect(max).toBeLessThanOrEqual(1);
      expect(fraction).toBeLessThanOrEqual(0.005);
    });
  });
});
