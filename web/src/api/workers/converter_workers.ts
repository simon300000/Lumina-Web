// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/workers/converter_workers.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only worker_generate_preview, worker_generate_model and their helpers, plus the body of the preview GLB
// build of api/routers/converter/async_glb.py (the original runs it on a thread of the API process; here it
// is a compute task, see async_glb.ts). Large arrays go to .npy files through
// externalizePreviewCacheToArtifacts; results only carry paths and the manifest.
// Differences: no pickle of the cache metadata is written (`cache_data_path` is null; the manifest carries
// the metadata). The preview_cache_write storage guard is not applied. The analytic Vector preview
// (core/pipeline/vector_glb_preview.ts) loads svg-core, OpenCV, GEOS and earcut in this Worker itself.
import { renderColorCardImage } from "../../core/color_card";
import { generateFinalModel, generatePreviewCached } from "../../core/converter";
import { BrowserTemplateStore } from "../../core/custom_3mf_template_store";
import { setTemplateStore } from "../../core/custom_3mf_templates";
import { CachedPreviewAnalysisError, isAllocationError } from "../../core/errors";
import { resourceError } from "../errors";
import { ensureMachineRegistrySource } from "../machine_registry_source";
import {
  formatGeneral, pyBool, pyFloatValue, pyGetItem, pyIntNumber, pyIterate, pyLower, pyStr,
} from "../../lib/py_builtins";
import { MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY } from "../../core/model_surface/assembly";
import { buildSurfaceOverlayScene } from "../../core/model_surface/pipeline";
import { surfaceFootprintFromPayload } from "../../core/model_surface/serialization";
import { rasterizeSvg } from "../../core/pipeline/processing_ops/svg_rasterizer";
import { exportSceneWithBambuMetadata } from "../../utils/bambu_3mf_writer";
import { initManifold } from "../../wasm/manifold";
import type { TaskContext } from "../../engine/tasks";
import { type NdArray, isNdArray } from "../../core/ndarray";
import { previewDimensions } from "../../core/preview_sizing";
import { TaskCancelled, checkTaskCancelled } from "../../core/task_cancellation";
import {
  type SegmentedGlbCache, extractColorContours, generateSegmentedGlb as s11GenerateSegmentedGlb, resolveKernelChoice,
} from "../../core/pipeline/s11_glb_preview";
import {
  type QuickPreviewRenderInputs, buildVectorQuickPreviewParts, exportVectorQuickPreviewGlb, loadVectorQuickPreviewSource,
  vectorBackingRgba,
} from "../../core/pipeline/vector_glb_preview";
import { type NativeSvgModule, loadNativeModule } from "../../core/native_svg_adapter";
import { PrinterConfig } from "../../config/printer_config";
import {
  EOFError, ImportError, KeyError, NotImplementedError, OSError, PyTypeError, RuntimeError, ValueError, registerError,
} from "../../engine/errors";
import { openFileWriter, readFile, readFileBytes, removeFile, writeFile } from "../../engine/storage";
import { transferResult } from "../../engine/tasks";
import { saveNpy } from "../../lib/npy";
import { Image } from "../../lib/pillow_image";
import { initImageCodec, openImageAsync } from "../../lib/pillow_open";
import { encodePng } from "../../lib/pillow_png";
import type { ImageArray } from "../../lib/types";
import { initEarcut } from "../../wasm/earcut";
import { type Geometry, initGeos, toWkb } from "../../wasm/geos";
import { Cv2Error, INTER_NEAREST, loadOpenCV } from "../../wasm/opencv";
import { computeGradientGroupPayload } from "../gradient_group_payload";
import {
  type PreviewCacheRef, externalizePreviewCacheToArtifacts, hydratePreviewCache, hydratePreviewCacheForWorker,
  isPreviewCacheArtifactRef,
} from "../preview_cache_artifacts";
import {
  GLB_CACHE_UNAVAILABLE_MESSAGE, GlbPreviewCacheUnavailableError, type PreviewGlbRenderer, type RecentMeshSnapshot,
  isGlbBuildError, meshInputDigest, requestedRenderer,
} from "../preview_mesh_cache";
import { buildPreviewResponsePalette } from "../preview_response_payload";
import { getLogger } from "../structured_logging";

const log = getLogger("api.workers.converter_workers");

const HIGH_FIDELITY_PIXELS_PER_MM = 10.0;
const MODELING_MODES = new Set(["high-fidelity", "pixel", "vector", "color-card"]);
/** Fields that hold NumPy bool masks. */
const BOOL_FIELDS = new Set(["mask_solid", "backing_mask", "keychain_vector_body"]);

/** worker_generate_preview's parameters, in the order of the Python signature. */
export const PREVIEW_WORKER_ARGS = [
  "image_path", "lut_path", "target_width_mm", "color_mode", "modeling_mode", "color_layers", "layer_height_mm",
  "quantize_colors", "enable_cleanup", "enable_outline", "outline_width", "is_dark", "model_enable", "model_only",
  "model_threshold", "model_margin", "hue_weight", "chroma_gate", "use_lut_constrained", "material_source",
  "selected_materials", "material_layer_count", "material_layer_height_mm", "material_grid_resolution",
  "auto_dynamic_range", "high_precision_3d_preview", "svg_pixels_per_mm", "replacement_regions",
  "material_backing_material_index", "material_dynamic_layer_count_enabled", "material_min_layer_count",
  "material_max_layer_count", "material_delta_e00_tolerance", "svg_hole_compensation_enabled",
  "svg_hole_max_area_mm2", "svg_hole_max_width_mm", "materials_dir", "material_backing_material_dir_name",
  "enable_inner_outline", "inner_outline_width",
] as const;

