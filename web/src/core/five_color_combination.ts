// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/five_color_combination.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Five-color combination query: pick 5 (or 6) layers out of the base colours of a LUT and look up the result
// colour, or find the nearest LUT row of a target colour.
//
// Differences from the server version:
// - Arrays are `NpyArray`s as loaded by lib/npy. Values of `ndarray.tolist()` keep Python's kinds (`PyScalar`):
//   int (number, or bigint beyond 2**53), float (`PyFloat`), bool, str and bytes. Base colours and result
//   colours are such values, as upstream returns NumPy scalars.
// - The loaders read files with `readNativeFile` (library paths, engine storage); the stack files
//   `assets/smart_{n}color_stacks.npy` that upstream finds relative to its working directory are the bundled
//   static data (6 and 8 colours).
// - match_color() is async because OpenCV is loaded on first use.
import { IndexError, OverflowError, PyTypeError, ValueError } from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { KDTree } from "../lib/kdtree";
import { type NpyArray, NpzFile, npLoad } from "../lib/npy";
import { PyFloat } from "../lib/python_json";
import { pyInt, pyRepr, pyStr, pyStrip } from "../lib/py_builtins";
import { decodeUtf8 } from "../lib/utf8";
import { COLOR_BGR2Lab, COLOR_RGB2BGR } from "../wasm/opencv";
import {
  type LutCardCellCoordinate, type LutCardNeighborhoodCell, buildNeighborhood, cellForRowIndex, resolveLutLayout,
} from "./lut_card_layout";
import { dictGet, isDict, lutJsonLoads } from "./lut_payload";
import { nativeOpenCV, readNativeFile, rethrowSiteErrors } from "./native_reference";

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;
const INTEGER_STRING_PATTERN = /^[+-]?\p{Nd}+$/u;
const SUPPORTED_STACK_RECIPE_WIDTHS = [5, 6];

/** A value of `ndarray.tolist()`. */
export type PyScalar = number | bigint | boolean | string | PyFloat | Uint8Array;
export type RGBTuple = PyScalar[];

// ---------------------------------------------------------------------------------------------- array helpers

const sizeOf = (shape: readonly number[]): number => shape.reduce((a, b) => a * b, 1);

/** `len(array)` */
export function npLen(array: NpyArray): number {
  if (array.shape.length === 0) throw new PyTypeError("len() of unsized object");
  return array.shape[0]!;
}

/** `array.ravel().tolist()` with Python's value kinds. */
export function npToList(array: NpyArray): PyScalar[] {
  switch (array.dtype) {
    case "bool":
      return Array.from(array.data, (value) => value !== 0);
    case "float16":
    case "float32":
    case "float64":
      return Array.from(array.data, (value) => new PyFloat(value));
    case "int64":
    case "uint64":
      return Array.from(array.data as ArrayLike<bigint>, (value) =>
        value >= -0x1fffffffffffffn && value <= 0x1fffffffffffffn ? Number(value) : value);
    case "str":
    case "bytes":
      return [...array.data];
    default:
      return Array.from(array.data as ArrayLike<number>);
  }
}

/** `array.tolist()` of a 2-D array as rows. */
function rowsOf(array: NpyArray): PyScalar[][] {
  const values = npToList(array);
  const width = array.shape[1]!;
  const rows: PyScalar[][] = [];
  for (let row = 0; row < array.shape[0]!; row += 1) rows.push(values.slice(row * width, row * width + width));
  return rows;
}

/** `tuple(shape)` as Python prints it. */
function shapeRepr(shape: readonly number[]): string {
  return shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
}

/** `str()` of a NumPy scalar. */
function scalarStr(value: PyScalar): string {
  if (typeof value === "boolean") return value ? "True" : "False";
  if (value instanceof Uint8Array) return pyRepr(String.fromCharCode(...value)).replace(/^/, "b");
  return pyStr(value);
}

function numericValue(value: PyScalar): number | bigint {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "number" || typeof value === "bigint") return value;
  throw new PyTypeError(`'<' not supported between instances of 'str' and 'int'`);
}

