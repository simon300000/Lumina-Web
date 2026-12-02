// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/lut.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// LUT preset listing, information queries, details, recipe prediction and search, project sources, upload, merge
// and compare.
//
// Differences from the server version:
// - Paths are library paths (`lut-preset/...`), bundled data paths or engine temporary files (`<engine id>/...`,
//   upstream's TEMP_DIR). The Custom and Cloud folders are always `lut-preset/Custom` and `lut-preset/Cloud`.
// - The LUT list cache only checks that every file still exists; upstream's file signature (mtime and size) is
//   used for nothing else.
// - `except Exception` boundaries still let a site file that could not be loaded through (503), as elsewhere in
//   the LUT code.
// - Functions of modules without a port yet are reached through `lut_ports.ts`.
import { LUTMetadata, getCapabilities, getSchemaVersion } from "../../config/lut_metadata";
import { resolveLutLayout, type LutCardLayout } from "../../core/lut_card_layout";
import { type LutDetailService, clearLutDetailsServiceCache, getLutDetailsService } from "../../core/lut_details/service";
import { nativeFileExists, nativeOpenCV, opencvLabToRgbUint8, rethrowSiteErrors } from "../../core/native_reference";
import { predictRecipeColor, resolvePredictiveRuntime } from "../../core/predictive_lut";
import { KeyError, OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException, HttpResponse } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { getEngineId, removeFile } from "../../engine/storage";
import { getUserFile } from "../../engine/user_files";
import type { NpyArray } from "../../lib/npy";
import { pyBool, pyStr, pyTypeName } from "../../lib/py_builtins";
import { compareCodePoints } from "../../lib/python_json";
import { toPyFloat, toPyInt } from "../../core/lut_payload";
import { LUTManager, stemOf } from "../../utils/lut_manager";
import { sessionStore } from "../dependencies";
import { lutRegistrySync, materialLutSynthesis, pipelineUtils, previewCacheArtifacts, projectDependencies } from "../lut_ports";
import { resolveProjectLut } from "../project_workflows";
import {
  LutDetailsCatalogResponse, LutDetailsResponse, LutInfoResponseV2, LutSourceCatalogResponse, LutSourceSelection,
  PaletteEntrySchema, RecipeColorPredictRequest, RecipeColorPredictResponse, RecipeSearchRequest,
  RecipeSearchResponse, type RecipeSearchItem,
} from "../schemas/lut";
import { LUTListResponse, LutColorEntry, LutColorsResponse } from "../schemas/responses_lut";
import {
  buildLutInfoFromPath, cachedPreviewColorHex, canonicalizePublicColorMode, canonicalizePublicColorModeFields,
  canonicalizeSourceCatalogColorModes, hex2, intOfElement, publicLutPathReference, publicLutSourceCatalogPaths,
  recipeMatchesPattern, toPlainJson,
} from "../services/lut_presentation";
import type { SessionData } from "../session_store";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/lut");
const log = getLogger("api.routers.lut");

/** `ProjectContext = Annotated[str | None, Header(alias="X-Lumina-Project-Context")]` */
const PROJECT_CONTEXT = { "x-lumina-project-context": t.str().nullable().default(null) };

export const VALID_PRIMARY_MODES = new Set(["6-Color", "8-Color", "8-Color Max"]);
const LUT_LIST_SIGNATURE_TTL_SECONDS = 5.0;
export const ALLOWED_LUT_EXTENSIONS = new Set([".npy", ".json", ".npz", ".msgpack"]);
export const LUT_MERGE_FAILED_DETAIL =
  "Unable to merge the selected LUTs. Check that each LUT uses a supported format and compatible color mode.";
export const LUT_COMPARE_FAILED_DETAIL =
  "Unable to compare the selected LUTs. Check that both LUTs use supported formats with comparable recipes.";
export const LUT_DETAILS_CATALOG_FAILED_DETAIL =
  "Unable to load the LUT catalog. Check that LUT presets are available and try again.";
export const LUT_DETAILS_FAILED_DETAIL =
  "Unable to load LUT details. Check that the selected LUT is valid and try again.";
