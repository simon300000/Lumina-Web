// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/machine_process_overlay.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { formatNativeNozzleSize } from "../config/printers.ts";
import { PyFloat, isPyNumber, toNumber } from "../lib/python_json.ts";
import { formatFixed, pyBool, pyFloatFromString, pyGet, pyStr } from "../lib/py_builtins.ts";
import { setProcessSetting } from "../utils/fatcat_metadata.ts";

export const LUMINA_PROJECT_PRESET_NAME = "Lumina";

export const PROTECTED_LUMINA_PROCESS_SETTINGS: Readonly<Record<string, any>> = {
  layer_height: "0.08",
  initial_layer_height: "0.08",
  initial_layer_print_height: "0.08",
  wall_loops: "1",
  wall_generator: "arachne",
  skirt_loops: "0",
  skirt_distance: "2",
  skirt_height: "1",
  draft_shield: "disabled",
  top_shell_layers: "0",
  bottom_shell_layers: "1",
  bottom_surface_pattern: "monotonicline",
  elefant_foot_compensation: "0",
  sparse_infill_density: "100%",
  sparse_infill_pattern: "zig-zag",
  travel_speed: "150",
  enable_support: "0",
  brim_width: "5",
  brim_type: "auto_brim",
};

const PROTECTED_LINE_WIDTH_KEYS = [
  "line_width",
  "inner_wall_line_width",
  "outer_wall_line_width",
  "top_surface_line_width",
  "sparse_infill_line_width",
  "internal_solid_infill_line_width",
  "support_line_width",
] as const;

/** Process fields that FatCat preserves outside its override API. */
export const NATIVE_POST_COMPOSE_PROCESS_FIELDS: ReadonlySet<string> = new Set([
  "infill_direction",
  "internal_solid_infill_pattern",
  "bottom_shell_thickness",
  "top_shell_thickness",
]);

const SOLID_INFILL_DIRECTION_SLICERS: ReadonlySet<string> = new Set([
  "OrcaSlicer",
  "AnycubicSlicerNext",
  "ElegooSlicer",
  "SnapmakerOrca",
  "FlashStudio",
]);

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

function setOwn(target: Record<string, any>, key: string, value: any): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function formatMm(value: number): string {
  return formatFixed(value, 2).replace(/0+$/, "").replace(/\.+$/, "");
}

/** Separate process fields that FatCat preserves outside its override API. */
export function stripNativePostComposeSettings(
  settings: Readonly<Record<string, any>> | null | undefined,
): [composeSettings: Record<string, any>, nativeSettings: Record<string, string>] {
  const composeSettings: Record<string, any> = {};
  const nativeSettings: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings ?? {})) {
    if (NATIVE_POST_COMPOSE_PROCESS_FIELDS.has(key) && value !== null && value !== undefined) {
      nativeSettings[key] = pyStr(value);
    } else {
      setOwn(composeSettings, key, value);
    }
  }
  return [composeSettings, nativeSettings];
}

/** Apply native planar infill and shell-floor overrides after FatCat composition. Changes `project`. */
export function applyNativePostComposeSettings(
  project: Record<string, any>, settings: Readonly<Record<string, string>>, slicerId: string,
): void {
  if (Object.keys(settings).length === 0) return;
  const { infill_direction: direction, bottom_shell_thickness: bottom, top_shell_thickness: top } = settings;
  if (slicerId === "PrusaSlicer") {
    const print = pyGet(project, "config_containers")?.[0]?.configuration?.print_settings;
    if (print === null || typeof print !== "object" || Array.isArray(print)) return;
    if (direction !== undefined) print["fill_angle"] = Math.trunc(pyFloatFromString(direction));
    if (bottom !== undefined) print["bottom_solid_min_thickness"] = new PyFloat(pyFloatFromString(bottom));
    if (top !== undefined) print["top_solid_min_thickness"] = new PyFloat(pyFloatFromString(top));
    return;
  }
  for (const [key, value] of Object.entries(settings)) setProcessSetting(project, key, value, slicerId);
  if (direction !== undefined && SOLID_INFILL_DIRECTION_SLICERS.has(slicerId)) {
    setProcessSetting(project, "solid_infill_direction", direction, slicerId);
  }
}

function nozzleLineWidths(nozzleMm: number): [lineWidth: string, initialLineWidth: string] {
  const lineWidth = formatMm(nozzleMm + 0.02);
  return [lineWidth, nozzleMm <= 0.25 ? "0.25" : lineWidth];
}

