// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p04_cache_building.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { getLogger } from "../../api/structured_logging";
import { NotImplementedError, PyTypeError, ValueError } from "../../engine/errors";
import { pyBool, pyGet, pyGetItem, pyInt, pyStr, pyTypeName } from "../../lib/py_builtins";
import { PyFloat } from "../../lib/python_json";
import type { ImageArray } from "../../lib/types";
import { copyValue, indexMismatch, setDefault, setItem } from "./pipeline_context";
import { ensureQuantizedImageInCache } from "./pipeline_utils";

const log = getLogger("core.pipeline.p04_cache_building");

const DEFAULT_GLB_MAX_MESHES = 128;

/**
 * `config.BedManager.DEFAULT_BED` of upstream ec3df716 (config.py:501). config.py is not ported yet and
 * BedManager is not needed as a whole. Replace this with the constant of core/config when it exists.
 */
const DEFAULT_BED = "256×256 mm";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** A float that was passed on as it came: a PyFloat becomes a number, so the cache has no class instances. */
const plain = (value: unknown): any => (value instanceof PyFloat ? value.value : value);

/** One dimension of `np.zeros(shape)`: an int, as NumPy takes it. */
function dimension(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new PyTypeError(`'${pyTypeName(value)}' object cannot be interpreted as an integer`);
}