export interface PreviewWorkerParams {
  image_path: string;
  lut_path: string;
  target_width_mm: number;
  color_mode: string;
  modeling_mode: string;
  color_layers: number | null;
  layer_height_mm: number | null;
  quantize_colors: number;
  enable_cleanup: boolean;
  enable_outline: boolean;
  outline_width: number;
  is_dark: boolean;
  model_enable: boolean;
  model_only: boolean;
  model_threshold: number | null;
  model_margin: number | null;
  hue_weight: number;
  chroma_gate: number;
  use_lut_constrained: boolean;
  material_source: string;
  selected_materials: string[] | null;
  material_layer_count: number | null;
  material_layer_height_mm: number | null;
  material_grid_resolution: number | null;
  auto_dynamic_range: boolean;
  high_precision_3d_preview: boolean;
  svg_pixels_per_mm: number;
  replacement_regions: Record<string, unknown>[] | null;
  material_backing_material_index: number | null;
  material_dynamic_layer_count_enabled: boolean;
  material_min_layer_count: number;
  material_max_layer_count: number;
  material_delta_e00_tolerance: number;
  svg_hole_compensation_enabled: boolean;
  svg_hole_max_area_mm2: number;
  svg_hole_max_width_mm: number;
  materials_dir: string | null;
  /** The backing material when it has its own slot after the colour materials. */
  material_backing_material_dir_name?: string | null;
  enable_inner_outline?: boolean | null;
  inner_outline_width?: number;
}

export interface PreviewWorkerResult {
  status_msg: string;
  preview_png_path: string | null;
  raw_preview_png_path: string | null;
  cache_data_path: string | null;
  cache_artifact_ref: PreviewCacheRef | null;
  vector_parse_clip_cache_path: string | null;
  response_palette: Record<string, unknown>[] | null;
  gradient_groups: Record<string, unknown>[] | null;
  gradient_region_id_map_path: string | null;
  /** The revisions of the materials that the preview used. */
  selected_material_revisions: Record<string, unknown>[] | null;
}

function isImageArray(value: unknown): value is ImageArray<any> {
  return value !== null && typeof value === "object" && !isNdArray(value) &&
    ArrayBuffer.isView((value as ImageArray).data) && typeof (value as ImageArray).height === "number" &&
    typeof (value as ImageArray).width === "number" && typeof (value as ImageArray).channels === "number";
}

const DTYPES: [new (...args: any[]) => ArrayBufferView, string][] = [
  [Uint8Array, "uint8"], [Int8Array, "int8"], [Uint16Array, "uint16"], [Int16Array, "int16"],
  [Uint32Array, "uint32"], [Int32Array, "int32"], [Float32Array, "float32"], [Float64Array, "float64"],
  [BigInt64Array, "int64"], [BigUint64Array, "uint64"],
];

/**
 * The pipeline keeps 2-D images as ImageArray (data, height, width, channels); the cache files need NumPy
 * arrays. A one-channel image is (H, W); bool masks keep their 0/1 bytes with dtype bool.
 */
export function toNdArray(name: string, value: ImageArray<any>): NdArray {
  const { data, height, width, channels } = value;
  const dtype = BOOL_FIELDS.has(name) && data instanceof Uint8Array
    ? "bool"
    : DTYPES.find(([type]) => data instanceof type)?.[1];
  if (dtype === undefined) throw new PyTypeError(`unsupported array type for ${name}`);
  return { dtype, shape: channels === 1 ? [height, width] : [height, width, channels], data } as NdArray;
}

function normalizeCacheArrays(cache: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(cache)) out[key] = isImageArray(value) ? toNdArray(key, value) : value;
  return out;
}

/** An (H, W[, C]) uint8 array or Pillow image as a Pillow image. */
function toPillowImage(value: unknown): Image {
  if (value instanceof Image) return value;
  if (isNdArray(value)) {
    if (value.dtype !== "uint8") throw new PyTypeError(`Cannot handle this data type: (1, 1), ${value.dtype}`);
    const [height, width, channels = 1] = value.shape;
    return Image.fromArray({ data: value.data as Uint8Array, height, width, channels });
  }
  if (isImageArray(value)) return Image.fromArray(value as ImageArray);
  throw new PyTypeError(`Unsupported image type: ${typeof value}`);
}

async function cleanupWorkerTempPaths(paths: Iterable<string | null>): Promise<void> {
  for (const path of new Set(paths)) {
    if (!path) continue;
    await removeFile(path).catch(() => false);
  }
}

