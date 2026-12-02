// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/extractor.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Extracts color data from printed calibration boards.
//
// Differences from the server version:
// - Files. Upstream writes fixed paths: LUT_FILE_PATH (`OUTPUT_DIR/lumina_lut.json`), `assets/temp_*.json` (relative
//   to the working directory) and files in a pages folder. Here they are fixed paths of the engine's storage: folders
//   are {@link TempDirectory} prefixes (`<engine id>/output.`, `<engine id>/assets.`, a pages folder), and
//   `saveExtractorLut` rewrites the file in place. They last while the engine (the tab) runs; files without a
//   registry entry are deleted after it stops. The "name" field of a saved LUT is the stem upstream's path would have.
// - OpenCV runs in WebAssembly (the same OpenCV version and code as cv2), in the engine like upstream's server
//   process. The images are drawn on one Mat, not copied for each marker.
import { getLogger } from "../api/structured_logging";
import { ColorSystem, DATA_GRID_SIZE, DST_SIZE, LUT_FILE_PATH } from "../config/color_system";
import { LUTMetadata } from "../config/lut_metadata";
import { getTop1296Colors, selectExtended1444Colors } from "./calibration";
import { CoreProcessingError } from "./errors";
import {
  EIGHT_COLOR_FULL_TOTAL_RECIPES, EIGHT_COLOR_PAGE_CAPACITY, LutCardLayout, type LutCardPage, cellForRowIndex,
  localizePageLayout, resolveExtractionPageLayout, resolveLutLayout, rowIndexForCell,
} from "./lut_card_layout";
import { nativeOpenCV, rethrowSiteErrors } from "./native_reference";
import {
  AttributeError, IndexError, KeyError, OSError, OverflowError, PyTypeError, RuntimeError, ValueError,
} from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { fileExists, getEngineId, openFileWriter, readFileBytes, removeFile } from "../engine/storage";
import { pathStem } from "../lib/python_path";
import { TempDirectory } from "./projects/temp_directory";
import { NpzFile, type NpyArray, npLoad } from "../lib/npy";
import { linspace } from "../lib/np_math";
import { mean } from "../lib/np_reduce";
import { rint } from "../lib/np_round";
import { percentile } from "../lib/np_stats";
import { pyFloatFromString, pyInt, pyStrip } from "../lib/py_builtins";
import type { ImageArray } from "../lib/types";
import { Stats } from "../utils/stats";
import { LUTManager, type LoadedLut } from "../utils/lut_manager";
import type { SessionStore } from "../api/session_store";
import {
  COLOR_BGR2LAB, COLOR_LAB2RGB, COLOR_RGB2BGR, COLOR_RGB2LAB, FONT_HERSHEY_SIMPLEX, INTER_NEAREST, MARKER_CROSS,
  ROTATE_90_CLOCKWISE, ROTATE_90_COUNTERCLOCKWISE, type OpenCV,
} from "../wasm/opencv";

const log = getLogger("core.extractor");

type Image = ImageArray<Uint8Array>;

/** `except EXTRACTOR_HANDLED_ERRORS`. */
const isExtractorHandledError = (error: unknown): error is Error =>
  error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
  error instanceof IndexError || error instanceof AttributeError || error instanceof OSError ||
  error instanceof RuntimeError;

export const EIGHT_COLOR_FULL_TOTAL_PAGES = Math.ceil(EIGHT_COLOR_FULL_TOTAL_RECIPES / EIGHT_COLOR_PAGE_CAPACITY);

// ---------------------------------------------------------------- LUT files

/** The folder `OUTPUT_DIR` of this engine, as a {@link TempDirectory} prefix. */
export const outputDir = (): string => `${getEngineId()}/output.`;
/** The folder `assets` (the working directory's, where the routes keep page files), as a prefix. */
export const assetsDir = (): string => `${getEngineId()}/assets.`;
/** The storage path of LUT_FILE_PATH (`OUTPUT_DIR/lumina_lut.json`). */
export const lutFilePath = (): string => TempDirectory.at(outputDir()).path(baseName(LUT_FILE_PATH));

/** `os.path.join(directory, name)` for a folder prefix. */
export const joinDir = (directory: string, name: string): string => TempDirectory.at(directory).path(name);

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Folder prefix → session whose temporary files the folder's files are (upstream deletes the folder with it). */
const folderOwners = new Map<string, { store: SessionStore; sessionId: string }>();
/** Paths written by `saveExtractorLut`. */
const writtenPaths = new Set<string>();

/**
 * `Path(path).stem` of the path upstream would have: for a file in a folder prefix (`<engine>/<label>.<encoded
 * relative path>`), the stem of the relative path's last part; otherwise the stem of the storage name.
 */
export function lutStem(path: string): string {
  return pathStem(logicalName(path));
}

/** The file name upstream would have: the relative path's last part for a file in a folder prefix. */
export function logicalName(path: string): string {
  const name = baseName(path);
  const dot = name.indexOf(".");
  if (dot > 0) {
    const relative = TempDirectory.at(path.slice(0, path.length - name.length + dot + 1)).relativeName(path);
    if (relative !== null && baseName(relative).includes(".")) return baseName(relative);
  }
  return name;
}

/** Whether `saveExtractorLut` wrote `path`. */
export function isExtractorLutPath(path: string): boolean {
  return writtenPaths.has(path);
}

/** `os.path.exists(path)` for a storage path. */
export async function extractorLutExists(path: string): Promise<boolean> {
  if (!path) return false;
  try {
    return await fileExists(path);
  } catch (error) {
    if (error instanceof OSError) return false; // not a valid storage path
    throw error;
  }
}

