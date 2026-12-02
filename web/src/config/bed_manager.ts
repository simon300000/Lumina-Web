// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py (PREVIEW_SCALE, PREVIEW_MARGIN, BedManager) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { PRINTER_PROFILES } from "./printers";

export const PREVIEW_SCALE = 2;
export const PREVIEW_MARGIN = 30;

/** (label, width_mm, height_mm, printer_id); printer_id is null for the standard sizes. */
export type BedOption = [label: string, widthMm: number, heightMm: number, printerId: string | null];

/**
 * Print bed size manager for preview rendering: standard bed sizes and a canvas scale so that a 400 mm bed
 * is drawn as large as a 180 mm one.
 */
export class BedManager {
  /** (label, width_mm, height_mm) */
  static readonly BEDS: readonly (readonly [string, number, number])[] = [
    ["180×180 mm", 180, 180],
    ["220×220 mm", 220, 220],
    ["256×256 mm", 256, 256],
    ["300×300 mm", 300, 300],
    ["400×400 mm", 400, 400],
  ];

  static readonly DEFAULT_BED = "256×256 mm";

  /** Target canvas pixels (long edge). */
  static readonly _TARGET_CANVAS_PX = 1200;

  /** (label, label) pairs for bed-size selectors. */
  static getChoices(): [string, string][] {
    return BedManager.BEDS.map(([label]) => [label, label]);
  }

  /** (width_mm, height_mm) of a standard label or a printer display name; (256, 256) otherwise. */
  static getBedSize(label: string): [number, number] {
    for (const [name, w, h] of BedManager.BEDS) {
      if (name === label) return [w, h];
    }
    for (const profile of PRINTER_PROFILES.values()) {
      if (profile.displayName === label) return [profile.bedWidth, profile.bedDepth];
    }
    return [256, 256];
  }

  /** The printer models first, then the standard sizes. */
  static getAllBedOptions(): BedOption[] {
    const options: BedOption[] = [];
    for (const profile of PRINTER_PROFILES.values()) {
      options.push([profile.displayName, profile.bedWidth, profile.bedDepth, profile.id]);
    }
    for (const [label, w, h] of BedManager.BEDS) options.push([label, w, h, null]);
    return options;
  }

  /** Pixels per mm so that the bed fits in _TARGET_CANVAS_PX. */
  static computeScale(bedWMm: number, bedHMm: number): number {
    return BedManager._TARGET_CANVAS_PX / Math.max(bedWMm, bedHMm);
  }
}