/** Execute preview generation in a compute Worker. Returns file paths and the cache manifest. */
export async function workerGeneratePreview(
  params: PreviewWorkerParams,
  context?: TaskContext,
): Promise<PreviewWorkerResult> {
  const started = performance.now();
  if (!MODELING_MODES.has(params.modeling_mode)) {
    throw new ValueError(`'${params.modeling_mode}' is not a valid ModelingMode`);
  }
  const mode = params.modeling_mode;
  // The pipeline decodes images with the Pillow port, which needs the codec of this Worker.
  await initImageCodec();
  log.debug("Worker preview started", {
    event: "worker_preview_started",
    hue_weight: params.hue_weight,
    chroma_gate: params.chroma_gate,
    lut_path: params.lut_path,
    image_name: params.image_path.split("/").at(-1),
    target_width_mm: params.target_width_mm,
    color_mode: params.color_mode,
    modeling_mode: params.modeling_mode,
    material_source: params.material_source,
    selected_material_count: (params.selected_materials ?? []).length,
    replacement_count: (params.replacement_regions ?? []).length,
  });
  let previewImg: unknown;
  let cacheData: Record<string, any> | null;
  let statusMsg: string;
  try {
    [previewImg, cacheData, statusMsg] = (await generatePreviewCached({
      image_path: params.image_path,
      lut_path: params.lut_path,
      target_width_mm: params.target_width_mm,
      color_mode: params.color_mode,
      modeling_mode: mode,
      color_layers: params.color_layers,
      layer_height_mm: params.layer_height_mm,
      model_enable: params.model_enable,
      model_only: params.model_only,
      model_threshold: params.model_threshold,
      model_margin: params.model_margin,
      quantize_colors: params.quantize_colors,
      enable_cleanup: params.enable_cleanup,
      enable_outline: params.enable_outline,
      outline_width: params.outline_width,
      svg_pixels_per_mm: params.svg_pixels_per_mm,
      svg_hole_compensation_enabled: params.svg_hole_compensation_enabled,
      svg_hole_max_area_mm2: params.svg_hole_max_area_mm2,
      svg_hole_max_width_mm: params.svg_hole_max_width_mm,
      is_dark: params.is_dark,
      hue_weight: params.hue_weight,
      chroma_gate: params.chroma_gate,
      use_lut_constrained: params.use_lut_constrained,
      auto_dynamic_range: params.auto_dynamic_range,
      high_precision_3d_preview: params.high_precision_3d_preview,
      material_source: params.material_source,
      materials_dir: params.materials_dir,
      selected_materials: params.selected_materials,
      material_layer_count: params.material_layer_count,
      material_layer_height_mm: params.material_layer_height_mm,
      material_grid_resolution: params.material_grid_resolution,
      material_backing_material_index: params.material_backing_material_index,
      material_dynamic_layer_count_enabled: params.material_dynamic_layer_count_enabled,
      material_min_layer_count: params.material_min_layer_count,
      material_max_layer_count: params.material_max_layer_count,
      material_delta_e00_tolerance: params.material_delta_e00_tolerance,
      replacement_regions: params.replacement_regions,
      material_backing_material_dir_name: params.material_backing_material_dir_name ?? null,
      enable_inner_outline: params.enable_inner_outline ?? null,
      inner_outline_width: params.inner_outline_width ?? 2.0,
    }, { context })) as [unknown, Record<string, any> | null, string];
  } catch (error) {
    if (
      error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
      error instanceof OSError || error instanceof RuntimeError
    ) {
      log.error("Worker preview failed", {
        event: "worker_preview_failed", error_type: error.name, error_message: error.message, error,
      });
    }
    throw error;
  }

  if (mode === "color-card" && cacheData !== null) {
    const hexList = ((cacheData.color_palette || []) as Record<string, unknown>[])
      .filter((entry) => "hex" in entry).map((entry) => entry.hex);
    if (hexList.length) previewImg = renderColorCardImage(hexList);
  }

  if (previewImg === null || previewImg === undefined) {
    const errorMessage = (statusMsg ? String(statusMsg).trim() : "") || "Preview generation returned no image.";
    log.warning("Worker preview returned no image", {
      event: "worker_preview_no_image",
      error_type: "PreviewImageMissing",
      error_message: errorMessage,
      status_msg: statusMsg,
    });
    throw new RuntimeError(statusMsg || "Preview generation failed");
  }

  const result: PreviewWorkerResult = {
    status_msg: statusMsg,
    preview_png_path: null,
    raw_preview_png_path: null,
    cache_data_path: null,
    cache_artifact_ref: null,
    vector_parse_clip_cache_path: null,
    response_palette: null,
    gradient_groups: null,
    gradient_region_id_map_path: null,
    selected_material_revisions: null,
  };
  const written: string[] = [];
  try {
    await initImageCodec();
    // The bounded screen image, resized with nearest neighbour.
    let image = toPillowImage(isNdArray(previewImg) || isImageArray(previewImg) || previewImg instanceof Image
      ? previewImg : null);
    const [displayWidth, displayHeight] = previewDimensions(image.width, image.height);
    if (displayWidth !== image.width || displayHeight !== image.height) {
      if (previewImg instanceof Image) {
        image = image.resize(displayWidth, displayHeight, "NEAREST");
      } else {
        const array = image.load();
        const resized = (await loadOpenCV()).resize(
          { data: array.data as Uint8Array, height: image.height, width: image.width, channels: image.getBands().length },
          [displayWidth, displayHeight], INTER_NEAREST,
        );
        image = Image.fromArray(resized);
      }
    }
    const pngPath = await writeFile(encodePng(image), ".png");
    written.push(pngPath);
    result.preview_png_path = pngPath;

    if (cacheData !== null) {
      const cache = normalizeCacheArrays(cacheData);
      result.selected_material_revisions = cache.selected_material_revisions ?? null;
      const blob = cache.vector_parse_clip_cache_blob;
      delete cache.vector_parse_clip_cache_blob;
      if (blob instanceof Uint8Array || blob instanceof ArrayBuffer) {
        const vectorCachePath = await writeFile(blob, ".pkl");
        written.push(vectorCachePath);
        result.vector_parse_clip_cache_path = vectorCachePath;
      }
      if (mode !== "color-card") {
        const rawPreview = cache.preview_rgba;
        if (isNdArray(rawPreview)) {
          const rawPath = await writeFile(encodePng(toPillowImage(rawPreview)), ".png");
          written.push(rawPath);
          result.raw_preview_png_path = rawPath;
        }
        try {
          result.response_palette = buildPreviewResponsePalette(cache) as unknown as Record<string, unknown>[];
        } catch (error) {
          if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError)) throw error;
          log.warning("Worker preview response palette precompute failed", {
            event: "worker_preview_response_palette_failed", error_type: error.name, error_message: error.message,
          });
        }
        let computed: Awaited<ReturnType<typeof computeGradientGroupPayload>> = null;
        try {
          computed = await computeGradientGroupPayload(cache);
        } catch (error) {
          if (!(error instanceof ValueError || error instanceof RuntimeError)) throw error;
          log.warning("Worker gradient-group precompute failed", {
            event: "worker_gradient_groups_failed", error_type: error.name, error_message: error.message,
          });
        }
        if (computed !== null) {
          const [groups, regionIdMap] = computed;
          const regionMapPath = await writeFile(saveNpy(regionIdMap), ".npy");
          written.push(regionMapPath);
          result.gradient_groups = groups;
          result.gradient_region_id_map_path = regionMapPath;
        }
        const [ref, artifactPaths] = await externalizePreviewCacheToArtifacts(cache);
        written.push(...artifactPaths);
        result.cache_artifact_ref = ref;
      }
    }
  } catch (error) {
    await cleanupWorkerTempPaths(written);
    throw error;
  }
  log.debug("Worker preview serialization complete", {
    event: "worker_preview_serialization_done",
    worker_total_ms: Math.round((performance.now() - started) * 1000) / 1000,
    response_palette_count: result.response_palette?.length ?? null,
    gradient_group_count: result.gradient_groups?.length ?? null,
  });
  return result;
}