/** `LUTManager.load_lut_with_metadata(path)`. */
export function loadExtractorLut(path: string): Promise<LoadedLut> {
  return LUTManager.loadLutWithMetadata(path);
}

/**
 * `LUTManager.save_keyed_json(path, …)` at a fixed storage path, replacing the file like upstream's overwrite. The
 * "name" field is `lutStem(path)`. A file in a folder registered with `registerExtractorFolder` becomes a temporary
 * file of that folder's session.
 */
export async function saveExtractorLut(path: string, rgb: NpyArray, stacks: NpyArray | null, metadata: LUTMetadata): Promise<string> {
  const temporary = await LUTManager.saveKeyedJson(`${lutStem(path)}.json`, rgb, stacks, metadata);
  try {
    const data = await readFileBytes(temporary);
    const writer = await openFileWriter(path);
    try {
      writer.write(data);
    } catch (error) {
      await writer.abort();
      throw error;
    }
    await writer.close();
  } finally {
    await removeFile(temporary);
  }
  writtenPaths.add(path);
  for (const [prefix, owner] of folderOwners) {
    if (path.startsWith(prefix) && !owner.store.getTempFilePaths(owner.sessionId).includes(path)) {
      owner.store.registerTempFile(owner.sessionId, path);
    }
  }
  return path;
}

/** `store.register_temp_file(session_id, folder)` for a folder prefix: its files are deleted with the session. */
export function registerExtractorFolder(folder: string, store: SessionStore, sessionId: string): void {
  folderOwners.set(folder, { store, sessionId });
}

// ---------------------------------------------------------------- colour helpers

/** `_srgb_to_linear` of each uint8 value. */
const SRGB_TO_LINEAR = Float64Array.from({ length: 256 }, (_, value) => {
  const c = value / 255.0;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

/** `_linear_to_srgb` of one value. */
function linearToSrgb(value: number): number {
  const c = Math.min(Math.max(value, 0.0), 1.0);
  const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1.0 / 2.4) - 0.055;
  return Math.min(Math.max(rint(srgb * 255.0), 0), 255);
}

const ROI_FRAC = 0.4;
const MIN_HALF_ROI = 4;

export interface SamplingGeometry {
  /** (grid_size, grid_size) in C order. */
  centersX: Float64Array;
  centersY: Float64Array;
  halfRoi: Int32Array;
}

/** `_compute_sampling_geometry`: corrected cell centers and per-cell adaptive ROI sizes. */
export function computeSamplingGeometry(
  gridSize: number, physicalGrid: number, zoom: number, barrel: number, offsetX: number, offsetY: number,
  roiFrac = ROI_FRAC, minHalfRoi = MIN_HALF_ROI, padding = 1,
): SamplingGeometry {
  const cellPx = DST_SIZE / physicalGrid;
  const nominalHalfRoi = Math.max(minHalfRoi, Math.trunc(cellPx * roiFrac / 2));
  const n = gridSize;
  const centersX = new Float64Array(n * n);
  const centersY = new Float64Array(n * n);
  const physicalPadding = Math.max(0.0, padding);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const nx = (c + physicalPadding + 0.5) / physicalGrid * 2 - 1;
      const ny = (r + physicalPadding + 0.5) / physicalGrid * 2 - 1;
      const rad = Math.sqrt(nx * nx + ny * ny);
      const k = 1 + barrel * (rad * rad);
      const dx = nx * k * zoom;
      const dy = ny * k * zoom;
      centersX[r * n + c] = (dx + 1) / 2 * DST_SIZE + offsetX;
      centersY[r * n + c] = (dy + 1) / 2 * DST_SIZE + offsetY;
    }
  }
  const half = new Float64Array(n * n).fill(nominalHalfRoi);
  if (n > 1) {
    for (let r = 0; r < n; r++) {
      for (let c = 0; c + 1 < n; c++) {
        const gap = Math.abs(centersX[r * n + c + 1] - centersX[r * n + c]) / 2;
        half[r * n + c + 1] = Math.min(half[r * n + c + 1], gap);
        half[r * n + c] = Math.min(half[r * n + c], gap);
      }
    }
    for (let r = 0; r + 1 < n; r++) {
      for (let c = 0; c < n; c++) {
        const gap = Math.abs(centersY[(r + 1) * n + c] - centersY[r * n + c]) / 2;
        half[(r + 1) * n + c] = Math.min(half[(r + 1) * n + c], gap);
        half[r * n + c] = Math.min(half[r * n + c], gap);
      }
    }
  }
  // Gap bound is the hard physical constraint; absolute floor is 1px.
  const halfRoi = Int32Array.from(half, (value) => Math.trunc(Math.max(value, 1)));
  return { centersX, centersY, halfRoi };
}

/** `_draw_dashed_rect`: a dashed rectangle drawn on `img`. */
export function drawDashedRect(
  cv: OpenCV, img: Image, pt1: [number, number], pt2: [number, number],
  color: [number, number, number] = [0, 255, 0], thickness = 1, dashLen = 4,
): void {
  const [x0, y0] = pt1;
  const [x1, y1] = pt2;
  const edges: [number, number, number, number][] = [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]];
  const floorDiv = (a: number, b: number) => Math.floor(a / b);
  for (const [ex0, ey0, ex1, ey1] of edges) {
    const dx = ex1 - ex0;
    const dy = ey1 - ey0;
    const length = Math.max(Math.abs(dx), Math.abs(dy));
    if (length === 0) continue;
    const step = 2 * dashLen;
    for (let start = 0; start < length; start += step) {
      const end = Math.min(start + dashLen, length);
      cv.line(img, [ex0 + floorDiv(dx * start, length), ey0 + floorDiv(dy * start, length)],
        [ex0 + floorDiv(dx * end, length), ey0 + floorDiv(dy * end, length)], color, thickness);
    }
  }
}

