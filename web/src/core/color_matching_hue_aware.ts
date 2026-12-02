// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_matching_hue_aware.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// `_delta_hue()` and `_weighted_distance()` are not ported, because nothing calls them.
import { getLogger } from "../api/structured_logging";
import { atan2 } from "../lib/atan2";
import { fma } from "../lib/fma";
import { KDTree } from "../lib/kdtree";
import { pyRound } from "../lib/py_builtins";
import { COLOR_BGR2Lab, COLOR_RGB2BGR, type OpenCV } from "../wasm/opencv";

const log = getLogger("core.color_matching_hue_aware");

const DARK_FORCE_L = 128.0;
const DARK_TRANSITION_L = 179.0;
/** Colours per query. Results do not depend on it; it only limits the memory for candidates. */
const CHUNK = 16384;

export type HuePreset = { wL: number; wC: number; wH: number };

export interface HueMatcherOptions {
  /** 0 for plain CIELAB distances, up to 1 for the strongest protection of the hue. */
  hueWeight?: number;
  /** A name in `PRESETS`. Other names are ignored. */
  preset?: string | null;
  /** Used before the preset, but only if all three are set. */
  wL?: number | null;
  wC?: number | null;
  wH?: number | null;
  /** Dark colours with a higher chroma do not use the dark subset. 0 disables this check. */
  chromaGate?: number;
}

/**
 * `x ** 3`, rounded once from the nearly exact cube. `**` and `x * x * x` give different results in different
 * browsers. fma() gives the exact errors of x² and of x² · x, so only the tiny `ep * x` is rounded before the last
 * addition. Its error is far below half a unit in the last place, but exact ties are not proven to be impossible.
 */
function cube(x: number): number {
  const square = x * x;
  const squareError = fma(x, x, -square);
  const product = square * x;
  return product + (fma(square, x, -product) + squareError * x);
}

/** The limits for the hue difference. Colours with less chroma have wider limits. */
function hueThresholds(chroma: number): [strict: number, relaxed: number] {
  if (chroma > 15) return [20.0, 45.0];
  if (chroma > 8) return [25.0, 50.0];
  if (chroma > 5) return [30.0, 55.0];
  if (chroma > 2) return [50.0, 80.0];
  return [999.0, 999.0];
}

/** Matches colours in Lab, but prefers LUT colours with a similar hue. All Lab values are in OpenCV's uint8 range. */
export class HueAwareColorMatcher {
  static readonly PRESETS: Readonly<Record<string, HuePreset>> = {
    classic: { wL: 1.0, wC: 1.0, wH: 1.0 },
    mild: { wL: 1.0, wC: 1.0, wH: 0.44 },
    balanced: { wL: 1.0, wC: 1.0, wH: 0.26 },
    strong: { wL: 1.0, wC: 1.0, wH: 0.15 },
  };

  readonly colorCount: number;
  readonly chromaGate: number;
  wL = 1.0;
  wC = 1.0;
  wH = 1.0;
  private readonly lutLch: Float64Array;
  private readonly kdtree: KDTree;
  private readonly darkIndices: Int32Array;
  private readonly darkLab: Float64Array;
  private readonly darkKdtree: KDTree | null;

  /** `lutRgb` and `lutLab` are flat (N, 3) arrays. `lutRgb` only sets the number of colours. */
  constructor(
    private readonly cv: OpenCV,
    lutRgb: ArrayLike<number | bigint>,
    private readonly lutLab: Float64Array,
    options: HueMatcherOptions = {},
  ) {
    this.colorCount = lutRgb.length / 3;
    this.chromaGate = options.chromaGate ?? 15.0;
    this.lutLch = HueAwareColorMatcher.labToLch(lutLab);
    this.kdtree = new KDTree(lutLab);
    this.resolveWeights(options);

    // Dark colours without a hue, so that black lines do not become red or blue.
    const dark: number[] = [];
    for (let i = 0; i < lutLab.length / 3; i++) {
      if (this.lutLch[i * 3]! < 153 && this.lutLch[i * 3 + 1]! <= 8) dark.push(i);
    }
    this.darkIndices = Int32Array.from(dark);
    this.darkLab = Float64Array.from({ length: dark.length * 3 }, (_, i) => lutLab[dark[Math.floor(i / 3)]! * 3 + (i % 3)]!);
    this.darkKdtree = dark.length > 0 ? new KDTree(this.darkLab) : null;

    log.debug("Hue-aware matcher initialized", {
      event: "hue_aware_matcher_initialized",
      color_count: this.colorCount,
      weight_l: pyRound(this.wL, 3),
      weight_c: pyRound(this.wC, 3),
      weight_h: pyRound(this.wH, 3),
      chroma_gate: pyRound(this.chromaGate, 3),
      dark_subset_count: dark.length,
    });
  }

