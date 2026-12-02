// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The LUT functions of `setResourceContributionDeps` (`parseLut`, `filamentDisplay`, `lutBoardPreview`), connected
 * to lutcore's `core/lut_details/parser.ts`, `core/filament_display.ts` and `core/lut_board_preview.ts`.
 *
 * Upstream's `prepare_contribution` passes `parsed.raw_metadata` (a plain dict) and `parsed.rgb` (a uint8 (N, 3)
 * array) straight on. The port's parser returns the dict as a `Map` and the array as flat bytes, while
 * `filament_display` and `lut_board_preview` take plain objects and an `NpyArray`. The conversion is the same one
 * lutcore's `core/lut_details/catalog.ts` uses for the same two calls: maps become plain objects (recursively,
 * through lists), other values stay as they are; the bytes become `{dtype: "uint8", shape: [N, 3]}`.
 * `LUTMetadata.layer_height_mm` is a Python float (`float(...)` in `from_dict`), so it is written with `pyFloat`,
 * as `LUTMetadata.toDict` does.
 */
import type { NpyArray } from "../lib/npy";
import { initImageCodec } from "../lib/pillow_open";
import { pyFloat } from "../lib/python_json";
import { filamentDisplay } from "./filament_display";
import { LutParser } from "./lut_details/parser";
import { lutBoardPreview } from "./lut_board_preview";
import type { Dict } from "./python_dict";
import type { ParsedLut, ResourceContributionDeps } from "./resource_contribution_deps";

/** A parsed LUT dict (`Map`) as the plain dict that upstream passes on. */
function plainDicts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainDicts);
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, plainDicts(item)]));
  return value;
}

/** `LutParser().parse(name=name, path=path)`, with the fields that `prepare_contribution` reads. */
export async function parseLutForContribution(name: string, path: string): Promise<ParsedLut> {
  const parsed = await new LutParser().parse({ name, path });
  const { metadata } = parsed;
  const rgb: NpyArray = { dtype: "uint8", shape: [parsed.rgb.length / 3, 3], data: parsed.rgb };
  return {
    rgb,
    color_mode: parsed.color_mode,
    raw_metadata: plainDicts(parsed.raw_metadata),
    metadata: {
      manufacturer: metadata.manufacturer,
      type: metadata.type,
      palette: metadata.palette.map(({ color, color_name, hex_color }) => ({ color, color_name, hex_color })),
      layer_height_mm: pyFloat(metadata.layer_height_mm),
      max_color_layers: metadata.max_color_layers,
      base_channel_idx: metadata.base_channel_idx,
      layer_order: metadata.layer_order,
    },
  };
}

export const lutContributionDeps: Pick<ResourceContributionDeps, "parseLut" | "filamentDisplay" | "lutBoardPreview"> = {
  parseLut: parseLutForContribution,
  filamentDisplay: (rawMetadata) => filamentDisplay(rawMetadata),
  async lutBoardPreview(rgb, colorMode, rawMetadata) {
    // The PNG pages are written with the Pillow port.
    await initImageCodec();
    return lutBoardPreview(rgb as NpyArray, colorMode as string | null, rawMetadata as Dict);
  },
};
