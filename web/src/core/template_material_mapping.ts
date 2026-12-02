// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/template_material_mapping.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Prepare derived template routing maps without changing saved material data. */

import { deepcopyJson, pyBool } from "../lib/py_builtins.ts";
import type { MetadataTarget } from "../utils/fatcat_metadata.ts";
import { TemplateMaterialMappingError } from "./errors.ts";

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

/** Invalidate stale automatic Bambu routing caches on an export-only copy. */
export function prepareTemplateForExport(
  template: Readonly<Record<string, any>>,
  options: { target: MetadataTarget },
): Record<string, any> {
  const { target } = options;
  const prepared: Record<string, any> = deepcopyJson({ ...template });
  const sourceSlicerValue = hasOwn(prepared, "_lumina_template_source_slicer")
    ? prepared["_lumina_template_source_slicer"]
    : null;
  const sourceSlicer = pyBool(sourceSlicerValue) ? sourceSlicerValue : target.slicerId;
  if (sourceSlicer !== "BambuStudio") return prepared;

  // These two fields are derived, one-value-per-material routing caches in
  // Bambu. Clean them before FatCat validates every native array. Use only the
  // explicit material identity axis; FatCat owns all variant/device layouts.
  const identities = hasOwn(prepared, "filament_settings_id") ? prepared["filament_settings_id"] : null;
  const materialCount = Array.isArray(identities) ? identities.length : 0;
  if (!materialCount) return prepared;
  const mode = hasOwn(prepared, "filament_map_mode") ? prepared["filament_map_mode"] : null;
  const automaticModes = ["Auto For Flush", "Auto For Match"];
  const knownModes = [...automaticModes, "Manual", "Nozzle Manual"];
  const safeMode: string = typeof mode === "string" && knownModes.includes(mode) ? mode : "unspecified";
  for (const field of ["filament_nozzle_map", "filament_volume_map"]) {
    const values = hasOwn(prepared, field) ? prepared[field] : null;
    if (!Array.isArray(values) || values.length === materialCount) continue;
    if (automaticModes.includes(safeMode)) {
      // Bambu rebuilds these derived maps after automatic grouping. They
      // can lag behind an added material in a saved project. Never fill in
      // manual assignments or replace the material preset/variant arrays.
      delete prepared[field];
    } else {
      throw new TemplateMaterialMappingError(field, materialCount, values.length, safeMode);
    }
  }
  return prepared;
}