/** Stabilize puzzle-piece width against float truncation artifacts. */
async function normalizePuzzlePieceTargetWidth(
  imagePath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const pieceBoundaryGeometryPath = params.piece_boundary_geometry_path;
  const targetWidthMm = params.target_width_mm;
  if (!pieceBoundaryGeometryPath || targetWidthMm === null || targetWidthMm === undefined ||
    params.modeling_mode !== "high-fidelity") {
    return params;
  }
  let sourceWidthPx: number;
  try {
    await initImageCodec();
    sourceWidthPx = (await openImageAsync(await readFileBytes(imagePath))).width;
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError) return params;
    throw error;
  }
  const value = Number(targetWidthMm);
  const truncated = Math.max(1, Math.trunc(value * HIGH_FIDELITY_PIXELS_PER_MM));
  const rounded = Math.max(1, Math.trunc(Math.round(value * HIGH_FIDELITY_PIXELS_PER_MM)));
  if (truncated === rounded || sourceWidthPx !== rounded) return params;
  return { ...params, target_width_mm: (sourceWidthPx + 1e-6) / HIGH_FIDELITY_PIXELS_PER_MM };
}

export interface ModelWorkerResult {
  threemf_path: string | null;
  glb_path: string | null;
  status_msg: string;
  x_mirrored?: boolean;
  mirror_span_mm?: number;
  /** Web only: the name the 3MF file has in Python (`os.path.basename(threemf_path)`), for the download name. */
  threemf_filename?: string | null;
}

const fileBytes = async (path: unknown): Promise<number | null> => {
  if (typeof path !== "string" || !path) return null;
  return (await readFile(path))?.size ?? null;
};

/**
 * Execute 3MF model generation in a compute Worker: `core.converter.generate_final_model` with the supplied
 * parameters. The 3MF export reads the machine registry and saved templates, which this Worker loads first.
 */
export async function workerGenerateModel(
  { image_path: imagePath, lut_path: lutPath, params }:
    { image_path: string; lut_path: string; params: Record<string, unknown> },
  context?: TaskContext,
): Promise<ModelWorkerResult> {
  // The pipeline decodes images with the Pillow port, which needs the codec of this Worker.
  await initImageCodec();
  const normalized = await normalizePuzzlePieceTargetWidth(imagePath, params);
  const started = performance.now();
  const count = (key: string) => {
    const value = normalized[key];
    return value instanceof Set || value instanceof Map ? value.size : Array.isArray(value) ? value.length : 0;
  };
  log.debug("Worker model generation started", {
    event: "worker_model_started",
    image_name: imagePath.split("/").at(-1),
    lut_path: lutPath,
    target_width_mm: normalized.target_width_mm,
    color_mode: normalized.color_mode,
    modeling_mode: normalized.modeling_mode,
    quantize_colors: normalized.quantize_colors,
    enable_cleanup: normalized.enable_cleanup,
    replacement_count: count("replacement_regions"),
    recipe_override_count: count("recipe_overrides"),
    free_color_count: count("free_color_set"),
    fridge_magnet_count: count("fridge_magnets"),
    enable_relief: normalized.enable_relief,
    enable_outline: normalized.enable_outline,
    enable_cloisonne: normalized.enable_cloisonne,
  });
  if (normalized.modeling_mode === "vector" && pyBool(normalized.enable_outline)) {
    const width = Number(normalized.outline_width);
    log.debug("Vector outline normalized", {
      event: "vector_outline_normalized",
      modeling_mode: "vector",
      enable_outline: true,
      outline_width: normalized.outline_width === null || normalized.outline_width === undefined ||
          Number.isNaN(width) ? null : width,
    });
  }
  await ensureMachineRegistrySource();
  setTemplateStore(new BrowserTemplateStore());
  const exportTransformMetadata: Record<string, unknown> = {};
  const output: { out_filename?: string | null } = {};
  let resultTuple: Awaited<ReturnType<typeof generateFinalModel>>;
  try {
    resultTuple = await generateFinalModel({
      image_path: imagePath,
      lut_path: lutPath,
      export_transform_metadata: exportTransformMetadata,
      ...normalized,
    } as Parameters<typeof generateFinalModel>[0], { context, output });
  } catch (error) {
    if (
      error instanceof CachedPreviewAnalysisError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof KeyError || error instanceof OSError || error instanceof RuntimeError
    ) {
      log.error("Worker model generation failed", {
        event: "worker_model_failed", error_type: error.name, error_message: error.message, error,
      });
    }
    throw error;
  }
  const [threemfPath, glbPath, , statusMsg] = resultTuple;
  log.debug("Worker model generation complete", {
    event: "worker_model_done",
    duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
    status_msg: statusMsg,
    threemf_path: threemfPath,
    threemf_bytes: await fileBytes(threemfPath),
    glb_path: glbPath,
    glb_bytes: await fileBytes(glbPath),
  });
  const result: ModelWorkerResult = {
    threemf_path: threemfPath, glb_path: glbPath, status_msg: statusMsg, threemf_filename: output.out_filename ?? null,
  };
  const xMirrored = exportTransformMetadata.x_mirrored;
  const mirrorSpanMm = exportTransformMetadata.mirror_span_mm;
  if (typeof xMirrored === "boolean" && typeof mirrorSpanMm === "number") {
    result.x_mirrored = xMirrored;
    result.mirror_span_mm = mirrorSpanMm;
  }
  return result;
}

// ---------------------------------------------------------------- model surface

/** `tempfile.mkstemp(suffix=".3mf")`-style name: the download name upstream gives the 3MF. */
function mkstempName(suffix: string): string {
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789_";
  const random = crypto.getRandomValues(new Uint8Array(8));
  return `tmp${Array.from(random, (value) => letters[value % letters.length]).join("")}${suffix}`;
}

/**
 * Generate a 3MF by embedding image-converter layers into a model surface. `image_path` is the already
 * rendered surface artwork (PNG or SVG); `params` holds the model path, footprint payload, pocket depth and
 * converter params.
 */