/** `_normalize_6color_mode`: six-color variants become the unified CMYW recipe mode. */
export function normalize6colorMode(colorMode: string): string {
  return String(colorMode).includes("6-Color") ? "6-Color (CMYWGK 1296)" : colorMode;
}

/** `_parse_page_number`: the first digit run of the page text. */
export function parsePageNumber(pageChoice: unknown, defaultValue = 1): number {
  const match = /\d+/.exec(String(pageChoice));
  if (match === null) return defaultValue;
  const pageNumber = Number(match[0]);
  return pageNumber >= 1 ? pageNumber : defaultValue;
}

let selected8colorStacks: Int32Array | null = null;

/** `_load_selected_8color_stacks`: the compact 8-colour stacks, each reversed (cached). */
async function loadSelected8colorStacks(): Promise<{ data: Int32Array; width: number }> {
  if (selected8colorStacks === null) {
    const stacks = npLoad(await readStaticData("assets/smart_8color_stacks.npy"));
    if (stacks instanceof NpzFile) throw new AttributeError("'NpzFile' object has no attribute '__iter__'");
    const width = stacks.shape[1]!;
    const values = Array.from(stacks.data as ArrayLike<number | bigint>, Number);
    const data = new Int32Array(values.length);
    for (let row = 0; row < stacks.shape[0]!; row++) {
      for (let j = 0; j < width; j++) data[row * width + j] = values[row * width + width - 1 - j]!;
    }
    selected8colorStacks = data;
  }
  return { data: selected8colorStacks, width: 5 };
}

/** `_build_full_8color_stacks` rows `start` to `end`: itertools.product(range(8), repeat=5). */
function full8colorStacks(start: number, end: number): Int32Array {
  const rows = Math.max(0, Math.min(end, EIGHT_COLOR_FULL_TOTAL_RECIPES) - start);
  const data = new Int32Array(rows * 5);
  for (let i = 0; i < rows; i++) {
    let value = start + i;
    for (let j = 4; j >= 0; j--) {
      data[i * 5 + j] = value % 8;
      value = Math.floor(value / 8);
    }
  }
  return data;
}

/** `_get_8color_page_stacks`: the stacks of one 8-colour page. */
async function get8colorPageStacks(pageChoice: string, eightColorFullExport: boolean): Promise<NpyArray> {
  const totalPages = eightColorFullExport ? EIGHT_COLOR_FULL_TOTAL_PAGES : 2;
  const pageNumber = Math.min(Math.max(parsePageNumber(pageChoice), 1), totalPages);
  const start = (pageNumber - 1) * EIGHT_COLOR_PAGE_CAPACITY;
  if (eightColorFullExport) {
    const data = full8colorStacks(start, start + EIGHT_COLOR_PAGE_CAPACITY);
    return { dtype: "int32", shape: [data.length / 5, 5], data };
  }
  const { data, width } = await loadSelected8colorStacks();
  const total = data.length / width;
  const end = Math.min(start + EIGHT_COLOR_PAGE_CAPACITY, total);
  const rows = Math.max(0, end - Math.min(start, total));
  return { dtype: "int32", shape: [rows, width], data: data.slice(start * width, start * width + rows * width) };
}

/** Stacks with `digits` base-`base` digits of each index, most significant first. */
function digitStacks(count: number, base: number): NpyArray {
  const data = new Int32Array(count * 5);
  for (let i = 0; i < count; i++) {
    let temp = i;
    for (let j = 4; j >= 0; j--) {
      data[i * 5 + j] = temp % base;
      temp = Math.floor(temp / base);
    }
  }
  return { dtype: "int32", shape: [count, 5], data };
}

function rowsToStacks(rows: readonly (readonly number[])[], width: number): NpyArray {
  if (rows.length === 0) return { dtype: "int32", shape: [0], data: new Int32Array(0) } as NpyArray;
  return { dtype: "int32", shape: [rows.length, width], data: Int32Array.from(rows.flat()) };
}

const zeroStacks = (count: number, width: number): NpyArray =>
  ({ dtype: "int32", shape: [count, width], data: new Int32Array(count * width) });

const errorFields = (error: Error) => ({ error_type: error.name.replace(/^Py/, ""), error_message: error.message });

