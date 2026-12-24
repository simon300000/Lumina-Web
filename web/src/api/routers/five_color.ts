// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/five_color.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Five-Color Query: base colours of a LUT, five-color combination lookups, matching a target colour, and recipe
// swatch 3MF generation.
//
// Differences from the server version: LUT paths are library paths or engine storage paths; the generated 3MF is
// a storage file registered under upstream's file name (`RecipeSwatch_<n>x_<timestamp>.3mf`).
import { CoreValidationError } from "../../core/errors";
import {
  ColorCountDetector, ColorQueryEngine, type PyScalar, StackFileManager, StackLUTLoader, npLen, rgbToHex,
} from "../../core/five_color_combination";
import { lutJsonLoads, isDict, dictGet } from "../../core/lut_payload";
import { readNativeFile } from "../../core/native_reference";
import { buildLutMaterialTypes } from "../../core/pipeline/preview_color_utils";
import { type RecipeSwatchItem, generateRecipeSwatch } from "../../core/recipe_swatch";
import type { LUTMetadata } from "../../config/lut_metadata";
import { AttributeError, OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { removeFile } from "../../engine/storage";
import { NpzFile, npLoad } from "../../lib/npy";
import { encodePng } from "../../lib/pillow_png";
import { pyBool, pyInt, pyRound } from "../../lib/py_builtins";
import { decodeUtf8 } from "../../lib/utf8";
import { LUTManager } from "../../utils/lut_manager";
import { fileRegistry } from "../dependencies";
import { toHttpException } from "../errors";
import { validateExportDeviceSelection } from "../export_device_validation";
import type { FileRegistry } from "../file_registry";
import { resolveProjectLut } from "../project_workflows";
import {
  BaseColorEntry, BaseColorsResponse, FiveColorMatchRequest, FiveColorMatchResponse, FiveColorQueryRequest,
  FiveColorQueryResponse, RecipeSwatchRequest, RecipeSwatchResponse,
} from "../schemas/five_color";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/five-color");
export const STATELESS_EXPORT_TTL_SECONDS = 8 * 60 * 60;
const log = getLogger("api.routers.five_color");

/** `ProjectContext = Annotated[str | None, Header(alias="X-Lumina-Project-Context")]` */
const PROJECT_CONTEXT = { "x-lumina-project-context": t.str().nullable().default(null) };

const LUT_LOAD_FAILED_DETAIL =
  "Unable to load the selected LUT. Check that the file exists and uses a supported LUT format.";
const JSON_LUT_MISSING_RGB_DETAIL = "The selected JSON LUT does not include readable RGB color data.";
const LUT_NOT_FOUND_DETAIL = "Selected LUT was not found or is unavailable.";
export const SWATCH_EXPORT_FAILED_DETAIL =
  "Five-color swatch export failed. Check the selected recipes and export settings, then try again.";
export const SWATCH_DOWNLOAD_REGISTRATION_FAILED_DETAIL =
  "Five-color swatch download could not be prepared. Try generating the swatch again.";

const isHandledError = (error: unknown): error is Error =>
  error instanceof OSError || error instanceof RuntimeError || error instanceof PyTypeError
  || error instanceof ValueError;

const errorFields = (error: Error) => ({ error_type: error.name, error_message: error.message });

// ---- LUT Engine 内存缓存 ----
const engineCache = new Map<string, ColorQueryEngine>();

/** Best-effort delete for route-owned generated swatch exports. */
async function removeGeneratedPath(path: string | null): Promise<void> {
  if (!path) return;
  try {
    await removeFile(path);
  } catch {
    // Best effort, as upstream ignores OSError.
  }
}

/** Best-effort cleanup for failed swatch registration. */
async function rollbackSwatchRegistration(
  registry: FileRegistry, fileIds: (string | null)[], generatedPath: string | null,
): Promise<void> {
  for (const fileId of fileIds) {
    if (!fileId) continue;
    try {
      await registry.cleanupFile(fileId);
    } catch (error) {
      if (!isHandledError(error)) throw error;
    }
  }
  await removeGeneratedPath(generatedPath);
}

async function loadNpzColorCount(path: string, rgbData: Parameters<typeof ColorCountDetector.detectColorCount>[0]) {
  let hasMetadata: boolean;
  try {
    const data = npLoad(await readNativeFile(path));
    hasMetadata = data instanceof NpzFile && data.files.includes("metadata_json");
  } catch (error) {
    if (!(error instanceof OSError || error instanceof ValueError)) throw error;
    hasMetadata = false;
  }
  if (hasMetadata) {
    const { metadata } = await LUTManager.loadLutWithMetadata(path);
    return metadata.palette.length ? metadata.palette.length : null;
  }
  const [detected] = ColorCountDetector.detectColorCount(rgbData);
  return detected > 0 ? detected : null;
}

/** Clear the LUT engine cache. */
export function clearEngineCache(): void {
  engineCache.clear();
  log.info("Five-color engine cache cleared", { event: "five_color_engine_cache_cleared" });
}

/** Clear the LUT engine cache, forcing every LUT to load again. */
router.post("/clear-cache", {}, () => {
  clearEngineCache();
  return { success: true, message: "Cache cleared successfully" };
});

/** Extract per-entry 'source' fields from a Keyed JSON LUT file. */
async function extractSourcesFromKeyedJson(jsonPath: string): Promise<unknown[]> {
  try {
    const data = lutJsonLoads(decodeUtf8(await readNativeFile(jsonPath)));
    let entries: unknown;
    if (Array.isArray(data)) entries = data;
    else if (isDict(data)) entries = dictGet(data, "entries", []);
    else return [];
    const iterate = (value: unknown): unknown[] => {
      if (Array.isArray(value)) return value;
      if (typeof value === "string") return [...value];
      if (isDict(value)) return [...value.keys()];
      throw new PyTypeError("object is not iterable");
    };
    return iterate(entries).map((entry) => (isDict(entry) ? dictGet(entry, "source", "") : ""));
  } catch (error) {
    if (isHandledError(error)) return [];
    throw error;
  }
}

/** The colour of a palette entry: `#RRGGBB` or grey. */
function paletteBaseColor(hexColor: unknown): number[] {
  if (!pyBool(hexColor)) return [128, 128, 128];
  if (typeof hexColor !== "string") {
    throw new AttributeError(`'${typeof hexColor === "number" ? "int" : "object"}' object has no attribute 'lstrip'`);
  }
  const h = [...hexColor.replace(/^#+/, "")];
  if (h.length !== 6) return [128, 128, 128];
  return [0, 2, 4].map((start) => Number(pyInt(h.slice(start, start + 2).join(""), 16)));
}

/**
 * Load a LUT and create a ColorQueryEngine (with in-memory cache). Returns (engine, lut_display_name).
 * HTTPException 404: LUT 不存在; 400: LUT 格式无法识别; 500: 加载失败.
 */
async function loadEngine(lutName: string, projectContext: string | null = null): Promise<[ColorQueryEngine, string]> {
  const path = await resolveProjectLut(lutName, projectContext);
  const cacheKey = projectContext ? path : lutName;
  const cached = engineCache.get(cacheKey as string);
  if (cached !== undefined) return [cached, lutName];
  if (path === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);

  try {
    let engine: ColorQueryEngine;
    if (path.endsWith(".npz")) {
      const [success, , stackData, rgbData] = await StackLUTLoader.loadNpzFile(path);
      if (!success) throw new HTTPException(500, LUT_LOAD_FAILED_DETAIL);
      const sources = await StackLUTLoader.loadSourcesFromJson(path);
      engine = new ColorQueryEngine(stackData, rgbData!, await loadNpzColorCount(path, rgbData!), sources);
    } else if (path.endsWith(".json")) {
      // Keyed JSON format — use LUTManager unified loader
      const { rgb: rgbData, stacks: stackData, metadata } = await LUTManager.loadLutWithMetadata(path);
      if (rgbData === null || npLen(rgbData) === 0) throw new HTTPException(500, JSON_LUT_MISSING_RGB_DETAIL);
      let colorCount: number | null = metadata.palette.length ? metadata.palette.length : null;
      if (colorCount === null) {
        const inferred = metadata.extensions.get("inferred_color_count");
        if ((typeof inferred === "number" && Number.isInteger(inferred)) || typeof inferred === "boolean") {
          colorCount = Number(inferred);
        }
      }
      const sources = await extractSourcesFromKeyedJson(path);
      let widths = metadata.extensions.get("stack_recipe_widths") as unknown;
      if (!Array.isArray(widths)) widths = null;
      engine = new ColorQueryEngine(stackData, rgbData, colorCount, sources, widths as unknown[] | null);
      engine.lutMetadata = metadata;
      if (metadata.palette.length) {
        engine.paletteNames = metadata.palette.map((entry) => entry.color);
        engine.baseColors = metadata.palette.map((entry) => paletteBaseColor(entry.hex_color));
      }
    } else {
      // .npy file
      const [success, , rgbData] = await StackLUTLoader.loadLutRgb(path);
      if (!success) throw new HTTPException(500, LUT_LOAD_FAILED_DETAIL);
      const [colorCount, combinationCount] = ColorCountDetector.detectColorCount(rgbData!);
      if (colorCount === 0) {
        throw new HTTPException(400, `Unrecognized LUT format: ${combinationCount} combinations`);
      }
      const stackPath = StackFileManager.findStackFile(colorCount);
      let stackData = null;
      if (stackPath !== null) {
        const [ok, , loadedStack] = await StackLUTLoader.loadStackLut(stackPath);
        if (ok) stackData = loadedStack;
      }
      engine = new ColorQueryEngine(stackData, rgbData!, colorCount, await StackLUTLoader.loadSourcesFromJson(path));
    }
    engineCache.set(cacheKey as string, engine);
    return [engine, lutName];
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (isHandledError(error)) throw withCause(new HTTPException(500, LUT_LOAD_FAILED_DETAIL), error);
    throw error;
  }
}

/** Convert a normalized #RRGGBB string to an RGB tuple. */
function hexToRgb(hexColor: string): number[] {
  const value = [...hexColor.replace(/^#+/, "")];
  return [0, 2, 4].map((start) => Number(pyInt(value.slice(start, start + 2).join(""), 16)));
}

function validateRecipeWidth(selectedIndices: readonly number[], expectedLength: number | readonly number[], loc: string): void {
  const actualLength = selectedIndices.length;
  const expectedLengths = typeof expectedLength === "number"
    ? [expectedLength] : [...new Set(expectedLength)].sort((a, b) => a - b);
  if (expectedLengths.includes(actualLength)) return;
  const single = expectedLengths.length === 1;
  const expectedMessage = single ? String(expectedLengths[0]) : expectedLengths.join(" or ");
  throw new HTTPException(422, {
    reason: "recipe_length_mismatch",
    loc,
    expected_length: single ? expectedLengths[0] : expectedLengths,
    actual_length: actualLength,
    message: `Expected ${expectedMessage} color indices for this LUT, got ${actualLength}.`,
  });
}

/** A NumPy scalar of a colour as the int pydantic makes of it. */
const rgbValues = (rgb: readonly PyScalar[] | null): PyScalar[] | null => (rgb === null ? null : [...rgb]);

/** Return the base colors of a LUT. */
router.get("/base-colors", {
  query: { lut_name: t.str() }, headers: PROJECT_CONTEXT, response: BaseColorsResponse,
}, async ({ query: { lut_name: lutName }, headers }) => {
  const projectContext = headers["x-lumina-project-context"];
  const [engine, displayName] = await loadEngine(lutName, projectContext || null);
  const baseColors = engine.getBaseColors();
  const colorNames = engine.getColorNames();
  const colors = baseColors.map((rgb, i) => BaseColorEntry.create({
    index: i, rgb: rgbValues(rgb) as never, name: i < colorNames.length ? colorNames[i]! : "", hex: rgbToHex(rgb),
  }));
  const combinations = engine.getCombinations();
  const stackPresent = engine.stackLut !== null;
  const combinationCount = combinations !== null ? combinations.length : 0;
  if (stackPresent) {
    log.debug("Five-color base colors loaded", {
      event: "five_color_base_colors_loaded", lut_name: lutName, combination_count: combinationCount,
      color_count: colors.length,
    });
  } else {
    log.warning("Five-color stack LUT missing", {
      event: "five_color_stack_lut_missing", lut_name: lutName, color_count: colors.length,
    });
  }
  log.info("Five-color base colors returned", {
    event: "five_color_base_colors_done", lut_name: lutName, color_count: colors.length,
    combination_count: combinationCount, stack_present: stackPresent,
  });
  return BaseColorsResponse.create({ lut_name: displayName, color_count: colors.length, colors, combinations });
});

/** Query a five-color combination result. */
router.post("/query", {
  body: FiveColorQueryRequest, headers: PROJECT_CONTEXT, response: FiveColorQueryResponse,
}, async ({ body: request, headers }) => {
  const [engine] = await loadEngine(request.lut_name, headers["x-lumina-project-context"] || null);
  validateRecipeWidth(request.selected_indices, engine.acceptedSelectionLengths(), "body.selected_indices");
  for (const idx of request.selected_indices) {
    if (idx < 0 || idx >= engine.colorCount) {
      throw new HTTPException(400, `Index ${idx} out of range [0, ${engine.colorCount})`);
    }
  }
  const result = engine.query(request.selected_indices);
  const resultHex = result.result_rgb ? rgbToHex(result.result_rgb) : null;
  log.info("Five-color query returned", {
    event: "five_color_query_done", lut_name: request.lut_name,
    selected_indices_count: request.selected_indices.length, found: result.found, result_hex: resultHex,
    source: result.source,
  });
  return FiveColorQueryResponse.create({
    found: result.found, selected_indices: result.selected_indices, result_rgb: rgbValues(result.result_rgb) as never,
    result_hex: resultHex, row_index: result.row_index, message: result.message, source: result.source as string,
  });
});

/** Match a target Hex color to the nearest LUT row and five-layer recipe. */
router.post("/match-color", {
  body: FiveColorMatchRequest, headers: PROJECT_CONTEXT, response: FiveColorMatchResponse,
}, async ({ body: request, headers }) => {
  const [engine] = await loadEngine(request.lut_name, headers["x-lumina-project-context"] || null);
  const result = await engine.matchColor(hexToRgb(request.target_hex), {
    neighborhoodRadius: request.neighborhood_radius,
  });
  return FiveColorMatchResponse.create({
    found: result.found,
    selected_indices: result.selected_indices,
    result_rgb: result.result_rgb as never,
    result_hex: result.result_rgb ? rgbToHex(result.result_rgb) : null,
    row_index: result.row_index,
    message: result.message,
    source: result.source as string,
    reason: result.reason,
    target_rgb: result.target_rgb as never,
    target_hex: rgbToHex(result.target_rgb),
    matched_rgb: result.matched_rgb as never,
    matched_hex: result.matched_rgb ? rgbToHex(result.matched_rgb) : null,
    delta_e: result.delta_e !== null ? pyRound(result.delta_e, 6) : null,
    coordinate: result.coordinate,
    neighborhood: result.neighborhood as never,
  });
});

/** Generate a 3MF swatch file from collected recipes. */
router.post("/generate-swatch", {
  body: RecipeSwatchRequest, headers: PROJECT_CONTEXT, response: RecipeSwatchResponse,
}, async ({ body: request, headers, request: engineRequest }) => {
  const projectContext = headers["x-lumina-project-context"] || null;
  const registry = fileRegistry;
  await validateExportDeviceSelection({
    printerId: request.printer_id, slicer: request.slicer, nozzleSize: request.nozzle_size,
    deviceProfileId: request.device_profile_id, buildPlateId: request.build_plate_id,
    custom3mfTemplateId: request.custom_3mf_template_id,
  });

  const [engine] = await loadEngine(request.lut_name, projectContext);
  const baseColorNames = engine.getColorNames();
  const baseColorHexes = engine.getBaseColors().map(rgbToHex);
  let metadata = engine.lutMetadata as LUTMetadata | null;
  if (metadata === null) {
    const path = await resolveProjectLut(request.lut_name, projectContext);
    if (path === null) throw new PyTypeError("expected str, bytes or os.PathLike object, not NoneType");
    ({ metadata } = await LUTManager.loadLutWithMetadata(path));
  }
  const paletteNames = metadata.palette.length ? metadata.palette.map((entry) => entry.color) : baseColorNames;
  const typesByName = buildLutMaterialTypes(metadata, paletteNames);
  const materialTypes = baseColorNames.map((_, index) =>
    index < paletteNames.length ? typesByName.get(paletteNames[index]!) ?? null : null);

  const items: RecipeSwatchItem[] = [];
  const expectedLength = engine.acceptedSelectionLengths();
  request.recipes.forEach((recipeRequest, recipeIndex) => {
    validateRecipeWidth(recipeRequest.selected_indices, expectedLength, `body.recipes.${recipeIndex}.selected_indices`);
    for (const idx of recipeRequest.selected_indices) {
      if (idx < 0 || idx >= engine.colorCount) {
        throw new HTTPException(400, `Index ${idx} out of range [0, ${engine.colorCount})`);
      }
    }
    const queryResult = engine.query(recipeRequest.selected_indices);
    if (!queryResult.found || queryResult.result_rgb === null) {
      throw new HTTPException(400, `No LUT match for selected indices: [${recipeRequest.selected_indices.join(", ")}]`);
    }
    items.push({
      selected_indices: recipeRequest.selected_indices,
      result_hex: rgbToHex(queryResult.result_rgb),
      base_color_names: baseColorNames,
      base_color_hexes: baseColorHexes,
      material_types: materialTypes,
    });
  });

  let outputPath: string | null;
  let legendImg: Awaited<ReturnType<typeof generateRecipeSwatch>>[1];
  let statusMsg: string;
  let outputFilename: string | null;
  try {
    [outputPath, legendImg, statusMsg, outputFilename] = await generateRecipeSwatch(items, {
      blockSizeMm: request.block_size_mm, gapMm: request.gap_mm, cols: request.cols,
      structureMode: request.structure_mode, printerId: request.printer_id, slicer: request.slicer,
      nozzleSize: request.nozzle_size, deviceProfileId: request.device_profile_id,
      buildPlateId: request.build_plate_id,
    });
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "Five-color swatch export");
    throw error;
  }

  if (!outputPath) {
    log.warning("Five-color swatch export failed", {
      event: "five_color_generate_swatch_failed", lut_name: request.lut_name, recipe_count: items.length,
      status_code: 500, error_type: "SwatchGenerationFailed", error_message: statusMsg || "Swatch generation failed",
    });
    throw new HTTPException(500, SWATCH_EXPORT_FAILED_DETAIL);
  }

  const requestId = engineRequest.headers.get("x-request-id");
  const uniqueSuffix = crypto.randomUUID().replaceAll("-", "");
  const sid = requestId ? `recipe-swatch:${requestId}:${uniqueSuffix}` : `recipe-swatch:${uniqueSuffix}`;
  let previewUrl: string | null = null;
  let previewId: string | null = null;
  let downloadId: string;
  try {
    downloadId = await registry.registerPath(sid, outputPath, outputFilename!, {
      ttlSeconds: STATELESS_EXPORT_TTL_SECONDS,
    });
  } catch (error) {
    if (!isHandledError(error)) throw error;
    await rollbackSwatchRegistration(registry, [], outputPath);
    log.error("Five-color swatch registration failed", {
      event: "five_color_generate_swatch_registration_failed", status_code: 500, ...errorFields(error),
      lut_name: request.lut_name, recipe_count: items.length, registration_stage: "download",
    });
    throw withCause(new HTTPException(500, SWATCH_DOWNLOAD_REGISTRATION_FAILED_DETAIL), error);
  }

  if (legendImg !== null) {
    try {
      const previewBytes = encodePng(legendImg);
      previewId = await registry.registerBytes(sid, previewBytes, "swatch_legend.png", {
        ttlSeconds: STATELESS_EXPORT_TTL_SECONDS,
      });
      previewUrl = `/api/files/${previewId}`;
    } catch (error) {
      if (!isHandledError(error)) throw error;
      log.warning("Five-color swatch preview registration failed", {
        event: "five_color_generate_swatch_registration_failed", ...errorFields(error), lut_name: request.lut_name,
        recipe_count: items.length, registration_stage: "preview", download_id: downloadId,
      });
    }
  }

  log.info("Five-color swatch generated", {
    event: "five_color_generate_swatch_done", lut_name: request.lut_name, recipe_count: items.length,
    download_id: downloadId, preview_id: legendImg !== null ? previewId : null, block_size_mm: request.block_size_mm,
    gap_mm: request.gap_mm, cols: request.cols,
  });
  return RecipeSwatchResponse.create({
    status: "ok", message: statusMsg, download_url: `/api/files/${downloadId}`, preview_url: previewUrl,
    recipe_count: items.length,
  });
});
