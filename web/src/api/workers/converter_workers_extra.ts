// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/converter_workers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The puzzle path of converter_workers.py: `_submit_puzzle_worker` (a compute task) and
// `_batch_extract_slots_from_3mf` (called by the puzzle route in the engine, as in Python).
// `_normalize_puzzle_piece_target_width` and `worker_generate_model` are in converter_workers.ts
// (normalizePuzzlePieceTargetWidth, workerGenerateModel), which this task calls.
// Difference: api.worker_diagnostics.report_worker_stage publishes the stage of a worker process for crash
// reports. The Web has no such channel; the stage is logged at debug level instead.
// Also the batch item task `worker_batch_convert_item` (workerBatchConvertItem). Difference: storage has no
// directories or renames, so the 3MF and GLB keep the storage paths the pipeline wrote and the sidecar gets a
// new one; the `<artifact_prefix><stem>` names of Python are not used (the route deletes the returned paths).
import { convertImageTo3d } from "../../core/converter";
import { BrowserTemplateStore } from "../../core/custom_3mf_template_store";
import { setTemplateStore } from "../../core/custom_3mf_templates";
import { TaskCancelled } from "../../core/task_cancellation";
import type { TaskContext } from "../../engine/tasks";
import { fileExists, readFile, removeFile, writeFile } from "../../engine/storage";
import { FileNotFoundError, NotImplementedError, OSError, ValueError } from "../../engine/errors";
import { pyBool } from "../../lib/py_builtins";
import { pyFloat, pyJsonDumps } from "../../lib/python_json";
import { openZipFile } from "../../lib/zip_file";
import {
  type JsonObject, type MetadataTarget, type SourceMaterialTarget, readSourceMetadata, selectMetadataTarget,
} from "../../utils/fatcat_metadata";
import { readMergeSourceInfo } from "../../utils/merged_bambu_3mf_writer";
import { initGeos } from "../../wasm/geos";
import { initImageCodec } from "../../lib/pillow_open";
import { loadFatcat } from "../../wasm/fatcat";
import { ensureMachineRegistrySource } from "../machine_registry_source";
import { getLogger } from "../structured_logging";
import { type ModelWorkerResult, workerGenerateModel } from "./converter_workers";

const log = getLogger("api.workers.converter_workers");

