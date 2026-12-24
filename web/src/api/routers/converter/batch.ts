// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/generate.py (batch conversion) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// POST /batch and the batch helpers of generate.py. The helpers shared with /generate
// (normalize/parse of form values, constants, removeTempPath, safeLog) come from generate.ts.
// Differences:
// - Each item runs as the compute task "converter.batch_item" (worker_batch_convert_item) with its arguments
//   as named fields.
// - A cancelled request waits for its running group, deletes that group's outputs, then stops with
//   TaskCancelled, as Python re-raises CancelledError after waiting.
// - NotImplementedError (a module that is not ported yet) answers 501 instead of counting as a failed item.
// - The error list of invalid cloisonné options has no `url` entries (links to the Pydantic documentation).
// - Embedding a project revision writes a new file; the old one is deleted.
import { layoutShelfByRow, type LayoutResult, type XYBBox } from "../../../core/batch_layout";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../../../core/material_dynamic_errors";
import { generatePreservedUpload3mfFilename } from "../../../core/naming";
import { MAX_COATING_HEIGHT_MM, MIN_COATING_HEIGHT_MM } from "../../../core/print_layers";
import { TaskCancelled } from "../../../core/task_cancellation";
import { isFiveColorExtendedMode } from "../../../core/color_modes";
import { materialOutputNames } from "../../../core/material_lut_synthesis";
import { BrokenProcessPool } from "../../../engine/compute_client";
import { FileNotFoundError, IndexError, KeyError, NotImplementedError, OSError, UnidentifiedImageError, ValueError } from "../../../engine/errors";
import { HTTPException, withCause } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { fileExists, getEngineId, newTempPath, readFile, readFileBytes, removeFile, writeFile } from "../../../engine/storage";
import { PrinterConfig } from "../../../config/printer_config";
import { pyFloatValue, pyLower, pyStr, pyStrip } from "../../../lib/py_builtins";
import { openZipFile } from "../../../lib/zip_file";
import { type MetadataTarget, readSourceMetadata, selectMetadataTarget } from "../../../utils/fatcat_metadata";
import { LUTManager, type SourceSelection } from "../../../utils/lut_manager";
import { type MergedItem, MergedBambu3MFWriter } from "../../../utils/merged_bambu_3mf_writer";
import { loadFatcat } from "../../../wasm/fatcat";
import { fileRegistry, workerPool } from "../../dependencies";
import { resourceError, toHttpException } from "../../errors";
import { validateExportDeviceSelection } from "../../export_device_validation";
import { ensurePngTempfile } from "../../file_bridge";
import { ensureMachineRegistrySource } from "../../machine_registry_source";
import { embedProjectRevision, revisionBytes } from "../../project_export";
import { type ProjectResources, discardProjectResources, stageProjectResources } from "../../project_resources";
import {
  CloisonneOptions, CoatingMaterialReference, ModelingMode, SVG_PIXELS_PER_MM_DEFAULT, SVG_PIXELS_PER_MM_MAX,
  SVG_PIXELS_PER_MM_MIN, StructureMode, normalizeSvgPixelsPerMm,
} from "../../schemas/converter";
import { LutSourceSelection } from "../../schemas/lut";
import { BatchItemResult, type BatchPreviewItem, BatchResponse, type WarningEntry } from "../../schemas/responses";
import type { BatchItemWorkerArgs, BatchItemWorkerResult } from "../../workers/converter_workers_extra";
import {
  BATCH_DOWNLOAD_TTL_SECONDS, LUT_SOURCE_SELECTION_INVALID_DETAIL, handleCoreError, isRouterHandledError,
  resolveMaterialBacking, validateDynamicMaterialSettings, validateMaterialArchiveReliefMinimumHeight,
  validateMaterialSource, validateSvgHoleCompensation, validateUniqueDynamicMaterialSelection,
} from "./common";
import { requireMaterialSelection } from "./export_materials";
import {
  BATCH_ITEM_FAILED_DETAIL, BATCH_PLATE_OVERFLOW_FALLBACK_MESSAGE,
  BATCH_PREVIEW_BROWSER_SAFE_LIMIT, BATCH_PREVIEW_LIMIT_FALLBACK_MESSAGE, BATCH_PREVIEW_UNAVAILABLE_MESSAGE,
  EXPORT_INPUT_ERRORS, batchExportNotices, normalizeBatchStringList,
  parseBatchColorHeightMap, recordMaterialArchiveUsageSafe, removeTempPath, safeLog,
} from "./generate";
import { buildCloisonneOptions, validateCloisonneOptions } from "./generation_params";

export const router = new APIRouter();

type WorkerOutcome = BatchItemWorkerResult | unknown;

const isExportInputError = (error: unknown) => EXPORT_INPUT_ERRORS.some((cls) => error instanceof cls);
const isResultDict = (value: unknown): value is BatchItemWorkerResult =>
  value !== null && typeof value === "object" && !(value instanceof Error) && !Array.isArray(value);

/** `os.path.exists` for a storage path; invalid paths do not exist. */
async function pathExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path);
  } catch (error) {
    if (error instanceof OSError) return false;
    throw error;
  }
}

/** `Path(name).stem` (Python 3.12). */
function pathStem(name: string): string {
  const base = name.split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(0, dot) : base;
}

// ---------------------------------------------------------------- helpers (generate.py:4445-4652)

/** `_batch_intermediate_paths`: every returned artifact, including outputs of failed items. */
export function batchIntermediatePaths(workerResults: readonly WorkerOutcome[]): string[] {
  const paths: string[] = [];
  for (const result of workerResults) {
    if (!isResultDict(result)) continue;
    for (const key of ["threemf_path", "preview_glb_path", "metadata_sidecar_path"] as const) {
      const path = result[key];
      if (path) paths.push(path);
    }
  }
  return paths;
}