/** `_generate_recipes`: the recipe (stacking) array (N, L) int32 for each cell of the color mode. */
export async function generateRecipes(
  colorMode: string, totalCells: number, pageChoice = "Page 1", eightColorFullExport = false,
): Promise<NpyArray> {
  if (colorMode === "BW (Black & White)" || colorMode === "BW") return digitStacks(totalCells, 2);

  if (colorMode.includes("8-Color")) {
    try {
      const stacks = await get8colorPageStacks(pageChoice, eightColorFullExport);
      const rows = Math.min(totalCells, stacks.shape[0]!);
      return { dtype: "int32", shape: [rows, 5], data: (stacks.data as Int32Array).slice(0, rows * 5) };
    } catch (error) {
      rethrowSiteErrors(error);
      if (!(error instanceof OSError || error instanceof ValueError)) throw error;
      log.warning("Failed to load 8-color stacks, using zeros fallback", {
        event: "core_extractor_generate_recipes_8color_fallback", ...errorFields(error),
      });
      return zeroStacks(totalCells, 5);
    }
  }

  if (colorMode.includes("6-Color")) {
    try {
      // get_top_1296_colors is bottom-to-top; reversed to top-to-bottom like the calibration board.
      const top = (await getTop1296Colors()).slice(0, totalCells);
      return rowsToStacks(top.map((stack) => [...stack].reverse()), 5);
    } catch (error) {
      rethrowSiteErrors(error);
      if (!(error instanceof OSError || error instanceof ValueError)) throw error;
      log.warning("Failed to generate 6-color stacks, using zeros fallback", {
        event: "core_extractor_generate_recipes_6color_fallback", ...errorFields(error),
      });
      return zeroStacks(totalCells, 5);
    }
  }

  if (colorMode.includes("5-Color Extended")) {
    if (String(pageChoice).includes("2")) {
      // Page 2 must use the same 6-layer recipe order as the generated calibration board.
      try {
        const base = digitStacks(1024, 4);
        const baseRows = Array.from({ length: 1024 }, (_, i) => Array.from(base.data.slice(i * 5, i * 5 + 5) as Int32Array));
        const top = selectExtended1444Colors(baseRows).slice(0, totalCells);
        return rowsToStacks(top, top[0]?.length ?? 0);
      } catch (error) {
        if (!(error instanceof OSError || error instanceof ValueError)) throw error;
        log.warning("Failed to generate 5-color-extended stacks, using zeros fallback", {
          event: "core_extractor_generate_recipes_5c_fallback", ...errorFields(error),
        });
        return zeroStacks(totalCells, 6);
      }
    }
    // Page 1: 4^5 = 1024 combinations (same as 4-color)
    return digitStacks(totalCells, 4);
  }

  // Default: 4-Color (RYBW/CMYW), 4^5 = 1024 combinations, 5 layers
  return digitStacks(totalCells, 4);
}

// ---------------------------------------------------------------- images

const copyImage = (img: Image): Image => ({ ...img, data: img.data.slice() });

/** `generate_simulated_reference`: reference image for visual comparison. */
export async function generateSimulatedReference(): Promise<Image> {
  const colors = [[250, 250, 250], [220, 20, 60], [255, 230, 0], [0, 100, 240]];
  const refImg: Image = {
    data: new Uint8Array(DATA_GRID_SIZE * DATA_GRID_SIZE * 3), height: DATA_GRID_SIZE, width: DATA_GRID_SIZE, channels: 3,
  };
  for (let i = 0; i < 1024; i++) {
    const stack: number[] = [];
    let temp = i;
    for (let j = 0; j < 5; j++) {
      stack.push(temp % 4);
      temp = Math.floor(temp / 4);
    }
    stack.reverse();
    const row = Math.floor(i / DATA_GRID_SIZE);
    const col = i % DATA_GRID_SIZE;
    for (let ch = 0; ch < 3; ch++) {
      const mixed = stack.reduce((sum, mid) => sum + colors[mid]![ch]!, 0) / 5.0;
      refImg.data[(row * DATA_GRID_SIZE + col) * 3 + ch] = Math.trunc(mixed);
    }
  }
  return (await nativeOpenCV()).resize(refImg, [512, 512], INTER_NEAREST);
}

/** `rotate_image`: rotate image 90 degrees left or right. */
export async function rotateImage(img: Image | null, direction: string): Promise<Image | null> {
  if (img === null) return null;
  if (direction === "左旋 90°" || direction === "Rotate Left 90°") {
    return (await nativeOpenCV()).rotate(img, ROTATE_90_COUNTERCLOCKWISE);
  }
  if (direction === "右旋 90°" || direction === "Rotate Right 90°") {
    return (await nativeOpenCV()).rotate(img, ROTATE_90_CLOCKWISE);
  }
  return img;
}