/** `(array.min(), array.max())` */
function npMinMax(array: NpyArray): [PyScalar, PyScalar] {
  if (sizeOf(array.shape) === 0) {
    throw new ValueError("zero-size array to reduction operation minimum which has no identity");
  }
  if (array.dtype === "str" || array.dtype === "bytes") {
    throw new PyTypeError(`'<' not supported between instances of '${array.dtype}' and 'int'`);
  }
  const values = npToList(array);
  let min = values[0]!;
  let max = values[0]!;
  for (const value of values) {
    const number = numericValue(value);
    if (typeof number === "number" && Number.isNaN(number)) return [value, value];
    if (number < numericValue(min)) min = value;
    if (number > numericValue(max)) max = value;
  }
  return [min, max];
}

const lessThan = (value: PyScalar, limit: number): boolean => numericValue(value) < limit;
const greaterThan = (value: PyScalar, limit: number): boolean => numericValue(value) > limit;

/** `int(value)` of a NumPy scalar or Python value. */
function intOf(value: PyScalar): number {
  if (value instanceof Uint8Array) return Number(pyInt(decodeUtf8(value)));
  return Number(pyInt(value));
}

/** `np.asarray(values, dtype=np.uint8)` of an array (unsafe cast, as NumPy does between arrays). */
function castUint8(array: NpyArray): Uint8Array {
  const out = new Uint8Array(sizeOf(array.shape));
  const values = npToList(array);
  values.forEach((value, index) => {
    if (value instanceof PyFloat) out[index] = Math.trunc(value.value);
    else if (typeof value === "string" || value instanceof Uint8Array) {
      out[index] = Number(pyInt(typeof value === "string" ? value : decodeUtf8(value)));
    } else out[index] = Number(BigInt.asUintN(8, BigInt(typeof value === "boolean" ? Number(value) : value)));
  });
  return out;
}

/** `np.asarray(target, dtype=np.uint8)` of Python ints. */
function pythonIntsToUint8(values: readonly number[]): Uint8Array {
  for (const value of values) {
    if (value < 0 || value > 255) throw new OverflowError(`Python integer ${value} out of bounds for uint8`);
  }
  return Uint8Array.from(values);
}

async function readArrayFile(path: string): Promise<NpyArray | NpzFile> {
  const bytes = STACK_FILES.has(path) ? await readStaticData(path) : await readNativeFile(path);
  return npLoad(bytes);
}

function requireArray(data: NpyArray | NpzFile, attribute: string): NpyArray {
  if (data instanceof NpzFile) throw new PyTypeError(`'NpzFile' object has no attribute '${attribute}'`);
  return data;
}

function reshapeRows(array: NpyArray, width: number): NpyArray {
  const size = sizeOf(array.shape);
  if (size % width !== 0) throw new ValueError(`cannot reshape array of size ${size} into shape (${width})`);
  return { ...array, shape: [size / width, width] } as NpyArray;
}

// ---------------------------------------------------------------------------------------------- results

/** `_parse_stack_recipe_integer` */
export function parseStackRecipeInteger(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    if (!INTEGER_STRING_PATTERN.test(stripped)) return null;
    const integer = pyInt(stripped);
    return integer >= BigInt(INT32_MIN) && integer <= BigInt(INT32_MAX) ? Number(integer) : null;
  }
  if (typeof value === "bigint") return value >= BigInt(INT32_MIN) && value <= BigInt(INT32_MAX) ? Number(value) : null;
  if (typeof value === "number" && Number.isInteger(value)) {
    return value >= INT32_MIN && value <= INT32_MAX ? value : null;
  }
  return null;
}

/** 颜色查询结果 */
export interface ColorQueryResult {
  found: boolean;
  /** 用户选择的 5 或 6 个索引 */
  selected_indices: number[];
  result_rgb: RGBTuple | null;
  row_index: number;
  message: string;
  /** 来源标识（例如 "Aliz-PETG-8色"） */
  source: unknown;
}

export type ColorCardCoordinate = LutCardCellCoordinate;
export type ColorCardCell = LutCardNeighborhoodCell;

