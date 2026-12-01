// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_board_preview.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Compact, page-aware artwork for LUT catalogs. Each source RGB row keeps its grid position.
 * `lutBoardPreview` takes the array that `np.asarray(rgb)` would give (`lib/npy.ts`); the PNG pages are
 * written with the Pillow port, so call `await initImageCodec()` once first.
 */
import { PrinterConfig } from "../config/printer_config";
import { pyCasefold, pyLower, pyStr } from "../lib/py_builtins";
import { type NpyArray } from "../lib/npy";
import { rint } from "../lib/np_round";
import { Image } from "../lib/pillow_image";
import { encodePng } from "../lib/pillow_png";
import { PyFloat, toNumber } from "../lib/python_json";
import { ColorMode } from "./color_modes";
import {
  EIGHT_COLOR_FULL_TOTAL_RECIPES, EIGHT_COLOR_PAGE_CAPACITY, localizePageLayout, resolveLutLayout,
} from "./lut_card_layout";
import { type Dict, get, hasKey, isDict, isPyInt } from "./single_stage/python_support";

const MAX_SIDE = 48;
const MAX_PAGES = Math.ceil(EIGHT_COLOR_FULL_TOTAL_RECIPES / EIGHT_COLOR_PAGE_CAPACITY);
const PNG_HEADER = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52);

/** `type(value) is int`, as a number (a bigint is far out of every range checked here). */
function intValue(value: unknown): number | null {
  return isPyInt(value) ? Number(value) : null;
}

/** `type(value) in (int, float)` */
function numericValue(value: unknown): number | null {
  return typeof value === "number" || typeof value === "bigint" || value instanceof PyFloat ? toNumber(value) : null;
}

function blockFraction(metadata: Dict): number {
  /** The same voxel rounding as the calibration print generator. */
  const voxels = (value: unknown, defaultMm: number): number => {
    let number = numericValue(value);
    if (number === null || !(0 < number && number <= 100)) number = defaultMm;
    return Math.max(1, Math.trunc(number / PrinterConfig.NOZZLE_WIDTH));
  };

  const block = voxels(hasKey(metadata, "block_size_mm") ? metadata.block_size_mm : get(metadata, "block_size"), 5.0);
  const gap = voxels(hasKey(metadata, "gap_mm") ? metadata.gap_mm : get(metadata, "gap"), 0.84);
  return block / (block + gap);
}

/** `np.linspace(0, stop, num).round().astype(int)` */
function linspaceIndices(stop: number, num: number): number[] {
  if (num === 1) return [0];
  const step = stop / (num - 1);
  const result = Array.from({ length: num }, (_, index) => rint(index * step));
  result[num - 1] = rint(stop);
  return result;
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(text);
}

function pagePixels(rgb: Uint8Array, rows: number, cols: number): string {
  // The standard boards fit pixel-for-cell. Only virtual grids from larger custom LUTs are subsampled,
  // using actual positions rather than blended colors.
  const y = linspaceIndices(rows - 1, Math.min(rows, MAX_SIDE));
  const x = linspaceIndices(cols - 1, Math.min(cols, MAX_SIDE));
  const length = rgb.length / 3;
  const pixels = new Uint8Array(y.length * x.length * 4);
  let offset = 0;
  for (const row of y) {
    for (const col of x) {
      const index = row * cols + col;
      if (index < length) {
        pixels.set(rgb.subarray(index * 3, index * 3 + 3), offset);
        pixels[offset + 3] = 255;
      }
      offset += 4;
    }
  }
  const image = Image.fromArray({ data: pixels, width: x.length, height: y.length, channels: 4 });
  return base64(encodePng(image, { compressLevel: 3 }));
}

/** The values of `np.asarray(rgb)` as a flat uint8 array, or null where upstream returns `{}`. */
function colorBytes(array: NpyArray): Uint8Array | null {
  const kind = ({
    uint8: "u", uint16: "u", uint32: "u", uint64: "u", int8: "i", int16: "i", int32: "i", int64: "i",
    float16: "f", float32: "f", float64: "f",
  } as Record<string, string | undefined>)[array.dtype];
  const { shape } = array;
  const data = array.data as ArrayLike<number | bigint>;
  if (!data.length || data.length % 3 || kind === undefined || (shape.length > 1 && shape[shape.length - 1] !== 3)) {
    return null;
  }
  if (array.dtype === "uint8") return array.data as Uint8Array;
  const values = Array.from(data, Number);
  // `np.isfinite(colors).all() and colors.min() >= 0 and colors.max() <= 255`
  if (!values.every((value) => Number.isFinite(value) && value >= 0 && value <= 255)) return null;
  return Uint8Array.from(values, Math.trunc);
}

