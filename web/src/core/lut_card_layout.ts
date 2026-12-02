// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_card_layout.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Shared LUT card layout mapping utilities: calibration-card page dimensions and the row-major row-index
 * mapping used by generation, extraction and recipe lookup. Field names are the Python ones, so the
 * `to_dict` results keep their JSON keys.
 */
import { IndexError, ValueError } from "../engine/errors";
import { pyInt, pyStr } from "../lib/py_builtins";

export const EIGHT_COLOR_PAGE_CAPACITY = 1369;
export const EIGHT_COLOR_FULL_TOTAL_RECIPES = 8 ** 5;

export interface LutCardPageFields {
  page_index: number;
  page_label: string;
  card_index: number;
  card_label: string;
  start_index: number;
  item_count: number;
  data_rows: number;
  data_cols: number;
  padding: number;
  physical_rows: number;
  physical_cols: number;
}

/** One physical or virtual LUT card page. */
export class LutCardPage implements LutCardPageFields {
  readonly page_index: number;
  readonly page_label: string;
  readonly card_index: number;
  readonly card_label: string;
  readonly start_index: number;
  readonly item_count: number;
  readonly data_rows: number;
  readonly data_cols: number;
  readonly padding: number;
  readonly physical_rows: number;
  readonly physical_cols: number;

  constructor(fields: LutCardPageFields) {
    this.page_index = fields.page_index;
    this.page_label = fields.page_label;
    this.card_index = fields.card_index;
    this.card_label = fields.card_label;
    this.start_index = fields.start_index;
    this.item_count = fields.item_count;
    this.data_rows = fields.data_rows;
    this.data_cols = fields.data_cols;
    this.padding = fields.padding;
    this.physical_rows = fields.physical_rows;
    this.physical_cols = fields.physical_cols;
  }

  get capacity(): number {
    return this.data_rows * this.data_cols;
  }

  get grid_size(): number {
    return this.data_cols;
  }

  to_dict(): LutCardPageFields {
    return {
      page_index: this.page_index, page_label: this.page_label, card_index: this.card_index,
      card_label: this.card_label, start_index: this.start_index, item_count: this.item_count,
      data_rows: this.data_rows, data_cols: this.data_cols, padding: this.padding,
      physical_rows: this.physical_rows, physical_cols: this.physical_cols,
    };
  }
}

/** Resolved LUT layout containing all pages/cards. */
export class LutCardLayout {
  constructor(
    readonly color_mode: string,
    readonly total_count: number,
    readonly pages: readonly LutCardPage[],
  ) {}

  to_dict(): { color_mode: string; total_count: number; pages: LutCardPageFields[] } {
    return {
      color_mode: this.color_mode,
      total_count: this.total_count,
      pages: this.pages.map((page) => page.to_dict()),
    };
  }
}

export interface LutCardCellCoordinate {
  card_index: number;
  card_label: string;
  page_index: number;
  page_label: string;
  grid_size: number;
  data_rows: number;
  data_cols: number;
  row: number;
  col: number;
  data_row: number;
  data_col: number;
  display_row: number;
  display_col: number;
  physical_row: number;
  physical_col: number;
  row_index: number;
}

export interface LutCardNeighborhoodCell {
  card_index: number | null;
  card_label: string | null;
  page_index: number | null;
  page_label: string | null;
  grid_size: number | null;
  data_rows: number | null;
  data_cols: number | null;
  row: number | null;
  col: number | null;
  data_row: number | null;
  data_col: number | null;
  display_row: number | null;
  display_col: number | null;
  physical_row: number | null;
  physical_col: number | null;
  row_index: number | null;
  rgb: [number, number, number] | null;
  hex: string | null;
  is_match: boolean;
}

function parsePageNumber(page: unknown, defaultNumber = 1): number {
  const match = /(\p{Nd}+)/u.exec(pyStr(page));
  if (match === null) return defaultNumber;
  const pageNumber = Number(pyInt(match[1]));
  return pageNumber >= 1 ? pageNumber : defaultNumber;
}

