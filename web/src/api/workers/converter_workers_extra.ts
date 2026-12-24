// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/converter_workers.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The puzzle and large-format paths of converter_workers.py:
// - `_submit_puzzle_worker` (a compute task) and `_batch_extract_slots_from_3mf` (called by the puzzle route in the
//   engine, as in Python). `_normalize_puzzle_piece_target_width` and `worker_generate_model` are in
//   converter_workers.ts (normalizePuzzlePieceTargetWidth, workerGenerateModel), which these tasks call.
// - `worker_generate_large_format_svg_native` with its cover helpers `_rasterize_canvas_subprocess_entry`,
//   `_run_rasterize_canvas_in_subprocess`, `_get_or_rasterize_full_canvas` and `_rasterize_tile_for_cover`.
// Differences:
// - api.worker_diagnostics.report_worker_stage publishes the stage of a worker process for crash reports. The Web
//   has no such channel; the stage is logged at debug level instead.
// - The full-canvas rasterization runs as a helper task in another compute Worker (`context.map`) instead of a
//   spawned subprocess; its errors become RuntimeError as a non-zero exit code does. A crash of that Worker is a
//   BrokenProcessPool, which is not turned into a placeholder cover (a crashed task is never retried another way).
//   Without helper Workers it runs in this Worker. The canvas cache is per Worker, keyed by the storage path, the
//   size and the file's modification time.
// - LargeFormatCachedAnalysisError is core.errors.CachedPreviewAnalysisError here (the large-format route maps it to
//   the same 409); the recipe override masks are the .npz of core/recipe_override_masks.ts instead of a pickle.
// - The tile 3MFs keep the storage paths the writer gives them; only their labels reach the ZIP, as in Python. The
//   ZIP entries have no date (1980-01-01) and mode 0o600.
// - A merged backing mesh takes the first face colour of its material mesh for every face (trimesh keeps the
//   shorter colour array). The 3MF writer does not read face colours.
// - The batch item task `worker_batch_convert_item` (workerBatchConvertItem): storage has no directories or renames,
//   so the 3MF and GLB keep the storage paths the pipeline wrote and the sidecar gets a new one; the
//   `<artifact_prefix><stem>` names of Python are not used (the route deletes the returned paths).
import { convertImageTo3d } from "../../core/converter";
import type { TaskContext } from "../../engine/tasks";
import {
  fileExists, newTempPath, openFileWriter, readFile, readFileBytes, removeFile, writeFile,
} from "../../engine/storage";
import {
  BadZipFile, EOFError, FileNotFoundError, KeyError, NotImplementedError, OSError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors";
import { isException } from "../../core/vector_engine/legacy_support";
import { BrokenProcessPool } from "../../engine/compute_client";
import { TaskCancelled } from "../../core/task_cancellation";
import { pyBool, pyFloatValue, pyIntNumber, pyRound, pyRoundInt, pyStr } from "../../lib/py_builtins";
import { pyFloat, pyJsonDumps } from "../../lib/python_json";
import { openZipFile, ZipFileWriter } from "../../lib/zip_file";
import {
  type JsonObject, type MetadataTarget, type SourceMaterialTarget, readSourceMetadata, selectMetadataTarget,
} from "../../utils/fatcat_metadata";
import { readMergeSourceInfo } from "../../utils/merged_bambu_3mf_writer";
import { initGeos } from "../../wasm/geos";
import { initEarcut } from "../../wasm/earcut";
import { loadOpenCV } from "../../wasm/opencv";
import { initImageCodec } from "../../lib/pillow_open";
import { Image } from "../../lib/pillow_image";
import { encodePng } from "../../lib/pillow_png";
import { type NpyArray, loadNpy } from "../../lib/npy";
import type { ImageArray } from "../../lib/types";
import { loadFatcat } from "../../wasm/fatcat";
import { CachedPreviewAnalysisError } from "../../core/errors";
import { BrowserTemplateStore } from "../../core/custom_3mf_template_store";
import { setTemplateStore } from "../../core/custom_3mf_templates";
import { configureCoatingMaterial } from "../../core/export_materials";
import { loadNativeModule } from "../../core/native_svg_adapter";
import { applyMaterialArchiveBranch } from "../../core/pipeline/input_validation_common";
import { buildLutMaterialTypes } from "../../core/pipeline/preview_color_utils";
import { rasterizeSvg } from "../../core/pipeline/processing_ops/svg_rasterizer";
import {
  buildVectorProcessor, resolveVectorLayerHeightMm, styleVectorOutline,
  updateBambuBaseLayerCtxForVector,
} from "../../core/pipeline/vector_branch";
import { outlineWidths } from "../../core/outline_geometry";
import { resolveCoatingHeightMm, resolveExportPlan } from "../../core/print_layers";
import { loadRecipeOverrideMasks } from "../../core/recipe_override_masks";
import { initLegacySvg } from "../../core/vector_engine/legacy_entry";
import { applyMatchedRgbOverridesToAnalysis } from "../../core/vector_engine/matched_rgb_overrides";
import { flatPrintLayers } from "../../core/vector_engine/analysis";
import {
  type ReliefShape, buildMesh, concatenateMeshesFast, prepareReliefRuns, reliefFrameBands,
} from "../../core/vector_engine/mesh";
import { MASK_SUPERSAMPLE } from "../../core/vector_engine/preview_cache";
import { applyRecipeOverridesToAnalysis } from "../../core/vector_engine/recipe_overrides";
import {
  type SlicedVectorTile, formatLargeFormatTileLabel, resolveLargeFormatGridShape, sliceVectorAnalysisIntoTiles,
} from "../../core/vector_large_format";
import { resolveStructurePlan } from "../../core/vector_structure";
import type { LUTMetadata } from "../../config/lut_metadata";
import { exportSceneWithBambuMetadata, readExportWarnings } from "../../utils/bambu_3mf_writer";
import { LUTManager } from "../../utils/lut_manager";
import { ensureMachineRegistrySource } from "../machine_registry_source";
import { getLogger } from "../structured_logging";
import { type ModelWorkerResult, workerGenerateModel } from "./converter_workers";

const log = getLogger("api.workers.converter_workers");

// Tile cover thumbnail rasterization caps: the longest edge lies in [256, 512] px.
const TILE_COVER_MAX_LONGEST_PX = 512;
const TILE_COVER_MIN_LONGEST_PX = 256;
// Worker-local cache of full SVG canvases (one rasterization serves every tile of an invocation).
const TILE_COVER_CANVAS_CACHE = new Map<string, ImageArray>();
const TILE_COVER_CANVAS_CACHE_MAX = 4;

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
  cloisonne_options: null as Record<string, unknown> | null,
  face_orientation: null as "down" | "up" | null,
  material_backing_material_dir_name: null as string | null,
  outline_through_backing: false,
  enable_inner_outline: null as boolean | null,
  inner_outline_width: 2.0,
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
    face_orientation: args.face_orientation,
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
    material_backing_material_dir_name: args.material_backing_material_dir_name,
    native_filament_profiles: args.native_filament_profiles,
    selected_materials: args.selected_materials,
    material_layer_count: args.material_layer_count,
    material_layer_height_mm: args.material_layer_height_mm,
    material_grid_resolution: args.material_grid_resolution,
    material_backing_material_index: args.material_backing_material_index,
    separate_backing: args.separate_backing,
    outline_through_backing: args.outline_through_backing,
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
    enable_inner_outline: args.enable_inner_outline,
    inner_outline_width: args.inner_outline_width,
    ...args.cloisonne_options,
    batch_preview: true,
    embed_lumina_materials_metadata: false,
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
    throw error;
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

// ---------------------------------------------------------------- large-format cover thumbnails

export interface RasterizeCanvasPayload {
  svg_path: string;
  target_width_mm: number;
  pixels_per_mm: number;
}

/** `_rasterize_canvas_subprocess_entry`: the full SVG canvas (helper task `converter.large_format_canvas`). */
export async function rasterizeCanvasTask(payload: RasterizeCanvasPayload): Promise<ImageArray> {
  await initImageCodec();
  return rasterizeSvg(payload.svg_path, Number(payload.target_width_mm), Number(payload.pixels_per_mm), {
    cropToContent: false, _minQualityPx: 1, _maxLongestPx: TILE_COVER_MAX_LONGEST_PX, _cacheResult: false,
  });
}

/** `_run_rasterize_canvas_in_subprocess`: rasterize in another compute Worker; its failures become RuntimeError. */
async function runRasterizeCanvasInSubprocess(
  svgPath: string, targetWidthMm: number, pixelsPerMm: number, context?: TaskContext,
): Promise<ImageArray> {
  const payload = { svg_path: svgPath, target_width_mm: targetWidthMm, pixels_per_mm: pixelsPerMm };
  try {
    if (context !== undefined) return (await context.map("converter.large_format_canvas", [payload], undefined, 1))[0]!;
    return await rasterizeCanvasTask(payload);
  } catch (error) {
    // A Python child that raises exits with code 1; the parent only sees the exit code.
    if (isException(error) && !(error instanceof BrokenProcessPool) && !(error instanceof TaskCancelled)) {
      throw new RuntimeError("rasterize_svg subprocess exited with code 1", { cause: error });
    }
    throw error;
  }
}

/** `_get_or_rasterize_full_canvas`: the full SVG canvas, cached in this Worker. */
async function getOrRasterizeFullCanvas(
  svgPath: string, targetWidthMm: number, pixelsPerMm: number, context?: TaskContext,
): Promise<ImageArray> {
  let cacheKey: string | null = null;
  const file = await readFile(svgPath).catch(() => null);
  if (file !== null) {
    cacheKey = JSON.stringify([svgPath, pyRound(targetWidthMm, 4), pyRound(pixelsPerMm, 2), file.lastModified]);
    const cached = TILE_COVER_CANVAS_CACHE.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const arr = await runRasterizeCanvasInSubprocess(svgPath, targetWidthMm, pixelsPerMm, context);
  if (arr.data.length === 0) return arr;
  if (cacheKey !== null) {
    TILE_COVER_CANVAS_CACHE.set(cacheKey, arr);
    while (TILE_COVER_CANVAS_CACHE.size > TILE_COVER_CANVAS_CACHE_MAX) {
      TILE_COVER_CANVAS_CACHE.delete(TILE_COVER_CANVAS_CACHE.keys().next().value!);
    }
  }
  return arr;
}

/** `_rasterize_tile_for_cover`: the tile region of the full SVG canvas as an RGBA image, or null. */
async function rasterizeTileForCover(
  tile: SlicedVectorTile, svgPath: string, totalWidthMm: number, totalHeightMm: number, context?: TaskContext,
): Promise<Image | null> {
  const spec = tile.spec;
  if (totalWidthMm <= 0.0 || totalHeightMm <= 0.0) return null;
  const longestMm = Math.max(totalWidthMm, totalHeightMm);
  // Keep the whole SVG thumbnail-sized; a density floor would grow with physical millimetres.
  const pixelsPerMm = TILE_COVER_MAX_LONGEST_PX / longestMm;
  const shortestMm = Math.min(totalWidthMm, totalHeightMm);
  if (shortestMm * pixelsPerMm < 1.0) return null;

  const arr = await getOrRasterizeFullCanvas(svgPath, totalWidthMm, pixelsPerMm, context);
  if (arr.data.length === 0) return null;
  const fullH = arr.height;
  const fullW = arr.width;
  if (fullW <= 0 || fullH <= 0) return null;

  const clamp = (value: number, limit: number) => Math.max(0, Math.min(limit, value));
  const pxX0 = clamp(pyRoundInt(spec.x0Mm / totalWidthMm * fullW), fullW);
  const pxY0 = clamp(pyRoundInt(spec.y0Mm / totalHeightMm * fullH), fullH);
  const pxX1 = clamp(pyRoundInt(spec.x1Mm / totalWidthMm * fullW), fullW);
  const pxY1 = clamp(pyRoundInt(spec.y1Mm / totalHeightMm * fullH), fullH);
  if (pxX1 <= pxX0 || pxY1 <= pxY0) return null;

  let img = Image.fromArray(arr as ImageArray<Uint8Array>).crop([pxX0, pxY0, pxX1, pxY1]);
  if (arr.channels === 1) img = img.convert("RGBA");
  else if (arr.channels === 3) img = img.convert("RGBA");
  else if (arr.channels !== 4) return null;

  const [cw, ch] = [img.width, img.height];
  const longestPx = Math.max(cw, ch);
  if (longestPx <= 0) return null;
  let scale = 1.0;
  if (longestPx > TILE_COVER_MAX_LONGEST_PX) scale = TILE_COVER_MAX_LONGEST_PX / longestPx;
  else if (longestPx < TILE_COVER_MIN_LONGEST_PX) scale = TILE_COVER_MIN_LONGEST_PX / longestPx;
  if (scale !== 1.0) {
    img = img.resize(Math.max(1, pyRoundInt(cw * scale)), Math.max(1, pyRoundInt(ch * scale)), "LANCZOS");
  }
  return img;
}

// ---------------------------------------------------------------- native SVG large format

export interface LargeFormatSvgNativeResult {
  zip_path: string;
  tile_count: number;
  tile_skipped_empty: number;
  tile_failed_cover: number;
  grid_cols: number;
  grid_rows: number;
  warnings: string[];
}

/** `params.get(key, fallback)`. */
const get = (params: Record<string, unknown>, key: string, fallback: unknown = null): unknown =>
  Object.hasOwn(params, key) ? params[key] : fallback;

/** `tempfile.mkstemp(suffix=…)`-style name. */
export function mkstempName(suffix: string): string {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789_";
  const random = crypto.getRandomValues(new Uint8Array(8));
  return `tmp${Array.from(random, (value) => letters[value % letters.length]).join("")}${suffix}`;
}

/** `np.asarray(mask, dtype=bool)` of a 2-D or N-D array. */
function asBool(mask: NpyArray): NpyArray {
  if (mask.dtype === "bool") return mask;
  const data = mask.data as ArrayLike<number | bigint>;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = data[i] ? 1 : 0;
  return { ...mask, dtype: "bool", data: out } as NpyArray;
}

const isCachedAnalysisInputError = (error: unknown): boolean =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
  error instanceof KeyError || error instanceof EOFError || error instanceof BadZipFile;

/**
 * `worker_generate_large_format_svg_native`: analyse the SVG once, slice it into tiles, export one 3MF per tile
 * (with a cover thumbnail) and pack them into a ZIP.
 */
export async function workerGenerateLargeFormatSvgNative(
  { image_path: imagePath, lut_path: lutPath, params }:
    { image_path: string; lut_path: string; params: Record<string, unknown> },
  context?: TaskContext,
): Promise<LargeFormatSvgNativeResult> {
  const [cv] = await Promise.all([loadOpenCV(), initImageCodec(), initGeos(), initEarcut(), initLegacySvg()]);
  const native = await loadNativeModule(context?.threads ?? 1);

  const tileNamePrefix = (get(params, "tile_name_prefix") ?? null) as string | null;
  const totalWidthMm = pyFloatValue(params.total_width_mm);
  const totalHeightMm = pyFloatValue(params.total_height_mm);
  const tileWidthMm = pyFloatValue(params.tile_width_mm);
  const tileHeightMm = pyFloatValue(params.tile_height_mm);
  // Keep ColorReplacementItem records through the analysis for dynamic material matching.
  const vectorReplacements = get(params, "replacement_regions");
  const dimensions = { totalWidthMm, totalHeightMm, tileWidthMm, tileHeightMm };
  const [gridCols, gridRows] = resolveLargeFormatGridShape(dimensions);
  const expectedTotalTiles = gridCols * gridRows;

  const materialSource = pyStr(get(params, "material_source") || "lut");
  const workerCtx: Record<string, any> = { ...params, actual_lut_path: lutPath };
  if (materialSource === "material_archive") {
    const outcome = await applyMaterialArchiveBranch(workerCtx, { log, eventPrefix: "large_format_svg" });
    if (outcome === "error") {
      throw new ValueError(pyStr(workerCtx.error || "Material archive validation failed for native SVG tiling"));
    }
  }

  const processor = await buildVectorProcessor(cv, workerCtx, pyStr(params.color_mode), context);
  const layerHeightMm = resolveVectorLayerHeightMm(workerCtx);
  processor.layer_height_mm = layerHeightMm;
  processor.enable_coating = pyBool(workerCtx.enable_coating ?? false);
  processor.coating_height_mm = resolveCoatingHeightMm(workerCtx.coating_height_mm ?? null);
  processor.auto_dynamic_range = pyBool(get(params, "auto_dynamic_range", false));
  const svg = await readFileBytes(imagePath);
  const analysis = await processor.analyzeSvg(svg, totalWidthMm, vectorReplacements, { native, cv });
  if (materialSource !== "material_archive") {
    const { metadata } = await LUTManager.loadLutWithMetadata(lutPath);
    workerCtx.material_types = buildLutMaterialTypes(metadata as LUTMetadata | null, analysis.slot_names);
  }
  workerCtx.slot_names = [...analysis.slot_names];
  workerCtx.preview_colors = new Map(analysis.preview_colors);
  processor.coating_material = configureCoatingMaterial(workerCtx as never);

  const matchedRgbPath = get(params, "matched_rgb_path");
  const maskSolidPath = get(params, "mask_solid_path");
  const materialMatrixPath = get(params, "material_matrix_path");
  if (pyBool(matchedRgbPath) || pyBool(maskSolidPath)) {
    try {
      if (!pyBool(matchedRgbPath) || !pyBool(maskSolidPath) || !pyBool(materialMatrixPath)) {
        throw new ValueError("Native SVG cached overrides require matched_rgb, mask_solid, and material_matrix inputs.");
      }
      const loaded: NpyArray[] = [];
      for (const cachePath of [matchedRgbPath, maskSolidPath, materialMatrixPath]) {
        loaded.push(loadNpy(await readFileBytes(pyStr(cachePath))));
      }
      const [matchedRgb, maskSolid, materialMatrix] = loaded as [NpyArray, NpyArray, NpyArray];
      if (matchedRgb.shape.length !== 3) throw new ValueError("Native SVG matched_rgb cache must be 3-dimensional");
      const analysisWidthMm = Number(analysis.bbox[2]) * Number(analysis.scale_factor);
      if (analysisWidthMm <= 0) throw new ValueError("Native SVG analysis width must be positive");
      applyMatchedRgbOverridesToAnalysis(cv, analysis, {
        matchedRgb, maskSolid, materialMatrix, imgProcessor: processor.img_processor,
        pixelsPerMm: matchedRgb.shape[1]! / analysisWidthMm, maxWidthPx: matchedRgb.shape[1]!, strict: true,
        preferCachedMaterialState: pyBool(workerCtx.material_dynamic_layer_count_enabled ?? false)
          && materialSource === "material_archive",
        maskSupersample: MASK_SUPERSAMPLE,
      });
    } catch (error) {
      if (isCachedAnalysisInputError(error)) throw new CachedPreviewAnalysisError((error as Error).message);
      throw error;
    }
  }

  const recipeOverrides = (pyBool(get(params, "recipe_overrides")) ? params.recipe_overrides : []) as unknown[];
  const recipeOverrideMasksPath = get(params, "recipe_override_masks_path");
  if (recipeOverrides.length && pyBool(recipeOverrideMasksPath)) {
    try {
      const regionMasks = loadRecipeOverrideMasks(await readFileBytes(pyStr(recipeOverrideMasksPath)));
      if (regionMasks.size === 0) throw new ValueError("Native SVG recipe override masks are missing");
      const overrideRegionIds = new Set<string>();
      for (const item of recipeOverrides) {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          overrideRegionIds.add(pyStr((item as Record<string, unknown>).region_id || "").trim());
        }
      }
      overrideRegionIds.delete("");
      if ([...overrideRegionIds].some((regionId) => !regionMasks.has(regionId))) {
        throw new ValueError("Native SVG recipe override masks are incomplete");
      }
      const normalizedMasks = new Map<string, NpyArray>();
      for (const [regionId, mask] of regionMasks) normalizedMasks.set(String(regionId), asBool(mask));
      const shapes = new Set([...normalizedMasks.values()].filter((m) => m.shape.length === 2).map((m) => m.shape.join(",")));
      if (shapes.size !== 1 || [...normalizedMasks.values()].some((m) => m.shape.length !== 2)) {
        throw new ValueError("Native SVG recipe override masks must share one 2D grid");
      }
      const [maskHeightPx, maskWidthPx] = [...shapes][0]!.split(",").map(Number) as [number, number];
      if (maskWidthPx <= 0 || maskHeightPx <= 0) {
        throw new ValueError("Native SVG recipe override mask dimensions must be positive");
      }
      const analysisWidthMm = Number(analysis.bbox[2]) * Number(analysis.scale_factor);
      const analysisHeightMm = Number(analysis.bbox[3]) * Number(analysis.scale_factor);
      if (analysisWidthMm <= 0 || analysisHeightMm <= 0) {
        throw new ValueError("Native SVG analysis dimensions must be positive");
      }
      const recipePixelsPerMm = maskWidthPx / analysisWidthMm;
      const expectedMaskHeight = Math.max(1, pyRoundInt(analysisHeightMm * recipePixelsPerMm));
      if (expectedMaskHeight !== maskHeightPx) {
        throw new ValueError("Native SVG recipe override mask aspect ratio does not match the vector analysis");
      }
      const baseChannelIdx = pyIntNumber((workerCtx.material_base_channel_idx ?? null) !== null
        ? workerCtx.material_base_channel_idx : get(workerCtx, "base_channel_idx", 0));
      applyRecipeOverridesToAnalysis(cv, analysis, {
        recipeOverrides, regionMasks: normalizedMasks, targetLayers: workerCtx.color_layers ?? null, baseChannelIdx,
        pixelsPerMm: recipePixelsPerMm, maxWidthPx: maskWidthPx, lutRgb: processor.img_processor.lut_rgb,
      });
    } catch (error) {
      if (isCachedAnalysisInputError(error)) throw new CachedPreviewAnalysisError((error as Error).message);
      throw error;
    }
  }

  let analysisNumLayers = Math.trunc(Number(analysis.num_layers));
  if (!Number.isFinite(analysisNumLayers)) throw new ValueError("Native SVG analysis must provide a valid num_layers value");
  if (analysisNumLayers < 0) throw new ValueError("Native SVG analysis num_layers must not be negative");
  const enableRelief = pyBool(get(params, "enable_relief", false));
  // One layer count for the whole model, so that the tiles are equally high.
  if (!enableRelief) analysisNumLayers = flatPrintLayers(analysis);
  updateBambuBaseLayerCtxForVector(workerCtx, {
    colorMode: processor.color_mode, structureMode: pyStr(params.structure_mode), numLayers: analysisNumLayers,
    thicknessMm: pyFloatValue(params.spacer_thick), layerHeightMm,
  });

  processor.face_orientation = workerCtx.bambu_face_orientation;
  const [outerWidth, innerWidth] = outlineWidths(params);
  processor.enable_outline = outerWidth > 0 || innerWidth > 0;
  processor.outline_width_mm = outerWidth;
  processor.inner_outline_width_mm = innerWidth;
  processor.enable_coating = pyBool(get(params, "enable_coating", false));
  analysis.structure_plan = resolveStructurePlan(analysis, outerWidth, innerWidth);
  const separateBacking = pyBool(get(params, "separate_backing"));
  const through = pyBool(get(params, "outline_through_backing"));
  let frameBands: ReturnType<typeof reliefFrameBands> | null = null;
  if (enableRelief) {
    // Heights are sampled on the whole shapes, before they are clipped into tiles.
    const shapes: ReliefShape[] = await prepareReliefRuns(analysis.matched_shapes, {
      numLayers: analysisNumLayers, layerH: layerHeightMm, numChannels: analysis.num_channels,
      scaleFactor: analysis.scale_factor, defaultHeightMm: pyFloatValue(params.spacer_thick),
      heightMode: get(params, "height_mode"),
      colorHeightMap: (get(params, "color_height_map") ?? null) as Record<string, unknown> | null,
      heightmapPath: (get(params, "heightmap_path") ?? null) as string | null,
      heightmapMaxHeight: get(params, "heightmap_max_height"), bbox: analysis.bbox,
    });
    analysis.matched_shapes = shapes;
    frameBands = reliefFrameBands(shapes, analysis.slot_names.length, { through: !separateBacking || through });
  }
  const tileAnalyses = sliceVectorAnalysisIntoTiles(analysis, dimensions, false);

  let tileSkippedEmpty = 0;
  let slicedTileCount = 0;
  let tileFailedCover = 0;

  // The backing material slot, shared by every tile.
  let rawBackingColorId = get(params, "backing_color_id", 0);
  if (materialSource === "material_archive") {
    rawBackingColorId = get(params, "material_backing_material_index");
    if (rawBackingColorId === null) rawBackingColorId = get(workerCtx, "material_base_channel_idx", 0);
  }
  let requestedBackingColorId: number;
  try {
    requestedBackingColorId = pyIntNumber(rawBackingColorId || 0);
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    requestedBackingColorId = 0;
  }
  const tilePlan = resolveExportPlan(workerCtx);
  const tileLayerSettings = tilePlan.layerSettings();

  const successfulPaths: [string, string][] = [];
  const tileWarnings: string[] = [];
  const tileCleanupPaths = new Set<string>();
  let zipPath: string | null = null;
  let zipReady = false;
  await ensureMachineRegistrySource();
  setTemplateStore(new BrowserTemplateStore());
  try {
    for (const tile of tileAnalyses) {
      context?.checkCancelled();
      slicedTileCount += 1;
      processor._merge_backing_into_material = !separateBacking;
      if (!enableRelief) tile.analysis.flat_tile_layers = analysisNumLayers;
      const scene = await buildMesh(processor, tile.analysis, pyFloatValue(params.spacer_thick), {
        structureMode: params.structure_mode as string,
        backingColorId: requestedBackingColorId,
        enableRelief,
        heightMode: pyStr(get(params, "height_mode") || "color"),
        colorHeightMap: (get(params, "color_height_map") ?? null) as never,
        frameBands,
        separateBacking,
        outlineThroughBacking: through,
        heightmapMaxHeight: (get(params, "heightmap_max_height") ?? null) as never,
        context,
      });
      if (scene.geometry.size === 0) {
        // Empty downstream geometry: the tile is silently dropped.
        tileSkippedEmpty += 1;
        continue;
      }

      const previewColors: Map<number | string, number[]> = new Map(tile.analysis.preview_colors);
      const coatingMaterial = workerCtx.resolved_coating_material;
      if (pyBool(coatingMaterial)) previewColors.set(coatingMaterial.name, [...coatingMaterial.rgb, 255]);
      const slotNames = [...tile.analysis.slot_names];
      styleVectorOutline(scene, workerCtx, previewColors, slotNames);
      for (const [materialId, rgba] of [...previewColors]) {
        if (typeof materialId === "number" && Number.isInteger(materialId) && materialId < slotNames.length) {
          previewColors.set(slotNames.at(materialId)!, rgba);
        }
      }

      // Clamp the backing slot index for this tile (normally every tile shares the slot list).
      let tileBackingSlotIndex = 0;
      if (slotNames.length && requestedBackingColorId >= 0 && requestedBackingColorId < slotNames.length) {
        tileBackingSlotIndex = requestedBackingColorId;
      }
      const targetSlot = slotNames.length ? slotNames[tileBackingSlotIndex]! : null;

      const boardGeom = scene.geometry.get("Board");
      if (boardGeom !== undefined && !separateBacking) {
        const targetGeom = targetSlot ? scene.geometry.get(targetSlot) : undefined;
        if (targetGeom !== undefined) {
          const merged = concatenateMeshesFast([targetGeom, boardGeom]);
          merged.visual.faceColors = targetGeom.visual.faceColors.slice(0, 4);
          merged.metadata.name = targetSlot;
          merged.metadata.bambu_material_name = targetSlot;
          scene.geometry.set(targetSlot!, merged);
          scene.geometry.delete("Board");
        } else if (targetSlot) {
          const backingColor = previewColors.get(targetSlot)
            ?? previewColors.get(tileBackingSlotIndex) ?? [255, 255, 255, 255];
          boardGeom.visual.faceColors = backingColor;
          boardGeom.metadata.name = targetSlot;
          boardGeom.metadata.bambu_material_name = targetSlot;
          scene.geometry.set(targetSlot, boardGeom);
          scene.geometry.delete("Board");
        }
      } else if (boardGeom !== undefined && separateBacking) {
        boardGeom.metadata.lumina_print_role = "backing";
        previewColors.set("Board", previewColors.get(tileBackingSlotIndex) ?? previewColors.get(0) ?? [255, 255, 255, 255]);
        if (targetSlot) boardGeom.metadata.bambu_material_name = targetSlot;
      }

      const slotExportNames: string[] = [];
      for (const [geomName, geom] of scene.geometry) {
        if (geom.vertexCount === 0 || geom.faceCount === 0) continue;
        slotExportNames.push(geomName);
      }
      if (!slotExportNames.length) {
        tileSkippedEmpty += 1;
        continue;
      }

      // The cover thumbnail of the tile region. A failed rasterization keeps the placeholder cover.
      const tileName = mkstempName(".3mf");
      let tileCover: Image | null = null;
      try {
        tileCover = await rasterizeTileForCover(tile, imagePath, totalWidthMm, totalHeightMm, context);
      } catch (error) {
        // `except MemoryError: raise` / `except Exception` (JavaScript's own errors are bugs, not Python errors).
        if (!isException(error) || error instanceof BrokenProcessPool || error instanceof TaskCancelled) throw error;
        tileCover = null;
        tileFailedCover += 1;
        log.warning("Bambu 3MF cover thumbnail tile rasterization failed; exporting tile with placeholder cover", {
          event: "bambu_3mf_cover_thumbnail_failed",
          path: tileName,
          error_type: error.name,
          error_message: error.message.slice(0, 2048),
          fallback_action: "placeholder_written",
        });
      }

      const materialTypes = workerCtx.material_types;
      const nativeFilamentProfiles = get(params, "native_filament_profiles");
      const tile3mfPath = await exportSceneWithBambuMetadata({
        scene,
        outputPath: tileName,
        slotNames: slotExportNames,
        previewColors,
        settings: tileLayerSettings,
        backingPlanesMm: tilePlan.backingPlanesMm,
        colorMode: processor.color_mode,
        printerId: pyStr(get(params, "printer_id", "bambu-h2d")),
        slicer: pyStr(get(params, "slicer", "BambuStudio")),
        nozzleSize: pyStr(get(params, "nozzle_size", "0.4")),
        projectSlotNames: slotNames,
        materialTypes: materialTypes === null || materialTypes === undefined || materialTypes instanceof Map
          ? materialTypes ?? null
          : new Map(Object.entries(materialTypes as Record<string, string | null>)),
        externalSpoolMaterial: (get(params, "external_spool_material") ?? null) as string | null,
        // A JSON object in the payload; the writer takes a Map (a Python dict).
        nativeFilamentProfiles: nativeFilamentProfiles instanceof Map ? nativeFilamentProfiles
          : nativeFilamentProfiles ? new Map(Object.entries(nativeFilamentProfiles as Record<string, string>)) : null,
        enableBaseLayerHeightModifier: pyBool(get(workerCtx, "enable_base_layer_height_modifier", true)),
        enableWipeTowerAutoPlacement: pyBool(get(workerCtx, "enable_wipe_tower_auto_placement", true)),
        enableRelief: pyBool(get(workerCtx, "enable_relief", false)),
        baseHeightMm: pyFloatValue(get(workerCtx, "bambu_base_height_mm", 0.0)),
        colorHeightMm: pyFloatValue(get(workerCtx, "bambu_color_height_mm", 0.0)),
        faceOrientation: pyStr(get(workerCtx, "bambu_face_orientation", "down")),
        backingInfillDensityPercent: pyIntNumber(get(params, "backing_infill_density_percent", 100)),
        // The writer takes the image as PNG bytes (lossless); upstream passes the PIL image.
        coverSource: tileCover === null ? null : encodePng(tileCover),
        coatingHeightMm: processor.enable_coating ? processor.coating_height_mm : 0.0,
        deviceProfileId: (get(params, "device_profile_id") || null) as string | null,
        custom3mfTemplateId: (get(params, "custom_3mf_template_id") || null) as string | null,
        buildPlateId: (get(params, "build_plate_id") || null) as string | null,
        preserveTemplateFilamentSlots: materialSource === "material_archive" ? false : null,
      });
      tileCleanupPaths.add(tile3mfPath);
      for (const warningCode of await readExportWarnings(tile3mfPath)) {
        if (!tileWarnings.includes(warningCode)) tileWarnings.push(warningCode);
      }
      successfulPaths.push([
        formatLargeFormatTileLabel({ sourceBasename: tileNamePrefix, tileLabel: tile.label }), tile3mfPath,
      ]);
    }

    tileSkippedEmpty += Math.max(0, expectedTotalTiles - slicedTileCount);
    if (!successfulPaths.length) throw new ValueError("All SVG large-format tiles were empty after slicing.");

    zipPath = await writeTileZip(successfulPaths);
    zipReady = true;

    const tileCount = successfulPaths.length;
    if (tileCount + tileSkippedEmpty !== expectedTotalTiles) {
      throw new Error(
        `AssertionError: tile counts mismatch: ${tileCount} + ${tileSkippedEmpty} != ${expectedTotalTiles} ` +
        `(tile_failed_cover=${tileFailedCover})`,
      );
    }
    return {
      zip_path: zipPath,
      tile_count: tileCount,
      tile_skipped_empty: tileSkippedEmpty,
      tile_failed_cover: tileFailedCover,
      grid_cols: gridCols,
      grid_rows: gridRows,
      warnings: tileWarnings,
    };
  } finally {
    for (const path of tileCleanupPaths) await removeFile(path).catch(() => false);
    if (zipPath !== null && !zipReady) await removeFile(zipPath).catch(() => false);
  }
}

/**
 * `zipfile.ZipFile(path, "w", ZIP_DEFLATED)` with `zf.write(path, f"{label}.3mf")` for each file. Returns the
 * storage path of the ZIP; nothing remains when writing fails.
 */
export async function writeTileZip(entries: readonly (readonly [string, string])[]): Promise<string> {
  const writer = await openFileWriter(newTempPath(".zip"));
  try {
    const zip = new ZipFileWriter((chunk) => writer.write(chunk));
    for (const [label, path] of entries) {
      const file = await readFile(path);
      if (file === null) throw new FileNotFoundError(2, "No such file or directory", path);
      await zip.add(`${label}.3mf`, file);
    }
    zip.finish();
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => undefined);
    throw error;
  }
  return writer.path;
}
