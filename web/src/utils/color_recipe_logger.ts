// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/color_recipe_logger.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { fileExtension } from "../api/file_bridge";
import { getLogger } from "../api/structured_logging";
import type { LUTMetadata } from "../config/lut_metadata";
import { toPyInt } from "../core/lut_payload";
import { IndexError, OverflowError, ValueError } from "../engine/errors";
import { writeFile } from "../engine/storage";
import { argsort, uniqueRows } from "../lib/np_sort";
import { quote } from "../lib/python_url";
import type { TypedArray } from "../lib/types";

const log = getLogger("utils.color_recipe_logger");

/** A bigint only when the value is not a safe integer. */
type Int = number | bigint;

/** A C-ordered array of any dtype. A bool array has the values 0 and 1. */
export interface RecipeArray {
  data: TypedArray;
  shape: readonly number[];
}

export interface RecipeMask {
  /** 0 or 1. */
  data: Uint8Array;
  shape: readonly number[];
}

export interface RecipeProcessor {
  lut_path?: string;
  /** (N, 3). It has the dtype of the LUT file, so it is not always uint8. */
  lut_rgb: RecipeArray;
  /** (N, layers). */
  ref_stacks: RecipeArray;
  color_mode: string;
}

export interface ColorStackCount {
  rgb: Int[];
  stack: Int[];
  count: number;
}