/** `_run_batch_uploads`: run one bounded group, keeping inputs alive until its workers finish. */
async function runBatchUploads(
  uploads: readonly File[],
  { workerArgs, batchRunId, signal }: {
    workerArgs: Omit<BatchItemWorkerArgs, "image_path">; batchRunId: string; signal: AbortSignal;
  },
): Promise<WorkerOutcome[]> {
  const convertUpload = async (upload: File): Promise<BatchItemWorkerResult> => {
    let tempPath: string | null = null;
    try {
      tempPath = await ensurePngTempfile(upload);
      return await workerPool.submit("converter.batch_item", { image_path: tempPath, ...workerArgs });
    } finally {
      await removeTempPath(tempPath);
    }
  };
  const settled = await Promise.allSettled(uploads.map(convertUpload));
  const finished = settled.map((result) => (result.status === "fulfilled" ? result.value : result.reason));
  // Cancelling the request cannot stop running compute work: drain this group before deleting its outputs.
  if (signal.aborted) {
    await cleanupIntermediates(batchIntermediatePaths(finished), batchRunId);
    throw new TaskCancelled();
  }
  return finished;
}

/** `_cleanup_intermediates`: best-effort delete; failures are logged and never reach the response. */
async function cleanupIntermediates(paths: readonly string[], batchRunId: string): Promise<void> {
  for (const path of paths) {
    try {
      if (await fileExists(path)) await removeFile(path);
    } catch (error) {
      safeLog("warning", "batch_merge_intermediate_cleanup_failed", {
        session_id: batchRunId,
        error_type: error instanceof Error ? error.name : typeof error,
        error_message: error instanceof Error ? error.message : String(error),
        path,
      });
    }
  }
}

/** `_log_batch_item_failure`: raw per-item diagnostics, not exposed in responses. */
function logBatchItemFailure({ batchRunId, filename, failureKind, errorType, errorMessage }: {
  batchRunId: string; filename: string; failureKind: string; errorType: string; errorMessage: string;
}): void {
  safeLog("warning", "converter_batch_item_failed", {
    session_id: batchRunId,
    filename,
    failure_kind: failureKind,
    error_type: errorType,
    error_message: errorMessage,
  });
}

/** `_resolve_batch_plate_dimensions`: the plate size of the selected printer. */
async function resolveBatchPlateDimensions(
  source3mfPath: string, { metadataTarget }: { metadataTarget: MetadataTarget },
): Promise<[number, number]> {
  await loadFatcat();
  const file = await readFile(source3mfPath);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", source3mfPath);
  const source = await readSourceMetadata(await openZipFile(file), { target: metadataTarget });
  const points = ((source.layout as Record<string, unknown>).printable_area as unknown[][]).map(
    (point) => point.map((value) => pyFloatValue(value)),
  );
  if (points.length < 3) throw new ValueError("Selected native printer has no printable area");
  const xs = points.map((point) => point[0]!);
  const ys = points.map((point) => point[1]!);
  const widthMm = Math.max(...xs) - Math.min(...xs);
  const depthMm = Math.max(...ys) - Math.min(...ys);
  if (!(Number.isFinite(widthMm) && Number.isFinite(depthMm) && widthMm > 0 && depthMm > 0)) {
    throw new ValueError("Selected native printer has an invalid printable area");
  }
  return [widthMm, depthMm];
}

/** `_xy_bbox_from_worker_result` */
function xyBboxFromWorkerResult(workerResult: BatchItemWorkerResult): XYBBox {
  const xy = workerResult.xy_bbox_mm;
  return { width_mm: pyFloatValue(xy[0]), depth_mm: pyFloatValue(xy[1]) };
}

/**
 * `_select_batch_preview_subset`: the longest upload-order prefix (at most the browser limit) whose layout
 * fits on the plate; the first item alone when even that one does not fit.
 */
function selectBatchPreviewSubset(
  successes: readonly BatchItemWorkerResult[],
  { plateWidthMm, plateDepthMm }: { plateWidthMm: number; plateDepthMm: number },
): [BatchItemWorkerResult[], LayoutResult] {
  if (successes.length === 0) return [[], layoutShelfByRow([], plateWidthMm, plateDepthMm)];
  const candidateSuccesses = successes.slice(0, BATCH_PREVIEW_BROWSER_SAFE_LIMIT);
  const candidateBboxes = candidateSuccesses.map(xyBboxFromWorkerResult);
  let bestCount = 0;
  let bestLayout: LayoutResult | null = null;
  for (let count = 1; count <= candidateBboxes.length; count += 1) {
    const candidateLayout = layoutShelfByRow(candidateBboxes.slice(0, count), plateWidthMm, plateDepthMm);
    if (candidateLayout.exceeds_plate) break;
    bestCount = count;
    bestLayout = candidateLayout;
  }
  if (bestCount === 0) {
    bestCount = 1;
    bestLayout = layoutShelfByRow(candidateBboxes.slice(0, 1), plateWidthMm, plateDepthMm);
  }
  return [candidateSuccesses.slice(0, bestCount), bestLayout!];
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readFileBytes(path)));
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------- POST /batch

const optionalStr = () => t.str().nullable().default(null);
const optionalList = () => t.list(t.str()).nullable().default(null);

