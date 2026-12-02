// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The real dependencies of core/export_material_selection.ts, from the modules that are in main.
 *
 * Enough for the LUT path of generation, where the session's source context has `lut_path` or
 * `lut_metadata`. Not ported yet, and failing with NotPortedError when they are needed:
 * - `material_source == "material_archive"`: `core.material_lut_provider.load_materials` and
 *   `core.converter._resolve_material_archive_backing_color_id`;
 * - a request without a source context and without `lut_path`: `LUTManager.resolve_source_selection`.
 */
import { ColorSystem } from "../config/color_system";
import type { LUTMetadata } from "../config/lut_metadata";
import { LUTManager } from "../utils/lut_manager";
import type { MaterialSelectionDependencies } from "./export_material_selection";
import { NotPortedError } from "./pipeline/coordinator";
import { buildLutMaterialTypes, buildPalettePreviewColors } from "./pipeline/preview_color_utils";

const notPorted = (name: string): never => {
  throw new NotPortedError(`${name} is not ported yet`);
};

export function materialSelectionDependencies(): MaterialSelectionDependencies {
  // The selection sees `preview` as a mapping with int keys; preview_color_utils wants the original entry.
  const originals = new WeakMap<object, ReturnType<typeof ColorSystem.get>>();
  return {
    loadMaterials: async () => notPorted("core.material_lut_provider.load_materials"),
    resolveSourceSelection: async () => notPorted("LUTManager.resolve_source_selection"),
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
    // Python reads the fields with getattr, so None works like empty metadata.
    buildLutMaterialTypes: (metadata, names) => buildLutMaterialTypes((metadata ?? {}) as LUTMetadata, names),
    resolveMaterialArchiveBackingColorId: () => notPorted("core.converter._resolve_material_archive_backing_color_id"),
  };
}