export interface ColorMapping {
  original_rgb: readonly Int[];
  original_hex: string;
  matched_rgb: readonly Int[];
  matched_hex: string;
  lut_index: number;
  stack_indices: Int[];
  stack_names_bottom_to_top: string[];
  stack_names_top_to_bottom: string[];
  pixel_count: number;
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

const int64 = (value: bigint) => BigInt.asIntN(64, value);

/** `astype(np.int64)`. Floats beyond int64 are converted as on arm64. */
function toInt64(value: number | bigint): bigint {
  if (typeof value === "bigint") return int64(value);
  if (Number.isNaN(value)) return 0n;
  if (value >= 2 ** 63) return INT64_MAX;
  if (value <= -(2 ** 63)) return INT64_MIN;
  return BigInt(Math.trunc(value));
}

/** `[int(value) for value in array[index]]` for a two-dimensional array. */
function intRow({ data, shape }: RecipeArray, index: number): Int[] {
  const [rows, cols] = shape as [number, number];
  if (index >= rows) throw new IndexError(`index ${index} is out of bounds for axis 0 with size ${rows}`);
  return Array.from(data.subarray(index * cols, (index + 1) * cols) as ArrayLike<Int>, toPyInt);
}

/** The error of `array[mask]` for a mask of the first two axes with another shape. */
function checkMask({ shape }: RecipeArray, mask: RecipeArray): void {
  for (const axis of [0, 1]) {
    if (shape[axis] !== mask.shape[axis]) {
      throw new IndexError(
        `boolean index did not match indexed array along axis ${axis}; size of axis is ${shape[axis]} ` +
        `but size of corresponding boolean axis is ${mask.shape[axis]}`,
      );
    }
  }
}

/**
 * Counts the different pairs of a colour and a stack, in the order in which they are first seen. The arrays are
 * (H, W, 3), (H, W, layers) and (H, W).
 *
 * Upstream packs small integers into one uint64 key and otherwise compares rows of int64. Both give the same
 * result. Here, the rows have the smallest type that fits.
 */
export function countUniqueColorStackCombinations(
  matchedRgb: RecipeArray, materialMatrix: RecipeArray, maskSolid: RecipeMask,
): ColorStackCount[] {
  checkMask(matchedRgb, maskSolid);
  checkMask(materialMatrix, maskSolid);
  const mask = maskSolid.data;
  let count = 0;
  for (const solid of mask) if (solid) count += 1;
  if (count === 0) return [];
  const pixels = new Uint32Array(count);
  for (let pixel = 0, row = 0; pixel < mask.length; pixel++) if (mask[pixel]) pixels[row++] = pixel;

  const parts = [matchedRgb, materialMatrix].map(({ data, shape }) => ({ data, cols: shape[2]! }));
  const cols = parts[0]!.cols + parts[1]!.cols;
  const fits = (type: typeof Uint8Array | typeof Int32Array) => {
    const [low, high] = type === Uint8Array ? [0, 255] : [-(2 ** 31), 2 ** 31 - 1];
    return parts.every(({ data }) => {
      for (const value of data) if (!(value >= low && value <= high)) return false;
      return true;
    });
  };
  const fill = <T extends TypedArray>(rows: T, convert: (value: Int) => T[number]): T => {
    let start = 0;
    for (const { data, cols: width } of parts) {
      for (let row = 0; row < count; row++) {
        for (let c = 0; c < width; c++) rows[row * cols + start + c] = convert(data[pixels[row]! * width + c]!);
      }
      start += width;
    }
    return rows;
  };
  const toNumber = (value: Int) => Math.trunc(Number(value));
  const options = { index: true, counts: true } as const;
  const { index, counts } =
    fits(Uint8Array) ? uniqueRows(fill(new Uint8Array(count * cols), toNumber), cols, options)
    : fits(Int32Array) ? uniqueRows(fill(new Int32Array(count * cols), toNumber), cols, options)
    : uniqueRows(fill(new BigInt64Array(count * cols), toInt64), cols, options);

  // The first rows are read from the input again, as upstream does. This fails for NaN and infinities.
  return Array.from(argsort(index), (unique) => {
    const pixel = pixels[index[unique]!]!;
    const [rgb, stack] = parts.map(({ data, cols: width }) => intRow({ data, shape: [mask.length, width] }, pixel));
    return { rgb: rgb!, stack: stack!, count: counts[unique]! };
  });
}

/**
 * Returns `np.argmin(np.sum(np.abs(lut_rgb.astype(int) - rgb), axis=1))`. int64 differences, `abs()` and sums can
 * wrap, because an uploaded LUT can have any integers. Numbers are only used if they are exact.
 */
function nearestRow({ data, shape }: RecipeArray): (rgb: readonly Int[]) => number {
  const [rows, cols] = shape as [number, number];
  const limit = 2 ** 50;
  const isSmall = (value: Int) => value >= -limit && value <= limit;
  let small = true;
  for (const value of data) if (!isSmall(value)) small = false;
  const numbers = small ? Float64Array.from(data as ArrayLike<Int>, (value) => Math.trunc(Number(value))) : null;
  const bigints = small ? null : BigInt64Array.from(data as ArrayLike<Int>, toInt64);

  return (rgb) => {
    for (const value of rgb) {
      if (value > INT64_MAX || value < INT64_MIN) throw new OverflowError("Python int too large to convert to C long");
    }
    if (rows === 0) throw new ValueError("attempt to get argmin of an empty sequence");
    let best = 0;
    if (numbers && rgb.every(isSmall)) {
      let bestDistance = Infinity;
      for (let row = 0; row < rows; row++) {
        let distance = 0;
        for (let c = 0; c < cols; c++) distance += Math.abs(numbers[row * cols + c]! - Number(rgb[c]));
        if (distance < bestDistance) [best, bestDistance] = [row, distance];
      }
      return best;
    }
    const target = rgb.map(BigInt);
    let bestDistance = INT64_MAX;
    for (let row = 0; row < rows; row++) {
      let distance = 0n;
      for (let c = 0; c < cols; c++) {
        const value = bigints ? bigints[row * cols + c]! : BigInt(numbers![row * cols + c]!);
        const difference = int64(value - target[c]!);
        distance = int64(distance + int64(difference < 0n ? -difference : difference));
      }
      if (distance < bestDistance) [best, bestDistance] = [row, distance];
    }
    return best;
  };
}

/** `f"#{r:02x}{g:02x}{b:02x}"` */
function toHex(rgb: readonly Int[]): string {
  return `#${rgb.slice(0, 3).map((value) => {
    const text = value.toString(16);
    return text.length < 2 ? `0${text}` : text;
  }).join("")}`;
}

const padRight = (text: string, width: number) => text + " ".repeat(Math.max(0, width - [...text].length));
const pad3 = (value: Int) => String(value).padStart(3);
const withCommas = (value: number) => String(value).replace(/\B(?=(\d{3})+$)/g, ",");

/** `now.strftime("%Y-%m-%d %H:%M:%S")` in local time. */
function formatTime(now: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${String(now.getFullYear()).padStart(4, "0")}-${two(now.getMonth() + 1)}-${two(now.getDate())} ` +
    `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
}

/** Records the stack of each colour, and writes a text report. */
export class ColorRecipeLogger {
  readonly lut_filename: string;
  color_names: string[] | null;
  readonly mappings: ColorMapping[] = [];

