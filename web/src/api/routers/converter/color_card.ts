// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/color_card.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Colour-card 3MF generation: a printable swatch card from the session palette, made through the vector
// pipeline. The route checks and the task call are ported; core.color_card.generate_color_card_svg is not in
// main, so a valid request answers 501 before the worker runs (see generateColorCardSvg in generate.ts).
import { DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID } from "../../../config/printers";
import { NotImplementedError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { fileExists } from "../../../engine/storage";
import { nativeFileExists } from "../../../core/native_reference";
import { readWipeTowerPlacementWarnings } from "../../../utils/bambu_3mf_writer";
import { fileRegistry, sessionStore, workerPool } from "../../dependencies";
import { validateExportDeviceSelection } from "../../export_device_validation";
import { getPreviewCacheMetadata, isDict, isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import { ModelingMode } from "../../schemas/converter";
import { GenerateResponse } from "../../schemas/responses";
import type { SessionData } from "../../session_store";
import { getLogger } from "../../structured_logging";
import type { ModelWorkerResult } from "../../workers/converter_workers";
import {
  BATCH_DOWNLOAD_TTL_SECONDS, LUT_DATA_UNAVAILABLE_DETAIL, PREVIEW_CACHE_INVALID_DETAIL,
  PREVIEW_CACHE_UNAVAILABLE_DETAIL, PREVIEW_COLOR_PALETTE_UNAVAILABLE_DETAIL, isRouterHandledError, requireSession,
  resolveMaterialBackingIndex, resolveSessionDynamicMaterialSettings,
} from "./common";
import { generateColorCardSvg, removeTempPath } from "./generate";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.color_card");
const COLOR_CARD_GENERATION_FAILED_DETAIL =
  "Color card 3MF generation failed. Re-run preview and try generating the color card again.";

/** Preview-cache metadata needed for colour-card generation. */
function requireColorCardCacheMetadata(sessionData: SessionData): Record<string, any> {
  const cache = sessionData.preview_cache ?? null;
  if (cache === null) throw new HTTPException(409, PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (!isDict(cache)) throw new HTTPException(409, PREVIEW_CACHE_INVALID_DETAIL);
  if (isPreviewCacheArtifactRef(cache)) return getPreviewCacheMetadata(cache);
  return cache;
}

export const ColorCardRequest = t.model("ColorCardRequest", {
  session_id: t.str(),
  target_width_mm: t.float().default(100.0),
  spacer_thick: t.float().default(0.48),
  show_labels: t.bool().default(true),
  printer_id: t.str().default(DEFAULT_PRINTER_ID),
  slicer: t.str().default(DEFAULT_SLICER_ID),
  custom_3mf_template_id: t.str().nullable().default(null),
  nozzle_size: t.str().default("0.4"),
  device_profile_id: t.str().nullable().default(null),
  build_plate_id: t.str().nullable().default(null),
  enable_wipe_tower_auto_placement: t.bool().default(true),
});
export type ColorCardRequest = t.Infer<typeof ColorCardRequest>;

async function pathExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path);
  } catch {
    return false;
  }
}

/** Generate a printable colour-card 3MF from the session palette. */
router.post("/color-card", { body: ColorCardRequest, response: GenerateResponse }, async ({ body }) => {
  try {
    return await generateColorCard(body);
  } catch (error) {
    if (error instanceof NotImplementedError) throw new HTTPException(501, error.message);
    throw error;
  }
});