/** Result of matching an arbitrary RGB target against the LUT card. */
export interface ColorMatchResult {
  found: boolean;
  selected_indices: number[];
  result_rgb: number[] | null;
  row_index: number;
  message: string;
  source: unknown;
  target_rgb: number[];
  matched_rgb: number[] | null;
  delta_e: number | null;
  coordinate: ColorCardCoordinate;
  neighborhood: ColorCardCell[][];
  reason: string;
}

// ---------------------------------------------------------------------------------------------- detector

/** 颜色数量检测器 */
export const ColorCountDetector = {
  KNOWN_FORMATS: new Map([[1024, 4], [2468, 5], [1296, 6], [2738, 8]]),

  /** 检测 LUT 的颜色数量: (颜色数量, 组合总数)，未知格式时颜色数量为 0。 */
  detectColorCount(lutData: NpyArray): [number, number] {
    const combinationCount = reshapeRows(lutData, 3).shape[0]!;
    const known = ColorCountDetector.KNOWN_FORMATS.get(combinationCount);
    if (known !== undefined) return [known, combinationCount];
    for (let candidate = 2; candidate < 9; candidate += 1) {
      if (combinationCount === candidate ** 5) return [candidate, combinationCount];
    }
    return [0, combinationCount];
  },
};

/** The stack files bundled with the site (upstream's `assets/` folder). */
const STACK_FILES = new Set(["assets/smart_6color_stacks.npy", "assets/smart_8color_stacks.npy"]);

/** Stack 文件管理器 */
export const StackFileManager = {
  STACK_FILE_PATTERN: "assets/smart_{n}color_stacks.npy",

  findStackFile(colorCount: number): string | null {
    const path = `assets/smart_${colorCount}color_stacks.npy`;
    return STACK_FILES.has(path) ? path : null;
  },

  validateStackFormat(stackData: NpyArray, colorCount: number): boolean {
    if (stackData.shape.length !== 2 || stackData.shape[1] !== 5) return false;
    const [min, max] = npMinMax(stackData);
    return !(lessThan(min, 0) || numericValue(max) >= colorCount);
  },
};

// ---------------------------------------------------------------------------------------------- loaders

const loadFailed = (error: unknown): string => {
  rethrowSiteErrors(error);
  return `加载失败: ${error instanceof Error ? error.message : String(error)}`;
};

export type StackLoadResult = [success: boolean, message: string, stackData: NpyArray | null];
export type NpzLoadResult = [success: boolean, message: string, stackData: NpyArray | null, rgbData: NpyArray | null];

function rgbRangeMessage(rgb: NpyArray): string | null {
  const [min, max] = npMinMax(rgb);
  if (lessThan(min, 0) || greaterThan(max, 255)) {
    return `错误：RGB 值应在 0-255 范围内，实际范围 ${scalarStr(min)}-${scalarStr(max)}`;
  }
  return null;
}

