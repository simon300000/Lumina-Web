// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py (slicer, nozzle and printer profile registry) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { nativeProjectSourceCatalog } from "../utils/fatcat_metadata.ts";
import { registryPrinterSlug } from "../core/machine_registry.ts";
import {
  decimalNormalizedFixed,
  formatFixed,
  pyFloatFromString,
  pyIntNumber,
  pyStr,
  pyStrip,
} from "../lib/py_builtins.ts";

// ========== Printer Profile Registry ==========

const SLICER_ALIASES = new Map<string, string>([
  ["bambu", "BambuStudio"],
  ["bambu_studio", "BambuStudio"],
  ["bambu studio", "BambuStudio"],
  ["bambustudio", "BambuStudio"],
  ["orca", "OrcaSlicer"],
  ["orca_slicer", "OrcaSlicer"],
  ["orcaslicer", "OrcaSlicer"],
  ["snapmaker", "SnapmakerOrca"],
  ["snapmaker_orca", "SnapmakerOrca"],
  ["snapmaker orca", "SnapmakerOrca"],
  ["snapmakerorca", "SnapmakerOrca"],
  ["elegoo", "ElegooSlicer"],
  ["elegoo_slicer", "ElegooSlicer"],
  ["elegoo slicer", "ElegooSlicer"],
  ["elegooslicer", "ElegooSlicer"],
  ["anycubic", "AnycubicSlicerNext"],
  ["anycubic_slicer", "AnycubicSlicerNext"],
  ["anycubic_slicer_next", "AnycubicSlicerNext"],
  ["anycubic slicer", "AnycubicSlicerNext"],
  ["anycubic slicer next", "AnycubicSlicerNext"],
  ["anycubicslicer", "AnycubicSlicerNext"],
  ["anycubicslicernext", "AnycubicSlicerNext"],
  ["flashforge", "FlashStudio"],
  ["flash_studio", "FlashStudio"],
  ["flash studio", "FlashStudio"],
  ["flash studio desktop", "FlashStudio"],
  ["flashstudio", "FlashStudio"],
  ["qidi", "QIDIStudio"],
  ["qidi_studio", "QIDIStudio"],
  ["qidi studio", "QIDIStudio"],
  ["qidistudio", "QIDIStudio"],
  ["prusa", "PrusaSlicer"],
  ["prusa_slicer", "PrusaSlicer"],
  ["prusa slicer", "PrusaSlicer"],
  ["prusaslicer", "PrusaSlicer"],
]);

export const LEGACY_SLICER_ID_ALIASES: ReadonlyMap<string, string> = SLICER_ALIASES;

/** Normalize legacy slicer IDs to canonical settings IDs. */
export function normalizeSlicerSoftwareId(slicer: string): string {
  const trimmed = pyStrip(slicer);
  if (!trimmed) return DEFAULT_SLICER_ID;
  return SLICER_ALIASES.get(trimmed.toLowerCase()) ?? trimmed;
}

/** Normalize legacy printer IDs to canonical registry IDs. */
export function normalizePrinterProfileId(printerId: string): string {
  const trimmed = pyStrip(printerId);
  if (!trimmed) return DEFAULT_PRINTER_ID;
  return trimmed.toLowerCase().replaceAll("_", "-");
}

function nozzleCandidate(nozzleSize: unknown): string | null {
  if (typeof nozzleSize === "string") {
    const candidate = pyStrip(nozzleSize).toLowerCase().replaceAll("mm", "");
    return candidate ? candidate : null;
  }
  return pyStr(nozzleSize);
}

/** Normalize nozzle size input to a canonical one-decimal string, or null when absent/invalid. */
export function normalizeNozzleSize(nozzleSize: unknown): string | null {
  if (nozzleSize === null || nozzleSize === undefined) return null;
  const candidate = nozzleCandidate(nozzleSize);
  if (candidate === null) return null;
  let value: number;
  try {
    value = pyFloatFromString(candidate);
  } catch {
    return null;
  }
  return formatFixed(value, 1);
}

/** Format a slicer-native nozzle size without rounding it to Lumina slots. */
export function formatNativeNozzleSize(nozzleSize: unknown): string | null {
  if (nozzleSize === null || nozzleSize === undefined) return null;
  const candidate = nozzleCandidate(nozzleSize);
  if (candidate === null) return null;
  let text = decimalNormalizedFixed(candidate);
  if (text === null) return null;
  if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
  if (!text) return null;
  return text.includes(".") ? text : `${text}.0`;
}

/** Lumina printer hardware facts used by geometry and device selection. */
export interface PrinterProfile {
  id: string;
  displayName: string;
  brand: string;
  bedWidth: number;
  bedDepth: number;
  bedHeight: number;
  nozzleCount: number;
  isDualHead: boolean;
  thumbnail: string;
  supportedNozzleSizes: readonly string[];
}