export const LUT_UPLOAD_INVALID_DETAIL = "Invalid LUT file. Use a supported LUT format with readable color entries.";
export const LUT_UPLOAD_FAILED_DETAIL =
  "Unable to save the LUT upload. Check server storage permissions and try again.";
export const LUT_RECIPE_COLOR_PREDICTION_FAILED_DETAIL =
  "Unable to predict the recipe color. Check that the LUT supports recipe prediction and the recipe parameters are valid.";
export const LUT_RECIPE_SEARCH_FAILED_DETAIL =
  "Unable to search LUT recipes. Check that the LUT supports recipe search and the search parameters are valid.";
export const LUT_NOT_FOUND_DETAIL = "Selected LUT was not found or is unavailable.";

type Json = Record<string, unknown>;

/** `Path(path).relative_to(root)` parts, or null when the path is not below the root. */
function relativeParts(path: string, root: string): string[] | null {
  if (path === root) return [];
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1).split("/").filter((part) => part !== "") : null;
}

/** Whether a path is in the cloud LUT sync index (`lut-preset/_sync/...`). */
export function isLutSyncIndexPath(path: string): boolean {
  if (relativeParts(path, LUTManager.cloudLutSyncDir()) !== null) return true;
  const relative = relativeParts(path, LUTManager.LUT_PRESET_DIR);
  return relative !== null && relative.length > 0 && relative[0] === "_sync";
}

function lutErrorFields(error: unknown): { error_type: string; error_message: string } {
  return error instanceof Error
    ? { error_type: error.name, error_message: error.message }
    : { error_type: pyTypeName(error), error_message: String(error) };
}

// ---- LUT list cache ----

interface ListCache {
  checkedAt: number | null;
  fileMap: string | null;
  response: t.Infer<typeof LUTListResponse> | null;
}
const listCache: ListCache = { checkedAt: null, fileMap: null, response: null };

/** `tuple(sorted(lut_dict.items()))`, as a comparable key. */
function buildLutListFileMap(lutDict: Map<string, string>): string {
  const pairs = [...lutDict].sort(([a, pathA], [b, pathB]) => compareCodePoints(a, b) || compareCodePoints(pathA, pathB));
  return JSON.stringify(pairs);
}

/** Every file of the list must exist for the response to be cached. */
async function isLutListCacheable(lutDict: Map<string, string>): Promise<boolean> {
  for (const path of lutDict.values()) if ((await getUserFile(path)) === undefined) return false;
  return true;
}

function clearLutListCache(): void {
  listCache.checkedAt = null;
  listCache.fileMap = null;
  listCache.response = null;
}

// ---- LUT details service ----

let lutDetailsService: Promise<LutDetailService> | null = null;

/** Lazily initialize the LUT details service. */
function resolveLutDetailsService(): Promise<LutDetailService> {
  lutDetailsService ??= getLutDetailsService();
  return lutDetailsService;
}

/** Drop cached LUT catalog/list state after LUT files change. */
export function invalidateLutDetailsServiceCache(): void {
  lutDetailsService = null;
  clearLutListCache();
  LUTManager.invalidatePresetCache();
  LUTManager.invalidateSourceCatalogCache();
  LUTManager.invalidateNativeSourceIndexCache();
  clearLutDetailsServiceCache();
}

const now = () => performance.now() / 1000;

/** Return all available LUT presets as a list of LutInfo objects. */
router.get("/list", { response: LUTListResponse }, async () => {
  const lutDict = await LUTManager.getAllLutFiles();
  const lutFileMap = buildLutListFileMap(lutDict);
  const checkedAt = now();
  if (
    listCache.response !== null && listCache.checkedAt !== null && listCache.fileMap === lutFileMap &&
    checkedAt - listCache.checkedAt <= LUT_LIST_SIGNATURE_TTL_SECONDS
  ) {
    return structuredClone(listCache.response);
  }

  const cacheable = await isLutListCacheable(lutDict);
  const luts = [];
  for (const [displayName, filePath] of lutDict) {
    luts.push({
      name: displayName,
      color_mode: canonicalizePublicColorMode(await LUTManager.inferColorMode(displayName, filePath)) as string,
      path: publicLutPathReference(filePath),
    });
  }
  const response = LUTListResponse.create({
    luts,
    legacy_aliases: Object.fromEntries(await LUTManager.migratedPresetAliases(lutDict)),
  });
  if (cacheable) {
    listCache.checkedAt = checkedAt;
    listCache.fileMap = lutFileMap;
    listCache.response = structuredClone(response);
  } else {
    clearLutListCache();
  }
  return response;
});