/** 堆叠查找表加载器 */
export const StackLUTLoader = {
  /** 加载堆叠查找表 (N, 5/6)。 */
  async loadStackLut(filePath: string): Promise<StackLoadResult> {
    try {
      const data = requireArray(await readArrayFile(filePath), "ndim");
      if (data.shape.length !== 2) return [false, `错误：数组维度应为 2，实际为 ${data.shape.length}`, null];
      if (!SUPPORTED_STACK_RECIPE_WIDTHS.includes(data.shape[1]!)) {
        return [false, `错误：数组列数应为 5 或 6，实际为 ${data.shape[1]}`, null];
      }
      const [min, max] = npMinMax(data);
      if (lessThan(min, 0) || greaterThan(max, 7)) {
        return [false, `错误：数组值应在 0-7 范围内，实际范围 ${scalarStr(min)}-${scalarStr(max)}`, null];
      }
      return [true, `成功加载 ${npLen(data)} 个组合`, data];
    } catch (error) {
      return [false, loadFailed(error), null];
    }
  },

  /** 加载 NPZ 文件（包含 rgb 和 stacks）。 */
  async loadNpzFile(filePath: string): Promise<NpzLoadResult> {
    try {
      const data = await readArrayFile(filePath);
      if (!(data instanceof NpzFile)) {
        // `"rgb" in ndarray` compares the elements.
        if (data.dtype === "str" && (data.data as string[]).includes("rgb")) {
          throw new IndexError("only integers, slices (`:`), ellipsis (`...`), numpy.newaxis (`None`) and integer "
            + "or boolean arrays are valid indices");
        }
        return [false, "错误：NPZ 文件缺少 'rgb' 数据", null, null];
      }
      if (!data.has("rgb")) return [false, "错误：NPZ 文件缺少 'rgb' 数据", null, null];
      const rgbData = data.get("rgb");
      let stackData: NpyArray | null = null;
      if (data.has("stacks")) {
        try {
          stackData = data.get("stacks");
        } catch (error) {
          if (!(error instanceof ValueError) || !error.message.includes("Object arrays cannot be loaded")) throw error;
          const rows = npLen(rgbData);
          stackData = { dtype: "int64", shape: [rows, 5], data: new BigInt64Array(rows * 5).fill(-1n) };
        }
      }
      if (rgbData.shape.length !== 2 || rgbData.shape[1] !== 3) {
        return [false, `错误：RGB 数据形状应为 (N, 3)，实际为 ${shapeRepr(rgbData.shape)}`, null, null];
      }
      if (stackData !== null && (stackData.shape.length !== 2 || ![0, 5, 6].includes(stackData.shape[1]!))) {
        return [false, `错误：Stack 数据形状应为 (N, 5)、(N, 6) 或 (N, 0)，实际为 ${shapeRepr(stackData.shape)}`, null, null];
      }
      const stackIsUnavailable = stackData !== null && stackData.shape.length === 2 && stackData.shape[0] === 0
        && [0, 5, 6].includes(stackData.shape[1]!);
      if (stackData !== null && !stackIsUnavailable && npLen(rgbData) !== npLen(stackData)) {
        return [false, `错误：RGB 和 Stack 数据长度不一致: ${npLen(rgbData)} vs ${npLen(stackData)}`, null, null];
      }
      const range = rgbRangeMessage(rgbData);
      if (range !== null) return [false, range, null, null];
      return [true, `成功加载 ${npLen(rgbData)} 个组合`, stackData, rgbData];
    } catch (error) {
      return [false, loadFailed(error), null, null];
    }
  },

  /** 加载 LUT RGB 颜色数据 (N, 3)。 */
  async loadLutRgb(filePath: string): Promise<StackLoadResult> {
    try {
      let data = requireArray(await readArrayFile(filePath), "ndim");
      if (data.shape.length === 3) data = reshapeRows(data, 3);
      else if (!(data.shape.length === 2 && data.shape[1] === 3)) {
        return [false, `错误：无法解析 RGB 数据，形状为 ${shapeRepr(data.shape)}`, null];
      }
      const range = rgbRangeMessage(data);
      if (range !== null) return [false, range, null];
      return [true, `成功加载 ${npLen(data)} 个颜色`, data];
    } catch (error) {
      return [false, loadFailed(error), null];
    }
  },

  /** Load source info from NPZ 'sources' field, or fall back to companion JSON. */
  async loadSourcesFromJson(npzPath: string): Promise<unknown[]> {
    if (npzPath.endsWith(".npz")) {
      try {
        const data = await readArrayFile(npzPath);
        if (!(data instanceof NpzFile)) throw new PyTypeError("'numpy.ndarray' object does not support the context manager protocol");
        if (data.has("sources")) {
          const sources = data.get("sources");
          if (sources.shape.length !== 1) throw new PyTypeError("sources must be one-dimensional");
          return npToList(sources).map(scalarStr);
        }
      } catch (error) {
        rethrowSiteErrors(error);
      }
    }
    const dot = npzPath.lastIndexOf(".");
    const jsonPath = (dot < 0 ? npzPath : npzPath.slice(0, dot)) + ".json";
    try {
      const data = lutJsonLoads(decodeUtf8(await readNativeFile(jsonPath)));
      if (Array.isArray(data)) return data.map((entry) => (isDict(entry) ? dictGet(entry, "source", "") : ""));
    } catch (error) {
      rethrowSiteErrors(error);
    }
    return [];
  },
};

// ---------------------------------------------------------------------------------------------- engine