export async function workerGenerateModelSurfaceOverlay(
  { image_path: imagePath, lut_path: lutPath, params }:
    { image_path: string; lut_path: string; params: Record<string, unknown> },
  context?: TaskContext,
): Promise<ModelWorkerResult> {
  // The pipeline decodes images with the Pillow port and needs these modules in this Worker.
  await Promise.all([initImageCodec(), initGeos(), initEarcut(), initManifold()]);
  const normalizedParams = await normalizePuzzlePieceTargetWidth(imagePath, params);
  let converterParams: Record<string, unknown> = { ...((normalizedParams.converter_params as object) || {}) };
  if (Object.keys(converterParams).length === 0) {
    converterParams = Object.fromEntries(Object.entries(normalizedParams).filter(([key]) =>
      !key.startsWith("surface_") && key !== "converter_params"));
  }
  // Keep the worker entry point safe when called outside the HTTP router. A model surface has one display
  // side; a second colour stack would be embedded behind the uploaded body and reappear in upper slicer layers.
  converterParams.structure_mode = "Single-sided";
  converterParams.enable_relief = false;
  converterParams.enable_cloisonne = false;
  converterParams.enable_coating = false;
  if (pyIntNumber(Object.hasOwn(converterParams, "backing_infill_density_percent")
    ? converterParams.backing_infill_density_percent : 100) < 100) {
    throw new ValueError("Sparse backing infill is not supported for model surface generation.");
  }

  const footprintPayload = normalizedParams.surface_footprint;
  if (footprintPayload === null || typeof footprintPayload !== "object" || Array.isArray(footprintPayload)) {
    throw new ValueError("surface_footprint must be a JSON object");
  }
  const footprint = surfaceFootprintFromPayload(footprintPayload);
  const pocketDepthMm = pyFloatValue(Object.hasOwn(normalizedParams, "surface_pocket_depth_mm")
    ? normalizedParams.surface_pocket_depth_mm : 0.4);
  const modelPath = pyStr(pyGetItem(normalizedParams, "surface_model_path"));
  const modelTransform = normalizedParams.surface_model_transform ?? null;
  if (modelTransform !== null && (typeof modelTransform !== "object" || Array.isArray(modelTransform))) {
    throw new ValueError("surface_model_transform must be a JSON object");
  }
  const started = performance.now();
  let outPath: string | null = null;
  let threemfFilename: string | null = null;
  let slotCount = 0;
  log.debug("Worker model-surface generation started", {
    event: "worker_model_surface_started",
    image_name: imagePath.split("/").at(-1),
    model_name: modelPath.split("/").at(-1),
    target_width_mm: converterParams.target_width_mm,
    color_mode: converterParams.color_mode,
    pocket_depth_mm: pocketDepthMm,
  });
  try {
    const overlay = await buildSurfaceOverlayScene({
      modelPath, artworkImagePath: imagePath, lutPath, converterParams, footprint, pocketDepthMm,
      modelTransform: modelTransform as Record<string, unknown> | null,
    }, { context });
    slotCount = overlay.slotNames.length;
    const displayLayerHeightMm = resolveModelSurfaceDisplayLayerHeightMm(converterParams, {
      actualLayerHeightsMm: overlay.scene.metadata[MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY],
    });
    const coverSource = await resolveModelSurfaceCoverSource(imagePath, {
      targetWidthMm: pyFloatValue(Object.hasOwn(converterParams, "target_width_mm") ? converterParams.target_width_mm : 60.0),
    });
    await ensureMachineRegistrySource();
    setTemplateStore(new BrowserTemplateStore());
    threemfFilename = mkstempName(".3mf");
    const materialTypes = overlay.scene.metadata.material_types as ReadonlyMap<string, string | null> | undefined;
    const nativeProfiles = normalizedParams.native_filament_profiles;
    outPath = await exportSceneWithBambuMetadata({
      scene: overlay.scene,
      outputPath: threemfFilename,
      slotNames: overlay.slotNames,
      previewColors: overlay.previewColors,
      projectSlotNames: overlay.projectSlotNames,
      materialTypes: materialTypes ?? null,
      externalSpoolMaterial: (normalizedParams.external_spool_material as string | null | undefined) ?? null,
      nativeFilamentProfiles: nativeProfiles instanceof Map ? nativeProfiles
        : nativeProfiles ? new Map(Object.entries(nativeProfiles as Record<string, string>)) : null,
      preserveTemplateFilamentSlots: converterParams.material_source === "material_archive" ? false : null,
      settings: { layer_height: formatGeneral(displayLayerHeightMm) },
      colorMode: pyStr(Object.hasOwn(converterParams, "color_mode") ? converterParams.color_mode : "4-Color"),
      printerId: pyStr(Object.hasOwn(normalizedParams, "printer_id") ? normalizedParams.printer_id : "bambu-h2d"),
      custom3mfTemplateId: (normalizedParams.custom_3mf_template_id as string | null | undefined) ?? null,
      slicer: pyStr(Object.hasOwn(normalizedParams, "slicer") ? normalizedParams.slicer : "BambuStudio"),
      nozzleSize: pyStr(Object.hasOwn(normalizedParams, "nozzle_size") ? normalizedParams.nozzle_size : "0.4"),
      coverSource,
      deviceProfileId: (normalizedParams.device_profile_id as string | undefined) || null,
      buildPlateId: (normalizedParams.build_plate_id as string | undefined) || null,
      enableBaseLayerHeightModifier: false,
      enableWipeTowerAutoPlacement: pyBool(Object.hasOwn(converterParams, "enable_wipe_tower_auto_placement")
        ? converterParams.enable_wipe_tower_auto_placement : true),
    });
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
      error instanceof OSError || error instanceof RuntimeError) {
      if (outPath !== null) await cleanupWorkerTempPaths([outPath]);
      log.error("Worker model-surface generation failed", {
        event: "worker_model_surface_failed", error_type: error.name, error_message: error.message, error,
      });
    }
    throw error;
  }
  log.debug("Worker model-surface generation complete", {
    event: "worker_model_surface_done",
    duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
    threemf_path: outPath,
    threemf_bytes: await fileBytes(outPath),
    slot_count: slotCount,
  });
  return {
    threemf_path: outPath, glb_path: null, status_msg: "Surface overlay model generated", threemf_filename: threemfFilename,
  };
}