/** Return legacy and native source catalog groupings. */
router.get("/catalog", { response: LutSourceCatalogResponse }, async () => {
  const catalog = publicLutSourceCatalogPaths(
    canonicalizeSourceCatalogColorModes(toPlainJson(await LUTManager.getSourceCatalog()) as Json),
  );
  return LutSourceCatalogResponse.parse({
    ...catalog,
    legacy_aliases: Object.fromEntries(await LUTManager.migratedPresetAliases()),
  });
});

/** Freeze the selected source and native dependencies for a portable project. */
router.post("/project-source", { body: LutSourceSelection, headers: PROJECT_CONTEXT }, async ({ body: selection, headers }) => {
  const projectContext = headers["x-lumina-project-context"];
  let path: string | null = null;
  try {
    if (projectContext && selection.source_kind === "legacy_single") {
      path = await resolveProjectLut(selection.lut_name!, projectContext);
      if (!path) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);
    } else {
      [path] = await LUTManager.resolveSourceSelection(selection);
    }
    const data = await projectDependencies().packLutSource(path);
    return new HttpResponse(new Uint8Array(data), {
      mediaType: "application/zip",
      headers: { "X-Project-Filename": "source.lut.zip" },
    });
  } catch (error) {
    if (error instanceof ValueError || error instanceof OSError || error instanceof KeyError) {
      throw new HTTPException(422, error.message);
    }
    throw error;
  } finally {
    if (path && (selection.source_kind === "native_bundle" || selection.source_kind === "legacy_multi")) {
      // Only files in this engine's temporary storage, like upstream's TEMP_DIR check.
      if (path.startsWith(`${getEngineId()}/`)) await removeFile(path);
    }
  }
});

/** `{**local, **installed}`, keeping the local board preview. */
function localLutDisplay(local: Json | null, installed: Json | null | undefined): Json | null {
  const display: Json = { ...(local ?? {}), ...(installed ?? {}) };
  if (local && Object.hasOwn(local, "lut_board_preview")) display.lut_board_preview = local.lut_board_preview;
  return Object.keys(display).length > 0 ? display : null;
}

/** Return the LUT details catalog grouped by manufacturer. */
router.get("/details/catalog", { response: LutDetailsCatalogResponse }, async () => {
  let catalog;
  let installedDisplays: Map<string, Json>;
  let installedVersions: Map<string, { current: boolean; installed_at: unknown }>;
  try {
    catalog = await (await resolveLutDetailsService()).getCatalog();
    installedDisplays = await lutRegistrySync().installedLutDisplays();
    installedVersions = await lutRegistrySync().installedLutVersions();
  } catch (error) {
    rethrowSiteErrors(error);
    log.error("LUT details catalog failed", { event: "lut_details_catalog_failed", ...lutErrorFields(error) });
    throw new HTTPException(500, LUT_DETAILS_CATALOG_FAILED_DETAIL);
  }
  return LutDetailsCatalogResponse.create({
    groups: catalog.groups
      .filter((group) => group.items.some((item) => !isLutSyncIndexPath(item.path)))
      .map((group) => ({
        manufacturer: group.manufacturer,
        items: group.items.filter((item) => !isLutSyncIndexPath(item.path)).map((item) => ({
          name: item.name,
          display: toPlainJson(localLutDisplay(
            item.display ?? null, (installedDisplays.get(item.path) ?? null) as Json | null,
          )) as Json | null,
          path: publicLutPathReference(item.path),
          color_mode: canonicalizePublicColorMode(item.color_mode) as string,
          source_kind: item.source_kind,
          compatibility_key: item.compatibility_key ?? "",
          manufacturer: item.manufacturer,
          material_type: item.material_type,
          manufacturer_source: item.manufacturer_source,
          material_source: item.material_source,
          search_tokens: [...item.search_tokens],
          revision: item.revision,
          local_version: (installedVersions.get(item.path) ?? null) as never,
        })),
      })),
  });
});