/** 颜色查询引擎 */
export class ColorQueryEngine {
  readonly lutRgb: NpyArray;
  /** Normalized (N, 5/6) recipes; null without a stack (dynamic query). */
  stackLut: { rows: number[][]; width: number } | null;
  sources: unknown[];
  colorCount: number;
  baseColors: RGBTuple[];
  /** Set by the router for JSON LUTs. */
  paletteNames: string[] | null = null;
  lutMetadata: unknown = null;
  private readonly stackRecipeWidths: number[] | null;
  private readonly rgbRows: PyScalar[][];

  /**
   * @param stackLut (N, 5/6) 堆叠查找表；(N, 0) 或 null 时使用动态查询
   * @param lutRgb (N, 3) RGB 颜色数据
   * @param colorCount 颜色数量（可选，如果没有则自动检测）
   * @param sources 每条记录的来源标识列表（可选）
   * @param stackRecipeWidths Per-row source recipe widths before any padding.
   */
  constructor(
    stackLut: NpyArray | null, lutRgb: NpyArray, colorCount: number | null = null, sources: unknown[] | null = null,
    stackRecipeWidths: unknown[] | null = null,
  ) {
    this.lutRgb = lutRgb;
    const rawStack = stackLut !== null && stackLut.shape.length === 2 && (stackLut.shape[1] === 0 || stackLut.shape[0] === 0)
      ? null : stackLut;
    this.sources = sources && sources.length ? sources : [];
    this.stackRecipeWidths = stackRecipeWidths !== null && rawStack !== null && stackRecipeWidths.length === npLen(rawStack)
      ? stackRecipeWidths.map((value) => intOf(value as PyScalar)) : null;
    let stackIsReliable = rawStack !== null;

    if (rawStack !== null && npLen(rawStack) !== npLen(lutRgb)) {
      throw new ValueError(`Stack LUT 和 RGB 数据长度不匹配: ${npLen(rawStack)} vs ${npLen(lutRgb)}`);
    }

    if (colorCount !== null) {
      this.colorCount = colorCount;
    } else if (rawStack !== null) {
      const [detected] = ColorCountDetector.detectColorCount(lutRgb);
      if (detected > 0) {
        this.colorCount = detected;
      } else {
        const inferred = ColorQueryEngine.inferSupportedStackColorCount(rawStack, this.stackRecipeWidths);
        if (inferred !== null) {
          this.colorCount = inferred;
        } else {
          this.colorCount = 8;
          stackIsReliable = false;
        }
      }
    } else {
      const [detected] = ColorCountDetector.detectColorCount(lutRgb);
      this.colorCount = detected > 0 ? detected : 8;
    }

    if (rawStack === null) this.stackLut = null;
    else if (stackIsReliable) this.stackLut = this.normalizeStackLutForMatching(rawStack);
    else this.stackLut = { rows: [], width: 5 };

    this.rgbRows = lutRgb.shape.length === 2 ? rowsOf(lutRgb) : [];
    if (lutRgb.shape.length !== 2) throw new Error("ColorQueryEngine needs a two-dimensional LUT RGB array");
    this.baseColors = [];
    for (let i = 0; i < this.colorCount; i += 1) {
      this.baseColors.push(i < npLen(lutRgb) ? this.rgbRows[i]! : [128, 128, 128]);
    }
  }

  private static inferSupportedStackColorCount(stackLut: NpyArray, widths: number[] | null): number | null {
    if (stackLut.shape.length !== 2 || !SUPPORTED_STACK_RECIPE_WIDTHS.includes(stackLut.shape[1]!)
      || sizeOf(stackLut.shape) === 0) {
      return null;
    }
    let maxIndex = -1;
    rowsOf(stackLut).forEach((row, rowIndex) => {
      let candidates = row;
      const sourceWidth = widths !== null && rowIndex < widths.length ? widths[rowIndex] : null;
      if (sourceWidth === 5 && candidates.length === 6 && parseStackRecipeInteger(candidates[5]) === -1) {
        candidates = candidates.slice(0, 5);
      }
      const values: number[] = [];
      for (const value of candidates) {
        const integer = parseStackRecipeInteger(value);
        if (integer === null || integer < 0 || integer >= 8) return;
        values.push(integer);
      }
      maxIndex = Math.max(maxIndex, ...values);
    });
    const inferred = maxIndex + 1;
    return inferred < 1 || inferred > 8 ? null : inferred;
  }

