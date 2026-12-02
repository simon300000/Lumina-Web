// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/calibration.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Also `CalibrationColorMode` of api/schemas/extractor.py, which the extractor schemas share. It is here until
// that file is ported; the extractor schemas should then import it from there.
import {
  DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID, formatNativeNozzleSize, normalizeNozzleSize, normalizePrinterProfileId,
  normalizeSlicerSoftwareId,
} from "../../config/printers";
import * as t from "../../engine/schema";
import { pyBool, pyStr, pyStrip } from "../../lib/py_builtins";

/** Colour mode for calibration and extraction (api/schemas/extractor.py). */
export const CalibrationColorMode = {
  BW: "BW (Black & White)",
  FOUR_COLOR_CMYW: "4-Color (CMYW)",
  FOUR_COLOR_RYBW: "4-Color (RYBW)",
  FIVE_COLOR_EXT: "5-Color Extended (1444)",
  SIX_COLOR: "6-Color (CMYWGK 1296)",
  SIX_COLOR_RYBW: "6-Color (RYBWGK 1296)",
  EIGHT_COLOR: "8-Color Max",
} as const;
export type CalibrationColorMode = (typeof CalibrationColorMode)[keyof typeof CalibrationColorMode];

/** Default backing thickness in mm (matches `PrinterConfig.BACKING_MM`). */
export const DEFAULT_BACKING_THICKNESS_MM = 1.2;
/** Minimum backing thickness exposed to the calibration UI (mm). */
export const MIN_BACKING_THICKNESS_MM = 0.4;
/** Maximum backing thickness exposed to the calibration UI (mm), as the image converter. */
export const MAX_BACKING_THICKNESS_MM = 3.5;

/** Backing plate colour; kept only for compatibility (the calibration workflow always uses white). */
export const BackingColor = {
  WHITE: "White",
  CYAN: "Cyan",
  MAGENTA: "Magenta",
  YELLOW: "Yellow",
  RED: "Red",
  BLUE: "Blue",
} as const;

/** `str(value or "")`. */
const strOrEmpty = (value: unknown): string => (pyBool(value) ? pyStr(value) : "");

/** A dict's keys and values, from a parsed JSON object or a Map. */
function isMapping(value: unknown): value is Record<string, unknown> | Map<string, unknown> {
  return value instanceof Map ||
    (value !== null && typeof value === "object" && !Array.isArray(value) && !ArrayBuffer.isView(value));
}

/**
 * `normalize_nozzle`: normalizes `nozzle_size` against the requested device profile, on the raw input where both
 * fields are visible. Other inputs are returned unchanged.
 */
function normalizeNozzle(data: unknown): unknown {
  if (!isMapping(data)) return data;
  const get = (key: string): unknown => (data instanceof Map ? data.get(key) : data[key]);
  const has = data instanceof Map ? data.has("nozzle_size") : Object.hasOwn(data, "nozzle_size");
  if (!has) return data;
  const value = get("nozzle_size");
  const nozzleSize = pyStrip(strOrEmpty(get("device_profile_id")))
    ? formatNativeNozzleSize(value) || "0.4"
    : normalizeNozzleSize(value) || "0.4";
  if (data instanceof Map) return new Map([...data, ["nozzle_size", nozzleSize]]);
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(data)) {
    Object.defineProperty(copy, key, { value: item, writable: true, enumerable: true, configurable: true });
  }
  copy.nozzle_size = nozzleSize;
  return copy;
}

/** Request of `POST /api/calibration/generate`. The backing plate colour is fixed to white. */
export const CalibrationGenerateRequest = t.model("CalibrationGenerateRequest", {
  color_mode: t.enumOf(...Object.values(CalibrationColorMode)).default(CalibrationColorMode.FOUR_COLOR_RYBW),
  block_size: t.float().ge(3).le(10).default(5.0),
  gap: t.float().ge(0.4).le(2.0).default(0.84),
  backing_thickness: t.float().ge(MIN_BACKING_THICKNESS_MM).le(MAX_BACKING_THICKNESS_MM)
    .default(DEFAULT_BACKING_THICKNESS_MM),
  eight_color_full_export: t.bool().default(false),
  printer_id: t.str()
    .before((value) => normalizePrinterProfileId(strOrEmpty(value)) || DEFAULT_PRINTER_ID)
    .default(DEFAULT_PRINTER_ID),
  slicer: t.str()
    .before((value) => normalizeSlicerSoftwareId(strOrEmpty(value)) || DEFAULT_SLICER_ID)
    .default(DEFAULT_SLICER_ID),
  custom_3mf_template_id: t.str().nullable().default(null),
  device_profile_id: t.str().nullable().default(null),
  build_plate_id: t.str().nullable().default(null),
  nozzle_size: t.str().default("0.4"),
}).before(normalizeNozzle);
export type CalibrationGenerateRequest = t.Infer<typeof CalibrationGenerateRequest>;