/** `np.asarray(rgb).reshape(-1, 3)`: the number of rows, or the NumPy ValueError. */
function rgbRowCount(rgb: NpyArray): number {
  const size = rgb.shape.reduce((product, length) => product * length, 1);
  if (size % 3 !== 0) throw new ValueError(`cannot reshape array of size ${size} into shape (3)`);
  return size / 3;
}

/** Return all unique colors available in a LUT file, with the card layout of its rows. */
router.get("/{lut_name}/colors", {
  query: { session_id: t.str().nullable().default(null) },
  response: LutColorsResponse,
}, async ({ path: { lut_name: lutName }, query: { session_id: sessionId } }) => {
  let path: unknown;
  if (sessionId) {
    const session = sessionStore.get(sessionId);
    if (session === null) throw new HTTPException(404, "Project preview session expired");
    path = session.lut_path ?? null;
  } else {
    path = await LUTManager.getLutPath(lutName);
  }
  if (path === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);

  const rawColors = await pipelineUtils().extractLutAvailableColors(path as string);
  const entries: LutColorEntry[] = rawColors.map((c) => LutColorEntry.create({ hex: c.hex, rgb: c.color }));

  let layout: LutCardLayout | null = null;
  let cards: { page: unknown; colors: LutColorEntry[] }[] = [];
  try {
    const { rgb, metadata } = await LUTManager.loadLutWithMetadata(path as string);
    const rows = rgbRowCount(rgb);
    const mode = canonicalizePublicColorMode(metadata.color_mode ?? null) || "";
    layout = resolveLutLayout(mode as string, rows);
    const values = rgb.data as ArrayLike<number | bigint | boolean>;
    const rowEntries: LutColorEntry[] = [];
    for (let row = 0; row < rows; row += 1) {
      const color = [0, 1, 2].map((offset) => intOfElement(values[row * 3 + offset]));
      rowEntries.push(LutColorEntry.create({
        hex: `#${color.map((value) => hex2(value, false)).join("")}`,
        rgb: color.map(Number) as [number, number, number],
      }));
    }
    cards = layout.pages.map((page) => ({
      page: page.to_dict(),
      colors: rowEntries.slice(page.start_index, page.start_index + page.item_count),
    }));
  } catch (error) {
    if (
      error instanceof ValueError || error instanceof OSError || error instanceof KeyError ||
      error instanceof PyTypeError || error instanceof RuntimeError
    ) {
      layout = null;
      cards = [];
    } else {
      throw error;
    }
  }

  return LutColorsResponse.create({
    lut_name: lutName,
    total: entries.length,
    colors: entries,
    layout: layout === null ? null : layout.to_dict(),
    cards: cards as never,
  });
});

/** A Python dict of the session data (plain object or Map). */
function sessionGet(data: unknown, key: string): unknown {
  if (data instanceof Map) return data.get(key) ?? null;
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    return Object.hasOwn(data, key) ? (data as Json)[key] ?? null : null;
  }
  return null;
}

const isDictLike = (value: unknown) =>
  value instanceof Map ||
  (value !== null && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null));