/** A writer-compatible cover source for model-surface exports: SVG artwork is rasterized to PNG bytes. */
export async function resolveModelSurfaceCoverSource(
  imagePath: string, { targetWidthMm }: { targetWidthMm: number },
): Promise<string | Uint8Array | null> {
  const name = imagePath.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  if (pyLower(dot > 0 ? name.slice(dot) : "") !== ".svg") return imagePath;
  try {
    const coverRgba = await rasterizeSvg(imagePath, targetWidthMm, 2.0, {
      cropToContent: false, _minQualityPx: 1, _maxLongestPx: 512, _cacheResult: false,
    });
    return encodePng(Image.fromArray(coverRgba), { optimize: false });
  } catch (error) {
    if (error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError ||
      error instanceof ImportError) {
      log.warning("Model-surface SVG cover render failed; using placeholder", {
        event: "model_surface_cover_render_failed", error_type: error.name, error_message: error.message, path: imagePath,
      });
      return null;
    }
    throw error;
  }
}

/** Resolve the uniform slicer layer height for a surface display stack. */
export function resolveModelSurfaceDisplayLayerHeightMm(
  converterParams: Record<string, unknown>, { actualLayerHeightsMm = null }: { actualLayerHeightsMm?: unknown } = {},
): number {
  let rawSchedule = actualLayerHeightsMm;
  if (rawSchedule === null || rawSchedule === undefined) rawSchedule = converterParams.display_layer_heights_mm ?? null;
  if (rawSchedule !== null && rawSchedule !== undefined) {
    let schedule: number[];
    try {
      schedule = Array.from(pyIterate(rawSchedule), (value) => pyFloatValue(value));
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) {
        throw new ValueError("Model-surface display layer heights are invalid.");
      }
      throw error;
    }
    if (schedule.length === 0 || schedule.some((value) => !Number.isFinite(value) || value <= 0.0)) {
      throw new ValueError("Model-surface display layer heights must be positive and finite.");
    }
    if (schedule.slice(1).some((value) => Math.abs(value - schedule[0]!) > 1e-9)) {
      throw new ValueError("Model-surface non-uniform display layer heights require slicer range metadata support.");
    }
    return schedule[0]!;
  }

  const materialSource = pyStr(converterParams.material_source || "lut");
  let rawHeight = converterParams.layer_height_mm ?? null;
  if (materialSource === "material_archive") {
    const archiveHeight = converterParams.material_layer_height_mm ?? null;
    if (archiveHeight !== null) rawHeight = archiveHeight;
  }
  if (rawHeight === null) rawHeight = PrinterConfig.LAYER_HEIGHT;
  let heightMm: number;
  try {
    heightMm = pyFloatValue(rawHeight);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) {
      throw new ValueError("Model-surface display layer height must be a number.");
    }
    throw error;
  }
  if (!Number.isFinite(heightMm) || heightMm <= 0.0) {
    throw new ValueError("Model-surface display layer height must be positive and finite.");
  }
  return heightMm;
}

// ---------------------------------------------------------------- preview GLB (async_glb.py)

/** A bounded, public reason the analytic renderer declined this input. */
class AnalyticPreviewUnavailable extends Error {}

export interface GlbBuildPayload {
  sessionId: string;
  cache: Record<string, any>;
  outputPath: string;
  /** `_session_owns_temp_path` of the vector parse/clip cache, checked by the engine. */
  ownsVectorSource: boolean;
  recent: RecentMeshSnapshot | null;
}

export interface GlbBuildResult {
  path: string | null;
  renderer: PreviewGlbRenderer;
  fallback_reason: string | null;
  color_contours?: unknown;
  has_color_contours: boolean;
  segmented_glb_timings: unknown;
  reused: boolean;
  key: string | null;
}

/** core.converter.generate_segmented_glb (rasterpipe), not in main yet. */
/** An (H, W[, C]) NumPy array of the cache as the pipeline's ImageArray (the same data). */
function toImageArray(value: unknown): ImageArray<any> | null {
  if (!isNdArray(value)) return isImageArray(value) ? value : null;
  const [height, width, channels = 1] = value.shape;
  return { data: value.data as any, height, width, channels };
}

/**
 * `generate_segmented_glb(cache, output_path=…)`: core/pipeline/s11_glb_preview.ts writes the GLB to a new
 * temporary file; it is moved to `outputPath`, the path the route claimed. The contours are written into `cache`.
 */
async function generateSegmentedGlb(cache: Record<string, any>, { outputPath }: { outputPath: string }):
  Promise<string | null> {
  const glbCache: SegmentedGlbCache = {
    ...cache,
    matched_rgb: toImageArray(cache.matched_rgb),
    mask_solid: toImageArray(cache.mask_solid),
    backing_mask: toImageArray(cache.backing_mask),
  };
  await Promise.all([initGeos(), initEarcut()]);
  const built = await s11GenerateSegmentedGlb(await loadOpenCV(), glbCache);
  if ("color_contours" in glbCache) cache.color_contours = glbCache.color_contours;
  if (built === null) return null;
  try {
    const file = await readFile(built);
    if (file === null) throw new OSError(`No such file: ${built}`);
    await writeFileAt(outputPath, file);
  } finally {
    await removeFile(built).catch(() => false);
  }
  return outputPath;
}

async function writeFileAt(path: string, file: Blob): Promise<void> {
  const writer = await openFileWriter(path);
  try {
    const reader = file.stream().getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) writer.write(chunk.value);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => undefined);
    throw error;
  }
}

/** `_RECENT_MESH.render` without the in-flight sharing (see preview_mesh_cache.ts). */
async function renderWithRecent(
  key: string,
  cache: Record<string, any>,
  outputPath: string,
  recent: RecentMeshSnapshot | null,
  build: () => Promise<string | null> | string | null,
): Promise<{ path: string | null; reused: boolean }> {
  checkTaskCancelled();
  if (recent !== null && recent.key === key) {
    const file = await readFile(recent.path);
    if (file !== null) {
      const writer = await openFileWriter(outputPath);
      try {
        const reader = file.stream().getReader();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) await writer.write(chunk.value);
        await writer.close();
        cache.color_contours = structuredClone(recent.colorContours);
        cache._glb_reused = true;
        return { path: outputPath, reused: true };
      } catch (error) {
        await writer.abort().catch(() => undefined);
        if (!(error instanceof OSError)) throw error;
      }
    }
  }
  const path = await build();
  try {
    checkTaskCancelled();
  } catch (error) {
    if (error instanceof TaskCancelled && path) await removeFile(path).catch(() => false);
    throw error;
  }
  return { path, reused: false };
}

