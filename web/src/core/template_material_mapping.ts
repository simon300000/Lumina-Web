// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/template_material_mapping.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Prepare derived template routing maps without changing saved material data. */

import { getPrinterProfile } from "../config/printers.ts";
import { deepcopyJson, pyBool, pyGet } from "../lib/py_builtins.ts";
import { type MetadataTarget, projectSourceHints } from "../utils/fatcat_metadata.ts";
import { TemplateLayoutError, TemplateMaterialMappingError } from "./errors.ts";

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

function hotendIndex(value: unknown, maximum: number): number | null {
  if (typeof value === "string" && /^\p{Nd}+$/u.test(value)) {
    const digits = value.replace(/^0+/, "") || "0";
    for (let index = 0; index <= maximum; index += 1) if (String(index) === digits) return index;
    return null;
  }
  // JSON integers are plain numbers; floats are `PyFloat`.
  return typeof value === "number" && Number.isInteger(value) && 0 <= value && value <= maximum ? value : null;
}

function singleCarriageCount(values: unknown, maximum: number): number | null {
  return Array.isArray(values) && values.length === 1 ? hotendIndex(values[0], maximum) : null;
}

/** Validate saved zero-based SwapTek indices and return FatCat's one-based plate map. */
export function p3cManualFilamentMaps(
  project: Readonly<Record<string, any>>, slicerId: string, source: Readonly<Record<string, any>>,
): number[] | null {
  if (
    slicerId !== "BambuStudio" || pyGet(project, "printer_model") !== "Bambu Lab P3C" ||
    pyGet(project, "filament_map_mode") !== "Nozzle Manual"
  ) {
    return null;
  }
  const machineLimit = getPrinterProfile("bambu-p3c").nozzleCount;
  const capacity = singleCarriageCount(pyGet(project, "extruder_max_nozzle_count"), machineLimit) || machineLimit;
  const count = singleCarriageCount(pyGet(project, "extruder_nozzle_count"), capacity);
  const physical: unknown = pyGet(project, "extruder_nozzle_slot");
  // Bambu uses consecutive sockets unless the inventory names each installed socket.
  const sockets = count !== null && Array.isArray(physical) && physical.length === count
    ? physical.map((raw) => hotendIndex(raw, capacity - 1)).filter((index) => index !== null)
    : Array.from({ length: count ?? capacity }, (_, index) => index);
  const installed = [...new Set(sockets)].sort((a, b) => a - b);
  const sourceSlicer = pyGet(source, "source_slicer");
  const sourceVersion = pyGet(source, "source_version");
  const details = {
    field: "filament_nozzle_map",
    domain: "material",
    source_slicer: pyBool(sourceSlicer) ? sourceSlicer : slicerId,
    source_version: pyBool(sourceVersion) ? sourceVersion : pyGet(project, "version", ""),
  };
  const slots: unknown = pyGet(project, "filament_nozzle_map");
  if (!Array.isArray(slots)) {
    throw new TemplateLayoutError({ ...details, reason: "Manual nozzle assignments must be a material-slot array." });
  }
  return slots.map((slot, offset) => {
    const index = hotendIndex(slot, capacity - 1);
    if (index === null || !installed.includes(index)) {
      throw new TemplateLayoutError({
        ...details,
        material_position: offset + 1,
        reason: `Material ${offset + 1} requires an integer nozzle index from the installed slots ` +
          `[${installed.join(", ")}].`,
      });
    }
    return index + 1;
  });
}

/** Invalidate stale automatic Bambu routing caches on an export-only copy. */
export function prepareTemplateForExport(
  template: Readonly<Record<string, any>>,
  options: { target: MetadataTarget; targetSlots?: number | null },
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
      throw new TemplateMaterialMappingError(field, materialCount, values.length, safeMode, {
        ...projectSourceHints(template),
        target_slots: options.targetSlots ?? materialCount,
      });
    }
  }
  p3cManualFilamentMaps(prepared, target.slicerId, projectSourceHints(template));
  return prepared;
}
