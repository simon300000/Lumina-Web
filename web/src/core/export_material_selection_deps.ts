// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The real dependencies of core/export_material_selection.ts, from the modules that are in main.
 */
import { ColorSystem } from "../config/color_system";
import type { LUTMetadata } from "../config/lut_metadata";
import { LUTManager } from "../utils/lut_manager";
import { loadMaterials } from "./material_lut_provider";
import type { MaterialSelectionDependencies } from "./export_material_selection";
import { resolveMaterialArchiveBackingColorId } from "./converter";
import { buildLutMaterialTypes, buildPalettePreviewColors } from "./pipeline/preview_color_utils";

export function materialSelectionDependencies(): MaterialSelectionDependencies {
  // The selection sees `preview` as a mapping with int keys; preview_color_utils wants the original entry.
  const originals = new WeakMap<object, ReturnType<typeof ColorSystem.get>>();
  return {
    loadMaterials: (directoryNames, options) => loadMaterials(directoryNames, options),
    resolveSourceSelection: async ({ sourceKind, lutName, lutNames, materialType, vendor, dbNames }) =>
      (await LUTManager.resolveSourceSelection({
        source_kind: sourceKind, lut_name: lutName, lut_names: lutNames, material_type: materialType, vendor,
        db_names: dbNames,
      }))[0],
    loadLutMetadata: async (path) => (await LUTManager.loadLutWithMetadata(path)).metadata,
    getColorSystem: (colorMode) => {
      const config = ColorSystem.get(colorMode);
      const result = {
        ...config, preview: new Map(Object.entries(config.preview).map(([key, rgba]) => [Number(key), rgba])),
      };
      originals.set(result, config);
      return result;
    },
    buildPalettePreviewColors: (palette, colorConfig) =>
      buildPalettePreviewColors(palette as Parameters<typeof buildPalettePreviewColors>[0], originals.get(colorConfig)!),
    buildLutMaterialTypes: (metadata, names) => buildLutMaterialTypes(metadata as LUTMetadata | null, names),
    resolveMaterialArchiveBackingColorId: (selectedMaterials, index) =>
      resolveMaterialArchiveBackingColorId(selectedMaterials as readonly string[] | null, index),
  };
}