/** `draw_corner_points`: corner points with mode-specific colors and labels. */
export async function drawCornerPoints(
  img: Image | null, points: readonly (readonly number[])[], colorMode: string, pageChoice: string | null = null,
): Promise<Image | null> {
  if (img === null) return null;
  const cv = await nativeOpenCV();
  let labels = ColorSystem.get(colorMode).corner_labels;
  let drawColors: [number, number, number][];
  if (colorMode === "BW (Black & White)" || colorMode === "BW") {
    drawColors = [[255, 255, 255], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
  } else if (colorMode.includes("8-Color")) {
    drawColors = [[255, 255, 255], [255, 255, 0], [0, 0, 0], [0, 255, 255]];
  } else if (colorMode.includes("6-Color")) {
    labels = ColorSystem.SIX_COLOR.corner_labels;
    drawColors = [[255, 255, 255], [214, 134, 0], [140, 0, 236], [42, 238, 244]];
  } else if (colorMode.includes("5-Color Extended")) {
    if (pageChoice !== null && String(pageChoice).includes("2")) {
      labels = ["蓝色 (左上)", "红色 (右上)", "黑色 (右下)", "黄色 (左下)"];
      drawColors = [[240, 100, 0], [60, 20, 220], [0, 0, 0], [0, 230, 255]];
    } else {
      drawColors = [[255, 255, 255], [60, 20, 220], [240, 100, 0], [0, 230, 255]];
    }
  } else if (colorMode.includes("CMYW")) {
    drawColors = [[255, 255, 255], [214, 134, 0], [140, 0, 236], [42, 238, 244]];
  } else {
    drawColors = [[255, 255, 255], [60, 20, 220], [240, 100, 0], [0, 230, 255]];
  }

  const mat = cv.mat(img);
  try {
    points.forEach((pt, i) => {
      const x = Math.trunc(pt[0]!);
      const y = Math.trunc(pt[1]!);
      const color = i < 4 ? drawColors[i]! : [0, 255, 0];
      cv.circle(mat, [x, y], 15, color, -1);
      cv.circle(mat, [x, y], 15, [0, 0, 0], 2);
      cv.putText(mat, String(i + 1), [x + 20, y + 20], FONT_HERSHEY_SIMPLEX, 1.2, [0, 0, 255], 3);
      if (i < 4) {
        if (i >= labels.length) throw new IndexError("list index out of range");
        cv.putText(mat, labels[i]!, [x + 20, y + 60], FONT_HERSHEY_SIMPLEX, 0.8, [0, 0, 0], 2);
      }
    });
    return mat.toImage<Uint8Array>();
  } finally {
    mat.free();
  }
}

/** Python slice start or stop for a length, like `seq[start:]`. */
const sliceIndex = (index: number, length: number) =>
  index < 0 ? Math.max(index + length, 0) : Math.min(index, length);

/** `l[y0:y1, x0:x1].mean()` of one channel of an interleaved image. */
function channelMean(img: Image, y0: number, y1: number, x0: number, x1: number): number {
  const [top, bottom] = [sliceIndex(y0, img.height), sliceIndex(y1, img.height)];
  const [left, right] = [sliceIndex(x0, img.width), sliceIndex(x1, img.width)];
  const height = Math.max(bottom - top, 0);
  const width = Math.max(right - left, 0);
  return mean({
    data: img.data, shape: [height, width], strides: [img.width * img.channels, img.channels],
    offset: (top * img.width + left) * img.channels,
  }) as number;
}

/** `apply_brightness_correction`: vignette/brightness correction. */
export async function applyBrightnessCorrection(img: Image): Promise<Image> {
  const cv = await nativeOpenCV();
  const { height: h, width: w } = img;
  const lab = cv.cvtColor(img, COLOR_RGB2LAB);

  const m = 50;
  const tl = channelMean(lab, 0, m, 0, m);
  const tr = channelMean(lab, 0, m, w - m, w);
  const bl = channelMean(lab, h - m, h, 0, m);
  const br = channelMean(lab, h - m, h, w - m, w);

  const top = linspace(tl, tr, w);
  const bot = linspace(bl, br, w);
  const target = (tl + tr + bl + br) / 4.0;
  for (let y = 0; y < h; y++) {
    const t = y / h;
    for (let x = 0; x < w; x++) {
      const maskValue = top[x]! * (1 - t) + bot[x]! * t;
      const index = (y * w + x) * 3;
      const value = lab.data[index]! * (target / (maskValue + 1e-5));
      // np.clip(…, 0, 255).astype(np.uint8); NaN stays NaN and becomes 0 here and in NumPy on arm64.
      lab.data[index] = Math.min(Math.max(value, 0), 255);
    }
  }
  return cv.cvtColor(lab, COLOR_LAB2RGB);
}

/**
 * `apply_auto_white_balance`: automatic white balance from bright near-neutral pixels. Returns `img` itself when no
 * reference can be found.
 */
export async function applyAutoWhiteBalance(img: Image): Promise<Image> {
  const cv = await nativeOpenCV();
  const pixels = img.height * img.width;
  const src = img.data;

  // Step 1: find bright pixels (top 15% by luminance)
  const lum = new Float64Array(pixels);
  for (let i = 0; i < pixels; i++) lum[i] = 0.299 * src[i * 3]! + 0.587 * src[i * 3 + 1]! + 0.114 * src[i * 3 + 2]!;
  const brightThresh = percentile(lum, 85);

  // Step 2: among bright pixels, find near-neutral ones (chroma in LAB)
  const lab = cv.cvtColor(cv.cvtColor(img, COLOR_RGB2BGR), COLOR_BGR2LAB).data;
  const chroma = new Float64Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const a = lab[i * 3 + 1]! - 128.0;
    const b = lab[i * 3 + 2]! - 128.0;
    chroma[i] = Math.sqrt(a * a + b * b);
  }
  const select = (test: (i: number) => boolean) => {
    const mask = new Uint8Array(pixels);
    let count = 0;
    for (let i = 0; i < pixels; i++) if (test(i)) {
      mask[i] = 1;
      count++;
    }
    return { mask, count };
  };
  let neutral = select((i) => lum[i]! >= brightThresh && chroma[i]! < 15);
  if (neutral.count < 50) neutral = select((i) => lum[i]! >= brightThresh && chroma[i]! < 30);
  if (neutral.count < 50) {
    const topThresh = percentile(lum, 98);
    neutral = select((i) => lum[i]! >= topThresh);
  }
  if (neutral.count < 10) return img;

  const selected = new Float64Array(neutral.count * 3);
  for (let i = 0, k = 0; i < pixels; i++) {
    if (!neutral.mask[i]) continue;
    selected[k++] = src[i * 3]!;
    selected[k++] = src[i * 3 + 1]!;
    selected[k++] = src[i * 3 + 2]!;
  }
  const whiteRef = mean({ data: selected, shape: [neutral.count, 3] }, 0) as Float64Array;
  if (Math.min(...whiteRef) < 10) return img;

  const gains = whiteRef.map((value) => 255.0 / value);
  log.info(
    `white_ref=[${whiteRef[0]!.toFixed(1)}, ${whiteRef[1]!.toFixed(1)}, ${whiteRef[2]!.toFixed(1)}], ` +
    `gains=[${gains[0]!.toFixed(3)}, ${gains[1]!.toFixed(3)}, ${gains[2]!.toFixed(3)}], neutral_pixels=${neutral.count}`,
  );
  const balanced = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) balanced[i] = Math.min(Math.max(src[i]! * gains[i % 3]!, 0), 255);
  return { ...img, data: balanced };
}