/** Session-scoped LUT info for material-archive sources: the channel palette from the session's materials. */
function buildMaterialArchiveLutInfo(sessionData: SessionData): LutInfoResponseV2 {
  const selectedMaterials = sessionGet(sessionData, "selected_materials") || [];
  if (!Array.isArray(selectedMaterials) || selectedMaterials.length === 0) {
    throw new HTTPException(409, "Material archive session is missing selected materials. Run preview again first.");
  }

  let cache: unknown = sessionGet(sessionData, "preview_cache") || {};
  if (previewCacheArtifacts().isPreviewCacheArtifactRef(cache)) cache = sessionGet(cache, "metadata") || {};
  if (!isDictLike(cache)) cache = {};
  const rawSlotNames = sessionGet(cache, "slot_names") || [];
  const slotNames: unknown[] = Array.isArray(rawSlotNames) ? rawSlotNames : [];
  const previewColors = sessionGet(cache, "preview_colors") || {};
  const baseChannelIdx = materialLutSynthesis().inferMaterialArchiveBaseChannelIdx(
    selectedMaterials, slotNames, previewColors,
  );

  const palette = (selectedMaterials as unknown[]).map((dirName, idx) => {
    const rawSlot = idx < slotNames.length ? slotNames[idx] : null;
    const label = pyBool(rawSlot) ? pyStr(rawSlot) : pyStr(dirName);
    return PaletteEntrySchema.create({
      color: label, material: pyStr(dirName), hex_color: cachedPreviewColorHex(previewColors, idx), color_name: label,
    });
  });

  const colorLayers = toPyInt(
    sessionGet(sessionData, "material_layer_count") || sessionGet(cache, "color_layers") || palette.length || 5,
  );
  const layerHeightMm = toPyFloat(
    sessionGet(sessionData, "material_layer_height_mm") || sessionGet(cache, "layer_height_mm") || 0.08,
  );
  const metadata = new LUTMetadata({
    max_color_layers: colorLayers,
    layer_height_mm: layerHeightMm,
    color_mode: "Material Archive",
    base_channel_idx: baseChannelIdx,
    capabilities: ["custom_recipe"],
    extensions: new Map<string, unknown>([
      ["source_kind", "material_archive"],
      ["custom_recipe_supported", true],
      ["supported_modes", [new Map<string, unknown>([["color_layers", colorLayers], ["layer_height_mm", layerHeightMm]])]],
    ]),
  });
  const displayName = pyStr(sessionGet(sessionData, "lut_name") || "__material_archive__");
  return LutInfoResponseV2.create({
    name: displayName,
    color_mode: "Material Archive",
    color_count: palette.length,
    palette,
    max_color_layers: Number(metadata.max_color_layers),
    layer_height_mm: metadata.layer_height_mm,
    line_width_mm: metadata.line_width_mm,
    base_layers: Number(metadata.base_layers),
    base_channel_idx: Number(metadata.base_channel_idx),
    layer_order: metadata.layer_order,
    schema_version: getSchemaVersion(metadata),
    capabilities: getCapabilities(metadata),
    supports_predictive_match: metadata.supportsPredictiveMatch(),
    supports_dynamic_layer_height: metadata.supportsDynamicLayerHeight(),
    supports_dynamic_layer_count: metadata.supportsDynamicLayerCount(),
    supports_custom_recipe: metadata.supportsCustomRecipe(),
    source_kind: metadata.getSourceKind(),
    supported_modes: toPlainJson(metadata.getSupportedModes()) as Json[],
  });
}

/** Return color mode and color count for a specific LUT. */
router.get("/{lut_name}/info", { headers: PROJECT_CONTEXT, response: LutInfoResponseV2 }, async ({ path: { lut_name: lutName }, headers }) => {
  const path = await resolveProjectLut(lutName, headers["x-lumina-project-context"]);
  if (path === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);
  return buildLutInfoFromPath(path, lutName);
});

/**
 * Return channel palette and capabilities for the LUT bound to a session. Unlike `/{lut_name}/info`, this works
 * for material-archive and native-bundle sessions that don't have a globally-known LUT name.
 */