/** `int(value or 0)` for glb_max_meshes; 0 where Python would raise (the route then fails in upstream). */
const intOrZero = (value: unknown): number => {
  const number = typeof value === "bigint" ? Number(value) : Number(value || 0);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
};

/** The arrays and geometry of the analytic key as digest inputs (geometries by their WKB). */
const wkbOrNull = (geometry: Geometry | null): Uint8Array | null => (geometry === null ? null : toWkb(geometry));

/**
 * `_try_build_analytic_vector_glb`: the GLB of core/pipeline/vector_glb_preview.ts, written to the route's output
 * path and remembered like the segmented one. A declined input raises AnalyticPreviewUnavailable with its reason.
 */
async function tryBuildAnalyticVectorGlb(
  payload: GlbBuildPayload, cache: Record<string, any>, context?: TaskContext,
): Promise<{ path: string | null; reused: boolean; key: string }> {
  const decline = (reason: string): never => {
    throw new AnalyticPreviewUnavailable(reason);
  };
  const artifactPath = cache.vector_parse_clip_cache_path;
  const provenance = cache.vector_parse_clip_cache_provenance;
  if (!payload.ownsVectorSource || typeof artifactPath !== "string" || !artifactPath) decline("source_unavailable");
  if (typeof provenance !== "string") decline("source_unavailable");
  // Every module the quick path uses must be initialised in this Worker first.
  const [cv] = await Promise.all([loadOpenCV(), initGeos(), initEarcut(), initManifold()]);
  let native: NativeSvgModule | null = null;
  try {
    native = await loadNativeModule(context?.threads ?? 1);
  } catch (error) {
    // Without svg-core the identity of a native cache file does not match: the source is declined below.
    log.debug("svg-core unavailable for the analytic Vector GLB", {
      event: "converter_vector_glb_native_unavailable", error_type: (error as Error).name,
    });
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readFileBytes(artifactPath);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    bytes = null;
  }
  const source = loadVectorQuickPreviewSource(bytes, { expectedProvenance: provenance, native, onFallback: decline });
  if (source === null) return { path: null, reused: false, key: "" };
  const inputs: QuickPreviewRenderInputs = {
    matched_rgb: toImageArray(cache.matched_rgb ?? null),
    height_identity_rgb: toImageArray(cache.height_identity_rgb ?? null),
    mask_solid: toImageArray(cache.mask_solid ?? null),
    backing_rgba: vectorBackingRgba(cache),
    backing_thickness_mm: cache.spacer_thick ?? 1.6,
    max_color_groups: Math.max(128, intOrZero(cache.glb_max_meshes)),
  };
  const key = await meshInputDigest(
    "vector_analytic",
    source.clipped_shapes.map((item) => wkbOrNull((item.geometry as Geometry | undefined) ?? null)),
    wkbOrNull(source.silhouette), wkbOrNull(source.image_vectorizer_bounds), [...source.bbox], source.scale_factor,
    source.svg_coordinate_domain?.sourceUnitsPerUnit ?? 1.0,
    [cache.matched_rgb ?? null, cache.height_identity_rgb ?? null, cache.mask_solid ?? null, [...inputs.backing_rgba],
      inputs.backing_thickness_mm, inputs.max_color_groups],
    cache.target_width_mm ?? null, PrinterConfig.NOZZLE_WIDTH, PrinterConfig.LAYER_HEIGHT,
  );
  const { path, reused } = await renderWithRecent(key, cache, payload.outputPath, payload.recent, async () => {
    checkTaskCancelled();
    const parts = buildVectorQuickPreviewParts(source, inputs, cv, decline);
    if (!parts || parts.length === 0) return null;
    checkTaskCancelled();
    await writeFileAt(payload.outputPath, new Blob([exportVectorQuickPreviewGlb(parts) as BlobPart]));
    cache.color_contours = extractColorContours(
      cv, inputs.matched_rgb as ImageArray | null, inputs.mask_solid as ImageArray | null, cache.target_width_mm ?? null,
    );
    return payload.outputPath;
  });
  return { path, reused, key };
}

/** Task: `_hydrate_cache_for_glb_worker` and `_build_preview_glb`. */
export async function workerBuildPreviewGlb(payload: GlbBuildPayload, context?: TaskContext): Promise<GlbBuildResult> {
  let cache: Record<string, any>;
  try {
    cache = isPreviewCacheArtifactRef(payload.cache)
      ? await hydratePreviewCacheForWorker(payload.cache)
      : payload.cache;
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof KeyError || error instanceof EOFError
    ) {
      if (resourceError(error, "preview_3d") !== null) throw error;
      throw new GlbPreviewCacheUnavailableError(GLB_CACHE_UNAVAILABLE_MESSAGE, { cause: error });
    }
    throw error;
  }
  checkTaskCancelled();
  delete cache._segmented_glb_timings;
  cache._glb_reused = false;
  let fallbackReason: string | null = null;
  let key: string | null = null;
  if (requestedRenderer(cache) === "vector_analytic") {
    try {
      const analytic = await tryBuildAnalyticVectorGlb(payload, cache, context);
      if (analytic.path) {
        return transferResult({
          path: analytic.path,
          renderer: "vector_analytic",
          fallback_reason: null,
          has_color_contours: "color_contours" in cache,
          color_contours: cache.color_contours,
          segmented_glb_timings: cache._segmented_glb_timings ?? null,
          reused: analytic.reused,
          key: analytic.key,
        });
      }
      fallbackReason = "empty_geometry";
    } catch (error) {
      if (isAllocationError(error)) throw error;
      if (error instanceof AnalyticPreviewUnavailable) fallbackReason = error.message;
      else if (isGlbBuildError(error)) {
        log.debug("Analytic Vector GLB unavailable; using segmented fallback", {
          event: "converter_vector_glb_analytic_fallback",
          session_id: payload.sessionId,
          error_type: error.name,
          error_message: error.message,
        });
        fallbackReason = "analytic_build_failed";
      } else throw error;
    }
  }
  checkTaskCancelled();
  const heightIdentity = cache.height_identity_rgb ?? cache.original_matched_rgb ?? null;
  let materialInputs: unknown = null;
  if (cache.material_source === "material_archive") {
    const colorConf = cache.color_conf !== null && typeof cache.color_conf === "object" ? cache.color_conf : {};
    const get = (value: any, name: string) => (value instanceof Map ? value.get(name) : value?.[name]) ?? null;
    materialInputs = [
      cache.material_matrix ?? null, cache.layer_height_mm ?? null, cache.preview_colors ?? null,
      cache.slot_names ?? null, get(colorConf, "slots"), get(colorConf, "preview"),
    ];
  }
  key = await meshInputDigest(
    "segmented", cache.matched_rgb ?? null, heightIdentity, cache.mask_solid ?? null, cache.backing_mask ?? null,
    cache.target_width_mm ?? null, cache.glb_max_meshes ?? null, materialInputs,
    PrinterConfig.NOZZLE_WIDTH, PrinterConfig.LAYER_HEIGHT, resolveKernelChoice(),
  );
  const { path, reused } = await renderWithRecent(
    key, cache, payload.outputPath, payload.recent,
    () => generateSegmentedGlb(cache, { outputPath: payload.outputPath }),
  );
  return transferResult({
    path,
    renderer: "segmented",
    fallback_reason: fallbackReason,
    has_color_contours: "color_contours" in cache,
    color_contours: cache.color_contours,
    segmented_glb_timings: cache._segmented_glb_timings ?? null,
    reused,
    key,
  });
}


