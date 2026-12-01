// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/filament_display.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Small public identity and color previews shared by archives and catalogs. JSON values follow
 * `lib/python_json.ts`: integers are numbers or bigints, floats with an integral value are `PyFloat`.
 */
import { ValueError } from "../engine/errors";
import { pyRoundInt } from "../lib/py_builtins";
import { PyFloat, toNumber } from "../lib/python_json";
import { publishedLutBoard } from "./lut_board_preview";
import { normalizeAttribution } from "./resource_attribution";
import { type Dict, get, hasKey, isDict, isPyInt, pyStrip, setKey } from "./single_stage/python_support";
import { urlsplit } from "../lib/python_url";

/** `type(value) in (int, float)` (a bool is neither). */
function isIntOrFloat(value: unknown): value is number | bigint | PyFloat {
  return typeof value === "bigint" || typeof value === "number" || value instanceof PyFloat;
}

/** `type(value) is int and 0 <= value <= 255` */
function isByte(value: unknown): value is number | bigint {
  return isPyInt(value) && value >= 0 && value <= 255;
}

function previewRgb(value: unknown, bgr = false): number[] | null {
  if (isDict(value)) {
    for (const key of ["hex_color", "hex", "rgb", "bgr"]) {
      if (hasKey(value, key)) {
        value = value[key];
        bgr = key === "bgr";
        break;
      }
    }
  }
  if (typeof value === "string" && /^#?[0-9a-fA-F]{6}$/.test(value)) {
    const raw = value.startsWith("#") ? value.slice(1) : value;
    return [0, 2, 4].map((i) => Number.parseInt(raw.slice(i, i + 2), 16));
  }
  if (Array.isArray(value) && value.length === 3 && value.every(isByte)) {
    const colors = value.map((c) => Number(c));
    return bgr ? colors.reverse() : colors;
  }
  return null;
}

/** Choose actual ordered samples, keeping both endpoints. */
export function previewStepIndices(count: number, limit = 18): number[] {
  if (count <= limit) return Array.from({ length: count }, (_, index) => index);
  return Array.from({ length: limit }, (_, index) => pyRoundInt((index * (count - 1)) / (limit - 1)));
}

export function filamentPreview(value: unknown): Dict {
  if (!isDict(value)) return {};
  const result: Dict = { ...publishedLutBoard(get(value, "lut_board_preview")) };
  const swatches = get(value, "preview_swatches");
  if (isDict(swatches)) {
    const black = get(swatches, "black");
    const white = get(swatches, "white");
    if (Array.isArray(black) && Array.isArray(white) && white.length === black.length && black.length >= 2) {
      const sample = previewStepIndices(black.length);
      const blackRgb = sample.map((index) => previewRgb(black[index]));
      const whiteRgb = sample.map((index) => previewRgb(white[index]));
      const source = get(swatches, "source");
      if ((source === "measured" || source === "model") && !blackRgb.includes(null) && !whiteRgb.includes(null)) {
        result.preview_swatches = { source, black: blackRgb, white: whiteRgb };
        const depth = get(swatches, "board_thickness_mm");
        if (isIntOrFloat(depth) && 0 < toNumber(depth) && toNumber(depth) <= 34) {
          result.preview_swatches.board_thickness_mm = depth;
        }
      }
    }
  }
  let palette: unknown = get(value, "palette_rgb");
  let bgr = false;
  if (!Array.isArray(palette)) {
    palette = get(value, "palette_bgr");
    bgr = Array.isArray(palette);
  }
  if (!Array.isArray(palette)) {
    palette = hasKey(value, "palette") ? value.palette : get(value, "channels");
    const order = get(value, "ordered_channels");
    if (Array.isArray(order)) {
      const slots = palette;
      palette = order.map((slot) =>
        typeof slot === "string" && isDict(slots) ? (hasKey(slots, slot) ? slots[slot] : slot) : slot);
    } else if (isDict(palette)) {
      palette = Object.values(palette);
    }
  }
  if (Array.isArray(palette) && palette.length > 0) {
    const colors = previewStepIndices(palette.length, 16).map((index) => previewRgb(palette[index], bgr));
    if (!colors.includes(null)) result.palette_rgb = colors;
  }
  return result;
}

/** Project fields already in a public catalog entry. Never open its package. */
export function catalogThumbnailMetadata(item: Dict): Dict {
  const row: Dict = {};
  for (const [key, data] of Object.entries(item)) setKey(row, key, data);
  const projected = filamentPreview(item);
  const previewFields = ["preview_swatches", "palette_rgb", "lut_board_preview"];
  for (const key of previewFields) delete row[key];
  for (const key of ["card_metadata", "compatibility", "display"]) {
    const block = get(row, key);
    if (!isDict(block)) continue;
    Object.assign(projected, filamentPreview(block));
    if (previewFields.some((field) => hasKey(block, field))) {
      const kept: Dict = {};
      for (const [field, data] of Object.entries(block)) if (!previewFields.includes(field)) setKey(kept, field, data);
      row[key] = kept;
    }
  }
  if (Object.keys(projected).length > 0) {
    const display = get(row, "display");
    row.display = { ...(isDict(display) ? display : {}), ...projected };
  }
  return row;
}

/** Keep public link fields only; credentials and non-web schemes never leave the archive. */
function purchaseLinks(value: unknown): Dict[] {
  const result: Dict[] = [];
  if (!Array.isArray(value)) return result;
  for (const row of value) {
    if (!isDict(row) || typeof get(row, "url") !== "string") continue;
    const url = pyStrip(row.url);
    try {
      const parsed = urlsplit(url);
      if (!["http", "https"].includes(parsed.scheme) || !parsed.hostname || parsed.username || parsed.password) continue;
    } catch (error) {
      if (error instanceof ValueError) continue;
      throw error;
    }
    const link: Dict = {};
    for (const key of ["url", "label", "market"]) {
      const text = get(row, key);
      if (typeof text === "string") link[key] = pyStrip(text);
    }
    result.push(link);
    if (result.length === 8) break;
  }
  return result;
}

const KEYS = [
  "brand", "manufacturer", "vendor", "material_name", "name", "display_name", "lut_name", "title",
  "material_type", "color_name", "market_names", "localized_names", "aliases",
  "sku", "color_code", "fila_color_code", "brand_identity",
  "series", "description", "contributor_name", "author", "license", "original_name",
  "purchase_links", "product_url", "purchase_url",
];

/** Project catalog display metadata without copying archive paths or calibration payloads. */
export function filamentDisplay(value: unknown): Dict {
  if (!isDict(value)) return {};
  const result: Dict = {};
  for (const key of KEYS) if (hasKey(value, key)) result[key] = value[key];
  Object.assign(result, filamentPreview(value));
  if (hasKey(value, "attribution")) {
    try {
      result.attribution = normalizeAttribution(value.attribution);
    } catch (error) {
      // Older malformed metadata cannot break local browsing.
      if (!(error instanceof ValueError)) throw error;
    }
  }
  if (hasKey(result, "purchase_links")) result.purchase_links = purchaseLinks(result.purchase_links);
  const filaments = get(value, "filaments");
  if (Array.isArray(filaments) && filaments.length > 0 && filaments.length <= 16) {
    const slotKeys = [...KEYS, "slot", "material_id", "revision_id", "color_hex", "rgb"];
    result.filaments = filaments.filter(isDict).map((row) => {
      const slot: Dict = {};
      for (const key of slotKeys) {
        if (hasKey(row, key)) slot[key] = key === "purchase_links" ? purchaseLinks(row[key]) : row[key];
      }
      return slot;
    });
  }
  return result;
}