  constructor(
    readonly lut_path: string,
    readonly lut_rgb: RecipeArray,
    readonly ref_stacks: RecipeArray,
    readonly color_mode: string,
    metadata: LUTMetadata | null = null,
  ) {
    this.lut_filename = lut_path.slice(lut_path.lastIndexOf("/") + 1);
    this.color_names = this.extractColorNames();
    if (metadata && metadata.palette.length > 0) this.color_names = metadata.palette.map((entry) => entry.color);
  }

  /** Guess the names of the first 8 colours from their values, not from the file name. */
  private extractColorNames(): string[] | null {
    if (this.lut_rgb.shape[0]! < 8) return null;
    return Array.from({ length: 8 }, (_, index) => {
      const [r, g, b] = intRow(this.lut_rgb, index) as [Int, Int, Int];
      if (r > 240 && g > 240 && b > 240) return "白色/White";
      if (r < 15 && g < 15 && b < 15) return "黑色/Black";
      if (r > 200 && g < 100 && b < 100) return "红色/Red";
      if (r < 120 && g > 150 && b < 120) return "绿色/Green";
      if (r < 50 && g > 100 && b > 180) return "青色/Cyan";
      if (r < 50 && g < 100 && b > 120) return "蓝色/Blue";
      if (r > 180 && g < 100 && b > 150) return "品红/Magenta";
      if (r > 200 && g > 200 && b < 100) return "黄色/Yellow";
      if (r > 150 && g > 100 && b < 100) return "橙色/Orange";
      if (r >= g && r >= b) return "红调/Reddish";
      return g >= b ? "绿调/Greenish" : "蓝调/Blueish";
    });
  }

  private getColorName(materialId: Int): string {
    if (this.color_names && materialId >= 0 && materialId < this.color_names.length) {
      return this.color_names[Number(materialId)]!;
    }
    return `Color_${materialId}`;
  }

  addMapping(originalRgb: readonly Int[], matchedRgb: readonly Int[], lutIndex: number, pixelCount = 0): void {
    // The stacks are used as they are and called bottom-to-top, like upstream.
    const stack = intRow(this.ref_stacks, lutIndex);
    const names = stack.map((material) => this.getColorName(material));
    this.mappings.push({
      original_rgb: originalRgb,
      original_hex: toHex(originalRgb),
      matched_rgb: matchedRgb,
      matched_hex: toHex(matchedRgb),
      lut_index: lutIndex,
      stack_indices: stack,
      stack_names_bottom_to_top: names,
      stack_names_top_to_bottom: names.toReversed(),
      pixel_count: pixelCount,
    });
  }