router.get("/session/{session_id}/info", { response: LutInfoResponseV2 }, async ({ path: { session_id: sessionId } }) => {
  const sessionData = sessionStore.get(sessionId);
  if (sessionData === null) throw new HTTPException(404, `Session not found: ${sessionId}`);

  let info: LutInfoResponseV2;
  let sourceKind: string;
  if (pyStr(sessionGet(sessionData, "material_source") || "lut") === "material_archive") {
    info = buildMaterialArchiveLutInfo(sessionData);
    sourceKind = "material_archive";
  } else {
    const lutPath = sessionGet(sessionData, "lut_path");
    if (typeof lutPath !== "string" || !lutPath || !(await nativeFileExists(lutPath))) {
      throw new HTTPException(409, "Session has no LUT bound yet. Run preview/generate first.");
    }
    const displayName = sessionGet(sessionData, "lut_name") || stemOf(lutPath);
    info = await buildLutInfoFromPath(lutPath, pyStr(displayName));
    sourceKind = info.source_kind;
  }

  log.info("Session LUT info returned", {
    event: "lut_session_info_done",
    session_id: sessionId,
    lut_name: info.name,
    color_mode: info.color_mode,
    color_count: info.color_count,
    source_kind: sourceKind,
    palette_size: info.palette.length,
  });
  return info;
});

/** Return the detailed LUT metadata and visualization payload. */
router.get("/{lut_name}/details", { headers: PROJECT_CONTEXT, response: LutDetailsResponse }, async ({ path: { lut_name: lutName }, headers }) => {
  const projectContext = headers["x-lumina-project-context"];
  let detail;
  try {
    if (projectContext) {
      const source = await resolveProjectLut(lutName, projectContext);
      if (source === null) throw new KeyError(lutName);
      detail = await (await resolveLutDetailsService()).getLutDetailsFromPath(lutName, source);
    } else {
      detail = await (await resolveLutDetailsService()).getLutDetails(lutName);
    }
  } catch (error) {
    if (error instanceof KeyError) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);
    rethrowSiteErrors(error);
    log.error("LUT details failed", { event: "lut_details_failed", lut_name: lutName, ...lutErrorFields(error) });
    throw new HTTPException(500, LUT_DETAILS_FAILED_DETAIL);
  }

  const stats = detail.coverage_stats;
  log.info("LUT details returned", {
    event: "lut_details_done",
    lut_name: detail.name,
    color_mode: detail.color_mode as string,
    color_count: detail.color_count,
    entry_count: stats.entry_count,
    lab_points_count: detail.lab_points.length,
    rgb_points_count: detail.rgb_points.length,
    manufacturer: detail.manufacturer || "",
    source_kind: detail.source_kind,
  });
  const range = (value: { min: number; max: number }) => ({ min: value.min, max: value.max });
  const point = (p: { x: number; y: number; hex_color: string; rgb: [number, number, number]; label: string }) => ({
    x: p.x, y: p.y, hex_color: p.hex_color, rgb: [...p.rgb], label: p.label,
  });
  return LutDetailsResponse.create({
    name: detail.name,
    path: publicLutPathReference(detail.path),
    manufacturer: detail.manufacturer,
    manufacturer_source: detail.manufacturer_source,
    material_type: detail.material_type,
    material_source: detail.material_source,
    color_mode: canonicalizePublicColorMode(detail.color_mode) as string,
    color_count: detail.color_count,
    source_kind: detail.source_kind,
    schema_version: detail.schema_version,
    capabilities: [...detail.capabilities],
    supported_modes: toPlainJson([...detail.supported_modes]) as Json[],
    raw_metadata: canonicalizePublicColorModeFields(toPlainJson(detail.raw_metadata)) as Json,
    palette: detail.palette.map((entry) => PaletteEntrySchema.create({
      color: pyStr(entry.color),
      material: pyStr(entry.material),
      hex_color: (entry.hex_color ?? null) as string | null,
      color_name: (entry.color_name ?? null) as string | null,
    })),
    coverage_stats: {
      entry_count: stats.entry_count,
      plotted_point_count: stats.plotted_point_count,
      l_range: range(stats.l_range),
      a_range: range(stats.a_range),
      b_range: range(stats.b_range),
      r_range: range(stats.r_range),
      g_range: range(stats.g_range),
      b_rgb_range: range(stats.b_rgb_range),
    },
    lab_points: detail.lab_points.map(point),
    lab_points_3d: detail.lab_points_3d.map((p) => ({
      l: p.l, a: p.a, b: p.b, hex_color: p.hex_color, rgb: [...p.rgb], label: p.label,
    })),
    lab_hull: detail.lab_hull.map((p) => ({ x: p[0], y: p[1] })),
    rgb_points: detail.rgb_points.map(point),
    max_color_layers: Number(detail.max_color_layers),
    layer_height_mm: detail.layer_height_mm,
    line_width_mm: detail.line_width_mm,
    base_layers: Number(detail.base_layers),
    base_channel_idx: Number(detail.base_channel_idx),
    layer_order: detail.layer_order,
  });
});