export function lutBoardPreview(rgb: NpyArray, mode: string | null, metadata: Dict): Dict {
  let colors = colorBytes(rgb);
  if (colors === null) return {};
  const modeName = mode || "";
  const descriptor = ColorMode.fromName(modeName);
  const isBw = (descriptor !== null && descriptor.n_materials === 2) ||
    ["2-color", "2色"].includes(pyCasefold(modeName));
  // Legacy BW scans saved the whole 6 × 6 window with four zero padding pixels. The printer puts recipes in
  // the first 32 cells only.
  if (isBw && colors.length / 3 === 36 && !colors.subarray(32 * 3).some((value) => value !== 0)) {
    colors = colors.subarray(0, 32 * 3);
  }
  const count = colors.length / 3;
  const isFive = (descriptor !== null && descriptor.name === "5-color-extended") ||
    ["5-color", "5色"].includes(pyLower(modeName));
  let singlePage = intValue(get(metadata, "page_index"));
  let setSize = intValue(get(metadata, "total_pages"));
  let wholeCount = count;
  if (isFive && (count === 1024 || count === 1444)) {
    wholeCount = 2468;
    [singlePage, setSize] = [count === 1024 ? 1 : 2, 2];
  } else if (singlePage !== null && setSize !== null && 1 <= singlePage && singlePage <= setSize &&
      (setSize === 2 || setSize === MAX_PAGES) && descriptor !== null && descriptor.n_materials === 8) {
    wholeCount = setSize === MAX_PAGES ? EIGHT_COLOR_FULL_TOTAL_RECIPES : 2738;
  }
  const layout = resolveLutLayout(mode, wholeCount);
  let pages = layout.pages;
  if (wholeCount !== count) {
    const original = pages[singlePage! - 1];
    if (original.item_count !== count) return {};
    pages = localizePageLayout(original).pages;
  } else {
    setSize = pages.length;
  }

  let family: string;
  if (wholeCount === 2468) family = "five";
  else if (wholeCount === 2738) family = "eight";
  else if (wholeCount === EIGHT_COLOR_FULL_TOTAL_RECIPES) family = "full";
  else if (count === 32 || count === 1024 || count === 1296) family = "board";
  else family = "index";
  const sourceKind = hasKey(metadata, "source_kind") ? pyStr(metadata.source_kind) : "";
  if (pyCasefold(modeName).includes("merged") || sourceKind.startsWith("predictive")) family = "index";
  if (family === "index") {
    const side = Math.ceil(Math.sqrt(count));
    const summary = { number: 1, rows: side, cols: side, padding: 0, count, png: pagePixels(colors, side, side) };
    return { lut_board_preview: { family, set_size: 1, pages: [summary] } };
  }
  const artwork = pages.map((page) => ({
    number: page.page_index + 1, rows: page.data_rows, cols: page.data_cols,
    padding: page.padding, count: page.item_count,
    png: pagePixels(
      colors.subarray(page.start_index * 3, (page.start_index + page.item_count) * 3), page.data_rows, page.data_cols,
    ),
  }));
  return { lut_board_preview: { family, set_size: setSize, block_fraction: blockFraction(metadata), pages: artwork } };
}

/** `int.from_bytes(bytes, "big")` */
function bigEndian(bytes: Uint8Array): number {
  return bytes.reduce((total, byte) => total * 256 + byte, 0);
}

/** `base64.b64decode(text, validate=True)`, or null where it raises `ValueError`. */
function strictBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** Project only bounded embedded PNGs and the geometry needed to display them. */
export function publishedLutBoard(value: unknown): Dict {
  if (!isDict(value) || !["five", "eight", "full", "board", "index"].includes(get(value, "family"))) return {};
  const size = intValue(get(value, "set_size"));
  const pages = get(value, "pages");
  if (size === null || !(1 <= size && size <= MAX_PAGES) || !Array.isArray(pages) ||
      !(1 <= pages.length && pages.length <= size)) {
    return {};
  }
  const result: Dict[] = [];
  let previous = 0;
  for (const page of pages) {
    if (!isDict(page)) return {};
    const fields = ["number", "rows", "cols", "padding", "count"].map((key) => intValue(get(page, key)));
    if (fields.includes(null)) return {};
    const [number, rows, cols, padding, count] = fields as number[];
    if (!(previous < number && number <= size) || !(1 <= rows && rows <= 65536) || !(1 <= cols && cols <= 65536) ||
        !(0 <= padding && padding <= 8) || !(1 <= count && count <= rows * cols)) {
      return {};
    }
    const png = get(page, "png");
    if (typeof png !== "string" || !(32 <= png.length && png.length <= 16384)) return {};
    const header = strictBase64(png)?.subarray(0, 24);
    if (header === undefined) return {};
    if (header.length < 16 || !PNG_HEADER.every((byte, index) => header[index] === byte) ||
        bigEndian(header.subarray(16, 20)) !== Math.min(cols, MAX_SIDE) ||
        bigEndian(header.subarray(20, 24)) !== Math.min(rows, MAX_SIDE)) {
      return {};
    }
    result.push({ number, rows, cols, padding, count, png });
    previous = number;
  }
  const board: Dict = { family: value.family, set_size: size, pages: result };
  const fraction = numericValue(get(value, "block_fraction"));
  if (fraction !== null && 0 < fraction && fraction < 1) board.block_fraction = fraction;
  return { lut_board_preview: board };
}