  private normalizeStackLutForMatching(stackLut: NpyArray): { rows: number[][]; width: number } {
    if (stackLut.shape.length !== 2 || !SUPPORTED_STACK_RECIPE_WIDTHS.includes(stackLut.shape[1]!)) {
      return { rows: [], width: 5 };
    }
    const width = stackLut.shape[1]!;
    const rows = rowsOf(stackLut).map((row, rowIndex) => {
      const recipe = this.normalizeLayerRecipe(row, this.sourceRecipeWidth(rowIndex));
      if (recipe === null) return new Array<number>(width).fill(-1);
      return recipe.length < width ? [...recipe, ...new Array<number>(width - recipe.length).fill(-1)] : recipe;
    });
    return { rows, width };
  }

  /** Valid stack combinations for UI filtering; null when any five-layer recipe is allowed. */
  getCombinations(): number[][] | null {
    if (this.stackLut === null) return this.supportsDynamicFiveLayerRowDecoding() ? null : [];
    const combinations: number[][] = [];
    this.stackLut.rows.forEach((row, rowIndex) => {
      const recipe = this.normalizeLayerRecipe(row, this.sourceRecipeWidth(rowIndex));
      if (recipe !== null) combinations.push(recipe);
    });
    return combinations;
  }

  /** Match a target RGB to the nearest LUT row using standard Lab KDTree lookup. */
  async matchColor(targetRgb: readonly number[], { neighborhoodRadius = 2 } = {}): Promise<ColorMatchResult> {
    const lutRgb = castUint8(reshapeRows(this.lutRgb, 3));
    if (lutRgb.length === 0) throw new ValueError("LUT RGB data is empty");
    const target = pythonIntsToUint8(targetRgb);
    const lutLab = await rgbToLab(lutRgb);
    const targetLab = await rgbToLab(target);
    const { distances, indices } = new KDTree(lutLab).query(targetLab);
    const rowIndex = indices[0]!;
    const deltaE = distances[0]!;
    const rows = Array.from({ length: lutRgb.length / 3 }, (_, row) => lutRgb.subarray(row * 3, row * 3 + 3));
    const matchedRgb = Array.from(rows[rowIndex]!);
    const layout = resolveLutLayout("", rows.length);
    const coordinate = cellForRowIndex(layout, rowIndex);
    const radius = Math.max(0, Math.trunc(neighborhoodRadius));
    const neighborhood = buildNeighborhood(layout, rows, coordinate, { match_row_index: rowIndex, radius });
    const source = rowIndex < this.sources.length ? this.sources[rowIndex] : "";
    const recipe = this.recipeForRowIndex(rowIndex);
    const common = {
      row_index: rowIndex, source, target_rgb: targetRgb.map(Math.trunc), matched_rgb: matchedRgb, delta_e: deltaE,
      coordinate, neighborhood,
    };
    if (recipe === null) {
      return {
        ...common, found: false, selected_indices: [], result_rgb: null,
        message: `Matched row ${rowIndex}, but no five-layer or six-layer recipe is available for this LUT row.`,
        reason: "recipe_unavailable",
      };
    }
    return {
      ...common, found: true, selected_indices: recipe, result_rgb: matchedRgb,
      message: `找到最近匹配！行索引: ${rowIndex}`, reason: "",
    };
  }

  /** 查询 5 色组合 */
  query(selectedIndices: number[]): ColorQueryResult {
    const expectedLengths = this.acceptedSelectionLengths();
    if (!expectedLengths.includes(selectedIndices.length)) {
      return {
        found: false, selected_indices: selectedIndices, result_rgb: null, row_index: -1, source: "",
        message: `错误：需要选择 ${expectedLengths.join(" 或 ")} 次颜色，当前选择了 ${selectedIndices.length} 次`,
      };
    }
    return this.stackLut !== null ? this.queryWithStack(selectedIndices) : this.queryWithoutStack(selectedIndices);
  }