  get darkSubsetCount(): number {
    return this.darkIndices.length;
  }

  private resolveWeights({ hueWeight = 0.0, preset, wL, wC, wH }: HueMatcherOptions): void {
    if (wL != null && wC != null && wH != null) {
      Object.assign(this, { wL, wC, wH });
    } else if (preset && Object.hasOwn(HueAwareColorMatcher.PRESETS, preset)) {
      Object.assign(this, HueAwareColorMatcher.PRESETS[preset]);
    } else {
      // The protection already becomes strong at low values.
      const rest = 1.0 - Math.min(Math.max(hueWeight, 0.0), 1.0);
      this.wH = 0.15 + 0.85 * cube(rest);
    }
  }

  /**
   * Converts flat Lab values to lightness, chroma and hue in degrees (0 to 360).
   *
   * atan2() is correctly rounded, so it is the same in every browser. Upstream's atan2 (macOS libm) is not, so a
   * last digit can still differ. With integer a and b, that can only change `hue difference < 45`, for
   * differences of exactly 45 degrees.
   */
  static labToLch(lab: Float64Array): Float64Array {
    const lch = new Float64Array(lab.length);
    for (let i = 0; i < lab.length; i += 3) {
      const a = lab[i + 1]! - 128.0;
      const b = lab[i + 2]! - 128.0;
      let hue = (atan2(b, a) * (180.0 / Math.PI)) % 360;
      if (hue < 0) hue += 360;
      lch[i] = lab[i]!;
      lch[i + 1] = Math.sqrt(a * a + b * b);
      lch[i + 2] = hue;
    }
    return lch;
  }

  /** The difference of two hues, from 0 to 180. */
  static hueDiff(h1: number, h2: number): number {
    const difference = Math.abs(h1 - h2);
    return difference > 180 ? 360 - difference : difference;
  }

  /** Converts flat uint8 RGB values to OpenCV Lab values. */
  static rgbToLab(cv: OpenCV, rgb: Uint8Array): Float64Array {
    const bgr = cv.cvtColor({ data: rgb, height: 1, width: rgb.length / 3, channels: 3 }, COLOR_RGB2BGR);
    return Float64Array.from(cv.cvtColor(bgr, COLOR_BGR2Lab).data);
  }

  /**
   * Returns the LUT index of each colour in a flat (N, 3) array. Colours with a similar hue are preferred among
   * the `k` nearest LUT colours. Dark colours with little chroma only or mostly use the dark subset.
   */
  matchColorsBatch(inputRgb: Uint8Array, k = 16): Int32Array {
    log.debug("Hue-aware batch matching started", {
      event: "hue_aware_batch_matching_started", input_count: inputRgb.length / 3, candidate_count: k,
    });
    const inputLab = HueAwareColorMatcher.rgbToLab(this.cv, inputRgb);
    if (Math.abs(this.wL - 1.0) < 1e-6 && Math.abs(this.wC - 1.0) < 1e-6 && Math.abs(this.wH - 1.0) < 1e-6) {
      return this.kdtree.query(inputLab).indices;
    }
    const result = new Int32Array(inputLab.length / 3);
    for (let start = 0; start < result.length; start += CHUNK) {
      const end = Math.min(start + CHUNK, result.length);
      result.set(this.matchChunk(inputLab.subarray(start * 3, end * 3), k), start);
    }
    return result;
  }