const BatchForm = {
  images: t.list(t.file()),
  project_revision_file_id: t.str().maxLength(128).nullable().default(null),
  project_lut: t.file().nullable().default(null),
  project_materials: t.file().nullable().default(null),
  source_kind: t.str().default("legacy_single"),
  lut_name: optionalStr(),
  lut_names: optionalList(),
  material_type: optionalStr(),
  vendor: optionalStr(),
  db_names: optionalList(),
  material_source: t.str().default("lut"),
  selected_materials: optionalList(),
  material_layer_count: t.int().ge(1).le(30).nullable().default(null),
  material_dynamic_layer_count_enabled: t.bool().default(false),
  material_min_layer_count: t.int().default(5),
  material_max_layer_count: t.int().default(10),
  material_delta_e00_tolerance: t.float().default(0.5),
  material_layer_height_mm: t.float().gt(0.0).le(1.0).nullable().default(null),
  material_grid_resolution: t.int().nullable().default(null),
  material_backing_material_dir_name: optionalStr(),
  material_backing_material_index: t.int().ge(0).nullable().default(null),
  target_width_mm: t.float().default(60.0),
  spacer_thick: t.float().ge(0.2).le(PrinterConfig.MAX_BACKING_THICKNESS_MM).default(1.2),
  backing_infill_density_percent: t.int()
    .ge(PrinterConfig.BACKING_INFILL_DENSITY_MIN_PERCENT)
    .le(PrinterConfig.BACKING_INFILL_DENSITY_MAX_PERCENT)
    .default(PrinterConfig.BACKING_INFILL_DENSITY_DEFAULT_PERCENT),
  separate_backing: t.bool().default(false),
  face_orientation: t.literal("down", "up").nullable().default(null),
  structure_mode: t.str().default("Double-sided"),
  color_mode: t.str().default("4-Color (RYBW)"),
  modeling_mode: t.str().default("high-fidelity"),
  color_layers: t.int().ge(1).le(30).nullable().default(null),
  layer_height_mm: t.float().gt(0.0).le(1.0).nullable().default(null),
  quantize_colors: t.int().default(48),
  enable_cleanup: t.bool().default(true),
  svg_pixels_per_mm: t.float().ge(SVG_PIXELS_PER_MM_MIN).le(SVG_PIXELS_PER_MM_MAX).default(SVG_PIXELS_PER_MM_DEFAULT),
  svg_hole_compensation_enabled: t.bool().default(false),
  svg_hole_max_area_mm2: t.float().ge(0.0).finite().default(0.5),
  svg_hole_max_width_mm: t.float().ge(0.0).finite().default(0.1),
  hue_weight: t.float().default(0.0),
  chroma_gate: t.float().default(15.0),
  model_enable: t.bool().default(false),
  model_only: t.bool().default(false),
  model_threshold: t.float().nullable().default(null),
  model_margin: t.float().nullable().default(null),
  use_lut_constrained: t.bool().default(false),
  auto_dynamic_range: t.bool().default(false),
  high_precision_3d_preview: t.bool().default(false),
  enable_relief: t.bool().default(false),
  height_mode: t.str().default("color"),
  color_height_map: optionalStr(),
  heightmap_max_height: t.float().default(5.0),
  printer_id: t.str().default("bambu-h2d"),
  slicer: t.str().default("BambuStudio"),
  nozzle_size: t.str().default("0.4"),
  device_profile_id: optionalStr(),
  build_plate_id: optionalStr(),
  custom_3mf_template_id: optionalStr(),
  external_spool_material: t.str().minLength(1).nullable().default(null),
  native_filament_profiles: optionalStr(),
  enable_base_layer_height_modifier: t.bool().default(true),
  enable_wipe_tower_auto_placement: t.bool().default(true),
  enable_coating: t.bool().default(false),
  coating_height_mm: t.float().ge(MIN_COATING_HEIGHT_MM).le(MAX_COATING_HEIGHT_MM).default(0.08),
  coating_material: optionalStr(),
  backing_output: t.literal("same_project", "separate_project").default("same_project"),
  enable_outline: t.bool().default(false),
  outline_through_backing: t.bool().default(false),
  outline_width: t.float().ge(0.5).le(10.0).finite().default(2.0),
  enable_inner_outline: t.bool().nullable().default(null),
  inner_outline_width: t.float().ge(0.5).le(10.0).finite().default(2.0),
  enable_cloisonne: t.bool().default(false),
  cloisonne_wire_width_mm: t.float().default(0.4),
  cloisonne_wire_height_mm: t.float().default(0.4),
  cloisonne_wire_source: t.str().default("palette"),
  cloisonne_wire_map_invert: t.bool().default(false),
  cloisonne_fill_mode: t.str().default("printed"),
  cloisonne_enamel_mode: t.str().default("auto"),
  cloisonne_wire_profile: t.str().default("bevel"),
};
type BatchFormValues = { [K in keyof typeof BatchForm]: t.Infer<(typeof BatchForm)[K]> };

/** The cloisonné parameters of the items, or null. */
function batchCloisonneOptions(form: BatchFormValues): Record<string, unknown> | null {
  if (!form.enable_cloisonne) return null;
  let request: CloisonneOptions;
  try {
    request = CloisonneOptions.parse({
      enable_cloisonne: true, wire_width_mm: form.cloisonne_wire_width_mm,
      wire_height_mm: form.cloisonne_wire_height_mm, nozzle_size: form.nozzle_size,
      cloisonne_fill_mode: form.cloisonne_fill_mode, cloisonne_wire_source: form.cloisonne_wire_source,
      cloisonne_wire_profile: form.cloisonne_wire_profile, cloisonne_enamel_mode: form.cloisonne_enamel_mode,
      svg_hole_compensation_enabled: form.svg_hole_compensation_enabled,
    });
  } catch (error) {
    if (!(error instanceof t.ValidationError)) throw error;
    throw withCause(new HTTPException(422, error.issues.map(({ type, loc, msg }) => ({ type, loc, msg }))), error);
  }
  validateCloisonneOptions(request, form.images.map((upload) => upload.name || ""));
  if (request.cloisonne_wire_source === "custom") {
    throw new HTTPException(422, {
      code: "cloisonne_custom_wire_map_batch_unsupported",
      message: "自定义掐丝图请使用单图生成。 / Switch to a single image to use a custom wire map.",
      recoverable: true,
    });
  }
  return buildCloisonneOptions(request);
}