// ---------------------------------------------------------------- layer images (preview.py get_layer_images)

export interface LayerImagesPayload {
  /** The manifest, or null for an in-memory cache whose arrays are passed below. */
  cacheRef: PreviewCacheRef | null;
  materialMatrix: NdArray | null;
  maskSolid: NdArray | null;
  /** material id → RGBA, from preview_colors/slot_names or color_conf. */
  colors: [number, number[]][];
}

/**
 * Build one RGBA PNG per layer (material colour on solid pixels, transparent light grey elsewhere) and
 * write them to files. `missing` means the cache has no material matrix or mask (400 in the route).
 */
export async function workerLayerImages(payload: LayerImagesPayload): Promise<{ paths: string[]; missing: boolean }> {
  let materialMatrix = payload.materialMatrix;
  let maskSolid = payload.maskSolid;
  if (payload.cacheRef !== null) {
    const hydrated = await hydratePreviewCache(payload.cacheRef, { fields: ["material_matrix", "mask_solid"], mmapMode: "r" });
    materialMatrix = (hydrated.material_matrix ?? null) as NdArray | null;
    maskSolid = (hydrated.mask_solid ?? null) as NdArray | null;
  }
  if (materialMatrix === null || maskSolid === null) return { paths: [], missing: true };
  const [h, w, nLayers] = materialMatrix.shape;
  const values = materialMatrix.data as ArrayLike<number | bigint>;
  const solid = maskSolid.data as ArrayLike<number>;
  let maxMatId = 0;
  for (let i = 0; i < values.length; i++) {
    const value = Number(values[i]);
    if (value > maxMatId) maxMatId = value;
  }
  const palette = new Uint8Array((maxMatId + 1) * 3).fill(220);
  for (const [matId, rgba] of payload.colors) {
    if (matId >= 0 && matId <= maxMatId) {
      // np.asarray(rgba[:3], dtype=np.uint8)
      for (let c = 0; c < 3; c++) palette[matId * 3 + c] = Number(rgba[c]) & 0xff;
    }
  }
  await initImageCodec();
  const paths: string[] = [];
  try {
    for (let layer = 0; layer < nLayers; layer++) {
      checkTaskCancelled();
      const rgba = new Uint8Array(h * w * 4);
      for (let i = 0; i < h * w; i++) {
        const o = i * 4;
        if (!solid[i]) {
          rgba[o] = 240;
          rgba[o + 1] = 240;
          rgba[o + 2] = 240;
          rgba[o + 3] = 0;
          continue;
        }
        const id = Math.min(Math.max(Number(values[i * nLayers + layer]), 0), maxMatId);
        rgba[o] = palette[id * 3];
        rgba[o + 1] = palette[id * 3 + 1];
        rgba[o + 2] = palette[id * 3 + 2];
        rgba[o + 3] = 255;
      }
      const png = encodePng(Image.fromArray({ data: rgba, height: h, width: w, channels: 4 }), { compressLevel: 1 });
      paths.push(await writeFile(png, ".png"));
    }
  } catch (error) {
    await cleanupWorkerTempPaths(paths);
    throw error;
  }
  return { paths, missing: false };
}

// ---------------------------------------------------------------- worker_prepare_material_catalog

export interface PrepareMaterialCatalogPayload {
  names: string[];
  backing_index: number;
  layer_height_mm: number;
  min_layers: number;
  max_layers: number;
  materials_dir: string | null;
  /** The backing material when it is not one of `names`. */
  independent?: string | null;
}

/**
 * `worker_prepare_material_catalog()`: build or load the image-independent dynamic candidate catalog that preview
 * consumes. Returns whether it was already cached. The context lets the candidate runtimes use helper Workers.
 */
export async function workerPrepareMaterialCatalog(
  payload: PrepareMaterialCatalogPayload, context?: TaskContext,
): Promise<boolean> {
  const { DynamicMaterialSolveConfig, prepareDynamicMaterialCatalog } = await import("../../core/material_dynamic_solver");
  const { loadMultipleMaterials, materialOutputNames, withIndependentBacking } =
    await import("../../core/material_lut_synthesis");
  const materials = withIndependentBacking(await loadMultipleMaterials(
    materialOutputNames(payload.names, payload.independent ?? null), { materialsDir: payload.materials_dir },
  ), payload.independent);
  const catalog = await prepareDynamicMaterialCatalog(
    await loadOpenCV(), materials, payload.backing_index, payload.layer_height_mm, "white",
    new DynamicMaterialSolveConfig(payload.min_layers, payload.max_layers, 0.0), { context },
  );
  return catalog.cache_hit;
}