function profile(
  fields: Omit<PrinterProfile, "thumbnail" | "supportedNozzleSizes"> &
    Partial<Pick<PrinterProfile, "thumbnail" | "supportedNozzleSizes">>,
): PrinterProfile {
  // Fields in the order of the Python dataclass.
  return {
    id: fields.id,
    displayName: fields.displayName,
    brand: fields.brand,
    bedWidth: fields.bedWidth,
    bedDepth: fields.bedDepth,
    bedHeight: fields.bedHeight,
    nozzleCount: fields.nozzleCount,
    isDualHead: fields.isDualHead,
    thumbnail: fields.thumbnail ?? "",
    supportedNozzleSizes: fields.supportedNozzleSizes ?? ["0.2", "0.4"],
  };
}

// Supported slicer software list
export const SUPPORTED_SLICERS: readonly { readonly id: string; readonly display_name: string }[] = [
  { id: "BambuStudio", display_name: "BambuStudio" },
  { id: "OrcaSlicer", display_name: "OrcaSlicer" },
  { id: "SnapmakerOrca", display_name: "Snapmaker Orca" },
  { id: "ElegooSlicer", display_name: "ElegooSlicer" },
  { id: "AnycubicSlicerNext", display_name: "Anycubic Slicer Next" },
  { id: "FlashStudio", display_name: "Flash Studio Desktop" },
  { id: "QIDIStudio", display_name: "QIDI Studio" },
  { id: "PrusaSlicer", display_name: "PrusaSlicer 3.0.0-alpha15" },
];

export const DEFAULT_SLICER_ID: string = "BambuStudio";