export type ExtractionResult = [vis: Image | null, preview: Image | null, lutPath: string | null, status: string];

export interface ExtractionOptions {
  offsetX: number;
  offsetY: number;
  zoom: number;
  barrel: number;
  bright: boolean;
  colorMode?: string;
  pageChoice?: string;
  autoWb?: boolean;
  eightColorFullExport?: boolean;
}

/** `run_extraction`: the main extraction pipeline. Returns (visualization, preview, LUT path, status message). */
export async function runExtraction(
  img: Image | null, points: readonly (readonly number[])[], options: ExtractionOptions,
): Promise<ExtractionResult> {
  const {
    offsetX, offsetY, zoom, barrel, bright, colorMode = "CMYW", pageChoice = "Page 1", autoWb = false,
    eightColorFullExport = false,
  } = options;
  if (img === null) return [null, null, null, "[ERROR] 请先上传图片"];
  if (points.length !== 4) return [null, null, null, "[ERROR] Please select 4 corner points"];

  const pageLayout = resolveExtractionPageLayout(colorMode, null, { page: pageChoice, eightColorFullExport });
  const gridRows = pageLayout.data_rows;
  const gridCols = pageLayout.data_cols;
  if (gridRows !== gridCols || pageLayout.physical_rows !== pageLayout.physical_cols) {
    throw new ValueError("Only square calibration layouts are supported by extractor sampling");
  }
  const gridSize = gridRows;
  const physicalGrid = pageLayout.physical_rows;
  const totalCells = pageLayout.item_count;

  log.info(
    `Mode: ${colorMode}, Logic: ${gridSize}x${gridSize} inside ${physicalGrid}x${physicalGrid}, ` +
    `auto_wb=${autoWb ? "True" : "False"}, bright=${bright ? "True" : "False"}, ` +
    `eight_color_full_export=${eightColorFullExport ? "True" : "False"}`,
  );

  // Perspective transform
  const cv = await nativeOpenCV();
  const half = DST_SIZE / physicalGrid / 2.0;
  const src = Float32Array.from(points.flatMap((point) => [point[0]!, point[1]!]));
  const dst = Float32Array.from([half, half, DST_SIZE - half, half, DST_SIZE - half, DST_SIZE - half, half, DST_SIZE - half]);
  const M = cv.getPerspectiveTransform(src, dst);
  let warped = cv.warpPerspective(img, M, [DST_SIZE, DST_SIZE]);

  if (autoWb) warped = await applyAutoWhiteBalance(warped);
  if (bright) warped = await applyBrightnessCorrection(warped);

  // Sampling — pre-compute corrected centers and per-cell adaptive ROI
  const extracted: Image = { data: new Uint8Array(gridRows * gridCols * 3), height: gridRows, width: gridCols, channels: 3 };
  const { centersX, centersY, halfRoi } = computeSamplingGeometry(
    gridSize, physicalGrid, zoom, barrel, offsetX, offsetY, ROI_FRAC, MIN_HALF_ROI, pageLayout.padding,
  );
  const cellPx = DST_SIZE / physicalGrid;
  const markerSize = Math.max(8, Math.trunc(cellPx * 0.3));

  const vis = cv.mat(warped);
  let visImage: Image;
  try {
    let extractedCount = 0;
    outer: for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        if (extractedCount >= totalCells) break outer;
        const cx = centersX[r * gridSize + c]!;
        const cy = centersY[r * gridSize + c]!;
        const hr = halfRoi[r * gridSize + c]!;

        // Clamp ROI to image; sample whenever the clamped region has area
        const x0 = Math.trunc(Math.max(0, cx - hr));
        const y0 = Math.trunc(Math.max(0, cy - hr));
        const x1 = Math.trunc(Math.min(DST_SIZE, cx + hr));
        const y1 = Math.trunc(Math.min(DST_SIZE, cy + hr));

        const out = (r * gridCols + c) * 3;
        if (x1 > x0 && y1 > y0) {
          const width = x1 - x0;
          const linear = new Float64Array((y1 - y0) * width * 3);
          for (let y = y0; y < y1; y++) {
            for (let k = 0; k < width * 3; k++) {
              linear[(y - y0) * width * 3 + k] = SRGB_TO_LINEAR[warped.data[(y * DST_SIZE + x0) * 3 + k]!]!;
            }
          }
          const avg = mean({ data: linear, shape: [y1 - y0, width, 3] }, [0, 1]) as Float64Array;
          for (let ch = 0; ch < 3; ch++) extracted.data[out + ch] = linearToSrgb(avg[ch]!);
          const drawCx = Math.trunc(Math.min(Math.max(cx, 0), DST_SIZE - 1));
          const drawCy = Math.trunc(Math.min(Math.max(cy, 0), DST_SIZE - 1));
          cv.drawMarker(vis, [drawCx, drawCy], [0, 255, 0], MARKER_CROSS, markerSize, 1);
          cv.rectangle(vis, [x0, y0], [x1, y1], [0, 255, 0], 1);
        }
        extractedCount += 1;
      }
    }
    visImage = vis.toImage<Uint8Array>();
  } finally {
    vis.free();
  }

  // Saved as Keyed JSON
  const rgbFlat: NpyArray = { dtype: "uint8", shape: [totalCells, 3], data: extracted.data.slice(0, totalCells * 3) };
  const metadataMode = (LUTManager.canonicalizeLegacyColorMode(colorMode) as string) || colorMode;
  const metadata = LUTManager.inferDefaultMetadata("lumina_lut", LUT_FILE_PATH, totalCells, metadataMode);
  const stacks = await generateRecipes(colorMode, totalCells, pageChoice, eightColorFullExport);
  if (stacks.shape.length === 2 && stacks.shape[1]! > 0) metadata.max_color_layers = stacks.shape[1]!;
  await saveExtractorLut(lutFilePath(), rgbFlat, stacks, metadata);
  const prev = cv.resize(extracted, [512, 512], INTER_NEAREST);

  await Stats.increment("extractions");

  return [visImage, prev, lutFilePath(), `[OK] Extraction complete: ${gridSize}x${gridSize}, ${totalCells} colors, LUT saved`];
}

