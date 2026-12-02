// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio) api/routers/calibration.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The generator call of `calibration_generate` (api/routers/calibration.py), as a compute task. Upstream runs it
 * in the route's thread; here the meshes and the 3MF/ZIP export run in a compute Worker. The preview images are
 * returned as PNG bytes (`pil_to_png_bytes`), so an encoding failure is a generation failure here instead of a
 * skipped optional preview; Pillow's PNG writer does not fail for these RGB/RGBA images.
 */
import {
  type CalibrationResult, generate5colorExtendedBatchZip, generate8colorBatchZip, generate8colorFullBatchZip,
  generateBwCalibrationBoard, generateCalibrationBoard, generateSmartBoard, generateSmartBoardRybw,
} from "../../core/calibration";
import type { TaskContext } from "../../engine/tasks";
import { transferResult } from "../../engine/tasks";
import { initImageCodec } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import { ensureMachineRegistrySource } from "../machine_registry_source";

export interface CalibrationWorkerPayload {
  /** `request.color_mode.value`; the route has already rejected other modes. */
  mode: string;
  block_size: number;
  gap: number;
  backing_thickness: number;
  eight_color_full_export: boolean;
  printer_id: string;
  slicer: string;
  nozzle_size: string;
  device_profile_id: string | null;
  build_plate_id: string | null;
}

export interface CalibrationWorkerResult {
  /** Storage path of the 3MF or ZIP, or null when the generator returned no file. */
  path: string | null;
  filename: string | null;
  /** PNG bytes of each preview image (the composite first, then the layers), or null. */
  previews: Uint8Array[] | null;
  status: string;
}

export const CALIBRATION_MODES: ReadonlySet<string> = new Set([
  "BW (Black & White)", "4-Color (RYBW)", "4-Color (CMYW)", "6-Color (CMYWGK 1296)", "6-Color (RYBWGK 1296)",
  "8-Color Max", "5-Color Extended (1444)",
]);

/** Generate the board of one calibration mode, as the branches of `calibration_generate`. */
export async function workerGenerateCalibration(
  payload: CalibrationWorkerPayload, _context?: TaskContext,
): Promise<CalibrationWorkerResult> {
  await ensureMachineRegistrySource();
  await initImageCodec();
  const { mode, block_size: blockSize, gap, backing_thickness: backingThicknessMm } = payload;
  const device = {
    printerId: payload.printer_id,
    slicer: payload.slicer,
    nozzleSize: payload.nozzle_size,
    deviceProfileId: payload.device_profile_id,
    buildPlateId: payload.build_plate_id,
  };
  let result: CalibrationResult;
  if (mode === "BW (Black & White)") {
    result = await generateBwCalibrationBoard(blockSize, gap, "White", backingThicknessMm, device);
  } else if (mode === "4-Color (RYBW)") {
    result = await generateCalibrationBoard("RYBW", blockSize, gap, "White", backingThicknessMm, device);
  } else if (mode === "4-Color (CMYW)") {
    result = await generateCalibrationBoard("CMYW", blockSize, gap, "White", backingThicknessMm, device);
  } else if (mode === "6-Color (CMYWGK 1296)") {
    result = await generateSmartBoard(blockSize, gap, { backingThicknessMm, ...device });
  } else if (mode === "6-Color (RYBWGK 1296)") {
    result = await generateSmartBoardRybw(blockSize, gap, backingThicknessMm, device);
  } else if (mode === "8-Color Max") {
    result = payload.eight_color_full_export
      ? await generate8colorFullBatchZip(blockSize, gap, backingThicknessMm, device)
      : await generate8colorBatchZip(blockSize, gap, backingThicknessMm, device);
  } else if (mode === "5-Color Extended (1444)") {
    result = await generate5colorExtendedBatchZip(blockSize, gap, backingThicknessMm, device);
  } else {
    throw new Error(`Unexpected calibration mode: ${mode}`); // the route checks the mode first
  }
  const [output, previews, status] = result;
  return transferResult({
    path: output?.path ?? null,
    filename: output?.filename ?? null,
    previews: previews === null ? null : previews.map((image) => encodePng(image)),
    status,
  });
}