  private matchChunk(inputLab: Float64Array, k: number): Int32Array {
    const count = inputLab.length / 3;
    const result = new Int32Array(count);
    const inputLch = HueAwareColorMatcher.labToLch(inputLab);
    const kActual = Math.min(k, this.colorCount);
    const candidates = this.kdtree.query(inputLab, kActual).indices;

    const darkRows: number[] = [];
    for (let row = 0; row < count; row++) {
      const chroma = inputLch[row * 3 + 1]!;
      const isChromatic = this.chromaGate > 0 && chroma > this.chromaGate;
      if (this.darkKdtree && !isChromatic && inputLch[row * 3]! < DARK_TRANSITION_L) darkRows.push(row);
      else result[row] = this.matchByHue(inputLab, inputLch, row, candidates, kActual);
    }
    if (!this.darkKdtree || darkRows.length === 0) return result;

    const kDark = Math.min(k, this.darkIndices.length);
    const darkInput = new Float64Array(darkRows.length * 3);
    for (const [i, row] of darkRows.entries()) darkInput.set(inputLab.subarray(row * 3, row * 3 + 3), i * 3);
    const darkCandidates = this.darkKdtree.query(darkInput, kDark).indices;
    for (const [i, row] of darkRows.entries()) {
      const dark = nearest(this.darkLab, darkCandidates, i, kDark, inputLab, row);
      result[row] = this.darkIndices[dark.index]!;
      const lightness = inputLch[row * 3]!;
      if (lightness < DARK_FORCE_L) continue;
      // Between the two limits, the other colours become more likely with the lightness.
      const t = (lightness - DARK_FORCE_L) / (DARK_TRANSITION_L - DARK_FORCE_L);
      const full = nearest(this.lutLab, candidates, row, kActual, inputLab, row);
      if (!(dark.distance * (1.0 + t) <= full.distance * (2.0 - t))) result[row] = full.index;
    }
    return result;
  }

  /** The nearest candidate with a similar hue, otherwise with a roughly similar hue, otherwise of all. */
  private matchByHue(
    inputLab: Float64Array, inputLch: Float64Array, row: number, candidates: Int32Array, k: number,
  ): number {
    const chroma = inputLch[row * 3 + 1]!;
    const hue = inputLch[row * 3 + 2]!;
    if (!(chroma <= 2.0)) {
      const [strict, relaxed] = hueThresholds(chroma);
      const minChroma = Math.max(1.0, chroma * 0.3);
      for (const [limit, lowest] of [[strict, minChroma], [relaxed, minChroma * 0.5]] as const) {
        const isAllowed = (index: number) =>
          HueAwareColorMatcher.hueDiff(hue, this.lutLch[index * 3 + 2]!) < limit &&
          this.lutLch[index * 3 + 1]! > lowest;
        const found = nearest(this.lutLab, candidates, row, k, inputLab, row, isAllowed);
        if (found.index >= 0) return found.index;
      }
    }
    return nearest(this.lutLab, candidates, row, k, inputLab, row).index;
  }
}

/**
 * The first of the nearest allowed candidates, or index -1. The distance is calculated like `np.linalg.norm` for
 * three values, without fused operations. The order of the candidates comes from the fused distances of KDTree.
 */
function nearest(
  lab: Float64Array, candidates: Int32Array, candidateRow: number, k: number, input: Float64Array, inputRow: number,
  isAllowed?: (index: number) => boolean,
): { index: number; distance: number } {
  let best = -1;
  let bestDistance = Infinity;
  for (let i = candidateRow * k; i < (candidateRow + 1) * k; i++) {
    const index = candidates[i]!;
    if (isAllowed && !isAllowed(index)) continue;
    const dL = lab[index * 3]! - input[inputRow * 3]!;
    const da = lab[index * 3 + 1]! - input[inputRow * 3 + 1]!;
    const db = lab[index * 3 + 2]! - input[inputRow * 3 + 2]!;
    const distance = Math.sqrt(dL * dL + da * da + db * db);
    if (distance < bestDistance) [best, bestDistance] = [index, distance];
  }
  return { index: best, distance: bestDistance };
}