/** `"#{:02x}{:02x}{:02x}".format(*rgb)` */
const hexLower = (rgb: ArrayLike<number>) =>
  `#${Array.from({ length: 3 }, (_, i) => rgb[i]!.toString(16).padStart(2, "0")).join("")}`;

/** Rows of a loaded (N, 3) RGB array. */
const rgbRow = (rgb: NpyArray, index: number) =>
  Array.from({ length: 3 }, (_, j) => Number((rgb.data as ArrayLike<number>)[index * 3 + j]));

const lengthOf = (array: NpyArray) => (array.shape.length === 0 ? 0 : array.shape[0]!);

/**
 * `probe_lut_cell`: the color of the LUT cell under a click on the 512 px preview. Returns (HTML, hex, (row, col)).
 */
export async function probeLutCell(
  lutPath: string | null, clickCoords: readonly [number, number],
): Promise<[html: string, hex: string | null, cell: [number, number] | null]> {
  const actualPath = typeof lutPath === "string" && lutPath ? lutPath : lutFilePath();
  if (!actualPath || !(await extractorLutExists(actualPath))) return ["[WARNING] No LUT data", null, null];
  let rgb: NpyArray;
  try {
    ({ rgb } = await loadExtractorLut(actualPath));
  } catch (error) {
    rethrowSiteErrors(error);
    if (error instanceof OSError || error instanceof ValueError || error instanceof KeyError) {
      return ["[WARNING] 数据损坏", null, null];
    }
    throw error;
  }
  const n = lengthOf(rgb);
  if (n === 0) return ["[WARNING] No LUT data", null, null];

  // The 2-D grid size from the 1-D rgb array.
  let side = Math.trunc(Math.sqrt(n));
  if (side * side !== n) side = Math.ceil(Math.sqrt(n));
  const lutWidth = side;
  const lutHeight = side;

  const [x, y] = clickCoords;
  const scale = 512 / lutWidth;
  const c = Math.min(Math.max(Math.trunc(x / scale), 0), lutWidth - 1);
  const r = Math.min(Math.max(Math.trunc(y / scale), 0), lutHeight - 1);

  const idx = r * lutWidth + c;
  if (idx >= n) return ["[WARNING] 索引超出范围", null, null];

  const hexC = hexLower(rgbRow(rgb, idx));
  const html = `
    <div style='background:#1a1a2e; padding:10px; border-radius:8px; color:white;'>
        <b>行 ${r + 1} / 列 ${c + 1}</b><br>
        <div style='background:${hexC}; width:60px; height:30px; border:2px solid white;\u0020
             display:inline-block; vertical-align:middle; border-radius:4px;'></div>
        <span style='margin-left:10px; font-family:monospace;'>${hexC}</span>
    </div>
    `;
  return [html, hexC, [r, c]];
}

/** Python `int(x, 16)` of a slice, as a number. */
const hexByte = (text: string) => Number(pyInt(text, 16));

/** NumPy's assignment of Python ints to a uint8 row. */
function checkUint8(values: number[]): void {
  for (const value of values) {
    if (value < 0 || value > 255) throw new OverflowError(`Python integer ${value} out of bounds for uint8`);
  }
}

export interface ManualFixOptions {
  coord?: readonly [number, number] | null;
  colorInput?: unknown;
  lutPath?: string | null;
  rowIndex?: number | null;
  pageLayout?: LutCardPage | null;
}

const reprCoord = (coord: readonly [number, number] | null | undefined) =>
  coord === null || coord === undefined ? "None" : `(${coord[0]}, ${coord[1]})`;

