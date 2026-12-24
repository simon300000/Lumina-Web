// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/slicer_3mf_support.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Shared device and layout facts for single, batch and puzzle 3MF exports.
 *
 * 单件、批量与拼图 3MF 导出共用的设备和布局事实。
 */

import { KeyError, ValueError } from "../engine/errors.ts";
import { formatNativeNozzleSize, getPrinterProfile, normalizeNozzleSize } from "../config/printers.ts";
import { mergeLuminaProcessSettings } from "../core/machine_process_overlay.ts";
import {
  type BuildPlateProfile,
  type DeviceProfile,
  MachineRegistrySelectionError,
  loadMachineRegistry,
  resolveMachineRegistryRoot,
  validateDeviceProfileSelection,
} from "../core/machine_registry.ts";
import {
  type Rect,
  WIPE_TOWER_MANUAL_WARNING_CODE,
  type WipeTowerPlacementRequest,
  type WipeTowerPlacementResult,
  createWipeTowerPlacementRequest,
} from "../core/wipe_tower_placement.ts";
import { pyBool, pyFloatValue, pyGet, pyGetItem, pyInt, pyIterate, pyStr, pyStrip } from "../lib/py_builtins.ts";
import { PyFloat, pyFloat, toNumber } from "../lib/python_json.ts";
import { processSettingAliases } from "./fatcat_metadata.ts";

/** The part of the structured logger this module uses. */
export interface WarningLogger {
  warning(message: string, options: { extra: Record<string, unknown> }): void;
}

// Preserve the established logger name for the existing placement event contract
// ("lumina.utils.bambu_3mf_writer"); the engine may replace the default console logger.
let log: WarningLogger = {
  warning(message, { extra }) {
    console.warn(message, extra);
  },
};

export function setSlicer3mfSupportLogger(logger: WarningLogger): void {
  log = logger;
}

/** Resolve aliases and the printable top skin identically for preflight and export. */
export function exportProcessSettings(
  slicer: string, defaults: Readonly<Record<string, any>>, overrides: Readonly<Record<string, any>> | null | undefined,
  density: number,
): Record<string, any> {
  const aliases = processSettingAliases(slicer);
  const base = slicer === "PrusaSlicer" ? { ...defaults, brim_type: "outer_only" } : defaults;
  let settings = mergeLuminaProcessSettings(base, overrides, { aliases });
  settings = mergeLuminaProcessSettings(settings, { sparse_infill_density: `${density}%` }, { aliases });
  if (density < 100) {
    const alias = (key: string): string => (Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key]! : key);
    const field = alias("top_shell_layers");
    const values = new Set<string>();
    for (const [key, value] of Object.entries(settings)) {
      if (alias(key) === field && value !== null && value !== undefined) values.add(pyStr(value));
    }
    if (values.size <= 1) {
      const [value = "0"] = values;
      const count = pyInt(value);
      settings = mergeLuminaProcessSettings(settings, { top_shell_layers: String(count > 1n ? count : 1n) }, { aliases });
    }
  }
  return settings;
}