const PROFILE_LIST: readonly PrinterProfile[] = [
  profile({ id: "bambu-a1-mini", displayName: "Bambu Lab A1 mini", brand: "Bambu Lab", bedWidth: 180, bedDepth: 180, bedHeight: 180, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-a1", displayName: "Bambu Lab A1", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-p1p", displayName: "Bambu Lab P1P", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-p1s", displayName: "Bambu Lab P1S", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 250, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-x1c", displayName: "Bambu Lab X1 Carbon", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-x1e", displayName: "Bambu Lab X1E", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-lab-x2d", displayName: "Bambu Lab X2D", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 261, nozzleCount: 2, isDualHead: true }),
  profile({ id: "bambu-lab-a2l", displayName: "Bambu Lab A2L", brand: "Bambu Lab", bedWidth: 330, bedDepth: 320, bedHeight: 325, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-h2d", displayName: "Bambu Lab H2D", brand: "Bambu Lab", bedWidth: 350, bedDepth: 320, bedHeight: 325, nozzleCount: 2, isDualHead: true }),
  profile({ id: "bambu-h2d-pro", displayName: "Bambu Lab H2D Pro", brand: "Bambu Lab", bedWidth: 350, bedDepth: 320, bedHeight: 325, nozzleCount: 2, isDualHead: true }),
  profile({ id: "bambu-h2s", displayName: "Bambu Lab H2S", brand: "Bambu Lab", bedWidth: 340, bedDepth: 320, bedHeight: 340, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-p2s", displayName: "Bambu Lab P2S", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 250, nozzleCount: 1, isDualHead: false }),
  profile({ id: "bambu-h2c", displayName: "Bambu Lab H2C", brand: "Bambu Lab", bedWidth: 330, bedDepth: 320, bedHeight: 325, nozzleCount: 2, isDualHead: true }),
  profile({ id: "bambu-p3c", displayName: "Bambu Lab P3C", brand: "Bambu Lab", bedWidth: 256, bedDepth: 256, bedHeight: 260, nozzleCount: 7, isDualHead: false, supportedNozzleSizes: ["0.2", "0.4", "0.6", "0.8"] }),
  profile({ id: "bambu-h3c", displayName: "Bambu Lab H3C", brand: "Bambu Lab", bedWidth: 330, bedDepth: 320, bedHeight: 325, nozzleCount: 1, isDualHead: false }),
  profile({ id: "snapmaker-u1", displayName: "Snapmaker U1", brand: "Snapmaker", bedWidth: 270, bedDepth: 270, bedHeight: 270, nozzleCount: 4, isDualHead: false }),
  profile({ id: "elegoo-cc2", displayName: "Elegoo Centauri Carbon 2", brand: "Elegoo", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "anycubic-kobra-3-max", displayName: "Anycubic Kobra 3 Max", brand: "Anycubic", bedWidth: 426, bedDepth: 420, bedHeight: 501, nozzleCount: 1, isDualHead: false }),
  profile({ id: "anycubic-kobra-3-v2", displayName: "Anycubic Kobra 3 V2", brand: "Anycubic", bedWidth: 255, bedDepth: 255, bedHeight: 260, nozzleCount: 1, isDualHead: false }),
  profile({ id: "anycubic-kobra-s1", displayName: "Anycubic Kobra S1", brand: "Anycubic", bedWidth: 250, bedDepth: 250, bedHeight: 250, nozzleCount: 1, isDualHead: false }),
  profile({ id: "anycubic-kobra-s1-max", displayName: "Anycubic Kobra S1 Max", brand: "Anycubic", bedWidth: 350, bedDepth: 350, bedHeight: 350, nozzleCount: 1, isDualHead: false }),
  profile({ id: "anycubic-kobra-x", displayName: "Anycubic Kobra X", brand: "Anycubic", bedWidth: 260, bedDepth: 260, bedHeight: 260, nozzleCount: 1, isDualHead: false }),
  profile({ id: "flashforge-ad5x", displayName: "Flashforge AD5X", brand: "Flashforge", bedWidth: 220, bedDepth: 220, bedHeight: 220, nozzleCount: 1, isDualHead: false, supportedNozzleSizes: ["0.25", "0.4"] }),
  profile({ id: "flashforge-creator-5", displayName: "Flashforge Creator 5", brand: "Flashforge", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 4, isDualHead: false, supportedNozzleSizes: ["0.25", "0.4"] }),
  profile({ id: "flashforge-creator-5-pro", displayName: "Flashforge Creator 5 Pro", brand: "Flashforge", bedWidth: 256, bedDepth: 256, bedHeight: 256, nozzleCount: 4, isDualHead: false, supportedNozzleSizes: ["0.25", "0.4"] }),
  profile({ id: "flashforge-guider-3-ultra", displayName: "Flashforge Guider 3 Ultra", brand: "Flashforge", bedWidth: 300, bedDepth: 330, bedHeight: 600, nozzleCount: 2, isDualHead: true, supportedNozzleSizes: ["0.4"] }),
  profile({ id: "flashforge-guider4", displayName: "Flashforge Guider4", brand: "Flashforge", bedWidth: 300, bedDepth: 300, bedHeight: 300, nozzleCount: 1, isDualHead: false, supportedNozzleSizes: ["0.25", "0.4"] }),
  profile({ id: "flashforge-guider4-pro", displayName: "Flashforge Guider4 Pro", brand: "Flashforge", bedWidth: 300, bedDepth: 300, bedHeight: 300, nozzleCount: 1, isDualHead: false, supportedNozzleSizes: ["0.25", "0.4"] }),
  profile({ id: "qidi-q2", displayName: "Q2", brand: "QIDI", bedWidth: 270, bedDepth: 270, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "qidi-q2c", displayName: "Q2C", brand: "QIDI", bedWidth: 270, bedDepth: 270, bedHeight: 256, nozzleCount: 1, isDualHead: false }),
  profile({ id: "qidi-x-max-4", displayName: "X-Max 4", brand: "QIDI", bedWidth: 390, bedDepth: 390, bedHeight: 340, nozzleCount: 1, isDualHead: false }),
  profile({ id: "qidi-x-plus-5", displayName: "X-Plus 5", brand: "QIDI", bedWidth: 320, bedDepth: 320, bedHeight: 300, nozzleCount: 1, isDualHead: false, supportedNozzleSizes: ["0.4"] }),
  profile({ id: "qidi-x-smart-5", displayName: "X-Smart 5", brand: "QIDI", bedWidth: 180, bedDepth: 180, bedHeight: 180, nozzleCount: 1, isDualHead: false, supportedNozzleSizes: ["0.2", "0.4", "0.6", "0.8"] }),
];

export const PRINTER_PROFILES: ReadonlyMap<string, PrinterProfile> = new Map(
  PROFILE_LIST.map((item) => [item.id, item]),
);

export const DEFAULT_PRINTER_ID: string = "bambu-h2d";

/** Resolve a product or FatCat Prusa profile; unknown IDs retain H2D fallback. */
export function getPrinterProfile(printerId: string): PrinterProfile {
  const normalizedPrinterId = normalizePrinterProfileId(printerId);
  const known = PRINTER_PROFILES.get(normalizedPrinterId);
  if (known !== undefined) return known;
  if (normalizedPrinterId.includes("prusa")) {
    const sources: Record<string, any>[] = nativeProjectSourceCatalog("PrusaSlicer")["sources"];
    const matches = sources.filter((row) => {
      const slugs = new Set([registryPrinterSlug(row["display_name"]), String(row["machine_uid"]).replaceAll(":", "-")]);
      return slugs.has(normalizedPrinterId);
    });
    if (matches.length > 0) {
      const source = matches[0]!;
      const hardware = source["hardware_settings"];
      const bed = hardware["bed"];
      const toolCount = pyIntNumber(hardware["tool_count"]);
      const sizes = matches.map((row) => {
        let text = pyStr(row["nozzle_uid"]);
        if (text.startsWith("nozzle:")) text = text.slice("nozzle:".length);
        if (text.endsWith("mm")) text = text.slice(0, -2);
        return text;
      });
      return {
        id: normalizedPrinterId,
        displayName: source["display_name"],
        brand: "Prusa",
        bedWidth: pyIntNumber(bed["width"]),
        bedDepth: pyIntNumber(bed["height"]),
        bedHeight: pyIntNumber(bed["max_print_height"]),
        nozzleCount: toolCount,
        isDualHead: toolCount > 1,
        thumbnail: "",
        supportedNozzleSizes: [...new Set(sizes)],
      };
    }
  }
  return PRINTER_PROFILES.get(normalizedPrinterId) ?? PRINTER_PROFILES.get(DEFAULT_PRINTER_ID)!;
}

/** Return all supported printer profiles as a list. */
export function listPrinterProfiles(): PrinterProfile[] {
  return [...PRINTER_PROFILES.values()];
}
