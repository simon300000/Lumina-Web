// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/preview_response_payload.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import type { NdArray } from "../core/ndarray";
import { KeyError } from "../engine/errors";

/** `entry[key]` */
function item(entry: Record<string, any>, key: string): any {
  if (!Object.hasOwn(entry, key)) throw new KeyError(key);
  return entry[key];
}

export interface PreviewPaletteEntry {
  quantized_hex: string;
  matched_hex: string;
  pixel_count: unknown;
  percentage: unknown;
}

const hex = (value: number) =>
  `#${((value >> 16) & 0xff).toString(16).padStart(2, "0")}${((value >> 8) & 0xff).toString(16).padStart(2, "0")}` +
  `${(value & 0xff).toString(16).padStart(2, "0")}`;

/**
 * Build the preview API palette from a preview cache: for each matched colour, the quantized colour that
 * covers most of its solid pixels (the smaller colour on a tie, as np.unique + lexsort order them).
 */
export function buildPreviewResponsePalette(cacheData: Record<string, any> | null): PreviewPaletteEntry[] {
  const rawPalette: Record<string, any>[] = cacheData ? (cacheData.color_palette ?? []) : [];
  const quantized = (cacheData?.quantized_image ?? null) as NdArray | null;
  const matched = (cacheData?.matched_rgb ?? null) as NdArray | null;
  const mask = (cacheData?.mask_solid ?? null) as NdArray | null;
  const palette: PreviewPaletteEntry[] = [];
  if (!rawPalette || rawPalette.length === 0 || matched === null || mask === null) return palette;

  const matchedToQuantized = new Map<string, string>();
  if (quantized !== null) {
    // counts[m][q]
    const counts = new Map<number, Map<number, number>>();
    const m = matched.data as ArrayLike<number>;
    const q = quantized.data as ArrayLike<number>;
    const solid = mask.data as ArrayLike<number>;
    for (let i = 0; i < solid.length; i++) {
      if (!solid[i]) continue;
      const mk = (m[i * 3] << 16) | (m[i * 3 + 1] << 8) | m[i * 3 + 2];
      const qk = (q[i * 3] << 16) | (q[i * 3 + 1] << 8) | q[i * 3 + 2];
      let row = counts.get(mk);
      if (!row) counts.set(mk, (row = new Map()));
      row.set(qk, (row.get(qk) ?? 0) + 1);
    }
    for (const mk of [...counts.keys()].sort((a, b) => a - b)) {
      let best = -1;
      let bestCount = -1;
      for (const [qk, count] of counts.get(mk)!) {
        if (count > bestCount || (count === bestCount && qk < best)) {
          best = qk;
          bestCount = count;
        }
      }
      matchedToQuantized.set(hex(mk), hex(best));
    }
  }
  for (const entry of rawPalette) {
    const matchedHex = item(entry, "hex");
    palette.push({
      quantized_hex: matchedToQuantized.get(matchedHex) ?? matchedHex,
      matched_hex: matchedHex,
      pixel_count: item(entry, "count"),
      percentage: item(entry, "percentage"),
    });
  }
  return palette;
}