/** `Path(path).stem` for a storage path or a file name. */
function pathStem(path: string): string {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Run a piece export (`_submit_puzzle_worker`): the puzzle route's task for one piece. */
export async function submitPuzzleWorker(
  payload: { image_path: string; lut_path: string; params: Record<string, unknown> },
  context?: TaskContext,
): Promise<ModelWorkerResult> {
  // The piece boundary needs GEOS and the piece image the codec of this Worker.
  await Promise.all([initImageCodec(), initGeos()]);
  const outputPath = payload.params.export_only_3mf_path;
  if (pyBool(outputPath) && typeof outputPath === "string") {
    const stem = pathStem(outputPath);
    const label = stem.startsWith("piece-") ? stem.slice("piece-".length) : stem;
    log.debug("Puzzle worker stage", { event: "worker_stage", worker_phase: "piece_input", worker_piece_label: label });
  }
  return workerGenerateModel(payload, context);
}

/** Read canonical source slots through Fat Cat (`_batch_extract_slots_from_3mf`). */
export async function batchExtractSlotsFrom3mf(
  threemfPath: string,
  target: MetadataTarget | SourceMaterialTarget | null = null,
): Promise<JsonObject[]> {
  await loadFatcat();
  const file = await readFile(threemfPath);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", threemfPath);
  return (await readSourceMetadata(await openZipFile(file), { target })).slots as JsonObject[];
}

// ---------------------------------------------------------------- worker_batch_convert_item

/** The keyword parameters of `worker_batch_convert_item` and their defaults. */
const BATCH_ITEM_DEFAULTS = {
  hue_weight: 0.0,
  chroma_gate: 15.0,
  enable_relief: false,
  height_mode: "color",
  color_height_map: null as Record<string, number> | null,
  heightmap_max_height: null as number | null,
  svg_pixels_per_mm: 10.0, // config.SVG_PIXELS_PER_MM_DEFAULT
  printer_id: "bambu-h2d",
  slicer: "BambuStudio",
  nozzle_size: "0.4",
  enable_base_layer_height_modifier: true,
  model_enable: false,
  model_only: false,
  model_threshold: null as number | null,
  model_margin: null as number | null,
  material_source: "lut",
  selected_materials: null as string[] | null,
  material_layer_count: null as number | null,
  material_layer_height_mm: null as number | null,
  material_grid_resolution: null as number | null,
  material_backing_material_index: null as number | null,
  use_lut_constrained: false,
  auto_dynamic_range: false,
  high_precision_3d_preview: false,
  device_profile_id: null as string | null,
  build_plate_id: null as string | null,
  backing_infill_density_percent: 100,
  material_dynamic_layer_count_enabled: false,
  material_min_layer_count: 5,
  material_max_layer_count: 10,
  material_delta_e00_tolerance: 0.5,
  separate_backing: false,
  enable_wipe_tower_auto_placement: true,
  svg_hole_compensation_enabled: false,
  svg_hole_max_area_mm2: 0.5,
  svg_hole_max_width_mm: 0.1,
  enable_coating: false,
  coating_height_mm: 0.08,
  native_filament_profiles: null as Record<string, string> | null,
  coating_material: null as Record<string, string> | null,
  enable_outline: false,
  outline_width: 2.0,
  external_spool_material: null as string | null,
  materials_dir: null as string | null,
};

/** The arguments of `worker_batch_convert_item`, by name. */
export type BatchItemWorkerArgs = {
  image_path: string;
  lut_path: string;
  target_width_mm: number;
  spacer_thick: number;
  structure_mode: string;
  color_mode: string;
  modeling_mode_value: string;
  color_layers: number | null;
  layer_height_mm: number | null;
  quantize_colors: number;
  enable_cleanup: boolean;
  artifact_prefix: string;
} & Partial<typeof BATCH_ITEM_DEFAULTS>;

export interface BatchItemWorkerResult {
  threemf_path: string | null;
  preview_glb_path: string | null;
  metadata_sidecar_path: string | null;
  /** `(width_mm, depth_mm)` */
  xy_bbox_mm: [number, number];
  status_msg: string;
}

const MODELING_MODE_VALUES = new Set(["high-fidelity", "pixel", "vector", "color-card"]);

const failedBatchItem = (statusMsg: string): BatchItemWorkerResult => ({
  threemf_path: null, preview_glb_path: null, metadata_sidecar_path: null, xy_bbox_mm: [0.0, 0.0],
  status_msg: statusMsg,
});

/** `os.path.basename` */
const baseName = (path: string) => path.split("/").at(-1) ?? "";

/** `os.path.splitext(name)[0]` */
function splitextStem(name: string): string {
  let start = 0;
  while (start < name.length && name[start] === ".") start += 1;
  const dot = name.lastIndexOf(".");
  return dot > start ? name.slice(0, dot) : name;
}

/**
 * Execute a single batch conversion item in a compute Worker (`worker_batch_convert_item`): convert the image,
 * read the exported 3MF's footprint and material slots, and write the sidecar JSON the route merges from.
 */
export async function workerBatchConvertItem(
  payload: BatchItemWorkerArgs, context?: TaskContext,
): Promise<BatchItemWorkerResult> {
  const args = { ...BATCH_ITEM_DEFAULTS, ...payload };
  const { image_path: imagePath, artifact_prefix: artifactPrefix } = args;
  // The pipeline decodes images with the Pillow port, and the 3MF export reads the machine registry and saved
  // templates, as in workerGenerateModel.
  await initImageCodec();
  await ensureMachineRegistrySource();
  setTemplateStore(new BrowserTemplateStore());

  // ModelingMode(modeling_mode_value)
  const modelingMode = args.modeling_mode_value;
  if (!MODELING_MODE_VALUES.has(modelingMode)) throw new ValueError(`'${modelingMode}' is not a valid ModelingMode`);

  const output: { out_filename?: string | null } = {};
  const [threemfPath, glbPath, , statusMsg] = await convertImageTo3d({
    image_path: imagePath,
    lut_path: args.lut_path,
    target_width_mm: args.target_width_mm,
    spacer_thick: args.spacer_thick,
    backing_infill_density_percent: args.backing_infill_density_percent,
    structure_mode: args.structure_mode,
    color_mode: args.color_mode,
    color_layers: args.color_layers,
    layer_height_mm: args.layer_height_mm,
    model_enable: args.model_enable,
    model_only: args.model_only,
    model_threshold: args.model_threshold,
    model_margin: args.model_margin,
    add_loop: false,
    loop_width: 4.0,
    loop_length: 8.0,
    loop_hole: 2.5,
    loop_pos: null,
    modeling_mode: modelingMode,
    quantize_colors: args.quantize_colors,
    enable_cleanup: args.enable_cleanup,
    svg_pixels_per_mm: args.svg_pixels_per_mm,
    svg_hole_compensation_enabled: args.svg_hole_compensation_enabled,
    svg_hole_max_area_mm2: args.svg_hole_max_area_mm2,
    svg_hole_max_width_mm: args.svg_hole_max_width_mm,
    hue_weight: args.hue_weight,
    chroma_gate: args.chroma_gate,
    enable_relief: args.enable_relief,
    height_mode: args.height_mode,
    color_height_map: args.color_height_map,
    heightmap_max_height: args.heightmap_max_height,
    printer_id: args.printer_id,
    slicer: args.slicer,
    nozzle_size: args.nozzle_size,
    device_profile_id: args.device_profile_id,
    build_plate_id: args.build_plate_id,
    enable_base_layer_height_modifier: args.enable_base_layer_height_modifier,
    enable_wipe_tower_auto_placement: args.enable_wipe_tower_auto_placement,
    material_source: args.material_source,
    materials_dir: args.materials_dir,
    native_filament_profiles: args.native_filament_profiles,
    selected_materials: args.selected_materials,
    material_layer_count: args.material_layer_count,
    material_layer_height_mm: args.material_layer_height_mm,
    material_grid_resolution: args.material_grid_resolution,
    material_backing_material_index: args.material_backing_material_index,
    separate_backing: args.separate_backing,
    use_lut_constrained: args.use_lut_constrained,
    auto_dynamic_range: args.auto_dynamic_range,
    high_precision_3d_preview: args.high_precision_3d_preview,
    material_dynamic_layer_count_enabled: args.material_dynamic_layer_count_enabled,
    material_min_layer_count: args.material_min_layer_count,
    material_max_layer_count: args.material_max_layer_count,
    material_delta_e00_tolerance: args.material_delta_e00_tolerance,
    enable_coating: args.enable_coating,
    coating_height_mm: args.coating_height_mm,
    coating_material: args.coating_material,
    enable_outline: args.enable_outline,
    outline_width: args.outline_width,
    batch_preview: true,
  }, { context, output });

  // A conversion failure surfaces as no 3MF; the route records the item as failed.
  if (!threemfPath || !(await fileExists(threemfPath))) return failedBatchItem(statusMsg);

  // Use the same exported components as the merger.
  let widthMm: number;
  let depthMm: number;
  let slots: JsonObject[];
  try {
    await loadFatcat();
    const slotTarget = selectMetadataTarget({
      slicer: args.slicer, printerId: args.printer_id, nozzleSize: args.nozzle_size,
      deviceProfileId: args.device_profile_id, buildPlateId: args.build_plate_id,
    });
    [[widthMm, depthMm], slots] = await readMergeSourceInfo(threemfPath, {
      metadataTarget: slotTarget, useBaseMaterialNames: args.external_spool_material !== null,
    });
  } catch (error) {
    // `except Exception`; a module that is not ported yet and cancellation still stop the task.
    if (error instanceof NotImplementedError || error instanceof TaskCancelled) throw error;
    // Artifact inspection is a worker boundary: an unknown footprint cannot be laid out safely.
    log.warning("Cannot inspect the exported batch model footprint", {
      event: "worker_batch_footprint_failed",
      image_name: baseName(imagePath),
      path: threemfPath,
      artifact_prefix: artifactPrefix,
      error_type: error instanceof Error ? error.name : typeof error,
      error_message: error instanceof Error ? error.message : String(error),
    });
    for (const path of [threemfPath, glbPath]) {
      if (!path) continue;
      try {
        await removeFile(path);
      } catch (cleanupError) {
        if (!(cleanupError instanceof OSError)) throw cleanupError;
        log.warning("Cannot remove a failed batch item's artifact", {
          event: "worker_batch_artifact_cleanup_failed",
          path,
          artifact_prefix: artifactPrefix,
          error_type: cleanupError.name,
          error_message: cleanupError.message,
        });
      }
    }
    return failedBatchItem("Cannot read the exported batch model footprint. Retry conversion.");
  }

  const sourceFilename = baseName(imagePath) || "input.png";
  // Python names the moved files `<artifact_prefix><stem of the 3MF name>`; see the header.
  const threemfStem = splitextStem(output.out_filename ?? baseName(threemfPath));
  log.debug("Batch item exported", {
    event: "worker_batch_item_done", artifact_prefix: artifactPrefix, artifact_stem: threemfStem,
  });

  // The preview GLB is optional; without one the route skips this item in the preview list.
  const finalGlbPath = glbPath && (await fileExists(glbPath)) ? glbPath : null;

  // Geometry and slots were read together from this exported 3MF.
  const sidecarPayload = {
    schema_version: 1,
    source_filename: sourceFilename,
    xy_bbox_mm: { width_mm: pyFloat(widthMm), depth_mm: pyFloat(depthMm) },
    slots,
  };
  const sidecarPath = await writeFile(pyJsonDumps(sidecarPayload, { ensureAscii: false, indent: 2 }), ".json");

  return {
    threemf_path: threemfPath,
    preview_glb_path: finalGlbPath,
    metadata_sidecar_path: sidecarPath,
    xy_bbox_mm: [widthMm, depthMm],
    status_msg: statusMsg,
  };
}