  private queryWithStack(selectedIndices: number[]): ColorQueryResult {
    const stack = this.stackLut!;
    for (let rowIndex = 0; rowIndex < stack.rows.length; rowIndex += 1) {
      const recipe = this.normalizeLayerRecipe(stack.rows[rowIndex]!, this.sourceRecipeWidth(rowIndex));
      if (recipe !== null && recipe.length === selectedIndices.length
        && recipe.every((value, index) => value === selectedIndices[index])) {
        return {
          found: true, selected_indices: selectedIndices, result_rgb: this.rgbRows[rowIndex]!, row_index: rowIndex,
          message: `找到匹配！行索引: ${rowIndex}`,
          source: rowIndex < this.sources.length ? this.sources[rowIndex] : "",
        };
      }
    }
    return {
      found: false, selected_indices: selectedIndices, result_rgb: null, row_index: -1, message: "未找到匹配的组合",
      source: "",
    };
  }

  private queryWithoutStack(selectedIndices: number[]): ColorQueryResult {
    if (!this.supportsDynamicFiveLayerRowDecoding()) {
      return {
        found: false, selected_indices: selectedIndices, result_rgb: null, row_index: -1,
        message: "当前 LUT 行号无法可靠反推五层配方", source: "",
      };
    }
    // The position of the combination in itertools.product(range(color_count), repeat=5).
    if (selectedIndices.length === 5 && selectedIndices.every((value) => value >= 0 && value < this.colorCount)) {
      const index = selectedIndices.reduce((total, value) => total * this.colorCount + value, 0);
      if (index < npLen(this.lutRgb)) {
        return {
          found: true, selected_indices: selectedIndices, result_rgb: this.rgbRows[index]!, row_index: index,
          message: `找到匹配！行索引: ${index}（动态查询）`,
          source: index < this.sources.length ? this.sources[index] : "",
        };
      }
    }
    return {
      found: false, selected_indices: selectedIndices, result_rgb: null, row_index: -1, message: "未找到匹配的组合",
      source: "",
    };
  }

  private recipeForRowIndex(rowIndex: number): number[] | null {
    if (this.stackLut !== null) {
      if (rowIndex < 0 || rowIndex >= this.stackLut.rows.length) return null;
      return this.normalizeLayerRecipe(this.stackLut.rows[rowIndex]!, this.sourceRecipeWidth(rowIndex));
    }
    if (this.colorCount <= 0 || rowIndex < 0) return null;
    if (!this.supportsDynamicFiveLayerRowDecoding()) return null;
    if (rowIndex >= this.colorCount ** 5) return null;
    let remaining = rowIndex;
    const recipe: number[] = [];
    for (let power = 4; power >= 0; power -= 1) {
      const base = this.colorCount ** power;
      const value = Math.floor(remaining / base);
      recipe.push(value);
      remaining -= value * base;
    }
    return recipe;
  }

  private sourceRecipeWidth(rowIndex: number): number | null {
    if (this.stackRecipeWidths === null || rowIndex < 0 || rowIndex >= this.stackRecipeWidths.length) return null;
    return this.stackRecipeWidths[rowIndex]!;
  }

  private normalizeLayerRecipe(values: readonly unknown[], sourceWidth: number | null): number[] | null {
    if (!SUPPORTED_STACK_RECIPE_WIDTHS.includes(values.length) || this.colorCount <= 0) return null;
    const recipe: number[] = [];
    for (const value of values) {
      const integer = parseStackRecipeInteger(value);
      if (integer === null) return null;
      recipe.push(integer);
    }
    const inRange = (index: number) => index >= 0 && index < this.colorCount;
    if (sourceWidth === 5 && recipe.length === 6 && recipe[5] === -1) {
      const legacy = recipe.slice(0, 5);
      if (legacy.every(inRange)) return legacy;
    }
    return recipe.every(inRange) ? recipe : null;
  }

  /** All recipe widths accepted by this LUT query engine. */
  acceptedSelectionLengths(): number[] {
    if (this.stackLut === null) return [5];
    const lengths = new Set<number>();
    this.stackLut.rows.forEach((row, rowIndex) => {
      const recipe = this.normalizeLayerRecipe(row, this.sourceRecipeWidth(rowIndex));
      if (recipe !== null) lengths.add(recipe.length);
    });
    return lengths.size ? [...lengths].sort((a, b) => a - b) : [this.stackLut.width];
  }