/** Adjust the first-layer infill width declared by the native preset. Changes `project`. */
export function alignNativeInitialLayerInfillWidth(
  project: Record<string, any>, nozzleSize: string, slicerId: string,
): void {
  const field = "initial_layer_infill_line_width";
  if ((nozzleSize === "0.2" || nozzleSize === "0.4") && hasOwn(project, field)) {
    setProcessSetting(project, field, nozzleLineWidths(pyFloatFromString(nozzleSize))[1], slicerId);
  }
}

function isBambuMixedSublayerDefaultProject(project: Readonly<Record<string, any>>): boolean {
  const model = pyGet(project, "printer_model");
  if (model !== "Bambu Lab P3C" && model !== "Bambu Lab H3C") return false;
  const nozzles = pyGet(project, "nozzle_diameter");
  const firstNozzle = Array.isArray(nozzles) && nozzles.length > 0 ? nozzles[0] : nozzles;
  return formatNativeNozzleSize(pyBool(firstNozzle) ? firstNozzle : pyGet(project, "printer_variant")) === "0.4";
}

/** Disable Bambu 3-series mixed-color sublayers on fine-layer Lumina exports. Changes `project`. */
export function disableBambuMixedColorSublayer(project: Record<string, any>, slicerId: string): void {
  if (slicerId !== "BambuStudio") return;
  const field = "enable_mixed_color_sublayer";
  const value: unknown = pyGet(project, field);
  const off = value === null || value === "0" || value === false || (isPyNumber(value) && toNumber(value) === 0);
  if (off && !isBambuMixedSublayerDefaultProject(project)) return;
  // Register "0" in different_settings_to_system so Bambu does not revert to "1".
  if (value === "0") delete project[field];
  setProcessSetting(project, field, "0", slicerId);
}

/**
 * Replace defaults sharing a native field with an explicit override.
 * Explicitly supplied conflicting values are retained for FatCat to reject.
 */
export function mergeLuminaProcessSettings(
  defaults: Readonly<Record<string, any>>,
  requested: Readonly<Record<string, any>> | null | undefined,
  options: { aliases?: Readonly<Record<string, string>> | null } = {},
): Record<string, any> {
  const supplied: Record<string, any> = {};
  for (const [key, value] of Object.entries(requested ?? {})) setOwn(supplied, key, value);
  const fieldAliases = options.aliases ?? { initial_layer_height: "initial_layer_print_height" };
  const alias = (key: string): string => (hasOwn(fieldAliases, key) ? fieldAliases[key]! : key);
  const overridden = new Set<string>();
  for (const [key, value] of Object.entries(supplied)) {
    if (value !== null && value !== undefined) overridden.add(alias(key));
  }
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (!overridden.has(alias(key))) setOwn(result, key, value);
  }
  for (const [key, value] of Object.entries(supplied)) setOwn(result, key, value);
  return result;
}

/** Return the explicit Lumina process values for one export. */
export function buildLuminaProcessSettings(
  settings?: Readonly<Record<string, any>> | null,
  options: { nozzleSize?: unknown; slicerId?: string; aliases?: Readonly<Record<string, string>> | null } = {},
): Record<string, string> {
  const requested = settings ?? {};
  const nozzle = formatNativeNozzleSize(options.nozzleSize ?? null) || "0.4";
  const [lineWidth, initialLineWidth] = nozzleLineWidths(pyFloatFromString(nozzle));
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(PROTECTED_LUMINA_PROCESS_SETTINGS)) setOwn(result, key, pyStr(value));
  if ((options.slicerId ?? "") === "PrusaSlicer") {
    // Product default: Prusa has no automatic-brim enum.
    result["brim_type"] = "outer_only";
  }
  for (const key of PROTECTED_LINE_WIDTH_KEYS) result[key] = lineWidth;
  result["initial_layer_line_width"] = initialLineWidth;
  const explicit: Record<string, string> = {};
  for (const [key, value] of Object.entries(requested)) {
    if (value === null || value === undefined) continue;
    // dict / list / tuple values are skipped; PyFloat is a Python float.
    if (typeof value === "object" && !(value instanceof PyFloat)) continue;
    setOwn(explicit, key, pyStr(value));
  }
  return mergeLuminaProcessSettings(result, explicit, { aliases: options.aliases }) as Record<string, string>;
}
