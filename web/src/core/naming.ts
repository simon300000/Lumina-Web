// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/naming.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// parse_filename and generate_batch_filename are not ported. On 2026-12-02, a search of all files in upstream/
// (including scripts, the files in its root and dynamic access to this module) only found them in tests.

import { pyStrip } from "../lib/py_builtins";

/** ModelingMode value → tag */
const MODELING_MODE_TAGS = new Map([
  ["high-fidelity", "HiFi"],
  ["pixel", "Pixel"],
  ["vector", "Vector"],
  ["color-card", "ColorCard"],
]);

const COLOR_MODE_TAGS = new Map([
  ["4-Color", "4C"],
  ["4-Color (1024 colors)", "4C"],
  ["4-Color (CMYW)", "4C"],
  ["4-Color (RYBW)", "4C"],
  ["CMYW", "4C"],
  ["RYBW", "4C"],
  ["5-Color Extended", "5C"],
  ["6-Color", "6C"],
  ["6-Color (CMYWGK 1296)", "6C"],
  ["6-Color (RYBWGK 1296)", "6C"],
  ["8-Color Max", "8C"],
  ["8-Color", "8C"],
  ["BW", "BW"],
  ["BW (Black & White)", "BW"],
  ["Merged", "Merged"],
]);

const TEMP_PREFIX = /^tmp[a-zA-Z0-9]{4,12}_/;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/g;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i;
const PRESERVED_3MF_EXTENSION = ".3mf";
const MAX_PRESERVED_3MF_STEM_BYTES = 255 - PRESERVED_3MF_EXTENSION.length;

/** The local time as YYYYMMDD_HHmmss. */
function timestamp(): string {
  const now = new Date();
  const two = (value: number) => String(value).padStart(2, "0");
  const date = `${String(now.getFullYear()).padStart(4, "0")}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  return `${date}_${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** Replaces characters that file names cannot contain. Also used by vector_large_format. */
export const sanitize = (name: string): string => name.replace(/[<>:"/\\|?*]/g, "_");
/** Removes the prefix of an uploaded temporary file. Also used by vector_large_format. */
export const stripTempPrefix =(name: string): string => name.replace(TEMP_PREFIX, "");
const stripEnd = (name: string): string => name.replace(/[ .]+$/, "");

/** Truncates to a number of UTF-8 bytes without splitting a code point. */
function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return value.slice(0, end);
}

function baseNameOrDefault(baseName: string): string {
  const stripped = pyStrip(baseName);
  return stripped ? sanitize(stripTempPrefix(stripped)) : "untitled";
}

/** A safe .3mf download name from an uploaded name without extension, or null if nothing usable remains. */
export function generatePreservedUpload3mfFilename(sourceBasename: string | null): string | null {
  let stem = pyStrip(sourceBasename ?? "");
  if (!stem) return null;
  stem = stripTempPrefix(stem).replace(CONTROL_CHARACTERS, "_");
  stem = pyStrip(sanitize(stem), " .");
  stem = stripEnd(truncateUtf8(stem, MAX_PRESERVED_3MF_STEM_BYTES));
  if (!stem) return null;
  if (WINDOWS_RESERVED_NAME.test(stem)) stem = stripEnd(truncateUtf8(`_${stem}`, MAX_PRESERVED_3MF_STEM_BYTES));
  return stem + PRESERVED_3MF_EXTENSION;
}

/** {base_name}_Lumina_{mode}_{color}_{timestamp}{extension} */
export function generateModelFilename(
  baseName: string,
  modelingMode: string,
  colorMode: string,
  extension = ".3mf",
): string {
  const mode = MODELING_MODE_TAGS.get(modelingMode) ?? "Unknown";
  const color = COLOR_MODE_TAGS.get(colorMode) ?? "Unknown";
  return `${baseNameOrDefault(baseName)}_Lumina_${mode}_${color}_${timestamp()}${extension}`;
}

/** {base_name}_Preview_{timestamp}{extension} */
export function generatePreviewFilename(baseName: string, extension = ".glb"): string {
  return `${baseNameOrDefault(baseName)}_Preview_${timestamp()}${extension}`;
}

/** segmented_{first 8 characters of the session}_{12 random hex digits}{extension} */
export function generateSegmentedGlbFilename(sessionId: string | null, extension = ".glb"): string {
  const prefix = sanitize([...(sessionId || "anon")].slice(0, 8).join(""));
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  return `segmented_${prefix}_${random}${extension}`;
}

/** Lumina_Calibration_{calibration_type}_{color}_{timestamp}{extension} */
export function generateCalibrationFilename(
  colorMode: string,
  calibrationType = "Standard",
  extension = ".3mf",
): string {
  const color = COLOR_MODE_TAGS.get(colorMode) ?? "Unknown";
  return `Lumina_Calibration_${sanitize(calibrationType)}_${color}_${timestamp()}${extension}`;
}