/** Predict a custom recipe color for the selected source. */
router.post("/{lut_name}/predict-recipe-color", {
  body: RecipeColorPredictRequest,
  response: RecipeColorPredictResponse,
}, async ({ path: { lut_name: lutName }, body: request }) => {
  const path = await LUTManager.getLutPath(lutName);
  if (path === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);

  let payload;
  try {
    const { metadata } = await LUTManager.loadLutWithMetadata(path);
    payload = await predictRecipeColor(
      await nativeOpenCV(), metadata, [...request.recipe], request.layer_height_mm, request.color_layers,
      request.layer_order,
    );
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    rethrowSiteErrors(error);
    log.warning("LUT recipe color prediction failed", {
      event: "lut_recipe_color_prediction_failed", lut_name: lutName, ...lutErrorFields(error),
    });
    throw new HTTPException(422, LUT_RECIPE_COLOR_PREDICTION_FAILED_DETAIL);
  }

  return RecipeColorPredictResponse.create({
    status: "ok",
    rgb: payload.rgb.map(Number),
    lab: payload.lab.map(Number),
    runtime_mode_key: pyStr(payload.runtime_mode_key),
    source: pyStr(payload.source),
  });
});

/** `(entry.color_name or entry.color or "?")[:1].upper()` */
function paletteLetter(colorName: unknown, color: unknown): string {
  const value = pyBool(colorName) ? colorName : pyBool(color) ? color : "?";
  if (typeof value !== "string") throw new PyTypeError(`'${pyTypeName(value)}' object is not subscriptable`);
  return (Array.from(value)[0] ?? "").toUpperCase();
}

/** Search predictive candidate recipes by a simple layer pattern. */
router.post("/{lut_name}/search-recipes", {
  body: RecipeSearchRequest,
  response: RecipeSearchResponse,
}, async ({ path: { lut_name: lutName }, body: request }) => {
  const path = await LUTManager.getLutPath(lutName);
  if (path === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);

  let runtime;
  const matches: RecipeSearchItem[] = [];
  try {
    const { metadata } = await LUTManager.loadLutWithMetadata(path);
    runtime = await resolvePredictiveRuntime(
      metadata, request.layer_height_mm, request.color_layers, request.layer_order,
    );
    if (runtime === null) throw new ValueError("No predictive runtime available for the requested mode");

    const paletteLetters = metadata.palette.map((entry) => paletteLetter(entry.color_name, entry.color));
    const cv = await nativeOpenCV();
    const [rows, columns] = runtime.candidate_recipes.shape;
    for (let idx = 0; idx < rows; idx += 1) {
      const recipe = Array.from(runtime.candidate_recipes.data.subarray(idx * columns, (idx + 1) * columns));
      if (!recipeMatchesPattern(recipe, paletteLetters, request.pattern)) continue;
      const lab = runtime.pred_lab.data.subarray(idx * 3, idx * 3 + 3);
      const rgb = Array.from(opencvLabToRgbUint8(cv, lab));
      matches.push({ recipe, rgb, lab: Array.from(lab) });
      if (matches.length >= request.limit) break;
    }
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    rethrowSiteErrors(error);
    log.warning("LUT recipe search failed", {
      event: "lut_recipe_search_failed", lut_name: lutName, ...lutErrorFields(error),
    });
    throw new HTTPException(422, LUT_RECIPE_SEARCH_FAILED_DETAIL);
  }

  return RecipeSearchResponse.create({ status: "ok", runtime_mode_key: runtime.mode_key, items: matches });
});