async function generateColorCard(body: ColorCardRequest): Promise<GenerateResponse> {
  const apiStarted = performance.now();
  await validateExportDeviceSelection({
    printerId: body.printer_id, slicer: body.slicer, nozzleSize: body.nozzle_size,
    deviceProfileId: body.device_profile_id, buildPlateId: body.build_plate_id,
    custom3mfTemplateId: body.custom_3mf_template_id,
  });

  // 1. Session and cache.
  const sessionData = requireSession(sessionStore, body.session_id);
  const cache = requireColorCardCacheMetadata(sessionData);
  let lutPath: string | null = sessionData.lut_path ?? null;
  const sessionMaterialSource: string = sessionData.material_source ?? "lut";
  if (sessionMaterialSource !== "material_archive") {
    if (!lutPath || !(await nativeFileExists(lutPath))) throw new HTTPException(409, LUT_DATA_UNAVAILABLE_DETAIL);
  } else {
    lutPath = "__material_archive__";
  }
  const dynamicMaterialSettings = resolveSessionDynamicMaterialSettings({
    sessionData, request: body as unknown as Record<string, unknown>, fieldsSet: t.modelFieldsSet(body),
    materialSource: String(sessionMaterialSource || "lut"), nativeSvgVector: false,
  });
  if (dynamicMaterialSettings[0]) {
    throw new HTTPException(422,
      "Dynamic material layer count does not support generated color-card SVGs. Use a native uploaded SVG instead.");
  }

  // 2. Unique colours from the preview cache.
  const colorPalette = cache.color_palette;
  if (!colorPalette || !colorPalette.length) throw new HTTPException(409, PREVIEW_COLOR_PALETTE_UNAVAILABLE_DETAIL);
  const hexColors: string[] = (colorPalette as Record<string, unknown>[])
    .filter((entry) => "hex" in entry).map((entry) => entry.hex as string);
  if (!hexColors.length) throw new HTTPException(409, "color_palette contains no hex entries.");
  log.info("Color card generation started", {
    event: "color_card_init", session_id: body.session_id, color_count: hexColors.length,
    target_width_mm: body.target_width_mm,
  });

  // 3. The colour-card SVG.
  const svgPath = await generateColorCardSvg(hexColors, { showLabels: body.show_labels });
  sessionStore.registerTempFile(body.session_id, svgPath);

  // 4. Minimal vector generation parameters.
  const colorConf = cache.color_conf ?? {};
  const params: Record<string, unknown> = {
    target_width_mm: body.target_width_mm,
    spacer_thick: body.spacer_thick,
    structure_mode: "Single-sided",
    color_mode: cache.color_mode ?? "4-Color CMYW",
    color_layers: colorConf.layer_count ?? null,
    layer_height_mm: null,
    model_enable: false,
    model_only: false,
    model_threshold: null,
    model_margin: null,
    add_loop: false,
    loop_width: 0,
    loop_length: 0,
    loop_hole: 0,
    loop_pos: null,
    enable_fridge_magnet: false,
    fridge_magnets: [],
    loop_angle: 0,
    loop_offset_x: 0,
    loop_offset_y: 0,
    loop_position_preset: null,
    modeling_mode: ModelingMode.VECTOR,
    quantize_colors: hexColors.length,
    replacement_regions: null,
    recipe_overrides: null,
    recipe_override_masks_path: null,
    separate_backing: false,
    enable_relief: false,
    height_mode: "color",
    heightmap_path: null,
    color_height_map: null,
    heightmap_max_height: null,
    enable_cleanup: false,
    enable_outline: false,
    outline_width: null,
    enable_cloisonne: false,
    wire_width_mm: null,
    wire_height_mm: null,
    free_color_set: null,
    enable_coating: false,
    coating_height_mm: 0.08,
    hue_weight: 0.0,
    chroma_gate: 0,
    use_lut_constrained: false,
    auto_dynamic_range: false,
    matched_rgb_path: null,
    mask_solid_path: null,
    material_matrix_path: null,
    printer_id: body.printer_id,
    slicer: body.slicer,
    nozzle_size: body.nozzle_size,
    device_profile_id: body.device_profile_id,
    build_plate_id: body.build_plate_id,
    enable_base_layer_height_modifier: false,
    enable_wipe_tower_auto_placement: body.enable_wipe_tower_auto_placement,
    material_source: sessionMaterialSource,
  };
  if (sessionMaterialSource === "material_archive") {
    const selectedMaterials = sessionData.selected_materials || [];
    params.selected_materials = selectedMaterials;
    params.material_layer_count = sessionData.material_layer_count ?? null;
    params.material_layer_height_mm = sessionData.material_layer_height_mm ?? null;
    params.material_grid_resolution = sessionData.material_grid_resolution ?? null;
    params.material_backing_material_index = resolveMaterialBackingIndex(
      selectedMaterials, sessionData.material_backing_material_index ?? null,
    );
  }

  // 5. The compute task (no signal: the original does not cancel it either).
  const workerStarted = performance.now();
  let result: ModelWorkerResult;
  try {
    result = await workerPool.submit("converter.model", { image_path: svgPath, lut_path: lutPath, params });
  } catch (error) {
    if (error instanceof NotImplementedError) throw error;
    if (isRouterHandledError(error)) throw new HTTPException(500, COLOR_CARD_GENERATION_FAILED_DETAIL);
    throw error;
  }
  const workerElapsed = performance.now() - workerStarted;

  // 6. Register the result files.
  const threemfPath = result.threemf_path ?? null;
  const glbPath = result.glb_path ?? null;
  const statusMsg = result.status_msg ?? "";
  if (!threemfPath || !(await pathExists(threemfPath))) throw new HTTPException(500, COLOR_CARD_GENERATION_FAILED_DETAIL);

  const placementWarnings = await readWipeTowerPlacementWarnings(threemfPath);
  let preview3dUrl: string | null = null;
  let downloadId: string | null = null;
  let registrationComplete = false;
  let glbRegistered = false;
  try {
    try {
      downloadId = await fileRegistry.registerPath(crypto.randomUUID(), threemfPath, undefined, {
        ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
      });
    } catch (error) {
      if (!isRouterHandledError(error)) throw error;
      log.error("Color card 3MF download registration failed", {
        event: "color_card_download_registration_failed", session_id: body.session_id,
        artifact_role: "threemf_download", error_type: error.name, error_message: error.message, path: threemfPath,
        error,
      });
      throw new HTTPException(500, COLOR_CARD_GENERATION_FAILED_DETAIL);
    }
    if (glbPath && (await pathExists(glbPath))) {
      try {
        const glbId = await fileRegistry.registerPath(body.session_id, glbPath);
        glbRegistered = true;
        preview3dUrl = `/api/files/${glbId}`;
      } catch (error) {
        log.warning("Color card GLB preview registration failed", {
          event: "color_card_glb_registration_failed", session_id: body.session_id,
          error_type: error instanceof Error ? error.name : typeof error,
          error_message: error instanceof Error ? error.message : String(error), path: glbPath,
        });
      }
    }
    registrationComplete = true;
  } finally {
    if (downloadId === null) await removeTempPath(threemfPath);
    else if (!registrationComplete) await fileRegistry.cleanupFile(downloadId).catch(() => 0);
    if (glbPath && !glbRegistered) await removeTempPath(glbPath);
  }

  log.info("Color card generation complete", {
    event: "color_card_done", session_id: body.session_id, color_count: hexColors.length,
    duration_ms: Math.round((performance.now() - apiStarted) * 1000) / 1000,
    worker_ms: Math.round(workerElapsed * 1000) / 1000,
  });
  return GenerateResponse.create({
    status: "ok",
    message: statusMsg || "Color card generated",
    download_url: `/api/files/${downloadId}`,
    preview_3d_url: preview3dUrl,
    threemf_disk_path: null,
    warnings: placementWarnings,
  });
}