/** `manual_fix_cell`: set one cell color of the LUT. Returns (preview, status). */
export async function manualFixCell(options: ManualFixOptions): Promise<[preview: Image | null, status: string]> {
  const { coord = null, colorInput = null, lutPath = null, rowIndex = null, pageLayout = null } = options;
  const actualPath = typeof lutPath === "string" && lutPath ? lutPath : lutFilePath();

  const exists = await extractorLutExists(actualPath);
  if ((coord === null && rowIndex === null) || !actualPath || !exists) {
    log.info(`Error: coord=${reprCoord(coord)}, row_index=${rowIndex}, actual_path=${actualPath}, exists=${exists ? "True" : "False"}`);
    return [null, "[WARNING] 错误"];
  }

  try {
    log.info(`Loading LUT from: ${actualPath}`);
    const loaded = await loadExtractorLut(actualPath);
    const { metadata } = loaded;
    let { stacks } = loaded;
    const n = lengthOf(loaded.rgb);
    const rgbData = Uint8Array.from(loaded.rgb.data as ArrayLike<number>);
    const rgb: NpyArray = { dtype: "uint8", shape: [n, 3], data: rgbData };
    const colorModeOf = () => (typeof metadata.color_mode === "string" ? metadata.color_mode : "") || "";
    let localLayout: LutCardLayout | null = null;
    if (pageLayout !== null) {
      localLayout = n <= pageLayout.capacity
        ? localizePageLayout(pageLayout, n)
        : new LutCardLayout(colorModeOf(), n, [pageLayout]);
    }

    let idx: number;
    let r: number;
    let c: number;
    if (rowIndex !== null) {
      idx = Math.trunc(rowIndex);
      if (idx < 0) return [null, "[WARNING] 索引超出范围"];
      if (localLayout !== null) {
        let cell;
        try {
          cell = cellForRowIndex(localLayout, idx);
        } catch (error) {
          if (error instanceof ValueError) return [null, "[WARNING] 索引超出范围"];
          throw error;
        }
        [r, c] = [cell.data_row, cell.data_col];
      } else {
        const side = Math.ceil(Math.sqrt(Math.max(n, 1)));
        [r, c] = [Math.floor(idx / side), idx % side];
      }
    } else {
      if (coord === null) return [null, "[WARNING] 错误"];
      [r, c] = coord;
      const layout = localLayout ?? resolveLutLayout(colorModeOf(), n);
      const idxValue = rowIndexForCell(layout, 0, Math.trunc(r), Math.trunc(c));
      if (idxValue === null) return [null, "[WARNING] 索引超出范围"];
      idx = idxValue;
    }
    if (idx >= n) return [null, "[WARNING] 索引超出范围"];

    log.info(`Fixing cell (${r}, ${c}), idx=${idx}`);
    let newColor = [0, 0, 0];
    const colorStr = String(colorInput);
    if (colorStr.startsWith("rgb")) {
      const clean = colorStr.replaceAll("rgb", "").replaceAll("a", "").replaceAll("(", "").replaceAll(")", "");
      const parts = clean.split(",");
      if (parts.length >= 3) newColor = parts.slice(0, 3).map((part) => Number(pyInt(pyFloatFromString(pyStrip(part)))));
    } else {
      const hexS = colorStr.startsWith("#") ? pyStripLeft(colorStr, "#") : colorStr;
      const chars = Array.from(hexS);
      newColor = [0, 2, 4].map((i) => hexByte(chars.slice(i, i + 2).join("")));
    }

    log.info(`Old color: [${rgbRow(rgb, idx).join(" ")}], New color: [${newColor.join(", ")}]`);
    checkUint8(newColor);
    rgbData.set(newColor, idx * 3);

    if (stacks === null) stacks = { dtype: "int32", shape: [n, 0], data: new Int32Array(0) };
    await saveExtractorLut(actualPath, rgb, stacks, metadata);
    log.info(`Saved to: ${actualPath}`);

    // For 8-color mode: also save to the assets page file.
    // The file name, not the encoded storage path.
    const fileName = logicalName(actualPath);
    if (fileName.includes("temp_8c_page_")) {
      const match = /temp_8c_page_(\d+)\.(npy|json)/.exec(fileName);
      if (match) {
        const assetsPath = joinDir(assetsDir(), `temp_8c_page_${match[1]}.json`);
        if (actualPath !== assetsPath) {
          await saveExtractorLut(assetsPath, rgb, stacks, metadata);
          log.info(`Also saved to assets: ${assetsPath}`);
        }
      }
    }

    // The 1-D rgb as a 2-D grid for the preview.
    let lut2d: Image;
    if (localLayout !== null) {
      const page = localLayout.pages[0]!;
      lut2d = { data: new Uint8Array(page.data_rows * page.data_cols * 3), height: page.data_rows, width: page.data_cols, channels: 3 };
      const end = Math.min(page.start_index + page.item_count, n);
      const pageRgb = rgbData.subarray(Math.min(page.start_index, n) * 3, end * 3);
      lut2d.data.set(pageRgb);
    } else {
      const layout = resolveLutLayout(colorModeOf(), n);
      const page = layout.pages[0]!;
      if (n <= page.capacity) {
        lut2d = { data: new Uint8Array(page.data_rows * page.data_cols * 3), height: page.data_rows, width: page.data_cols, channels: 3 };
        lut2d.data.set(rgbData.subarray(0, n * 3));
      } else {
        const side = Math.ceil(Math.sqrt(Math.max(n, 1)));
        lut2d = n >= side * side
          ? { data: rgbData.slice(0, side * side * 3), height: side, width: side, channels: 3 }
          : { data: rgbData.slice(), height: n, width: 1, channels: 3 };
      }
    }
    const preview = (await nativeOpenCV()).resize(lut2d, [512, 512], INTER_NEAREST);
    log.info(`Preview shape: (${preview.height}, ${preview.width}, 3)`);
    return [preview, "[OK] Cell updated"];
  } catch (error) {
    rethrowSiteErrors(error);
    if (error instanceof PyTypeError || error instanceof ValueError) {
      log.warning("Manual fix failed due to invalid input", {
        event: "core_extractor_manual_fix_validation_failed", ...errorFields(error),
      });
      return [null, `[ERROR] 格式错误: ${String(colorInput)}`];
    }
    if (isExtractorHandledError(error)) {
      throw new CoreProcessingError(
        `manual_fix_cell failed for path=${actualPath}, coord=${reprCoord(coord)}: ${error.message}`,
      );
    }
    throw error;
  }
}

/** `str.lstrip(chars)` */
function pyStripLeft(value: string, chars: string): string {
  let start = 0;
  while (start < value.length && chars.includes(value[start]!)) start += 1;
  return value.slice(start);
}