function makePage(fields: {
  page_index: number;
  page_label: string;
  card_label: string;
  start_index: number;
  item_count: number;
  data_rows: number;
  data_cols: number;
  padding?: number;
}): LutCardPage {
  const padding = fields.padding ?? 1;
  return new LutCardPage({
    page_index: fields.page_index,
    page_label: fields.page_label,
    card_index: fields.page_index,
    card_label: fields.card_label,
    start_index: fields.start_index,
    item_count: fields.item_count,
    data_rows: fields.data_rows,
    data_cols: fields.data_cols,
    padding,
    physical_rows: fields.data_rows + padding * 2,
    physical_cols: fields.data_cols + padding * 2,
  });
}

function squarePage(totalCount: number): LutCardPage {
  const gridSize = Math.ceil(Math.sqrt(Math.max(totalCount, 1)));
  return makePage({
    page_index: 0, page_label: "1", card_label: "1", start_index: 0,
    item_count: Math.max(totalCount, 0), data_rows: gridSize, data_cols: gridSize, padding: 0,
  });
}

function full8colorPages(totalCount: number): LutCardPage[] {
  const totalPages = Math.ceil(totalCount / EIGHT_COLOR_PAGE_CAPACITY);
  const pages: LutCardPage[] = [];
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
    const startIndex = pageIndex * EIGHT_COLOR_PAGE_CAPACITY;
    pages.push(makePage({
      page_index: pageIndex,
      page_label: String(pageIndex + 1),
      card_label: String(pageIndex + 1),
      start_index: startIndex,
      item_count: Math.min(EIGHT_COLOR_PAGE_CAPACITY, totalCount - startIndex),
      data_rows: 37,
      data_cols: 37,
    }));
  }
  return pages;
}

/** The canonical card layout for a LUT row count. */
export function resolveLutLayout(colorMode: string | null, totalCount: number): LutCardLayout {
  const count = Math.trunc(totalCount);
  const mode = colorMode || "";
  if (count < 0) throw new ValueError("total_count must be non-negative");

  let pages: LutCardPage[];
  if (count === 32) {
    pages = [makePage({
      page_index: 0, page_label: "1", card_label: "1", start_index: 0, item_count: 32, data_rows: 6, data_cols: 6,
    })];
  } else if (count === 1024) {
    const padding = mode.includes("5-Color Extended") ? 4 : 1;
    pages = [makePage({
      page_index: 0, page_label: "1", card_label: "1", start_index: 0, item_count: 1024,
      data_rows: 32, data_cols: 32, padding,
    })];
  } else if (count === 1296) {
    pages = [makePage({
      page_index: 0, page_label: "1", card_label: "1", start_index: 0, item_count: 1296,
      data_rows: 36, data_cols: 36,
    })];
  } else if (count === 2468) {
    pages = [
      makePage({
        page_index: 0, page_label: "1", card_label: "1", start_index: 0, item_count: 1024,
        data_rows: 32, data_cols: 32, padding: 4,
      }),
      makePage({
        page_index: 1, page_label: "2", card_label: "2", start_index: 1024, item_count: 1444,
        data_rows: 38, data_cols: 38,
      }),
    ];
  } else if (count === 2738) {
    pages = [
      makePage({
        page_index: 0, page_label: "A", card_label: "A", start_index: 0, item_count: EIGHT_COLOR_PAGE_CAPACITY,
        data_rows: 37, data_cols: 37,
      }),
      makePage({
        page_index: 1, page_label: "B", card_label: "B", start_index: EIGHT_COLOR_PAGE_CAPACITY,
        item_count: EIGHT_COLOR_PAGE_CAPACITY, data_rows: 37, data_cols: 37,
      }),
    ];
  } else if (count === EIGHT_COLOR_FULL_TOTAL_RECIPES) {
    pages = full8colorPages(count);
  } else {
    pages = [squarePage(count)];
  }
  return new LutCardLayout(mode, count, pages);
}

