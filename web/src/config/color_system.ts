// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py (ColorSystem) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { pyStrip } from "../lib/py_builtins";

export interface ColorSystemConfig {
  name: string;
  base?: number;
  /** Missing for the 4-colour and 8-colour systems. Upstream then uses 5. */
  layer_count?: number;
  slots: string[];
  /** RGBA by channel number. */
  preview: Record<number, number[]>;
  map: Record<string, number>;
  corner_labels: string[];
  corner_labels_en?: string[];
}

/** Colour systems of the CMYW, RYBW, BW, 5-colour, 6-colour and 8-colour modes. */
export class ColorSystem {
  static readonly CMYW: ColorSystemConfig = {
    name: "CMYW",
    slots: ["White", "Cyan", "Magenta", "Yellow"],
    preview: { 0: [255, 255, 255, 255], 1: [0, 134, 214, 255], 2: [236, 0, 140, 255], 3: [244, 238, 42, 255] },
    map: { White: 0, Cyan: 1, Magenta: 2, Yellow: 3 },
    corner_labels: ["白色 (左上)", "青色 (右上)", "品红 (右下)", "黄色 (左下)"],
    corner_labels_en: ["White (TL)", "Cyan (TR)", "Magenta (BR)", "Yellow (BL)"],
  };

  static readonly RYBW: ColorSystemConfig = {
    name: "RYBW",
    slots: ["White", "Red", "Yellow", "Blue"],
    preview: { 0: [255, 255, 255, 255], 1: [220, 20, 60, 255], 2: [255, 230, 0, 255], 3: [0, 100, 240, 255] },
    map: { White: 0, Red: 1, Yellow: 2, Blue: 3 },
    corner_labels: ["左上", "右上", "右下", "左下"],
    corner_labels_en: ["Top-Left", "Top-Right", "Bottom-Right", "Bottom-Left"],
  };

  static readonly SIX_COLOR: ColorSystemConfig = {
    name: "6-Color",
    base: 6,
    layer_count: 5,
    slots: ["White", "Cyan", "Magenta", "Green", "Yellow", "Black"],
    preview: {
      0: [255, 255, 255, 255],
      1: [0, 134, 214, 255],
      2: [236, 0, 140, 255],
      3: [0, 174, 66, 255],
      4: [244, 238, 42, 255],
      5: [0, 0, 0, 255],
    },
    map: { White: 0, Cyan: 1, Magenta: 2, Green: 3, Yellow: 4, Black: 5 },
    corner_labels: ["白色 (左上)", "青色 (右上)", "品红 (右下)", "黄色 (左下)"],
    corner_labels_en: ["White (TL)", "Cyan (TR)", "Magenta (BR)", "Yellow (BL)"],
  };

  static readonly SIX_COLOR_RYBW: ColorSystemConfig = {
    name: "6-Color (RYBW)",
    base: 6,
    layer_count: 5,
    slots: ["White", "Red", "Yellow", "Blue", "Green", "Black"],
    preview: {
      0: [255, 255, 255, 255],
      1: [220, 20, 60, 255],
      2: [255, 230, 0, 255],
      3: [0, 100, 240, 255],
      4: [0, 174, 66, 255],
      5: [0, 0, 0, 255],
    },
    map: { White: 0, Red: 1, Yellow: 2, Blue: 3, Green: 4, Black: 5 },
    corner_labels: ["白色 (左上)", "红色 (右上)", "蓝色 (右下)", "黄色 (左下)"],
    corner_labels_en: ["White (TL)", "Red (TR)", "Blue (BR)", "Yellow (BL)"],
  };

