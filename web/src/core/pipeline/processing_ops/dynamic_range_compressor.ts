// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/processing_ops/dynamic_range_compressor.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { truncToUint8 } from "../../../lib/np_round";
import type { ImageArray } from "../../../lib/types";
import {
  COLOR_BGR2Lab,
  COLOR_BGR2RGB,
  COLOR_Lab2BGR,
  COLOR_RGB2BGR,
  type OpenCV,
} from "../../../wasm/opencv";

/** OpenCV stores L* (0-100) as 0-255. */
const OPENCV_L_SCALE = 255.0 / 100.0;
/** Solution of k·e^k = 2·(e^k − 1): the toe and shoulder have slope 1 where they meet the middle. */
const CINEON_K = 1.59362426004;
const CINEON_E = Math.exp(CINEON_K) - 1;
const MIN_SOURCE_SPAN = 1.0;
const MIN_COMPRESSION_DELTA = 1.0;

export interface DynamicRangeInfo {
  applied: boolean;
  reason: string | null;
  src_l_range: [number, number] | null;
  tgt_l_range: [number, number];
}
export type Rgb = [number, number, number];

/** L* minimum and maximum of (N, 3) Lab values, or null if there is no usable range. */
export function computeTargetLRange(lutLab: ArrayLike<number> | null | undefined): [number, number] | null {
  if (!lutLab || lutLab.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < lutLab.length; i += 3) {
    // Comparisons with NaN are false, as in nanmin and nanmax
    if (lutLab[i] < min) min = lutLab[i];
    if (lutLab[i] > max) max = lutLab[i];
  }
  return Number.isFinite(min) && Number.isFinite(max) && max > min ? [min, max] : null;
}

const clip = (x: number, low: number, high: number): number => Math.min(Math.max(x, low), high);
const curve = (u: number): number => Math.exp(CINEON_K * u) - 1.0;

/** Exponential toe, identity in the middle and exponential shoulder. The result is within the target. */
function remapL(l: Float64Array, srcLow: number, srcHigh: number, tgtLow: number, tgtHigh: number): Float64Array {
  const srcSpan = srcHigh - srcLow;
  const tgtSpan = tgtHigh - tgtLow;
  if (srcSpan <= 1e-6) return l.map(() => 0.5 * (tgtLow + tgtHigh));

  const shadow = Math.max(0.0, tgtLow - srcLow);
  const highlight = Math.max(0.0, srcHigh - tgtHigh);
  const shadowWidth = 2.0 * shadow;
  const highlightWidth = 2.0 * highlight;

  if (shadowWidth + highlightWidth <= srcSpan) {
    const toeEnd = srcLow + shadowWidth;
    const shoulderStart = srcHigh - highlightWidth;
    return l.map((x) => {
      let out = x;
      // Upstream writes the shoulder last
      if (highlightWidth > 1e-9 && x >= shoulderStart) {
        out = tgtHigh - (highlight * curve((srcHigh - x) / highlightWidth)) / CINEON_E;
      } else if (shadowWidth > 1e-9 && x <= toeEnd) {
        out = tgtLow + (shadow * curve((x - srcLow) / shadowWidth)) / CINEON_E;
      }
      return clip(out, tgtLow, tgtHigh);
    });
  }

  const total = shadow + highlight;
  if (total <= 1e-6) return l.map(() => 0.5 * (tgtLow + tgtHigh));
  const shadowRatio = shadow / total;
  const highlightRatio = 1.0 - shadowRatio;
  const meet = srcLow + srcSpan * shadowRatio;
  return l.map((x) => {
    let out: number;
    if (shadowRatio <= 1e-9) {
      out = tgtHigh - (tgtSpan * curve((srcHigh - x) / srcSpan)) / CINEON_E;
    } else if (highlightRatio <= 1e-9) {
      out = tgtLow + (tgtSpan * curve((x - srcLow) / srcSpan)) / CINEON_E;
    } else if (x <= meet) {
      out = tgtLow + (tgtSpan * shadowRatio * curve((x - srcLow) / (srcSpan * shadowRatio))) / CINEON_E;
    } else {
      out = tgtHigh - (tgtSpan * highlightRatio * curve((srcHigh - x) / (srcSpan * highlightRatio))) / CINEON_E;
    }
    return clip(out, tgtLow, tgtHigh);
  });
}

/** Compresses the L* range of an RGB image to the target range. Returns `rgb` itself if nothing is applied. */
export function applyAutoDynamicRange(
  cv: OpenCV,
  rgb: ImageArray,
  targetLMin: number,
  targetLMax: number,
): { rgb: ImageArray; info: DynamicRangeInfo } {
  const info: DynamicRangeInfo = {
    applied: false,
    reason: null,
    src_l_range: null,
    tgt_l_range: [targetLMin, targetLMax],
  };
  const skip = (reason: string) => ({ rgb, info: { ...info, reason } });
  if (rgb.data.length === 0) return skip("empty_image");
  if (rgb.channels !== 3) return skip("invalid_shape");
  if (!Number.isFinite(targetLMin) || !Number.isFinite(targetLMax)) return skip("invalid_target");
  if (targetLMax <= targetLMin) return skip("invalid_target");

  const lab = cv.cvtColor(cv.cvtColor(rgb, COLOR_RGB2BGR), COLOR_BGR2Lab);
  let min = 255;
  let max = 0;
  for (let i = 0; i < lab.data.length; i += 3) {
    if (lab.data[i] < min) min = lab.data[i];
    if (lab.data[i] > max) max = lab.data[i];
  }
  const srcLow = min / OPENCV_L_SCALE;
  const srcHigh = max / OPENCV_L_SCALE;
  info.src_l_range = [srcLow, srcHigh];
  const srcSpan = srcHigh - srcLow;
  if (srcSpan < MIN_SOURCE_SPAN) return skip("source_span_too_small");
  if (targetLMax - targetLMin >= srcSpan - MIN_COMPRESSION_DELTA) return skip("target_not_narrower");

  // L is 8-bit, so each of its 256 values only has to be mapped once.
  const levels = Float64Array.from({ length: 256 }, (_, l) => l / OPENCV_L_SCALE);
  const table = truncToUint8(
    remapL(levels, srcLow, srcHigh, targetLMin, targetLMax).map((l) => clip(l * OPENCV_L_SCALE, 0.0, 255.0)),
  );
  for (let i = 0; i < lab.data.length; i += 3) lab.data[i] = table[lab.data[i]];
  return {
    rgb: cv.cvtColor(cv.cvtColor(lab, COLOR_Lab2BGR), COLOR_BGR2RGB),
    info: { ...info, applied: true, reason: "compressed" },
  };
}

/** The same for a list of colors. */
export function applyAutoDynamicRangeToColors(
  cv: OpenCV,
  colors: readonly Rgb[],
  targetLMin: number,
  targetLMax: number,
): { colors: Rgb[]; info: DynamicRangeInfo | { applied: false; reason: "no_colors" } } {
  if (colors.length === 0) return { colors: [], info: { applied: false, reason: "no_colors" } };
  const image = { data: Uint8Array.from(colors.flat()), height: 1, width: colors.length, channels: 3 };
  const { rgb, info } = applyAutoDynamicRange(cv, image, targetLMin, targetLMax);
  if (!info.applied) return { colors: [...colors], info };
  return { colors: colors.map((_, i) => [...rgb.data.subarray(3 * i, 3 * i + 3)] as Rgb), info };
}