  /** The text of the report. */
  formatReport(modelFilename: string, now: Date = new Date()): string {
    const line = "=".repeat(80);
    const thinLine = "-".repeat(80);
    const lines = [
      line,
      "Lumina Layers - 颜色配方记录 / Color Recipe Report",
      line,
      "",
      `生成时间 / Generated: ${formatTime(now)}`,
      `LUT 文件 / LUT File: ${this.lut_filename}`,
      `颜色模式 / Color Mode: ${this.color_mode}`,
      `模型文件 / Model File: ${modelFilename}`,
      `总颜色数 / Total Colors: ${this.mappings.length}`,
      "",
      thinLine,
      "材料槽位顺序 / Material Slot Order",
      thinLine,
    ];

    // The colour of a material is that of its first stack without other materials.
    const materialRows = new Map<number, number>();
    const [rows, layers] = this.ref_stacks.shape as [number, number];
    for (let row = 0; row < rows; row++) {
      const stack = this.ref_stacks.data.subarray(row * layers, (row + 1) * layers);
      if (layers === 0 || stack.some((value: Int) => value !== stack[0])) continue;
      const material = Number(stack[0]);
      if (material >= 0 && !materialRows.has(material)) {
        if (row >= this.lut_rgb.shape[0]!) intRow(this.lut_rgb, row);
        materialRows.set(material, row);
      }
    }
    for (let slot = 0; slot < Math.min(8, this.color_names?.length || 8); slot++) {
      const name = padRight(this.getColorName(slot), 15);
      const row = materialRows.get(slot);
      if (row === undefined) {
        lines.push(`  槽位 ${slot}: ${name} (未找到纯色样本)`);
      } else {
        const rgb = intRow(this.lut_rgb, row);
        lines.push(`  槽位 ${slot}: ${name} RGB(${rgb.slice(0, 3).map(pad3).join(", ")}) = ${toHex(rgb)}`);
      }
    }
    lines.push("", thinLine, "颜色映射 / Color Mappings", thinLine, "");

    // Stable: equal counts keep their order.
    const sorted = this.mappings.toSorted((a, b) => b.pixel_count - a.pixel_count);
    for (const [index, mapping] of sorted.entries()) {
      lines.push(
        `[${index + 1}] 原始颜色 / Original Color: ${mapping.original_hex}`,
        `    RGB: (${mapping.original_rgb.slice(0, 3).join(", ")})`,
      );
      if (mapping.pixel_count > 0) lines.push(`    像素数 / Pixel Count: ${withCommas(mapping.pixel_count)}`);
      lines.push(
        "",
        `    匹配颜色 / Matched Color: ${mapping.matched_hex}`,
        `    RGB: (${mapping.matched_rgb.slice(0, 3).join(", ")})`,
        `    LUT 索引 / LUT Index: ${mapping.lut_index}`,
        "",
        "    堆叠配方 (底→顶) / Stack Recipe (Bottom→Top):",
        `      ${mapping.stack_names_bottom_to_top.join(" -> ")}`,
        `      索引 / Indices: [${mapping.stack_indices.join(", ")}]`,
        "",
        "    堆叠配方 (顶→底) / Stack Recipe (Top→Bottom):",
        `      ${mapping.stack_names_top_to_bottom.join(" -> ")}`,
        `      索引 / Indices: [${mapping.stack_indices.toReversed().join(", ")}]`,
        "",
        thinLine,
        "",
      );
    }

    lines.push(
      "",
      line,
      "说明 / Notes:",
      "  - 堆叠配方显示了 5 层材料的排列顺序",
      "  - Stack recipe shows the arrangement of 5 material layers",
      "  - 底→顶：从打印床到观赏面 / Bottom→Top: From build plate to viewing surface",
      "  - 顶→底：从观赏面到打印床 / Top→Bottom: From viewing surface to build plate",
      line,
    );
    return lines.join("\n");
  }

  /** Writes the report to a new temporary file and returns its path. */
  async generateReport(modelFilename: string, now: Date = new Date()): Promise<string> {
    const text = this.formatReport(modelFilename, now);
    // Python cannot write lone surrogates. quote() throws the same UnicodeEncodeError; TextEncoder replaces them.
    if (/\p{Surrogate}/u.test(text)) quote(text);
    const path = await writeFile(text, ".txt");
    log.debug("Color recipe saved", {
      event: "color_recipe_saved",
      path,
      mapping_count: this.mappings.length,
      color_mode: this.color_mode,
      model_filename: modelFilename,
    });
    return path;
  }

  /**
   * Writes the report for a processed image. Returns the path in the temporary storage, and the file name that
   * upstream uses in its output folder. The storage does not accept all characters of that name.
   */
  static async createFromProcessor(
    processor: RecipeProcessor, modelFilename: string, matchedRgb: RecipeArray, materialMatrix: RecipeArray,
    maskSolid: RecipeMask, metadata: LUTMetadata | null = null, now: Date = new Date(),
  ): Promise<{ path: string; filename: string }> {
    const { lut_rgb: lutRgb } = processor;
    const logger = new ColorRecipeLogger(
      processor.lut_path ?? "unknown.npy", lutRgb, processor.ref_stacks, processor.color_mode, metadata,
    );
    const colorStackCounts = countUniqueColorStackCombinations(matchedRgb, materialMatrix, maskSolid);

    // Equal colours: the last row is used.
    const rowByRgb = new Map<string, number>();
    for (let row = 0; row < lutRgb.shape[0]!; row++) rowByRgb.set(intRow(lutRgb, row).join(), row);
    const findNearest = nearestRow(lutRgb);

    for (const { rgb, count } of colorStackCounts) {
      // The original colour is not known here, so the matched colour is used for both.
      logger.addMapping(rgb, rgb, rowByRgb.get(rgb.join()) ?? findNearest(rgb), count);
    }

    const extension = fileExtension(modelFilename);
    const stem = modelFilename.slice(0, modelFilename.length - extension.length);
    const path = await logger.generateReport(modelFilename, now);
    return { path, filename: `${stem}_color_recipe.txt` };
  }
}