  static readonly EIGHT_COLOR: ColorSystemConfig = {
    name: "8-Color Max",
    slots: [
      "Slot 1 (White)",
      "Slot 2 (Cyan)",
      "Slot 3 (Magenta)",
      "Slot 4 (Yellow)",
      "Slot 5 (Black)",
      "Slot 6 (Red)",
      "Slot 7 (Deep Blue)",
      "Slot 8 (Green)",
    ],
    preview: {
      0: [255, 255, 255, 255],
      1: [0, 134, 214, 255],
      2: [236, 0, 140, 255],
      3: [244, 238, 42, 255],
      4: [0, 0, 0, 255],
      5: [193, 46, 31, 255],
      6: [10, 41, 137, 255],
      7: [0, 174, 66, 255],
    },
    map: { White: 0, Cyan: 1, Magenta: 2, Yellow: 3, Black: 4, Red: 5, "Deep Blue": 6, Green: 7 },
    corner_labels: ["TL", "TR", "BR", "BL"],
  };

  static readonly BW: ColorSystemConfig = {
    name: "BW",
    base: 2,
    layer_count: 5,
    slots: ["White", "Black"],
    preview: { 0: [255, 255, 255, 255], 1: [0, 0, 0, 255] },
    map: { White: 0, Black: 1 },
    corner_labels: ["白色 (左上)", "黑色 (右上)", "黑色 (右下)", "黑色 (左下)"],
    corner_labels_en: ["White (TL)", "Black (TR)", "Black (BR)", "Black (BL)"],
  };

  static readonly FIVE_COLOR_EXTENDED: ColorSystemConfig = {
    name: "5-Color Extended",
    base: 5,
    layer_count: 6,
    slots: ["White", "Red", "Yellow", "Blue", "Black"],
    preview: {
      0: [255, 255, 255, 255],
      1: [220, 20, 60, 255],
      2: [255, 230, 0, 255],
      3: [0, 100, 240, 255],
      4: [20, 20, 20, 255],
    },
    map: { White: 0, Red: 1, Yellow: 2, Blue: 3, Black: 4 },
    corner_labels: ["白色 (左上)", "红色 (右上)", "蓝色 (右下)", "黄色 (左下)", "黑色 (外层)"],
    corner_labels_en: ["White (TL)", "Red (TR)", "Blue (BR)", "Yellow (BL)", "Black (Outer)"],
  };

  /** Unknown modes and plain "4-Color" use RYBW. */
  static get(mode: string | null): ColorSystemConfig {
    if (mode === null) return ColorSystem.RYBW;
    const upper = pyStrip(mode).toUpperCase();
    const has = (...parts: string[]) => parts.some((part) => upper.includes(part));

    if (has("8-COLOR", "8COLOR")) return ColorSystem.EIGHT_COLOR;
    if (has("6-COLOR", "6COLOR", "RYBWGK", "CMYWGK")) {
      return has("RYBW") ? ColorSystem.SIX_COLOR_RYBW : ColorSystem.SIX_COLOR;
    }
    if (has("4-COLOR", "4COLOR")) return has("CMYW") ? ColorSystem.CMYW : ColorSystem.RYBW;
    if (has("5-COLOR", "5COLOR") && has("EXTENDED")) return ColorSystem.FIVE_COLOR_EXTENDED;
    if (upper === "MERGED") return ColorSystem.EIGHT_COLOR;
    if (has("RYBW")) return ColorSystem.RYBW;
    if (has("CMYW")) return ColorSystem.CMYW;
    if (upper === "BW" || upper === "BW (BLACK & WHITE)") return ColorSystem.BW;
    return ColorSystem.RYBW;
  }
}

// Extractor constants (config.py, after ColorSystem).
export const PHYSICAL_GRID_SIZE = 34;
export const DATA_GRID_SIZE = 32;
export const DST_SIZE = 1000;
export const CELL_SIZE = DST_SIZE / PHYSICAL_GRID_SIZE;
/**
 * Upstream: `OUTPUT_DIR/lumina_lut.json`. Here a name, not a storage path: core/extractor.ts keeps which file of the
 * engine's storage holds it (see `saveExtractorLut`).
 */
export const LUT_FILE_PATH = "output/lumina_lut.json";