/** The whole-LUT row count for extraction mode selection. */
export function inferTotalCountForExtraction(colorMode: string, eightColorFullExport = false): number {
  const mode = String(colorMode);
  if (mode === "BW (Black & White)" || mode === "BW") return 32;
  if (mode.includes("8-Color")) return eightColorFullExport ? EIGHT_COLOR_FULL_TOTAL_RECIPES : 2738;
  if (mode.includes("6-Color")) return 1296;
  if (mode.includes("5-Color Extended")) return 2468;
  return 1024;
}

/** The physical extraction page for a mode/page selection. */
export function resolveExtractionPageLayout(
  colorMode: string,
  totalCount: number | null = null,
  options: { page?: unknown; eightColorFullExport?: boolean } = {},
): LutCardPage {
  const { page = "Page 1", eightColorFullExport = false } = options;
  const resolvedTotal = totalCount === null
    ? inferTotalCountForExtraction(colorMode, eightColorFullExport)
    : Math.trunc(totalCount);
  const layout = resolveLutLayout(colorMode, resolvedTotal);
  const pageNumber = parsePageNumber(page);
  const pageIndex = Math.min(Math.max(pageNumber - 1, 0), layout.pages.length - 1);
  return layout.pages[pageIndex];
}

/** A one-page layout whose row indexes are local to that page file. */
export function localizePageLayout(page: LutCardPage, itemCount: number | null = null): LutCardLayout {
  const localPage = new LutCardPage({
    page_index: page.page_index,
    page_label: page.page_label,
    card_index: 0,
    card_label: page.card_label,
    start_index: 0,
    item_count: itemCount === null ? page.item_count : Math.trunc(itemCount),
    data_rows: page.data_rows,
    data_cols: page.data_cols,
    padding: page.padding,
    physical_rows: page.physical_rows,
    physical_cols: page.physical_cols,
  });
  return new LutCardLayout("", localPage.item_count, [localPage]);
}

function pageForCard(layout: LutCardLayout, cardIndex: number): LutCardPage {
  for (const page of layout.pages) if (page.card_index === cardIndex) return page;
  throw new ValueError(`Card index ${cardIndex} is outside LUT card range`);
}

function coordinateFromPage(page: LutCardPage, dataRow: number, dataCol: number): LutCardCellCoordinate {
  const localIndex = dataRow * page.data_cols + dataCol;
  return {
    card_index: page.card_index,
    card_label: page.card_label,
    page_index: page.page_index,
    page_label: page.page_label,
    grid_size: page.grid_size,
    data_rows: page.data_rows,
    data_cols: page.data_cols,
    row: dataRow,
    col: dataCol,
    data_row: dataRow,
    data_col: dataCol,
    display_row: dataRow + 1,
    display_col: dataCol + 1,
    physical_row: dataRow + page.padding,
    physical_col: dataCol + page.padding,
    row_index: page.start_index + localIndex,
  };
}

/** Map a global LUT row index to a resolved card coordinate. */
export function cellForRowIndex(layout: LutCardLayout, rowIndex: number): LutCardCellCoordinate {
  const idx = Math.trunc(rowIndex);
  for (const page of layout.pages) {
    const localIndex = idx - page.start_index;
    if (0 <= localIndex && localIndex < page.item_count) {
      return coordinateFromPage(page, Math.floor(localIndex / page.data_cols), localIndex % page.data_cols);
    }
  }
  throw new ValueError(`Row index ${rowIndex} is outside LUT card range`);
}

/** Map a card data coordinate back to a valid global row index. */
export function rowIndexForCell(layout: LutCardLayout, cardIndex: number, dataRow: number, dataCol: number): number | null {
  const page = pageForCard(layout, Math.trunc(cardIndex));
  const row = Math.trunc(dataRow);
  const col = Math.trunc(dataCol);
  if (row < 0 || col < 0 || row >= page.data_rows || col >= page.data_cols) return null;
  const localIndex = row * page.data_cols + col;
  if (localIndex >= page.item_count) return null;
  return page.start_index + localIndex;
}

