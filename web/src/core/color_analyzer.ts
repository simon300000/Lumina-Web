// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_analyzer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { getLogger } from "../api/structured_logging";
import { OSError, PyTypeError, ValueError } from "../engine/errors";
import { formatFixed, pyIntNumber } from "../lib/py_builtins";
import { openImageAsync } from "../lib/pillow_open";
import { floatRepr } from "../lib/python_json";
import type { ImageArray } from "../lib/types";
import {
  COLOR_BGR2RGB, COLOR_RGB2GRAY, COLOR_RGB2HSV, Cv2Error, IMREAD_COLOR, INTER_AREA, type OpenCV,
} from "../wasm/opencv";

const log = getLogger("core.color_analyzer");

export interface ColorAnalysisResult {
  recommended: number;
  max_safe: number;
  unique_colors: number;
  /** 0 to 100. */
  complexity_score: number;
  hue_score: number;
  concentration_score: number;
  color_score: number;
  edge_score: number;
  width_factor: number;
}

export type RecommendedColors =
  Pick<ColorAnalysisResult, "recommended" | "max_safe" | "unique_colors" | "complexity_score">;

const since = (start: number) => `${formatFixed((performance.now() - start) / 1000, 2)}s`;
const percent = (ratio: number) => `${formatFixed(ratio * 100, 2)}%`;

/** Estimates how complex an image is at its printed size, and recommends the number of colours. */
export class ColorAnalyzer {
  static readonly ANALYSIS_PX_PER_MM = 5;
  static readonly MAX_ANALYSIS_SIZE = 600;
  static readonly COMMON_COLOR_VALUES = [8, 16, 24, 32, 48, 64, 96, 128, 160, 192, 256];

