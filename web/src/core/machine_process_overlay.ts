// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/machine_process_overlay.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { formatNativeNozzleSize } from "../config/printers.ts";
import { PyFloat } from "../lib/python_json.ts";
import { formatFixed, pyFloatFromString, pyStr } from "../lib/py_builtins.ts";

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

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

function setOwn(target: Record<string, any>, key: string, value: any): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function formatMm(value: number): string {
  return formatFixed(value, 2).replace(/0+$/, "").replace(/\.+$/, "");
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
  const nozzleMm = pyFloatFromString(nozzle);
  const lineWidth = formatMm(nozzleMm + 0.02);
  const initialLineWidth = nozzleMm <= 0.25 ? "0.25" : lineWidth;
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
