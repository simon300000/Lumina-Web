// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_merger.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { getLogger } from "../api/structured_logging";
import { KeyError, OverflowError } from "../engine/errors";
import { pyInt } from "../lib/py_builtins";
import type { ImageArray } from "../lib/types";

const log = getLogger("core.color_merger");

export type RgbColor = readonly [r: number, g: number, b: number];

/** An entry of `extract_color_palette()`. */
export interface PaletteColor {
  hex: string;
  color: RgbColor;
  percentage: number;
}

/** Like `np.array(values, dtype=np.uint8)` for Python integers. */
function toUint8(values: readonly number[]): Uint8Array<ArrayBuffer> {
  for (const value of values) {
    if (value < 0 || value > 255) throw new OverflowError(`Python integer ${value} out of bounds for uint8`);
  }
  return Uint8Array.from(values);
}

/** Merges colours with a low usage into the nearest (CIE76) colour with a higher usage. */
export class ColorMerger {
  static readonly DEFAULT_THRESHOLD_PERCENT = 0.5;
  static readonly DEFAULT_MAX_DISTANCE = 20.0;

  /** `rgbToLab` converts flat (N, 3) uint8 RGB values to flat float64 Lab values. */
  constructor(private readonly rgbToLab: (rgb: Uint8Array<ArrayBuffer>) => Float64Array) {}

  identifyLowUsageColors(palette: readonly PaletteColor[], thresholdPercent: number): string[] {
    return palette.filter((entry) => entry.percentage < thresholdPercent).map((entry) => entry.hex);
  }

  /** The CIE76 distance. */
  calculateColorDistance(color1: RgbColor, color2: RgbColor): number {
    const rgb1 = toUint8(color1);
    const rgb2 = toUint8(color2);
    const lab1 = this.rgbToLab(rgb1);
    const lab2 = this.rgbToLab(rgb2);
    const dL = lab2[0]! - lab1[0]!;
    const da = lab2[1]! - lab1[1]!;
    const db = lab2[2]! - lab1[2]!;
    return Math.sqrt(dL * dL + da * da + db * db);
  }

  /** The nearest colour within `maxDistance`. If several are equally near, the one with the highest usage. */
  findMergeTarget(
    sourceColor: string, palette: readonly PaletteColor[], maxDistance: number, excludedColors: ReadonlySet<string>,
  ): string | null {
    const source = palette.find((entry) => entry.hex === sourceColor);
    if (source === undefined) return null;

    const candidates: { hex: string; distance: number; percentage: number }[] = [];
    for (const { hex, color, percentage } of palette) {
      if (excludedColors.has(hex) || hex === sourceColor) continue;
      const distance = this.calculateColorDistance(source.color, color);
      if (distance <= maxDistance) candidates.push({ hex, distance, percentage });
    }
    candidates.sort((a, b) => a.distance - b.distance || b.percentage - a.percentage);
    return candidates[0]?.hex ?? null;
  }

  /** The colour to use for each colour with a low usage. Colours without a near target are not included. */
  buildMergeMap(palette: readonly PaletteColor[], thresholdPercent: number, maxDistance: number): Map<string, string> {
    // Not Math.min(): for NaN, Python's min() and max() return the limit.
    const threshold = thresholdPercent < 5.0 ? (thresholdPercent > 0.1 ? thresholdPercent : 0.1) : 5.0;
    const distance = maxDistance < 50.0 ? (maxDistance > 5.0 ? maxDistance : 5.0) : 50.0;

    const mergeMap = new Map<string, string>();
    if (palette.length <= 1) return mergeMap;

    const lowUsageColors = this.identifyLowUsageColors(palette, threshold);
    // Merging needs at least one colour that stays.
    if (lowUsageColors.length >= palette.length) {
      log.warning("All colors are below threshold; merging disabled", {
        event: "color_merging_disabled_all_low_usage",
        palette_count: palette.length,
        low_usage_count: lowUsageColors.length,
      });
      return mergeMap;
    }

    const excludedColors = new Set(lowUsageColors);
    for (const sourceHex of lowUsageColors) {
      const targetHex = this.findMergeTarget(sourceHex, palette, distance, excludedColors);
      if (targetHex !== null) {
        mergeMap.set(sourceHex, targetHex);
      } else {
        log.info("No suitable merge target found; keeping original color", {
          event: "color_merge_target_missing",
          source_hex: sourceHex,
        });
      }
    }
    return mergeMap;
  }

  /** Replaces colours in a copy of an RGB image. Every colour is searched in the original image. */
  applyColorMerging(matchedRgb: ImageArray, mergeMap: ReadonlyMap<string, string>): ImageArray {
    const { data } = matchedRgb;
    const result = data.slice();
    for (const [sourceHex, targetHex] of mergeMap) {
      const [r, g, b] = ColorMerger.hexToRgb(sourceHex);
      const target = toUint8(ColorMerger.hexToRgb(targetHex));
      for (let i = 0; i < data.length; i += 3) {
        if (data[i] === r && data[i + 1] === g && data[i + 2] === b) result.set(target, i);
      }
    }
    return { ...matchedRgb, data: result };
  }

  /**
   * From 0 to 100, where 100 means that no colour changed. A Python float: use `pyFloat` before writing it as
   * JSON. Like upstream, it does not use the merged palette.
   */
  calculateQualityMetric(
    originalPalette: readonly PaletteColor[], _mergedPalette: readonly PaletteColor[],
    mergeMap: ReadonlyMap<string, string>,
  ): number {
    if (mergeMap.size === 0) return 100.0;

    const entries = new Map(originalPalette.map((entry) => [entry.hex, entry]));
    const lookUp = (hex: string): PaletteColor => {
      const entry = entries.get(hex);
      if (entry === undefined) throw new KeyError(hex);
      return entry;
    };
    let totalWeight = 0.0;
    let weightedDistance = 0.0;
    for (const [sourceHex, targetHex] of mergeMap) {
      const source = lookUp(sourceHex);
      const target = lookUp(targetHex);
      weightedDistance += this.calculateColorDistance(source.color, target.color) * source.percentage;
      totalWeight += source.percentage;
    }
    if (totalWeight === 0) return 100.0;

    // Exponential decay: an average distance of 20 gives 50.
    const scale = 20.0 / Math.log(2);
    const averageDistance = Math.min(weightedDistance / totalWeight, 200.0);
    const quality = 100.0 * Math.exp(-averageDistance / scale);
    return Math.max(0.0, Math.min(100.0, quality));
  }

  private static hexToRgb(hex: string): [number, number, number] {
    const digits = Array.from(hex.replace(/^#+/, ""));
    const channel = (start: number) => Number(pyInt(digits.slice(start, start + 2).join(""), 16));
    return [channel(0), channel(2), channel(4)];
  }
}