/** `np.asarray(value, dtype=np.uint8)` of an array that is uint8 already: the same array. */
function asUint8(value: unknown): ImageArray {
  if (value === null || value === undefined) {
    throw new PyTypeError("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
  }
  if (!((value as ImageArray).data instanceof Uint8Array)) {
    throw new NotImplementedError("an image that is not a uint8 array has to be converted, which is not supported");
  }
  return value as ImageArray;
}

/** `np.asarray(value)`: the same array. */
function asArray(value: unknown): unknown {
  if (value === null || value === undefined) {
    throw new NotImplementedError("a material matrix of None would be an object array, which is not supported");
  }
  return value;
}

/**
 * The RGBA preview of the solid pixels: `preview_rgba[mask, :3] = matched_rgb[mask]` and alpha 255.
 * NumPy's errors are the ones for a mask or an image of another size, and for an image with 3 or more
 * other channels.
 */
function buildPreview(matched: ImageArray, mask: ImageArray, targetH: unknown, targetW: unknown): ImageArray {
  const height = dimension(targetH);
  const width = dimension(targetW);
  if (height < 0 || width < 0) throw new ValueError("negative dimensions are not allowed");
  const data = new Uint8Array(height * width * 4);

  // matched_rgb[mask_solid] is evaluated first, then the assignment.
  if (matched.height !== mask.height) throw indexMismatch(0, matched.height, mask.height);
  if (matched.width !== mask.width) throw indexMismatch(1, matched.width, mask.width);
  if (height !== mask.height) throw indexMismatch(0, height, mask.height);
  if (width !== mask.width) throw indexMismatch(1, width, mask.width);

  let solid = 0;
  for (let i = 0; i < mask.data.length; i++) if (mask.data[i] !== 0) solid++;
  if (matched.channels === 1) throw new NotImplementedError("a matched image with one channel would be broadcast");
  if (matched.channels !== 3) {
    throw new ValueError(
      `shape mismatch: value array of shape (${solid},${matched.channels}) could not be broadcast to ` +
        `indexing result of shape (${solid},3)`,
    );
  }
  for (let i = 0; i < mask.data.length; i++) {
    if (mask.data[i] === 0) continue;
    data[i * 4] = matched.data[i * 3]!;
    data[i * 4 + 1] = matched.data[i * 3 + 1]!;
    data[i * 4 + 2] = matched.data[i * 3 + 2]!;
    data[i * 4 + 3] = 255;
  }
  return { data, height, width, channels: 4 };
}

/**
 * P04: builds `ctx.preview_rgba` and the preview cache `ctx.cache`. The ctx is changed and returned. The
 * cache shares the arrays of the ctx, except for its own copy of the preview.
 */
export function run<T extends Record<string, any>>(ctx: T): T {
  const t0 = performance.now();
  const matchedRgb = pyGetItem(ctx, "matched_rgb") as ImageArray;
  const materialMatrix = pyGetItem(ctx, "material_matrix");
  const maskSolid = pyGetItem(ctx, "mask_solid") as ImageArray;
  const targetW = pyGetItem(ctx, "target_w");
  const targetH = pyGetItem(ctx, "target_h");
  const targetWidthMm = plain(pyGetItem(ctx, "target_width_mm"));
  const colorLayers = pyGet(ctx, "color_layers");
  const layerHeightMm = plain(pyGet(ctx, "layer_height_mm"));
  const modelEnable = pyBool(pyGet(ctx, "model_enable", false));
  const modelOnly = pyBool(pyGet(ctx, "model_only", false));
  const modelThreshold = plain(pyGet(ctx, "model_threshold"));
  const modelMargin = plain(pyGet(ctx, "model_margin"));
  const colorConf = pyGetItem(ctx, "color_conf");
  const colorMode = pyGetItem(ctx, "color_mode");
  const modelingMode = pyGet(ctx, "modeling_mode");
  const quantizeColors = pyGetItem(ctx, "quantize_colors");
  const enableCleanup = pyBool(pyGet(ctx, "enable_cleanup", true));
  const highPrecision3dPreview = pyBool(pyGet(ctx, "high_precision_3d_preview", false));
  const svgPixelsPerMm = plain(pyGet(ctx, "svg_pixels_per_mm"));
  const hueWeight = plain(pyGet(ctx, "hue_weight", 0.0));
  const chromaGate = plain(pyGet(ctx, "chroma_gate", 15.0));
  const useLutConstrained = pyBool(pyGet(ctx, "use_lut_constrained", false));
  const autoDynamicRange = pyBool(pyGet(ctx, "auto_dynamic_range", false));
  const materialSource = pyGet(ctx, "material_source", "lut");
  const backingColorId = pyGet(ctx, "backing_color_id", 0);
  const isDark = pyGet(ctx, "is_dark", true);
  const lutMetadata = pyGet(ctx, "lut_metadata");
  const debugData = pyGet(ctx, "debug_data");
  const quantizedImage = pyGet(ctx, "quantized_image");
  const originalQuantizedImage = pyGet(ctx, "original_quantized_image");
  const originalMatchedRgb = asUint8(pyGet(ctx, "original_matched_rgb", matchedRgb));
  const heightIdentityRgb = asUint8(pyGet(ctx, "height_identity_rgb", originalMatchedRgb));
  const originalMaterialMatrix = asArray(pyGet(ctx, "original_material_matrix", materialMatrix));

  const previewRgba = buildPreview(matchedRgb, maskSolid, targetH, targetW);

  const cache: Record<string, any> = {
    target_w: targetW,
    target_h: targetH,
    target_width_mm: targetWidthMm,
    color_layers: colorLayers,
    layer_height_mm: layerHeightMm,
    model_enable: modelEnable,
    model_only: modelOnly,
    model_threshold: modelThreshold,
    model_margin: modelMargin,
    mask_solid: maskSolid,
    material_matrix: materialMatrix,
    matched_rgb: matchedRgb,
    original_matched_rgb: originalMatchedRgb,
    height_identity_rgb: heightIdentityRgb,
    original_material_matrix: originalMaterialMatrix,
    preview_rgba: copyValue(previewRgba),
    color_conf: colorConf,
    color_mode: colorMode,
    modeling_mode: modelingMode,
    quantize_colors: quantizeColors,
    enable_cleanup: enableCleanup,
    svg_pixels_per_mm: svgPixelsPerMm,
    hue_weight: hueWeight,
    chroma_gate: chromaGate,
    use_lut_constrained: useLutConstrained,
    auto_dynamic_range: autoDynamicRange,
    material_source: materialSource,
    backing_color_id: backingColorId,
    is_dark: isDark,
    bed_label: DEFAULT_BED,
    lut_metadata: lutMetadata,
    lut_match_info: pyGet(ctx, "lut_match_info"),
    // For merged LUTs, the corrected preview_colors and slot_names of P01.
    preview_colors: pyGet(ctx, "preview_colors"),
    slot_names: pyGet(ctx, "slot_names"),
  };
  if (pyGet(ctx, "pixel_scale") !== null && pyGet(ctx, "pixel_scale") !== undefined) {
    cache.pixel_scale = ctx.pixel_scale;
  }
  // The solver diagnostics are kept as they are. A flow that does not publish them has no such keys.
  for (const key of [
    "material_solver_info",
    "material_dynamic_layer_info",
    "original_material_solver_info",
    "original_material_dynamic_layer_info",
  ]) {
    if (Object.prototype.hasOwnProperty.call(ctx, key)) cache[key] = ctx[key];
  }
  if (modelingMode === "pixel" || highPrecision3dPreview) {
    let glbMeshBudget = 0n;
    try {
      glbMeshBudget = pyInt(quantizeColors);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
    if (glbMeshBudget > BigInt(DEFAULT_GLB_MAX_MESHES)) {
      cache.glb_max_meshes = glbMeshBudget <= MAX_SAFE ? Number(glbMeshBudget) : glbMeshBudget;
    }
  }

  // quantized_image is always there.
  cache.debug_data = debugData;
  cache.quantized_image = quantizedImage;
  if (originalQuantizedImage !== null && originalQuantizedImage !== undefined) {
    cache.original_quantized_image = originalQuantizedImage;
  }
  ensureQuantizedImageInCache(cache);

  setItem(ctx, "preview_rgba", previewRgba);
  setItem(ctx, "cache", cache);
  const elapsed = (performance.now() - t0) / 1000;
  setItem(setDefault(ctx, "_preview_timings", {}), "p04_s", elapsed);
  log.debug(`cache_building done: ${elapsed.toFixed(3)}s`, {
    event: "p04_cache_building_done",
    duration_ms: Math.round(elapsed * 1000 * 1000) / 1000,
    width: previewRgba.width,
    height: previewRgba.height,
    mode: pyStr(colorMode),
    has_debug_data: debugData !== null && debugData !== undefined,
    has_quantized_image: cache.quantized_image !== null && cache.quantized_image !== undefined,
  });
  return ctx;
}