  /** The recipe width accepted by this LUT query engine. */
  expectedSelectionLength(): number {
    return this.acceptedSelectionLengths().at(-1)!;
  }

  supportsDynamicFiveLayerRowDecoding(): boolean {
    const rowCount = reshapeRows(this.lutRgb, 3).shape[0]!;
    if (this.colorCount <= 0) return false;
    return rowCount === this.colorCount ** 5;
  }

  /** 获取基础颜色 */
  getBaseColors(): RGBTuple[] {
    return this.baseColors;
  }

  /** 获取基础颜色的名称（JSON LUT 优先使用 palette 名称） */
  getColorNames(): string[] {
    if (this.paletteNames !== null && this.paletteNames.length) return this.paletteNames;
    return this.baseColors.map(getColorNameFromRgb);
  }

  /** 反转选择顺序 */
  reverseSelection(selectedIndices: readonly number[]): number[] {
    return [...selectedIndices].reverse();
  }
}

// ---------------------------------------------------------------------------------------------- helpers

/** `f"{value:02X}"` of a Python int (floats and strings raise, as in Python). */
function hex02(value: PyScalar): string {
  if (value instanceof PyFloat) throw new ValueError("Unknown format code 'X' for object of type 'float'");
  if (typeof value === "string") throw new ValueError("Unknown format code 'X' for object of type 'str'");
  if (value instanceof Uint8Array) throw new ValueError("Unknown format code 'X' for object of type 'bytes'");
  const integer = typeof value === "boolean" ? BigInt(Number(value)) : BigInt(value);
  const sign = integer < 0n ? "-" : "";
  return sign + (integer < 0n ? -integer : integer).toString(16).toUpperCase().padStart(2 - sign.length, "0");
}

/** 将 RGB 转换为十六进制颜色代码，例如 "#FF5733" */
export function rgbToHex(rgb: readonly PyScalar[]): string {
  return `#${hex02(rgb[0]!)}${hex02(rgb[1]!)}${hex02(rgb[2]!)}`;
}

/** Convert RGB uint8 rows to OpenCV CIELAB values used by standard matching. */
async function rgbToLab(rgb: Uint8Array): Promise<Float64Array> {
  const cv = await nativeOpenCV();
  const image = { data: rgb, height: 1, width: rgb.length / 3, channels: 3 };
  const bgr = cv.cvtColor(image, COLOR_RGB2BGR);
  return Float64Array.from(cv.cvtColor(bgr, COLOR_BGR2Lab).data);
}

/** 格式化选择序列，例如 "红(0) → 黄(1) → 红(0) → 白(3) → 蓝(2)" */
export function formatSelectionSequence(selectedIndices: readonly number[], colorNames: readonly string[] | null = null): string {
  if (selectedIndices.length === 0) return "";
  if (colorNames && colorNames.length) {
    return selectedIndices.map((i) => (i < colorNames.length ? `${colorNames.at(i)}(${i})` : `颜色${i}`)).join(" → ");
  }
  return selectedIndices.map((i) => `颜色${i}`).join(" → ");
}

/** 根据 RGB 值推断颜色名称 */
export function getColorNameFromRgb(rgb: readonly PyScalar[]): string {
  const [r, g, b] = rgb.map(intOf) as [number, number, number];
  const threshold = 100;
  if (r < threshold && g < threshold && b < threshold) return "黑";
  if (r > 255 - threshold && g > 255 - threshold && b > 255 - threshold) return "白";
  if (r > 150 && b > 120 && g < Math.min(r, b) - 40) return "品红";
  if (r > g + threshold && r > b + threshold) {
    if (g > threshold || b > threshold) return g > b ? "橙" : "品红";
    return "红";
  }
  if (g > r + 60 && g > b + 60) return "绿";
  if (b > r + threshold && b > g + threshold) return r > threshold ? "紫" : "蓝";
  if (r > threshold && g > threshold && b < threshold) return "黄";
  if (g > threshold && b > threshold && r < threshold) return "青";
  if (Math.abs(r - g) < 50 && Math.abs(g - b) < 50 && Math.abs(r - b) < 50) return "灰";
  return "混合色";
}
