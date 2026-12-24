// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/calibration.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Calibration domain routes: calibration boards and the single-stage kit.
//
// Differences from the server version: the generators run in a compute task (`calibration.generate`,
// api/workers/calibration_workers.ts), which also encodes the preview PNGs. Generated files are engine storage
// files registered under upstream's file names. The export owner id uses the engine's request id.
import { paletteEntry } from "../../config/lut_metadata";
import { CoreError, CoreValidationError } from "../../core/errors";
import type { SingleStageKitResult } from "../../core/single_stage/kit";
import { OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { Image } from "../../lib/pillow_image";
import { initImageCodec } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import { HTTPException, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import { removeFile } from "../../engine/storage";
import { readWipeTowerPlacementWarnings } from "../../utils/bambu_3mf_writer";
import { fileRegistry, workerPool } from "../dependencies";
import { toHttpException } from "../errors";
import { validateExportDeviceSelection } from "../export_device_validation";
import type { FileRegistry } from "../file_registry";
import { CalibrationGenerateRequest } from "../schemas/calibration";
import { CalibrationResponse, SingleStageKitResponse } from "../schemas/responses";
import { SingleStageKitGenerateRequest } from "../schemas/single_stage";
import { getLogger } from "../structured_logging";
import { CALIBRATION_MODES } from "../workers/calibration_workers";

export const router = new APIRouter("/api/calibration");
export const STATELESS_EXPORT_TTL_SECONDS = 8 * 60 * 60;
export const CALIBRATION_GENERATION_FAILED_DETAIL =
  "Calibration board could not be generated. " +
  "Check calibration settings and try again.";
export const CALIBRATION_OUTPUT_PREPARATION_FAILED_DETAIL =
  "Calibration board output could not be prepared. Please try again.";
export const SINGLE_STAGE_KIT_GENERATION_FAILED_DETAIL =
  "Single-stage calibration kit could not be generated. " +
  "Check material and device settings and try again.";
export const SINGLE_STAGE_KIT_OUTPUT_PREPARATION_FAILED_DETAIL =
  "Single-stage calibration kit output could not be prepared. Please try again.";
const log = getLogger("api.routers.calibration");

const isError = (e: unknown, types: readonly (abstract new (...args: never[]) => Error)[]): e is Error =>
  types.some((type) => e instanceof type);

/** Best-effort delete for route-owned generated exports. */
async function removeGeneratedPath(path: string | null): Promise<void> {
  if (!path) return;
  try {
    await removeFile(path);
  } catch (e) {
    if (!(e instanceof OSError)) throw e;
  }
}

/** Best-effort cleanup for failed multi-file stateless exports. */
async function rollbackStatelessExportRegistration(
  registry: FileRegistry, fileIds: readonly (string | null)[], generatedPaths: readonly (string | null)[],
): Promise<void> {
  for (const fileId of fileIds) {
    if (!fileId) continue;
    try {
      await registry.cleanupFile(fileId);
    } catch (e) {
      if (!isError(e, [OSError, RuntimeError, ValueError])) throw e;
    }
  }
  for (const path of generatedPaths) await removeGeneratedPath(path);
}

/** Map core exceptions to sanitized HTTP 500 errors. */
function handleCoreError(e: Error, context: string, publicDetail: string): never {
  log.error("Calibration core operation failed", {
    event: "calibration_core_operation_failed", context, error_type: e.name, error_message: e.message,
  });
  throw withCause(new HTTPException(500, publicDetail), e);
}

/** Map FileRegistry/export handoff failures to readable HTTP errors. */
function handleOutputPreparationError(e: Error, context: string, publicDetail: string): never {
  log.error("Calibration output preparation failed", {
    event: "calibration_output_preparation_failed", context, error_type: e.name, error_message: e.message,
  });
  throw withCause(new HTTPException(500, publicDetail), e);
}

/** Record a degraded optional preview without failing the export. */
function logOptionalPreviewRegistrationFailure(e: Error, context: string, exportIds: readonly (string | null)[]): void {
  log.warning("Calibration optional preview registration failed", {
    event: "calibration_preview_registration_failed", context,
    export_ids: exportIds.filter((fileId) => fileId), error_type: e.name, error_message: e.message,
  });
}

/** A per-request registry owner id for stateless TTL exports. */
function newStatelessExportSid(prefix: string, requestId: string | null): string {
  const uniqueSuffix = crypto.randomUUID().replaceAll("-", "");
  return requestId ? `${prefix}:${requestId}:${uniqueSuffix}` : `${prefix}:${uniqueSuffix}`;
}

const CORE_ERRORS = [CoreError, OSError, RuntimeError, PyTypeError, ValueError] as const;
const REGISTRATION_ERRORS = [OSError, RuntimeError, PyTypeError, ValueError] as const;

/** Generate a printable calibration board. */
router.post("/generate", { body: CalibrationGenerateRequest, response: CalibrationResponse }, async ({
  body: request, request: httpRequest,
}) => {
  await validateExportDeviceSelection({
    printerId: request.printer_id,
    slicer: request.slicer,
    nozzleSize: request.nozzle_size,
    deviceProfileId: request.device_profile_id,
    buildPlateId: request.build_plate_id,
    custom3mfTemplateId: request.custom_3mf_template_id,
  });
  const mode = request.color_mode;
  const backingThicknessMm = request.backing_thickness;
  let result;
  try {
    if (!CALIBRATION_MODES.has(mode)) throw new HTTPException(422, `Unsupported color mode: ${mode}`);
    result = await workerPool.submit("calibration.generate", {
      mode,
      block_size: request.block_size,
      gap: request.gap,
      backing_thickness: backingThicknessMm,
      eight_color_full_export: request.eight_color_full_export,
      printer_id: request.printer_id,
      slicer: request.slicer,
      nozzle_size: request.nozzle_size,
      device_profile_id: request.device_profile_id,
      build_plate_id: request.build_plate_id,
    }, { signal: httpRequest.signal });
  } catch (e) {
    if (e instanceof HTTPException) throw e;
    if (e instanceof CoreValidationError) throw toHttpException(e, "Calibration generation");
    if (isError(e, CORE_ERRORS)) handleCoreError(e, "Calibration generation", CALIBRATION_GENERATION_FAILED_DETAIL);
    throw e;
  }
  const { path, filename, previews: previewImgs, status } = result;

  // Register files via FileRegistry
  const sid = newStatelessExportSid("calibration", httpRequest.headers.get("x-request-id"));
  let previewUrl: string | null = null;
  let previewId: string | null = null;
  let layerUrls: string[] = [];
  let downloadId: string | null = null;
  let placementWarnings: string[] = [];
  try {
    // Upstream passes a None path on to these calls, which then raise TypeError.
    if (path === null || filename === null) throw new PyTypeError("expected str, bytes or os.PathLike object, not NoneType");
    placementWarnings = await readWipeTowerPlacementWarnings(path);
    downloadId = await fileRegistry.registerPath(sid, path, filename, { ttlSeconds: STATELESS_EXPORT_TTL_SECONDS });
  } catch (e) {
    if (!isError(e, REGISTRATION_ERRORS)) throw e;
    await rollbackStatelessExportRegistration(fileRegistry, [downloadId], [path]);
    handleOutputPreparationError(e, "Calibration output registration", CALIBRATION_OUTPUT_PREPARATION_FAILED_DETAIL);
  }

  const previewFileIds: (string | null)[] = [];
  try {
    if (previewImgs !== null && previewImgs.length > 0) {
      previewId = await fileRegistry.registerBytes(sid, previewImgs[0]!, "preview.png", {
        ttlSeconds: STATELESS_EXPORT_TTL_SECONDS,
      });
      previewFileIds.push(previewId);
      previewUrl = `/api/files/${previewId}`;
      for (const [idx, layerImg] of previewImgs.slice(1).entries()) {
        const layerId = await fileRegistry.registerBytes(sid, layerImg, `layer_${idx + 1}.png`, {
          ttlSeconds: STATELESS_EXPORT_TTL_SECONDS,
        });
        previewFileIds.push(layerId);
        layerUrls.push(`/api/files/${layerId}`);
      }
    }
  } catch (e) {
    if (!isError(e, REGISTRATION_ERRORS)) throw e;
    await rollbackStatelessExportRegistration(fileRegistry, previewFileIds, []);
    previewUrl = null;
    previewId = null;
    layerUrls = [];
    logOptionalPreviewRegistrationFailure(e, "Calibration preview registration", [downloadId]);
  }

  const backingColorForLog =
    ["BW (Black & White)", "4-Color (RYBW)", "4-Color (CMYW)"].includes(mode) ? "White" : "n/a";
  log.info("Calibration board generated", {
    event: "calibration_generate_done",
    color_mode: mode,
    download_id: downloadId,
    preview_id: previewId,
    block_size_mm: request.block_size,
    gap_mm: request.gap,
    backing_color: backingColorForLog,
    printer_id: request.printer_id,
    slicer: request.slicer,
    nozzle_size: request.nozzle_size,
  });

  return CalibrationResponse.create({
    status: "ok",
    message: status,
    download_url: `/api/files/${downloadId}`,
    preview_url: previewUrl,
    layer_urls: layerUrls.length > 0 ? layerUrls : null,
    threemf_disk_path: null,
    warnings: placementWarnings,
  });
});

/** Generate a ChromaPrint3D-compatible single-stage kit. */
router.post("/generate-single-stage-kit", {
  body: SingleStageKitGenerateRequest, response: SingleStageKitResponse,
}, async ({ body: request, request: httpRequest }) => {
  await validateExportDeviceSelection({
    printerId: request.printer_id,
    slicer: request.slicer,
    nozzleSize: request.nozzle_size,
    deviceProfileId: request.device_profile_id,
    buildPlateId: request.build_plate_id,
    custom3mfTemplateId: request.custom_3mf_template_id,
  });
  let result: SingleStageKitResult;
  try {
    const palette = request.palette.map((entry) => paletteEntry({
      color: entry.color, material: entry.material, hex_color: entry.hex_color, color_name: entry.color_name,
    }));
    // generate_single_stage_kit runs in the compute task single_stage.kit (core/single_stage/kit.ts).
    result = await workerPool.submit("single_stage.kit", {
      palette,
      substrate_id: request.substrate_id,
      substrate_display_name: request.substrate_display_name,
      material_default: request.material_default,
      layer_height_mm: request.layer_height_mm,
      printer_id: request.printer_id,
      slicer: request.slicer,
      nozzle_size: request.nozzle_size,
      device_profile_id: request.device_profile_id,
      build_plate_id: request.build_plate_id,
    }, { signal: httpRequest.signal });
  } catch (e) {
    if (e instanceof CoreValidationError) throw toHttpException(e, "Single-stage kit generation");
    if (isError(e, CORE_ERRORS)) {
      handleCoreError(e, "Single-stage kit generation", SINGLE_STAGE_KIT_GENERATION_FAILED_DETAIL);
    }
    throw e;
  }

  const sid = newStatelessExportSid("single-stage-kit", httpRequest.headers.get("x-request-id"));
  let kitId: string | null = null;
  let manifestId: string | null = null;
  try {
    kitId = await fileRegistry.registerPath(sid, result.zip_path, result.zip_filename, {
      ttlSeconds: STATELESS_EXPORT_TTL_SECONDS,
    });
    manifestId = await fileRegistry.registerPath(sid, result.manifest_path, result.manifest_filename, {
      ttlSeconds: STATELESS_EXPORT_TTL_SECONDS,
    });
  } catch (e) {
    if (!isError(e, REGISTRATION_ERRORS)) throw e;
    await rollbackStatelessExportRegistration(fileRegistry, [kitId, manifestId], [result.zip_path, result.manifest_path]);
    handleOutputPreparationError(e, "Single-stage kit output registration", SINGLE_STAGE_KIT_OUTPUT_PREPARATION_FAILED_DETAIL);
  }

  let previewId: string | null = null;
  try {
    await initImageCodec();
    previewId = await fileRegistry.registerBytes(
      sid, encodePng(Image.fromArray(result.preview_image)), "single_stage_preview.png",
      { ttlSeconds: STATELESS_EXPORT_TTL_SECONDS },
    );
  } catch (e) {
    if (!isError(e, REGISTRATION_ERRORS)) throw e;
    await rollbackStatelessExportRegistration(fileRegistry, [previewId], []);
    previewId = null;
    logOptionalPreviewRegistrationFailure(e, "Single-stage kit preview registration", [kitId, manifestId]);
  }
  log.info("Single-stage calibration kit generated", {
    event: "calibration_generate_single_stage_kit_done",
    kit_id: kitId,
    manifest_id: manifestId,
    preview_id: previewId,
    palette_size: request.palette.length,
    substrate_id: request.substrate_id,
    layer_height_mm: request.layer_height_mm,
    jobs_count: result.jobs.length,
  });
  return SingleStageKitResponse.create({
    status: "ok",
    message: result.message,
    kit_download_url: `/api/files/${kitId}`,
    preview_url: previewId ? `/api/files/${previewId}` : null,
    manifest_url: `/api/files/${manifestId}`,
    jobs: result.jobs as never,
  });
});