  /**
   * `file` has the bytes of the image, or is null if it does not exist. `extension` is that of the original path,
   * with its dot; Pillow tries the plugin of this extension first. Call `initImageCodec()` first.
   */
  static async analyze(
    cv: OpenCV, file: Uint8Array | null, targetWidthMm = 60.0, verbose = true, extension?: string,
  ): Promise<ColorAnalysisResult> {
    const totalStart = performance.now();
    const defaultResult: ColorAnalysisResult = {
      recommended: 64, max_safe: 128, unique_colors: 0, complexity_score: 50,
      hue_score: 0, concentration_score: 0, color_score: 0, edge_score: 0, width_factor: 1.0,
    };
    if (file === null) return defaultResult;

    try {
      const original = await this.loadImage(cv, file, verbose, extension);
      if (original === null) return defaultResult;

      const image = this.resizeForAnalysis(cv, original, targetWidthMm, verbose);
      const pixelCount = image.width * image.height;
      if (verbose) {
        log.info(`分析尺寸: ${image.width}x${image.height}, 像素数: ${pixelCount.toLocaleString("en-US")}`);
      }

      const uniqueColors = this.calcUniqueColors(image, verbose);
      const [hueBins, coloredRatio] = this.calcHueDistribution(cv, image, pixelCount, verbose);
      const [, top8Ratio] = this.calcColorConcentration(image, verbose);
      const edgeRatio = this.calcEdgeComplexity(cv, image, pixelCount, verbose);

      const hueScore = this.scoreHue(hueBins, coloredRatio);
      const concentrationScore = this.scoreConcentration(top8Ratio);
      const colorScore = this.scoreUniqueColors(uniqueColors);
      const edgeScore = this.scoreEdge(edgeRatio);
      const complexityScore = hueScore + concentrationScore + colorScore + edgeScore;
      if (verbose) {
        log.info(`复杂度评分: ${complexityScore} ` +
          `(色系=${hueScore}, 集中度=${concentrationScore}, 颜色=${colorScore}, 边缘=${edgeScore})`);
      }

      const [baseRecommended, baseMaxSafe] = this.complexityToColors(complexityScore);
      const widthFactor = this.calcWidthFactor(targetWidthMm);
      const recommended = this.alignToCommon(Math.trunc(baseRecommended * widthFactor));
      const maxSafe = Math.max(this.alignToCommon(Math.trunc(baseMaxSafe * widthFactor)), recommended);
      if (verbose) {
        log.info(`宽度因子: ${formatFixed(widthFactor, 2)} (基于 ${floatRepr(targetWidthMm)}mm)`);
        log.info(`✅ 完成! 总耗时: ${since(totalStart)}`);
        log.info(`结果: 复杂度=${complexityScore}, 推荐=${recommended}, 最大安全=${maxSafe}`);
      }
      return {
        recommended,
        max_safe: maxSafe,
        unique_colors: uniqueColors,
        complexity_score: complexityScore,
        hue_score: hueScore,
        concentration_score: concentrationScore,
        color_score: colorScore,
        edge_score: edgeScore,
        width_factor: widthFactor,
      };
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof Cv2Error)) throw error;
      log.error(`分析失败: ${error.message}`, { error });
      return defaultResult;
    }
  }

  /** Returns an RGB image, or null if neither OpenCV nor Pillow can read the file. */
  static async loadImage(
    cv: OpenCV, file: Uint8Array, verbose: boolean, extension?: string,
  ): Promise<ImageArray | null> {
    const start = performance.now();
    let image: ImageArray;
    const decoded = cv.imdecode(file, IMREAD_COLOR) as ImageArray | null;
    if (decoded !== null) {
      image = cv.cvtColor(decoded, COLOR_BGR2RGB);
    } else {
      // For formats that OpenCV cannot read. The async opener loads the HEIF module when it is needed.
      try {
        image = (await openImageAsync(file, extension === undefined ? {} : { extension })).convert("RGB").toArray() as ImageArray;
      } catch (error) {
        if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError) return null;
        throw error;
      }
    }
    if (verbose) log.info(`加载图片: ${since(start)}, 原始尺寸: ${image.width}x${image.height}`);
    return image;
  }

  static resizeForAnalysis(
    cv: OpenCV, image: ImageArray, targetWidthMm: number, verbose: boolean,
  ): ImageArray {
    const width = Math.min(pyIntNumber(targetWidthMm * this.ANALYSIS_PX_PER_MM), this.MAX_ANALYSIS_SIZE);
    const scale = width / image.width;
    if (scale === 1.0) return image;
    const start = performance.now();
    const height = Math.trunc(image.height * scale);
    const resized = cv.resize(image, [width, height], INTER_AREA);
    if (verbose) log.info(`缩放到分析尺寸: ${since(start)}, 新尺寸: ${width}x${height}`);
    return resized;
  }

  /** The number of colours with 32 levels per channel. */
  static calcUniqueColors({ data }: ImageArray, verbose: boolean): number {
    const start = performance.now();
    const seen = new Uint8Array(32 ** 3);
    let count = 0;
    for (let i = 0; i < data.length; i += 3) {
      const key = ((data[i]! >> 3) << 10) | ((data[i + 1]! >> 3) << 5) | (data[i + 2]! >> 3);
      if (seen[key] === 0) {
        seen[key] = 1;
        count += 1;
      }
    }
    if (verbose) log.info(`独特颜色数（粗量化32级）: ${count}, 耗时: ${since(start)}`);
    return count;
  }

  /** The number of important hue ranges of 12, and the share of pixels that have a colour. */
  static calcHueDistribution(
    cv: OpenCV, image: ImageArray, pixelCount: number, verbose: boolean,
  ): [hueBins: number, coloredRatio: number] {
    const start = performance.now();
    const { data } = cv.cvtColor(image, COLOR_RGB2HSV);
    const counts = new Array<number>(12).fill(0);
    let colored = 0;
    for (let i = 0; i < data.length; i += 3) {
      const value = data[i + 2]!;
      if (data[i + 1]! > 30 && value > 20 && value < 235) {
        counts[Math.floor(data[i]! / 15)]! += 1;
        colored += 1;
      }
    }
    let hueBins = 1;
    let coloredRatio = 0;
    if (colored > 100) {
      hueBins = counts.filter((count) => count > colored * 0.05).length;
      coloredRatio = colored / pixelCount;
    }
    if (verbose) {
      log.info(`色系数量: ${hueBins}/12, 有色像素占比: ${percent(coloredRatio)}, 耗时: ${since(start)}`);
    }
    return [hueBins, coloredRatio];
  }

  /** The share of the 4, 8 and 16 most common colours. Only their counts are used, so their order has no effect. */
  static calcColorConcentration(
    { data }: ImageArray, verbose: boolean,
  ): [top4: number, top8: number, top16: number] {
    const start = performance.now();
    const counts = new Int32Array(64 ** 3);
    for (let i = 0; i < data.length; i += 3) {
      counts[((data[i]! >> 2) << 12) | ((data[i + 1]! >> 2) << 6) | (data[i + 2]! >> 2)]! += 1;
    }
    const top = counts.sort().slice(-16).reverse();
    const share = (n: number) => top.subarray(0, n).reduce((total, count) => total + count, 0) / (data.length / 3);
    const [top4, top8, top16] = [share(4), share(8), share(16)];
    if (verbose) {
      log.info(`主色占比: top4=${percent(top4)}, top8=${percent(top8)}, top16=${percent(top16)}, 耗时: ${since(start)}`);
    }
    return [top4, top8, top16];
  }

  static calcEdgeComplexity(cv: OpenCV, image: ImageArray, pixelCount: number, verbose: boolean): number {
    const start = performance.now();
    const edges = cv.Canny(cv.cvtColor(image, COLOR_RGB2GRAY), 50, 150).data;
    let count = 0;
    for (const edge of edges) if (edge > 0) count += 1;
    const ratio = count / pixelCount;
    if (verbose) log.info(`边缘占比: ${percent(ratio)}, 耗时: ${since(start)}`);
    return ratio;
  }

  /** 0 to 35. */
  static scoreHue(hueBins: number, coloredRatio: number): number {
    if (coloredRatio < 0.3) return 0;
    let score = 35;
    if (hueBins <= 2) score = 0;
    else if (hueBins <= 3) score = 7;
    else if (hueBins <= 4) score = 14;
    else if (hueBins <= 6) score = 21;
    else if (hueBins <= 8) score = 28;
    return coloredRatio < 0.5 ? Math.min(score, 7) : score;
  }

  /** 0 to 35. */
  static scoreConcentration(top8Ratio: number): number {
    if (top8Ratio > 0.9) return 0;
    if (top8Ratio > 0.8) return 7;
    if (top8Ratio > 0.65) return 14;
    if (top8Ratio > 0.5) return 21;
    if (top8Ratio > 0.35) return 28;
    return 35;
  }

  /** 0 to 20. */
  static scoreUniqueColors(uniqueColors: number): number {
    if (uniqueColors < 100) return 0;
    if (uniqueColors < 300) return 5;
    if (uniqueColors < 600) return 10;
    if (uniqueColors < 1000) return 15;
    return 20;
  }

  /** 0 to 10. */
  static scoreEdge(edgeRatio: number): number {
    if (edgeRatio < 0.03) return 0;
    if (edgeRatio < 0.06) return 3;
    if (edgeRatio < 0.1) return 6;
    return 10;
  }

  static complexityToColors(complexityScore: number): [recommended: number, maxSafe: number] {
    if (complexityScore < 20) return [16, 24];
    if (complexityScore < 40) return [24, 32];
    if (complexityScore < 55) return [48, 64];
    if (complexityScore < 70) return [96, 128];
    if (complexityScore < 85) return [128, 192];
    return [192, 256];
  }

  /** Relative to a width of 60 mm. Not `** 0.5`, because browsers calculate powers differently. */
  static calcWidthFactor(targetWidthMm: number): number {
    return Math.max(0.8, Math.min(Math.sqrt(targetWidthMm / 60.0), 2.5));
  }

  /** The nearest common number of colours. If two are equally near, the smaller one. */
  static alignToCommon(value: number): number {
    return this.COMMON_COLOR_VALUES.reduce((best, item) =>
      Math.abs(item - value) < Math.abs(best - value) ? item : best);
  }
}

/** The part of the result that the API uses. See `ColorAnalyzer.analyze`. */
export async function analyzeRecommendedColors(
  cv: OpenCV, file: Uint8Array | null, targetWidthMm = 60.0, extension?: string,
): Promise<RecommendedColors> {
  const { recommended, max_safe, unique_colors, complexity_score } =
    await ColorAnalyzer.analyze(cv, file, targetWidthMm, true, extension);
  return { recommended, max_safe, unique_colors, complexity_score };
}