export const DEFAULT_EXPORT_SETTINGS: Readonly<Record<string, string>> = {
  layer_height: "0.08",
  initial_layer_height: "0.08",
  wall_loops: "1",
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

const ANYCUBIC_TOWER_MIN_FOOTPRINT_WIDTH_MM = 50.0;
const ANYCUBIC_TOWER_MIN_DEPTH_MM = 57.5;
const ELEGOO_CC2_PREFERRED_TOP_EDGE_CLEARANCE_MM = 32.0;

/** Extend Anycubic's implicit four-tool purge table when a fifth material is used. Changes `project`. */
export function completeAnycubicPurgeVolumes(project: Record<string, any>, slicer: string): void {
  if (slicer !== "AnycubicSlicerNext") return;
  const count: number = pyGet(project, "filament_settings_id")?.length ?? 0;
  if (count <= 4) return;
  // A missing table in AnycubicSlicerNext 2.0.0.7 restores a fixed 4 x 4 default.
  // WipeTower2::prime indexes it with the actual zero-based tool ID.
  if (!Object.prototype.hasOwnProperty.call(project, "flush_volumes_vector")) {
    project["flush_volumes_vector"] = Array.from({ length: 2 * count }, () => "140");
  }
  if (!Object.prototype.hasOwnProperty.call(project, "flush_volumes_matrix")) {
    project["flush_volumes_matrix"] = Array.from(
      { length: count * count }, (_, index) => (Math.floor(index / count) === index % count ? "0" : "280"),
    );
  }
}

/** Python `max(a, b)`: the first argument wins unless the second is greater. */
const pyMax2 = (first: number, second: number): number => (second > first ? second : first);
/** Python `min(a, b)`: the first argument wins unless the second is smaller. */
const pyMin2 = (first: number, second: number): number => (second < first ? second : first);

type Layout = Readonly<Record<string, any>>;

/** Load and validate a generated registry device profile. */
function validateRegistryDeviceProfile(options: {
  deviceProfileId: string;
  printerId: string;
  slicer: string;
  nozzleSize: string;
}): DeviceProfile {
  const registry = loadMachineRegistry();
  try {
    const [profile] = validateDeviceProfileSelection(registry, options);
    return profile;
  } catch (error) {
    if (error instanceof MachineRegistrySelectionError) throw new ValueError(error.message);
    throw error;
  }
}

/**
 * Return a validated registry device profile when registry data exists.
 * Without an injected registry source this returns null, like a missing default
 * `machine_registry` directory.
 */
function loadRegistryDeviceProfileIfAvailable(options: {
  deviceProfileId: string;
  printerId: string;
  slicer: string;
  nozzleSize: string;
}): DeviceProfile | null {
  if (resolveMachineRegistryRoot() === null) return null;
  return validateRegistryDeviceProfile(options);
}

/** Resolve the nozzle and validate selected registry hardware. */
export function resolveExportDevice(options: {
  printerId: string;
  slicer: string;
  nozzleSize: unknown;
  deviceProfileId: string | null | undefined;
  buildPlateId: string | null | undefined;
}): [string, DeviceProfile | null, BuildPlateProfile | null] {
  const { printerId, slicer, nozzleSize, deviceProfileId, buildPlateId } = options;
  const legacyNozzleSize = normalizeNozzleSize(nozzleSize) || "0.4";
  const nativeNozzleSize = formatNativeNozzleSize(nozzleSize) || legacyNozzleSize;
  const configuredNozzleSizes = getPrinterProfile(printerId).supportedNozzleSizes;
  const resolvedNozzleSize =
    deviceProfileId || configuredNozzleSizes.includes(nativeNozzleSize) ? nativeNozzleSize : legacyNozzleSize;
  const deviceProfile = deviceProfileId
    ? loadRegistryDeviceProfileIfAvailable({
        deviceProfileId,
        printerId,
        slicer,
        nozzleSize: resolvedNozzleSize,
      })
    : null;
  let buildPlate: BuildPlateProfile | null = null;
  if (buildPlateId) {
    if (deviceProfile === null || !deviceProfileId) {
      throw new ValueError("Build plate selection requires a machine registry device profile");
    }
    try {
      buildPlate = loadMachineRegistry().resolveBuildPlate(deviceProfileId, buildPlateId);
    } catch (error) {
      if (error instanceof KeyError) {
        throw new ValueError(pyStrip(error.message, "'"));
      }
      throw error;
    }
  }
  return [resolvedNozzleSize, deviceProfile, buildPlate];
}

function point(value: any): [number, number] {
  // `tuple(point)` keeps every coordinate of the point.
  return pyIterate(value).map(toNumber) as unknown as [number, number];
}

function polygon(value: any): [number, number][] {
  return pyIterate(value).map(point);
}

const req = pyGetItem;

/** Python passes layout values through unchanged; PyFloat/bigint become plain numbers. */
const num = (value: any): any => (value instanceof PyFloat ? value.value : typeof value === "bigint" ? Number(value) : value);

/**
 * Build placement input from decoded layout and geometry facts.
 * Returns null without a usable printable area.
 */
export function buildWipeTowerPlacementRequest(
  layout: Layout,
  options: {
    modelBounds: Rect;
    modelHeight: number;
    materialCount: number;
    printerId: string;
    slicer: string;
    nozzleSize: string;
    processLayout?: Layout | null;
    coatingLayerHeightMm?: number | null;
  },
): WipeTowerPlacementRequest | null {
  const { modelBounds, modelHeight, materialCount, printerId, slicer, nozzleSize } = options;
  const process = options.processLayout ?? layout;
  const printableArea = polygon(req(layout, "printable_area"));
  if (printableArea.length < 3) return null;

  const usesAnycubicTowerInterface = slicer === "AnycubicSlicerNext";
  const usesNativeTowerEnvelope = usesAnycubicTowerInterface;
  const usesRibWall = req(layout, "uses_rib_wall");
  const towerBrim = pyBool(req(layout, "tower_brim_auto"))
    ? pyMin2(8.0, (pyMax2(0.0, modelHeight) / 100.0) * 8.0)
    : num(req(layout, "tower_brim_width"));
  let layerHeight = num(req(process, "layer_height"));
  const firstLayerValue = Object.prototype.hasOwnProperty.call(process, "initial_layer_height")
    ? req(process, "initial_layer_height")
    : null;
  if (slicer === "BambuStudio" && pyBool(firstLayerValue) && num(firstLayerValue) > 0) {
    // The tower footprint must also hold the purge on its first layer.
    layerHeight = pyMin2(layerHeight, num(firstLayerValue));
  }
  if (options.coatingLayerHeightMm !== null && options.coatingLayerHeightMm !== undefined) {
    layerHeight = pyMin2(layerHeight, options.coatingLayerHeightMm);
  }
  const optional = (key: string, fallback: any): any =>
    Object.prototype.hasOwnProperty.call(layout, key) ? layout[key] : fallback;
  const squareRibBodyValue = optional("tower_square_rib_body", null);
  return createWipeTowerPlacementRequest({
    printableArea,
    bedExclusions: pyIterate(req(layout, "bed_exclusions")).map(polygon),
    extruderPrintableAreas: pyIterate(req(layout, "extruder_printable_areas")).map(polygon),
    modelBounds,
    modelHeight: pyMax2(0.0, pyFloatValue(modelHeight)),
    modelBrim: num(req(process, "model_brim")),
    materialCount: pyMax2(1, Number(pyInt(materialCount))),
    layerHeight,
    nozzleDiameter: pyMax2(0.1, pyFloatValue(nozzleSize)),
    purgeVolume: num(req(layout, "purge_volume")),
    toolPurgeVolumes: Array.from(optional("tower_tool_purge_volumes", []), (value: any) => toNumber(value)),
    towerX: num(req(layout, "tower_x")),
    towerY: num(req(layout, "tower_y")),
    towerWidth: num(req(layout, "tower_width")),
    towerRotation: num(req(layout, "tower_rotation")),
    towerBrim: usesNativeTowerEnvelope ? 0.0 : towerBrim,
    towerInfillSpacingRatio: num(req(layout, "tower_infill_spacing_ratio")),
    cyclicToolchanges: pyBool(optional("tower_cyclic_toolchanges", false)),
    towerWallTypes: Array.from(optional("tower_wall_types", [])),
    towerRibWidth:
      pyBool(usesRibWall) && !usesNativeTowerEnvelope ? num(req(layout, "tower_rib_width")) : 0.0,
    towerExtraRibLength: num(req(layout, "tower_extra_rib_length")),
    // `uses_rib_wall and (...)` keeps a falsy uses_rib_wall value as is.
    towerSquareRibBody: (pyBool(usesRibWall)
      ? squareRibBodyValue !== null
        ? squareRibBodyValue
        : printerId.startsWith("bambu-") && (slicer === "BambuStudio" || slicer === "OrcaSlicer")
      : usesRibWall) as boolean,
    towerPreviewXGuardEnabled: pyBool(optional("tower_preview_x_guard_enabled", false)),
    towerPreviewXGuardMargin: pyMax2(
      0.0,
      pyFloatValue(pyBool(optional("tower_preview_x_guard_margin", null)) ? req(layout, "tower_preview_x_guard_margin") : 0.0),
    ),
    extruderCount: Number(pyInt(req(layout, "extruder_count"))),
    nozzleChangeVolume: num(optional("nozzle_change_volume", 0.0)),
    separateMaterialBands: slicer === "BambuStudio" || slicer === "QIDIStudio",
    filamentChangeVolume: num(req(layout, "filament_change_volume")),
    modelTowerClearance: 8.0,
    edgeClearance: usesNativeTowerEnvelope ? 0.0 : 2.0,
    preferredEdgeClearance: 4.0,
    preferredTopEdgeClearance: printerId === "elegoo-cc2" ? ELEGOO_CC2_PREFERRED_TOP_EDGE_CLEARANCE_MM : 0.0,
    preferVerticalStrip: printerId === "bambu-a1-mini",
    minimumTowerFootprintWidth: usesAnycubicTowerInterface ? ANYCUBIC_TOWER_MIN_FOOTPRINT_WIDTH_MM : 0.0,
    minimumTowerDepth: usesAnycubicTowerInterface ? ANYCUBIC_TOWER_MIN_DEPTH_MM : 0.0,
  });
}

/**
 * Translate a usable body placement into FatCat's native tower request.
 * Returns no changes without a usable body layout.
 */
export function buildWipeTowerPatchSettings(placement: WipeTowerPlacementResult | null): Record<string, any> {
  if (placement === null || !placement.placementAvailable) return {};
  const settings: Record<string, any> = {
    enabled: true,
    width_mm: pyFloat(placement.towerWidth),
    rotation_deg: pyFloat(placement.towerRotation),
    positions: [{ plate_index: 0, x_mm: pyFloat(placement.towerX), y_mm: pyFloat(placement.towerY) }],
  };
  if (placement.towerWallType !== null) settings["wall_type"] = placement.towerWallType;
  return settings;
}

/** Describe Lumina's computed placement for Fat Cat to serialize. */
export function buildWipeTowerPlacementMetadataPayload(
  placement: WipeTowerPlacementResult | null,
  options: { enabled: boolean; outputPath: string; printerId: string; slicer: string },
): Record<string, any> {
  const { enabled, outputPath, printerId, slicer } = options;
  if (!enabled) {
    return {
      schema_version: 1,
      enabled: false,
      available: false,
      adapted: false,
      requires_manual_adjustment: false,
      warning_code: null,
      reason: "disabled_by_user",
    };
  }
  if (placement === null) {
    log.warning("Printable area unavailable for wipe-tower validation", {
      extra: {
        event: "wipe_tower_manual_adjustment_required",
        error_type: "PrintableAreaUnavailable",
        error_message:
          "Generated without scaling the model or disabling the wipe tower; " +
          "manual slicer validation is required.",
        path: outputPath,
        printer_id: printerId,
        slicer,
      },
    });
    return {
      schema_version: 1,
      enabled: true,
      available: false,
      adapted: false,
      requires_manual_adjustment: true,
      warning_code: WIPE_TOWER_MANUAL_WARNING_CODE,
      reason: "printable_area_unavailable",
    };
  }
  if (!placement.placementAvailable) {
    // Report the conservative search result without presenting an unsafe
    // candidate's translation or tower changes as an applied placement.
    return {
      schema_version: 1,
      enabled: true,
      available: true,
      adapted: false,
      placement_applied: false,
      requires_manual_adjustment: true,
      warning_code: WIPE_TOWER_MANUAL_WARNING_CODE,
      reason: placement.reason,
      model_size_mm: [pyFloat(placement.modelBounds.width), pyFloat(placement.modelBounds.height)],
      reserved_envelope_mm: [pyFloat(placement.modelOuterBounds.width), pyFloat(placement.modelOuterBounds.height)],
      envelope_policy: "axis_aligned_bounds_with_full_brim_allowance",
      printable_bounds_mm: placement.bedBounds ? [pyFloat(placement.bedBounds.width), pyFloat(placement.bedBounds.height)] : null,
    };
  }
  return {
    schema_version: 1,
    enabled: true,
    available: true,
    adapted: placement.adapted,
    placement_applied: true,
    model_brim_requires_review: placement.modelBrimRequiresReview,
    requires_manual_adjustment: placement.requiresManualAdjustment,
    warning_code: placement.warningCode,
    reason: placement.reason,
    model_translation_mm: placement.modelTranslation.map(pyFloat),
    model_bounds_mm: [
      pyFloat(placement.modelBounds.left),
      pyFloat(placement.modelBounds.bottom),
      pyFloat(placement.modelBounds.right),
      pyFloat(placement.modelBounds.top),
    ],
    model_outer_bounds_mm: [
      pyFloat(placement.modelOuterBounds.left),
      pyFloat(placement.modelOuterBounds.bottom),
      pyFloat(placement.modelOuterBounds.right),
      pyFloat(placement.modelOuterBounds.top),
    ],
    tower: {
      x_mm: pyFloat(placement.towerX),
      y_mm: pyFloat(placement.towerY),
      width_mm: pyFloat(placement.towerWidth),
      estimated_depth_mm: pyFloat(placement.towerDepth),
      rotation_deg: pyFloat(placement.towerRotation),
      outer_bounds_mm: [
        pyFloat(placement.towerOuterBounds.left),
        pyFloat(placement.towerOuterBounds.bottom),
        pyFloat(placement.towerOuterBounds.right),
        pyFloat(placement.towerOuterBounds.top),
      ],
    },
  };
}
