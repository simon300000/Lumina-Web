// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_card.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Colour cards from a list of hex colours: an SVG with 12 columns of 60 x 60 swatches on white, 10 px of
 * padding and gaps, and optional hex labels, or the same layout as an RGBA image.
 */

import { getLogger } from "../api/structured_logging.ts";
import { AttributeError, OverflowError, ValueError } from "../engine/errors.ts";
import { writeFile } from "../engine/storage.ts";
import { pyInt, pyTypeName } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";

const log = getLogger("core.color_card");

// Layout constants (matching color_card_36.svg)
export const COLS = 12;
export const SWATCH_SIZE = 60;
export const GAP = 10;
export const PADDING = 10;
/** Space for the hex label below a swatch. */
export const LABEL_HEIGHT = 14;

/** The colours with a leading "#". */
function normalize(hexColors: readonly unknown[]): string[] {
  if (hexColors.length === 0) throw new ValueError("hex_colors must not be empty");
  return hexColors.map((colour) => {
    if (typeof colour !== "string") {
      throw new AttributeError(`'${pyTypeName(colour)}' object has no attribute 'startswith'`);
    }
    return colour.startsWith("#") ? colour : `#${colour}`;
  });
}

/**
 * Write a colour-card SVG to the engine's storage and return its path, in place of upstream's
 * temporary file.
 */
export async function generateColorCardSvg(
  hexColors: readonly unknown[], { showLabels = true }: { showLabels?: boolean } = {},
): Promise<string> {
  const colors = normalize(hexColors);
  const count = colors.length;
  const rows = Math.floor((count + COLS - 1) / COLS);
  const cellHeight = SWATCH_SIZE + (showLabels ? LABEL_HEIGHT : 0);
  const width = PADDING * 2 + COLS * SWATCH_SIZE + (COLS - 1) * GAP;
  const height = PADDING * 2 + rows * cellHeight + (rows - 1) * GAP;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg"',
    `     viewBox="0 0 ${width} ${height}"`,
    `     width="${width}" height="${height}"`,
    '     shape-rendering="crispEdges">',
    `  <rect x="0" y="0" width="${width}" height="${height}" fill="#FFFFFF"/>`,
  ];
  colors.forEach((color, index) => {
    const x = PADDING + (index % COLS) * (SWATCH_SIZE + GAP);
    const y = PADDING + Math.floor(index / COLS) * (cellHeight + GAP);
    // str.upper(): the full Unicode case mapping, as in JavaScript.
    const upper = color.toUpperCase();
    lines.push(`  <rect x="${x}" y="${y}" width="${SWATCH_SIZE}" height="${SWATCH_SIZE}" fill="${upper}"/>`);
    if (showLabels) {
      const labelX = x + Math.floor(SWATCH_SIZE / 2);
      const labelY = y + SWATCH_SIZE + LABEL_HEIGHT - 2;
      lines.push(
        `  <text x="${labelX}" y="${labelY}" text-anchor="middle" font-size="8" font-family="monospace" ` +
        `fill="#333333">${upper}</text>`,
      );
    }
  });
  lines.push("</svg>");
  const path = await writeFile(lines.join("\n"), ".svg");
  log.info("Color card SVG generated", { event: "color_card_svg_generated", color_count: count, rows, svg_path: path });
  return path;
}

/** Python's `int()` of a float. */
function pyIntOfFloat(value: number): number {
  if (Number.isNaN(value)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(value)) throw new OverflowError("cannot convert float infinity to integer");
  return Math.trunc(value);
}

/** `int(h[0:2], 16)` and so on, after removing leading "#". */
function hexToRgb(hex: string): [number, number, number] {
  const points = Array.from(hex.replace(/^#+/, ""));
  return [0, 2, 4].map((at) => Number(pyInt(points.slice(at, at + 2).join(""), 16))) as [number, number, number];
}

/** The colour card as an RGBA image, with the layout of the SVG. */
export function renderColorCardImage(
  hexColors: readonly unknown[], { scale = 2.0 }: { scale?: number } = {},
): ImageArray {
  const colors = normalize(hexColors);
  const rows = Math.floor((colors.length + COLS - 1) / COLS);
  const swatch = pyIntOfFloat(SWATCH_SIZE * scale);
  const gap = pyIntOfFloat(GAP * scale);
  const padding = pyIntOfFloat(PADDING * scale);
  const labelHeight = pyIntOfFloat(LABEL_HEIGHT * scale);
  const cellHeight = swatch + labelHeight;
  const width = padding * 2 + COLS * swatch + (COLS - 1) * gap;
  const height = padding * 2 + rows * cellHeight + (rows - 1) * gap;
  if (width < 0 || height < 0) throw new ValueError("negative dimensions are not allowed");
  const data = new Uint8Array(height * width * 4).fill(255);
  colors.forEach((color, index) => {
    const x0 = padding + (index % COLS) * (swatch + gap);
    const y0 = padding + Math.floor(index / COLS) * (cellHeight + gap);
    const rgb = hexToRgb(color);
    for (const value of rgb) {
      if (value < 0 || value > 255) throw new OverflowError(`Python integer ${value} out of bounds for uint8`);
    }
    const pixel = Uint8Array.of(...rgb, 255);
    // Slices stop at the edges of the image, like NumPy's.
    for (let y = Math.max(0, y0); y < Math.min(height, y0 + swatch); y++) {
      for (let x = Math.max(0, x0); x < Math.min(width, x0 + swatch); x++) data.set(pixel, (y * width + x) * 4);
    }
  });
  return { data, height, width, channels: 4 };
}