/** Resolve an image-relative click point (normalized to the LUT image content) to a valid LUT cell. */
export function cellFromNormalizedPoint(
  layout: LutCardLayout,
  options: { card_index: number; x: number; y: number },
): LutCardCellCoordinate | null {
  const { card_index: cardIndex, x, y } = options;
  if (!(0.0 <= x && x < 1.0 && 0.0 <= y && y < 1.0)) return null;
  const page = pageForCard(layout, Math.trunc(cardIndex));
  const dataCol = Math.min(Math.trunc(x * page.data_cols), page.data_cols - 1);
  const dataRow = Math.min(Math.trunc(y * page.data_rows), page.data_rows - 1);
  const rowIndex = rowIndexForCell(layout, page.card_index, dataRow, dataCol);
  if (rowIndex === null) return null;
  return cellForRowIndex(layout, rowIndex);
}

/** Normalized overlay bounds for a resolved LUT cell. */
export function overlayBboxForCell(cell: LutCardCellCoordinate): { left: number; top: number; width: number; height: number } {
  return {
    left: cell.data_col / cell.data_cols,
    top: cell.data_row / cell.data_rows,
    width: 1.0 / cell.data_cols,
    height: 1.0 / cell.data_rows,
  };
}

/** `f"{n:02X}"` */
function hex02(value: number): string {
  const sign = value < 0 ? "-" : "";
  return sign + Math.abs(value).toString(16).toUpperCase().padStart(2 - sign.length, "0");
}

export function rgbToHex(rgb: ArrayLike<number>): string {
  const [r, g, b] = [Math.trunc(rgb[0]), Math.trunc(rgb[1]), Math.trunc(rgb[2])];
  return `#${hex02(r)}${hex02(g)}${hex02(b)}`;
}

function emptyNeighborhoodCell(): LutCardNeighborhoodCell {
  return {
    card_index: null, card_label: null, page_index: null, page_label: null, grid_size: null,
    data_rows: null, data_cols: null, row: null, col: null, data_row: null, data_col: null,
    display_row: null, display_col: null, physical_row: null, physical_col: null, row_index: null,
    rgb: null, hex: null, is_match: false,
  };
}

/** A row-major neighborhood around a resolved LUT coordinate. */
export function buildNeighborhood(
  layout: LutCardLayout,
  lutRgb: ArrayLike<ArrayLike<number>>,
  coordinate: LutCardCellCoordinate,
  options: { match_row_index: number; radius: number },
): LutCardNeighborhoodCell[][] {
  const page = pageForCard(layout, coordinate.card_index);
  const rows: LutCardNeighborhoodCell[][] = [];
  const radiusValue = Math.max(0, Math.trunc(options.radius));
  for (let dataRow = coordinate.data_row - radiusValue; dataRow < coordinate.data_row + radiusValue + 1; dataRow += 1) {
    const cells: LutCardNeighborhoodCell[] = [];
    for (let dataCol = coordinate.data_col - radiusValue; dataCol < coordinate.data_col + radiusValue + 1; dataCol += 1) {
      const rowIndex = rowIndexForCell(layout, page.card_index, dataRow, dataCol);
      if (rowIndex === null) {
        cells.push(emptyNeighborhoodCell());
        continue;
      }
      const source = lutRgb[rowIndex];
      if (source === undefined) throw new IndexError("index out of range");
      const rgb: [number, number, number] = Array.from(source, (v) => Math.trunc(v)) as [number, number, number];
      const cell = cellForRowIndex(layout, rowIndex);
      cells.push({
        card_index: cell.card_index, card_label: cell.card_label, page_index: cell.page_index,
        page_label: cell.page_label, grid_size: cell.grid_size, data_rows: cell.data_rows,
        data_cols: cell.data_cols, row: cell.row, col: cell.col, data_row: cell.data_row,
        data_col: cell.data_col, display_row: cell.display_row, display_col: cell.display_col,
        physical_row: cell.physical_row, physical_col: cell.physical_col, row_index: rowIndex,
        rgb, hex: rgbToHex(rgb), is_match: rowIndex === Math.trunc(options.match_row_index),
      });
    }
    rows.push(cells);
  }
  return rows;
}
