// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/export_device_validation.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { CoreValidationError } from "../core/errors.ts";
import {
  type MachineRegistry,
  type MachineRegistrySource,
  MachineRegistrySelectionError,
  loadMachineRegistry,
  resolveMachineRegistryRoot,
  validateDeviceProfileSelection,
} from "../core/machine_registry.ts";
import { FileNotFoundError, KeyError, OSError, PyTypeError, ValueError } from "../engine/errors.ts";
import { HTTPException, withCause } from "../engine/http.ts";
import { pyStrip } from "../lib/py_builtins.ts";
import { loadFatcat } from "../wasm/fatcat.ts";
import { toHttpException } from "./errors.ts";
import { ensureMachineRegistrySource } from "./machine_registry_source.ts";

/**
 * `_machine_registry_path()`. The web registry is injected text rather than a file, so this is the
 * injected source; null plays the part of a missing `registry.json`.
 */
export function machineRegistryPath(): MachineRegistrySource | null {
  return resolveMachineRegistryRoot();
}

export interface ExportDeviceSelection {
  printerId: string;
  slicer: string;
  nozzleSize: string;
  deviceProfileId: string | null | undefined;
  buildPlateId: string | null | undefined;
  custom3mfTemplateId?: string | null;
  supportsCustomTemplate?: boolean;
}

/** Python `load_machine_registry(_machine_registry_path())`, including FatCat's Prusa devices. */
async function loadRegistry(): Promise<MachineRegistry> {
  // The same source as the system router: the published registry files (`api/machine_registry_source.ts`).
  await ensureMachineRegistrySource();
  const source = machineRegistryPath();
  if (source === null) throw new FileNotFoundError("Machine registry not found: registry.json");
  // Python's FatCat is a native module that is always loaded; here it is fetched on first use.
  await loadFatcat();
  return loadMachineRegistry(source);
}

/**
 * Validate explicit machine-registry selections at the API boundary.
 *
 * Legacy clients that send neither registry field stay compatible; an explicit device is checked strictly.
 * Throws `HTTPException`: 422 for invalid combinations, 503 when the registry cannot be loaded; custom
 * templates give 400 when unsupported, 404 when missing and 422 for another device or layout.
 */
export async function validateExportDeviceSelection(selection: ExportDeviceSelection): Promise<void> {
  const {
    printerId, slicer, nozzleSize, deviceProfileId, buildPlateId,
    custom3mfTemplateId = null, supportsCustomTemplate = false,
  } = selection;
  if (custom3mfTemplateId) {
    if (!supportsCustomTemplate) {
      throw new HTTPException(400, "Custom 3MF templates are not supported for this export.");
    }
    const { loadExportProjectSettings } = await import("../utils/bambu_3mf_writer.ts");
    try {
      await loadExportProjectSettings(printerId, slicer, nozzleSize, deviceProfileId ?? null, {
        custom3mfTemplateId, prepareMaterials: false,
      });
    } catch (exc) {
      if (exc instanceof CoreValidationError) throw toHttpException(exc, "Custom 3MF template");
      if (exc instanceof FileNotFoundError) {
        throw new HTTPException(404, "Custom 3MF template was not found. Select or import a template again.");
      }
      if (exc instanceof ValueError) throw new HTTPException(400, exc.message);
      throw exc;
    }
  }
  const selectedDeviceId = pyStrip(deviceProfileId || "");
  const selectedPlateId = pyStrip(buildPlateId || "");
  if (!selectedDeviceId) {
    if (selectedPlateId) throw new HTTPException(422, "build_plate_id requires device_profile_id.");
    return;
  }

  let registry: MachineRegistry;
  try {
    registry = await loadRegistry();
  } catch (exc) {
    if (exc instanceof OSError || exc instanceof ValueError || exc instanceof KeyError || exc instanceof PyTypeError) {
      throw withCause(new HTTPException(503, "Machine registry is unavailable."), exc);
    }
    throw exc;
  }

  try {
    validateDeviceProfileSelection(registry, {
      deviceProfileId: selectedDeviceId,
      printerId,
      slicer,
      nozzleSize,
      buildPlateId: selectedPlateId,
    });
  } catch (exc) {
    if (exc instanceof MachineRegistrySelectionError) throw new HTTPException(422, exc.message);
    throw exc;
  }
}