const MODELING_MODES: readonly string[] = Object.values(ModelingMode);

/** Batch-convert multiple images in compute tasks; coating settings apply to every item. */
router.post("/batch", { form: BatchForm, response: BatchResponse }, async ({ form, request }) => {
  try {
    return await convertBatch(form, request.signal);
  } catch (error) {
    if (error instanceof NotImplementedError) throw new HTTPException(501, error.message);
    throw error;
  }
});

async function convertBatch(form: BatchFormValues, signal: AbortSignal): Promise<BatchResponse> {
  const registry = fileRegistry;
  const images = form.images;
  const cloisonneOptions = batchCloisonneOptions(form);
  const projectRevision = await revisionBytes(form.project_revision_file_id, registry);
  if (form.backing_output !== "same_project") {
    throw new HTTPException(422,
      "Independent backing projects are available for single-model generation, not batch merging.");
  }
  await validateExportDeviceSelection({
    printerId: form.printer_id, slicer: form.slicer, nozzleSize: form.nozzle_size,
    deviceProfileId: form.device_profile_id, buildPlateId: form.build_plate_id,
    custom3mfTemplateId: form.custom_3mf_template_id,
  });
  // Python's Fat Cat and machine registry are always loaded; here they are fetched on first use.
  await Promise.all([loadFatcat(), ensureMachineRegistrySource()]);
  const mergedMetadataTarget = selectMetadataTarget({
    slicer: form.slicer, printerId: form.printer_id, nozzleSize: form.nozzle_size,
    deviceProfileId: form.device_profile_id, buildPlateId: form.build_plate_id,
  });

  // Resolve the color source: classic LUT, native reverse-LUT bundle or material archives, as in preview.
  const materialSource = validateMaterialSource(form.material_source);
  const layerHeightMm = form.layer_height_mm ?? form.material_layer_height_mm;
  let selectedMaterialNames: string[] = [];
  /** The backing material, when it is not one of the colour materials. */
  let independentBacking: string | null = null;
  let resolvedMaterialBackingIndex = 0;
  let tempNativeBundlePath: string | null = null;
  let lutPath: string;
  let resolvedLutName: string;
  let resolvedSourceKind: string;
  if (materialSource === "material_archive") {
    selectedMaterialNames = normalizeBatchStringList(form.selected_materials);
    if (!selectedMaterialNames.length) {
      throw new HTTPException(422, "Batch material archive mode requires selected_materials");
    }
    [resolvedMaterialBackingIndex, independentBacking] = resolveMaterialBacking(
      selectedMaterialNames, form.material_backing_material_index, form.material_backing_material_dir_name,
    );
    lutPath = "__material_archive__";
    resolvedLutName = "__material_archive__";
    resolvedSourceKind = "legacy_single";
  } else {
    const normalizedDbNames = normalizeBatchStringList(form.db_names);
    const normalizedLutNames = normalizeBatchStringList(form.lut_names);
    let sourceSelection: LutSourceSelection;
    try {
      sourceSelection = LutSourceSelection.parse({
        source_kind: form.source_kind,
        lut_name: form.lut_name,
        lut_names: normalizedLutNames,
        material_type: form.material_type,
        vendor: form.vendor,
        db_names: normalizedDbNames,
      });
    } catch (error) {
      if (error instanceof t.ValidationError) throw new HTTPException(422, LUT_SOURCE_SELECTION_INVALID_DETAIL);
      throw error;
    }
    try {
      const sourceKwargs: SourceSelection = {
        source_kind: sourceSelection.source_kind,
        lut_name: sourceSelection.lut_name,
        material_type: sourceSelection.material_type,
        vendor: sourceSelection.vendor,
        db_names: sourceSelection.db_names,
      };
      if (sourceSelection.source_kind === "legacy_multi") sourceKwargs.lut_names = sourceSelection.lut_names;
      if (form.project_lut !== null) {
        lutPath = "";
        resolvedLutName = sourceSelection.lut_name || "Project source";
      } else {
        [lutPath, resolvedLutName] = await LUTManager.resolveSourceSelection(sourceKwargs);
      }
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      const detail = error.message;
      throw new HTTPException(detail.startsWith("LUT not found:") ? 404 : 422, detail);
    }
    resolvedSourceKind = sourceSelection.source_kind;
    // A native bundle or legacy_multi selection written to a temporary file belongs to this request.
    if (
      form.project_lut === null && (resolvedSourceKind === "native_bundle" || resolvedSourceKind === "legacy_multi") &&
      lutPath.startsWith(`${getEngineId()}/`)
    ) {
      tempNativeBundlePath = lutPath;
    }
  }

  let projectResources: ProjectResources | null = null;
  let selectedNativeProfiles: Record<string, string>;
  let selectedCoatingMaterial: Record<string, string> | null;
  let dynamicSettings: [boolean, number, number, number];
  let svgPixelsPerMm: number;
  let resolvedHeightMode: string;
  let parsedColorHeightMap: Record<string, number> | null;
  try {
    if (
      (form.project_lut !== null && materialSource === "material_archive") ||
      (form.project_materials !== null && materialSource !== "material_archive")
    ) {
      throw new HTTPException(422, "Project resources do not match the selected color source");
    }
    projectResources = await stageProjectResources(
      form.project_lut, form.project_materials, materialOutputNames(selectedMaterialNames, independentBacking),
    );
    if (projectResources?.lut_path) lutPath = projectResources.lut_path;
    try {
      selectedNativeProfiles = { ...t.dict(t.str()).parseJson(form.native_filament_profiles || "{}") };
      if (form.coating_material) {
        const reference = CoatingMaterialReference.parseJson(form.coating_material);
        selectedCoatingMaterial = { source: reference.source, key: reference.key };
      } else {
        selectedCoatingMaterial = null;
      }
    } catch (error) {
      if (error instanceof t.ValidationError) {
        throw new HTTPException(422, "Native filament or coating material selections are invalid.");
      }
      throw error;
    }
    await requireMaterialSelection({
      source_kind: resolvedSourceKind,
      lut_name: resolvedLutName, lut_names: normalizeBatchStringList(form.lut_names),
      material_type: form.material_type, vendor: form.vendor,
      db_names: normalizeBatchStringList(form.db_names),
      material_source: materialSource, selected_materials: selectedMaterialNames,
      material_backing_material_dir_name: independentBacking,
      material_backing_material_index: resolvedMaterialBackingIndex,
      materials_dir: projectResources ? projectResources.materials_dir : null,
      printer_id: form.printer_id, slicer: form.slicer, nozzle_size: form.nozzle_size,
      device_profile_id: form.device_profile_id, build_plate_id: form.build_plate_id,
      custom_3mf_template_id: form.custom_3mf_template_id, color_mode: form.color_mode,
      external_spool_material: form.external_spool_material,
      native_filament_profiles: selectedNativeProfiles,
      enable_coating: form.enable_coating, coating_material: selectedCoatingMaterial,
      lut_path: lutPath,
    });
    for (const upload of images) {
      validateSvgHoleCompensation({
        enabled: form.svg_hole_compensation_enabled, imagePath: upload.name || "", modelingMode: form.modeling_mode,
      });
    }
    if (!MODELING_MODES.includes(form.modeling_mode)) {
      throw new HTTPException(422, `Invalid modeling_mode: ${form.modeling_mode}`);
    }
    const resolvedModelingMode = form.modeling_mode;
    dynamicSettings = validateDynamicMaterialSettings({
      materialSource,
      enabled: form.material_dynamic_layer_count_enabled,
      minLayerCount: form.material_min_layer_count,
      maxLayerCount: form.material_max_layer_count,
      deltaE00Tolerance: form.material_delta_e00_tolerance,
      hueWeight: form.hue_weight,
      nativeSvgVector: resolvedModelingMode === ModelingMode.VECTOR &&
        images.some((upload) => pyLower(upload.name || "").endsWith(".svg")),
    });
    if (materialSource === "material_archive" && dynamicSettings[0]) {
      validateUniqueDynamicMaterialSelection(selectedMaterialNames);
    }
    if (resolvedModelingMode === ModelingMode.COLOR_CARD) {
      throw new HTTPException(422,
        "Batch conversion does not support color-card mode. Use single-image preview and generate instead.");
    }
    try {
      svgPixelsPerMm = normalizeSvgPixelsPerMm(form.svg_pixels_per_mm);
    } catch (error) {
      if (error instanceof ValueError) throw new HTTPException(422, error.message);
      throw error;
    }
    resolvedHeightMode = form.height_mode || "color";
    parsedColorHeightMap = form.enable_relief ? parseBatchColorHeightMap(form.color_height_map) : null;
    if (form.enable_relief && resolvedHeightMode === "heightmap") {
      throw new HTTPException(422,
        "Batch heightmap relief is not supported. Use color relief or single-image generation.");
    }
    if (form.enable_relief && resolvedHeightMode !== "color") {
      throw new HTTPException(422, `Invalid height_mode: ${resolvedHeightMode}`);
    }
    if (form.enable_relief && !parsedColorHeightMap) {
      throw new HTTPException(422, "Batch relief requires color_height_map");
    }
    if (form.enable_relief && form.backing_infill_density_percent < 100) {
      throw new HTTPException(422,
        "Sparse backing infill is not supported with relief mode; use 100% backing infill.");
    }
    if (form.enable_relief && resolvedModelingMode === ModelingMode.VECTOR) {
      if (form.structure_mode !== StructureMode.SINGLE_SIDED || isFiveColorExtendedMode(form.color_mode, materialSource)) {
        throw new HTTPException(422, "Native SVG relief supports only single-sided, non-5-Color Extended models.");
      }
    }
    validateMaterialArchiveReliefMinimumHeight({
      enableRelief: form.enable_relief,
      materialSource,
      heightMode: resolvedHeightMode,
      colorHeightMap: parsedColorHeightMap,
      heightmapMaxHeight: form.heightmap_max_height,
      layerHeightMm,
      materialLayerCount: dynamicSettings[0] ? dynamicSettings[2] : form.material_layer_count,
      requestedColorLayers: form.color_layers,
    });
  } catch (error) {
    await discardProjectResources(projectResources);
    await removeTempPath(tempNativeBundlePath);
    throw error;
  }
  const [
    materialDynamicLayerCountEnabled, materialMinLayerCount, materialMaxLayerCount, materialDeltaE00Tolerance,
  ] = dynamicSettings;

  // batch_run_id: unique per request, for structured logging and artifact naming.
  const batchRunId = crypto.randomUUID().replaceAll("-", "");
  const artifactPrefix = `batch-${batchRunId}-`;

  const results: BatchItemResult[] = [];
  const successfulEntries: BatchItemWorkerResult[] = [];
  const intermediates: string[] = [];
  const workerArgs: Omit<BatchItemWorkerArgs, "image_path"> = {
    lut_path: lutPath,
    target_width_mm: form.target_width_mm,
    spacer_thick: form.spacer_thick,
    structure_mode: form.structure_mode,
    color_mode: form.color_mode,
    modeling_mode_value: form.modeling_mode,
    color_layers: form.color_layers,
    layer_height_mm: layerHeightMm,
    quantize_colors: form.quantize_colors,
    enable_cleanup: form.enable_cleanup,
    artifact_prefix: artifactPrefix,
    hue_weight: form.hue_weight,
    chroma_gate: form.chroma_gate,
    enable_relief: form.enable_relief,
    height_mode: resolvedHeightMode,
    color_height_map: parsedColorHeightMap,
    heightmap_max_height: form.heightmap_max_height,
    svg_pixels_per_mm: svgPixelsPerMm,
    printer_id: form.printer_id,
    slicer: form.slicer,
    nozzle_size: form.nozzle_size,
    enable_base_layer_height_modifier: form.enable_base_layer_height_modifier,
    model_enable: form.model_enable,
    model_only: form.model_only,
    model_threshold: form.model_threshold,
    model_margin: form.model_margin,
    material_source: materialSource,
    selected_materials: selectedMaterialNames,
    material_layer_count: form.material_layer_count,
    material_layer_height_mm: layerHeightMm,
    material_grid_resolution: form.material_grid_resolution,
    material_backing_material_index: resolvedMaterialBackingIndex,
    use_lut_constrained: form.use_lut_constrained,
    auto_dynamic_range: form.auto_dynamic_range,
    high_precision_3d_preview: form.high_precision_3d_preview,
    device_profile_id: form.device_profile_id,
    build_plate_id: form.build_plate_id,
    backing_infill_density_percent: form.backing_infill_density_percent,
    material_dynamic_layer_count_enabled: materialDynamicLayerCountEnabled,
    material_min_layer_count: materialMinLayerCount,
    material_max_layer_count: materialMaxLayerCount,
    material_delta_e00_tolerance: materialDeltaE00Tolerance,
    separate_backing: form.separate_backing,
    enable_wipe_tower_auto_placement: form.enable_wipe_tower_auto_placement,
    svg_hole_compensation_enabled: form.svg_hole_compensation_enabled,
    svg_hole_max_area_mm2: form.svg_hole_max_area_mm2,
    svg_hole_max_width_mm: form.svg_hole_max_width_mm,
    enable_coating: form.enable_coating,
    coating_height_mm: form.coating_height_mm,
    native_filament_profiles: selectedNativeProfiles,
    coating_material: selectedCoatingMaterial,
    enable_outline: form.enable_outline,
    outline_width: form.outline_width,
    external_spool_material: form.external_spool_material,
    materials_dir: projectResources ? projectResources.materials_dir : null,
    cloisonne_options: cloisonneOptions,
    face_orientation: form.face_orientation,
    material_backing_material_dir_name: independentBacking,
    outline_through_backing: (form.enable_outline || form.enable_inner_outline === true) && form.separate_backing &&
      form.outline_through_backing,
    enable_inner_outline: form.enable_inner_outline,
    inner_outline_width: form.inner_outline_width,
  };
  const batchSize = Math.max(1, Math.trunc(workerPool.maxWorkers));
  let workersCompleted = false;
  try {
    for (let start = 0; start < images.length; start += batchSize) {
      const batchUploads = images.slice(start, start + batchSize);
      const outcomes = await runBatchUploads(batchUploads, { workerArgs, batchRunId, signal });
      // Own all sibling outputs before propagating any fatal error.
      intermediates.push(...batchIntermediatePaths(outcomes));
      for (let index = 0; index < batchUploads.length; index += 1) {
        const filename = batchUploads[index]!.name || "unknown";
        const result = outcomes[index];
        try {
          if (!isResultDict(result)) throw result;
          const threemfPath = result.threemf_path ?? null;
          const statusMsg = pyStr(result.status_msg || "");
          if (threemfPath && (await pathExists(threemfPath))) {
            successfulEntries.push(result);
            results.push(BatchItemResult.create({ filename, status: "success" }));
            if (materialSource === "material_archive" && !projectResources) {
              await recordMaterialArchiveUsageSafe({ selectedMaterials: selectedMaterialNames, colorMode: form.color_mode });
            }
          } else {
            logBatchItemFailure({
              batchRunId,
              filename,
              failureKind: "missing_output",
              errorType: "MissingBatchOutput",
              errorMessage: pyStrip(statusMsg) || "Worker result did not include a generated 3MF path",
            });
            results.push(BatchItemResult.create({ filename, status: "failed", error: BATCH_ITEM_FAILED_DETAIL }));
          }
        } catch (error) {
          if (
            error instanceof BrokenProcessPool || error instanceof DynamicMaterialCandidateError ||
            error instanceof DynamicMaterialSolverError || isExportInputError(error)
          ) {
            throw error;
          }
          // Only an invalid input is a failed item; other errors would also affect the next items.
          const cause = error instanceof HTTPException ? error.cause ?? null : error;
          const mapped = cause === null ? null : resourceError(cause, "batch");
          if (mapped !== null) throw withCause(mapped, cause);
          const invalidInput = error instanceof ValueError || error instanceof UnidentifiedImageError ||
            (error instanceof HTTPException && [400, 415, 422].includes(error.status_code));
          if (!invalidInput) throw error;
          logBatchItemFailure({
            batchRunId,
            filename,
            failureKind: "worker_exception",
            errorType: error.name,
            errorMessage: error.message,
          });
          results.push(BatchItemResult.create({ filename, status: "failed", error: BATCH_ITEM_FAILED_DETAIL }));
        }
      }
    }
    workersCompleted = true;
  } catch (error) {
    if (error instanceof BrokenProcessPool) throw withCause(toHttpException(error, "batch"), error);
    if (error instanceof DynamicMaterialCandidateError || error instanceof DynamicMaterialSolverError) {
      handleCoreError(error, "batch material generation");
    }
    if (isExportInputError(error)) throw toHttpException(error, "batch 3MF inputs");
    throw error;
  } finally {
    // Release returned artifacts on cancellation or any fatal failure.
    if (!workersCompleted) await cleanupIntermediates(intermediates, batchRunId);
    await discardProjectResources(projectResources);
    await removeTempPath(tempNativeBundlePath);
  }

  // ---- Merge phase: layout -> writer -> FileRegistry -> cleanup
  const successes = successfulEntries;
  if (successes.length === 0) {
    await cleanupIntermediates(intermediates, batchRunId);
    await removeTempPath(tempNativeBundlePath);
    return BatchResponse.create({
      status: "failed",
      message: `Batch complete: 0/${results.length} succeeded`,
      download_url: null,
      threemf_disk_path: null,
      preview_3d_url: null,
      warnings: [],
      results,
    });
  }

  const warnings: WarningEntry[] = [];
  const mergedOutputs: string[] = [];
  let stage = "layout";
  let plateWidthMm!: number;
  let plateDepthMm!: number;
  let layoutResult!: LayoutResult;
  let downloadUrl!: string;
  try {
    // Step 1: layout
    stage = "layout";
    [plateWidthMm, plateDepthMm] = await resolveBatchPlateDimensions(successes[0]!.threemf_path!, {
      metadataTarget: mergedMetadataTarget,
    });
    safeLog("info", "batch_merge_3mf_init", {
      session_id: batchRunId, model_count: successes.length, plate_width_mm: plateWidthMm,
      plate_depth_mm: plateDepthMm,
    });
    const bboxes = successes.map(xyBboxFromWorkerResult);
    layoutResult = layoutShelfByRow(bboxes, plateWidthMm, plateDepthMm);

    // Step 2: plate overflow
    if (layoutResult.exceeds_plate) {
      warnings.push({ code: "plate-overflow", message: BATCH_PLATE_OVERFLOW_FALLBACK_MESSAGE });
      safeLog("warning", "batch_merge_plate_overflow_warning", {
        session_id: batchRunId,
        model_count: successes.length,
        plate_width_mm: plateWidthMm,
        plate_depth_mm: plateDepthMm,
        error_message: BATCH_PLATE_OVERFLOW_FALLBACK_MESSAGE,
        fallback_action: "merged_3mf_returned_with_plate_overflow_warning",
      });
    }

    // Step 3: merged 3MF
    stage = "merge_3mf";
    const mergedItems: MergedItem[] = [];
    for (const [idx, wr] of successes.entries()) {
      const sidecarData = await readJson(wr.metadata_sidecar_path!);
      const slotsRaw: Record<string, unknown>[] = Object.hasOwn(sidecarData, "slots") ? sidecarData.slots : [];
      const required = (slot: Record<string, unknown>, key: string) => {
        if (!Object.hasOwn(slot, key)) throw new KeyError(key);
        return slot[key];
      };
      const writerSlots = slotsRaw.map((slot) => ({
        slotId: required(slot, "slot_id") as number,
        slotName: required(slot, "slot_name") as string,
        previewColor: required(slot, "preview_color") as string,
        materialId: required(slot, "material_id") as string,
      }));
      const placement = layoutResult.placements[idx]!;
      mergedItems.push({
        sourceFilename: Object.hasOwn(sidecarData, "source_filename") ? sidecarData.source_filename : `item_${idx}`,
        source3mfPath: wr.threemf_path!,
        slots: writerSlots,
        txMm: placement.tx_mm,
        tyMm: placement.ty_mm,
      });
    }

    let mergedPath = newTempPath(".3mf");
    mergedOutputs.push(mergedPath);
    mergedPath = await new MergedBambu3MFWriter().write(mergedItems, `${artifactPrefix}merged.3mf`, {
      plateWidthMm,
      plateDepthMm,
      enableWipeTowerAutoPlacement: form.enable_wipe_tower_auto_placement,
      metadataTarget: mergedMetadataTarget,
      externalSpoolMaterial: form.external_spool_material,
      printerId: form.printer_id,
      nozzleSize: form.nozzle_size,
      deviceProfileId: form.device_profile_id,
      buildPlateId: form.build_plate_id,
      storagePath: mergedPath,
    });
    if (!mergedOutputs.includes(mergedPath)) mergedOutputs.push(mergedPath);

    warnings.push(...await batchExportNotices([mergedPath]));

    mergedPath = await embedProjectRevision(mergedPath, projectRevision);
    if (!mergedOutputs.includes(mergedPath)) mergedOutputs.push(mergedPath);
    // Step 4: FileRegistry registration
    stage = "file_registry";
    const downloadId = await registry.registerPath(`batch-merge:${batchRunId}`, mergedPath, "batch.3mf", {
      ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
    });
    downloadUrl = `/api/files/${downloadId}`;
  } catch (error) {
    if (error instanceof NotImplementedError) throw error;
    // Keep cleanup shared by layout validation and unexpected failures.
    safeLog("error", "batch_merge_3mf_failed", {
      session_id: batchRunId,
      error_type: errorName(error),
      error_message: errorMessage(error),
      stage,
    });
    if (isExportInputError(error)) {
      await cleanupIntermediates([...intermediates, ...mergedOutputs], batchRunId);
      await removeTempPath(tempNativeBundlePath);
      throw toHttpException(error, "batch 3MF layout");
    }
    // Completed single exports already exist. Register them without copying or repacking.
    const retainedPaths = new Set<string>();
    const completedResults = results.filter((result) => result.status === "success");
    const count = Math.min(completedResults.length, successes.length);
    for (let index = 1; index <= count; index += 1) {
      const result = completedResults[index - 1]!;
      const path = successes[index - 1]!.threemf_path!;
      const filename = generatePreservedUpload3mfFilename(pathStem(result.filename)) || "model.3mf";
      const fileId = await registry.registerPath(`batch-item:${batchRunId}`, path, `${index}_${filename}`, {
        ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS,
      });
      result.download_url = `/api/files/${fileId}`;
      retainedPaths.add(path);
    }
    await cleanupIntermediates(
      [...intermediates, ...mergedOutputs].filter((path) => !retainedPaths.has(path)), batchRunId,
    );
    await removeTempPath(tempNativeBundlePath);
    return BatchResponse.create({
      status: "partial",
      message: `Generated ${successes.length}/${results.length} models; download completed items separately.`,
      results,
      warnings: [{
        code: "merge-unavailable",
        message: "The merged project could not be written. Completed models are available individually.",
      }, ...await batchExportNotices([...retainedPaths])],
    });
  }

  let previewItems: BatchPreviewItem[] = [];
  let preview3dUrl: string | null = null;
  let previewUnavailableReported = false;
  const recordPreviewUnavailable = (error: unknown, previewStage: string) => {
    safeLog("warning", "batch_merge_preview_unavailable", {
      session_id: batchRunId,
      error_type: errorName(error),
      error_message: errorMessage(error),
      stage: previewStage,
    });
    if (!previewUnavailableReported) {
      warnings.push({ code: "preview-unavailable", message: BATCH_PREVIEW_UNAVAILABLE_MESSAGE });
      previewUnavailableReported = true;
    }
  };
  const isPreviewError = (error: unknown) =>
    isRouterHandledError(error) || error instanceof IndexError || error instanceof t.ValidationError;

  let previewStage = "preview_layout";
  try {
    const [previewSuccesses, previewLayoutResult] = selectBatchPreviewSubset(successes, { plateWidthMm, plateDepthMm });
    if (previewSuccesses.length < successes.length) {
      warnings.push({ code: "preview-limited", message: BATCH_PREVIEW_LIMIT_FALLBACK_MESSAGE });
    }
    for (const [idx, wr] of previewSuccesses.entries()) {
      let previewId: string | null = null;
      let previewCopyPath: string | null = null;
      try {
        previewStage = "preview_source";
        const sourceGlb = wr.preview_glb_path;
        if (!sourceGlb) continue;
        const sourceFile = await readFile(sourceGlb);
        if (sourceFile === null) continue;

        previewStage = "preview_copy";
        previewCopyPath = await writeFile(sourceFile, ".glb");

        previewStage = "preview_file_registry";
        previewId = await registry.registerPath(`batch-preview:${batchRunId}`, previewCopyPath,
          `batch_preview_${idx + 1}.glb`, { ttlSeconds: BATCH_DOWNLOAD_TTL_SECONDS });
        const previewUrl = `/api/files/${previewId}`;

        const placement = previewLayoutResult.placements[idx];
        if (placement === undefined) throw new IndexError("list index out of range");
        const xy = wr.xy_bbox_mm;
        let previewFilename = `item_${idx}`;
        try {
          const previewSidecar = await readJson(wr.metadata_sidecar_path!);
          previewFilename = pyStr(previewSidecar.source_filename || previewFilename);
        } catch (error) {
          if (!(error instanceof OSError || error instanceof SyntaxError || error instanceof TypeError ||
            error instanceof ValueError)) {
            throw error;
          }
        }
        previewItems.push({
          url: previewUrl,
          filename: previewFilename,
          tx_mm: placement.tx_mm,
          ty_mm: placement.ty_mm,
          width_mm: pyFloatValue(xy[0]),
          depth_mm: pyFloatValue(xy[1]),
        });
        if (preview3dUrl === null) preview3dUrl = previewUrl;
      } catch (error) {
        if (!isPreviewError(error)) throw error;
        if (previewId !== null) {
          await registry.cleanupFile(previewId).catch(() => 0);
        } else if (previewCopyPath !== null) {
          await removeFile(previewCopyPath).catch(() => false);
        }
        recordPreviewUnavailable(error, previewStage);
      }
    }
  } catch (error) {
    if (!isPreviewError(error)) throw error;
    previewItems = [];
    preview3dUrl = null;
    recordPreviewUnavailable(error, previewStage);
  }

  // Success path: cleanup intermediate files
  await cleanupIntermediates(intermediates, batchRunId);
  await removeTempPath(tempNativeBundlePath);

  const successCount = results.filter((result) => result.status === "success").length;
  const failureCount = results.length - successCount;
  safeLog("info", "batch_merge_3mf_done", {
    session_id: batchRunId,
    model_count: successes.length,
    success_count: successCount,
    failure_count: failureCount,
    exceeds_plate: layoutResult.exceeds_plate,
  });

  return BatchResponse.create({
    status: "ok",
    message: `Batch complete: ${successCount}/${results.length} succeeded`,
    download_url: downloadUrl,
    threemf_disk_path: null,
    preview_3d_url: preview3dUrl,
    preview_items: previewItems,
    warnings,
    results,
  });
}

