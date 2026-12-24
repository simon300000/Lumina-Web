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
import { type LutEntry, LUTMerger } from "../../core/lut_merger";
import { dictGet, isDict, lutJsonLoads, lutMsgpackLoads } from "../../core/lut_payload";
import { resolveLutLayout, type LutCardLayout } from "../../core/lut_card_layout";
import { type LutDetailService, clearLutDetailsServiceCache, getLutDetailsService } from "../../core/lut_details/service";
import {
  buildModelPackageRuntimePayload, nativeFileExists, nativeOpenCV, opencvLabToRgbUint8, readNativeFile, rethrowSiteErrors,
} from "../../core/native_reference";
import { predictRecipeColor, resolvePredictiveRuntime } from "../../core/predictive_lut";
import { withLock } from "../../engine/db";
import {
  EOFError, ImportError, KeyError, OSError, PyTypeError, RuntimeError, ValueError, registerError,
} from "../../engine/errors";
import { HTTPException, HttpResponse, withCause } from "../../engine/http";
import { previewSessionExpired } from "../errors";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { getEngineId, removeFile, writeFile } from "../../engine/storage";
import { getUserFile } from "../../engine/user_files";
import { type NpyArray, NpzFile, npLoad } from "../../lib/npy";
import { UnpackException } from "../../lib/msgpack";
import { decodeUtf8 } from "../../lib/utf8";
import { pyBool, pyLower, pyStr, pyStrip, pyTypeName } from "../../lib/py_builtins";
import { compareCodePoints } from "../../lib/python_json";
import { toPyFloat, toPyInt } from "../../core/lut_payload";
import { LUTManager, libraryPathExists, stemOf, writeLutFile } from "../../utils/lut_manager";
import { sessionStore } from "../dependencies";
import {
  lutRegistrySync, materialLutSynthesis, pipelineUtils, previewCacheArtifacts, projectDependencies, setLutRegistrySync,
  setMaterialLutSynthesis, setPipelineUtils,
} from "../lut_ports";
import { inferMaterialArchiveBaseChannelIdx } from "../../core/material_lut_synthesis";
import { extractLutAvailableColors } from "../../core/pipeline/pipeline_utils";
import { installedLutDisplays, installedLutVersions } from "../services/lut_registry_sync";
import { resolveProjectLut } from "../project_workflows";
import {
  CompareRequest, CompareResponse, LutDetailsCatalogResponse, LutDetailsResponse, MergeRequest, MergeResponse, LutInfoResponseV2, LutSourceCatalogResponse, LutSourceSelection,
  PaletteEntrySchema, RecipeColorPredictRequest, RecipeColorPredictResponse, RecipeSearchRequest,
  RecipeSearchResponse, type RecipeSearchItem,
} from "../schemas/lut";
import { LUTListResponse, LutColorEntry, LutColorsResponse } from "../schemas/responses_lut";
import {
  buildLutInfoFromPath, cachedPreviewColorHex, dedupeWarnings, canonicalizePublicColorMode, canonicalizePublicColorModeFields,
  canonicalizeSourceCatalogColorModes, hex2, intOfElement, publicLutPathReference, publicLutSourceCatalogPaths,
  recipeMatchesPattern, toPlainJson,
} from "../services/lut_presentation";
import type { SessionData } from "../session_store";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/lut");

// These modules are ported; the ports stay so that tests can connect fixed results.
setLutRegistrySync({ installedLutDisplays, installedLutVersions });
setPipelineUtils({ extractLutAvailableColors });
setMaterialLutSynthesis({
  inferMaterialArchiveBaseChannelIdx: (selectedMaterials, slotNames, previewColors) =>
    inferMaterialArchiveBaseChannelIdx(selectedMaterials, slotNames, previewColors),
});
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
    throw withCause(new HTTPException(500, LUT_DETAILS_CATALOG_FAILED_DETAIL), error);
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

// ---- upload ----

/** `_UploadedLutValidationError`: an uploaded file that is not a usable LUT preset. */
class UploadedLutValidationError extends ValueError {}
registerError("api.routers.lut._UploadedLutValidationError", UploadedLutValidationError);

const uploadedLutError = (message: string) => new UploadedLutValidationError(`Invalid LUT file: ${message}`);

/** `PurePosixPath(name).suffix` and `.stem` (Python 3.12). */
function splitSuffix(name: string): [stem: string, suffix: string] {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

/** Return the safe upload stem and extension for a Custom LUT filename. */
export function validateUploadedLutFilename(filename: string): [stem: string, extension: string] {
  const rawFilename = pyStrip(filename);
  if (!rawFilename) throw new ValueError("Invalid LUT filename");
  if (
    rawFilename.includes("/") || rawFilename.includes("\\") || rawFilename === "." || rawFilename === ".." ||
    // PureWindowsPath(name).drive: any character before a colon.
    rawFilename.length >= 2 && Array.from(rawFilename)[1] === ":"
  ) {
    throw new ValueError("Invalid LUT filename: path components are not allowed");
  }
  const [stem, suffix] = splitSuffix(rawFilename);
  const extension = pyLower(suffix);
  if (!stem || stem === "." || stem === "..") throw new ValueError("Invalid LUT filename");
  if (!ALLOWED_LUT_EXTENSIONS.has(extension)) {
    throw new HTTPException(422, `不支持的文件类型: ${extension}，仅支持 .npy/.json/.npz/.msgpack`);
  }
  return [stem, extension];
}

/** The first free `<stem>[_n]<ext>` in the Custom folder. */
async function customLutDestination(customDir: string, stem: string, extension: string): Promise<string> {
  for (let counter = 0; ; counter += 1) {
    const path = `${customDir}/${stem}${counter === 0 ? "" : `_${counter}`}${extension}`;
    if (!(await libraryPathExists(path))) return path;
  }
}

/** `float(component)` for each value of a triplet; null when one is not a number (TypeError or ValueError). */
function floatTriplet(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const values: number[] = [];
  for (const component of value) {
    try {
      values.push(toPyFloat(component));
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) return null;
      throw error;
    }
  }
  return values;
}

/** `_numeric_triplet()` */
function numericTriplet(value: unknown): boolean {
  const values = floatTriplet(value);
  return values !== null && values.every(Number.isFinite);
}

/** `_rgb_triplet()` */
function rgbTriplet(value: unknown): boolean {
  const values = floatTriplet(value);
  return values !== null && values.every(Number.isFinite) && values.every((component) => component >= 0 && component <= 255);
}

/** `_json_entry_has_real_color()` */
function jsonEntryHasRealColor(entry: unknown): boolean {
  if (!isDict(entry)) return false;
  return rgbTriplet(dictGet(entry, "rgb")) || numericTriplet(dictGet(entry, "lab"));
}

/** `np.asarray(array, dtype=np.float64)` of a loaded array. */
function float64Values(array: NpyArray | NpzFile): Float64Array {
  if (array instanceof NpzFile) {
    throw new PyTypeError("float() argument must be a string or a real number, not 'NpzFile'");
  }
  const data = array.data as ArrayLike<unknown>;
  const values = new Float64Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i];
    values[i] = typeof value === "number" ? value
      : typeof value === "bigint" ? Number(value)
      : toPyFloat(value instanceof Uint8Array ? String.fromCharCode(...value) : value);
  }
  return values;
}

/** `_require_rgb_rows()`: checks that the data are N x 3 RGB values from 0 to 255; returns N. */
function requireRgbRows(value: NpyArray | NpzFile, label: string): number {
  let values: Float64Array;
  try {
    values = float64Values(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) throw uploadedLutError(`${label} RGB values must be numeric`);
    throw error;
  }
  const shape = (value as NpyArray).shape;
  if (values.length === 0) throw uploadedLutError(`${label} contains no RGB rows`);
  if (!(shape.length === 2 && shape[1] === 3)) {
    if (shape.length !== 1 && shape.length !== 3) throw uploadedLutError(`${label} RGB data must be shaped as N x 3`);
    if (values.length % 3 !== 0) throw uploadedLutError(`${label} RGB data is not divisible into RGB triplets`);
  }
  const rows = values.length / 3;
  if (rows === 0) throw uploadedLutError(`${label} contains no RGB rows`);
  if (!values.every(Number.isFinite)) throw uploadedLutError(`${label} RGB data contains non-finite values`);
  if (values.some((component) => component < 0 || component > 255)) {
    throw uploadedLutError(`${label} RGB values must be between 0 and 255`);
  }
  return rows;
}

const isLoaderError = (error: unknown) =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
  error instanceof RuntimeError || error instanceof ImportError;

async function validateUploadedNpyLut(path: string): Promise<void> {
  let rgb: NpyArray | NpzFile;
  try {
    rgb = npLoad(await readNativeFile(path));
  } catch (error) {
    rethrowSiteErrors(error);
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof EOFError) {
      throw uploadedLutError(`unable to parse NPY data: ${error.message}`);
    }
    throw error;
  }
  requireRgbRows(rgb, "NPY LUT");
}

/** The JSON and msgpack checks after parsing: a flat list or a keyed payload. */
async function validateUploadedPayload(payload: unknown, path: string, kind: "JSON" | "msgpack"): Promise<void> {
  const displayName = stemOf(path);
  if (Array.isArray(payload) || isDict(payload)) {
    if (Array.isArray(payload) && !payload.some(jsonEntryHasRealColor)) {
      throw uploadedLutError(`${kind} LUT contains no valid rgb or lab entries`);
    }
    let rgb: NpyArray;
    try {
      ({ rgb } = Array.isArray(payload)
        ? await LUTManager.loadKeyedJsonFlatList(payload, displayName, path)
        : await LUTManager.loadKeyedPayload(payload, displayName, path, { skipMalformedRecipes: true }));
    } catch (error) {
      rethrowSiteErrors(error);
      if (isLoaderError(error)) throw uploadedLutError(`invalid ${kind} LUT payload: ${(error as Error).message}`);
      throw error;
    }
    requireRgbRows(rgb, `${kind} LUT`);
    return;
  }
  throw uploadedLutError(`${kind} LUT root must be an object or list`);
}

async function validateUploadedJsonLut(path: string): Promise<void> {
  let payload: unknown;
  try {
    payload = lutJsonLoads(decodeUtf8(await readNativeFile(path)));
  } catch (error) {
    rethrowSiteErrors(error);
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError) {
      throw uploadedLutError(`unable to parse JSON data: ${error.message}`);
    }
    throw error;
  }
  await validateUploadedPayload(payload, path, "JSON");
}

async function validateUploadedNpzLut(path: string): Promise<void> {
  try {
    const payload = npLoad(await readNativeFile(path));
    // `with np.load(...)` of a .npy file: an ndarray is not a context manager.
    if (!(payload instanceof NpzFile)) {
      throw new PyTypeError("'numpy.ndarray' object does not support the context manager protocol");
    }
    if (!payload.files.includes("rgb")) throw uploadedLutError("NPZ LUT is missing rgb data");
    const rows = requireRgbRows(payload.get("rgb"), "NPZ LUT");
    if (payload.files.includes("stacks")) {
      const stacks = payload.get("stacks");
      if (stacks.shape.length < 2) throw uploadedLutError("NPZ stacks must be a 2D array");
      if (stacks.shape[0] !== rows) throw uploadedLutError("NPZ stacks row count does not match rgb");
    }
  } catch (error) {
    if (error instanceof UploadedLutValidationError) throw error;
    rethrowSiteErrors(error);
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof EOFError) {
      throw uploadedLutError(`unable to parse NPZ data: ${error.message}`);
    }
    throw error;
  }
}

async function validateUploadedMsgpackLut(path: string): Promise<void> {
  let payload: unknown;
  try {
    payload = lutMsgpackLoads(await readNativeFile(path));
  } catch (error) {
    rethrowSiteErrors(error);
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof UnpackException
    ) {
      throw uploadedLutError(`unable to parse msgpack data: ${error.message}`);
    }
    throw error;
  }
  if (LUTManager.isModelPackagePayload(payload)) {
    try {
      buildModelPackageRuntimePayload(path, payload);
    } catch (error) {
      if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError) {
        throw uploadedLutError(`model package contains no usable runtime modes: ${error.message}`);
      }
      throw error;
    }
    return;
  }
  await validateUploadedPayload(payload, path, "msgpack");
}

/** `_validate_uploaded_lut_file()` */
async function validateUploadedLutFile(path: string, extension: string): Promise<void> {
  if (extension === ".npy") return validateUploadedNpyLut(path);
  if (extension === ".json") return validateUploadedJsonLut(path);
  if (extension === ".npz") return validateUploadedNpzLut(path);
  if (extension === ".msgpack") return validateUploadedMsgpackLut(path);
  throw uploadedLutError(`unsupported extension: ${extension}`);
}

const MAX_LUT_SIZE = 50 * 1024 * 1024;

/** Upload a LUT file to the Custom preset directory. `.npy` files are saved as Keyed JSON. */
router.post("/upload", { form: { file: t.file() } }, ({ form: { file } }) => uploadLut(file));

/** `upload_lut()`: also called by `POST /api/extractor/{session_id}/install-lut`. */
export async function uploadLut(file: File): Promise<{ status: string; message: string; name: string }> {
  const filename = file.name || "unknown";
  let stem: string;
  let extension: string;
  try {
    [stem, extension] = validateUploadedLutFilename(filename);
  } catch (error) {
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }

  const totalRead = file.size;
  if (totalRead > MAX_LUT_SIZE) throw new HTTPException(413, `文件过大，最大允许 ${MAX_LUT_SIZE / (1024 * 1024)} MB`);
  const tmpPath = await writeFile(new Uint8Array(await file.arrayBuffer()), extension);

  try {
    await validateUploadedLutFile(tmpPath, extension);
    const customDir = LUTManager.customLutDir();
    const destPath = await withLock("luts", async () => {
      if (extension === ".npy") {
        const loaded = npLoad(await readNativeFile(tmpPath)) as NpyArray;
        let rgb = loaded;
        if (rgb.shape.length === 3 || rgb.shape.length === 1) {
          const size = rgb.shape.reduce((product, length) => product * length, 1);
          rgb = { ...rgb, shape: [size / 3, 3] } as NpyArray;
        }
        const count = rgb.shape[0]!;
        const metadata = await LUTManager.inferDefaultMetadataAsync(stem, tmpPath, count);
        const stacks: NpyArray = { dtype: "int32", shape: [count, 0], data: new Int32Array(0) };
        const dest = await customLutDestination(customDir, stem, ".json");
        await LUTManager.saveKeyedJson(dest, rgb, stacks, metadata);
        return dest;
      }
      const dest = await customLutDestination(customDir, stem, extension);
      await writeLutFile(dest, await readNativeFile(tmpPath));
      return dest;
    });

    invalidateLutDetailsServiceCache();
    const displayName = `Custom - ${stemOf(destPath)}`;
    log.info("LUT upload complete", {
      event: "lut_upload_done",
      original_filename: filename,
      file_extension: extension,
      dest_filename: destPath.slice(destPath.lastIndexOf("/") + 1),
      display_name: displayName,
      file_size_bytes: totalRead,
      was_converted: extension === ".npy",
    });
    return { status: "ok", message: `LUT 已保存: ${displayName}`, name: displayName };
  } catch (error) {
    rethrowSiteErrors(error);
    const fields = { original_filename: filename, file_extension: extension, file_size_bytes: totalRead, ...lutErrorFields(error) };
    if (error instanceof UploadedLutValidationError) {
      log.warning("LUT upload validation failed", { event: "lut_upload_validation_failed", ...fields });
      throw new HTTPException(422, LUT_UPLOAD_INVALID_DETAIL);
    }
    log.error("LUT upload failed", { event: "lut_upload_failed", ...fields });
    throw withCause(new HTTPException(500, LUT_UPLOAD_FAILED_DETAIL), error);
  } finally {
    await removeFile(tmpPath);
  }
}

// ---- merge and compare ----

/** `time.strftime("%Y%m%d_%H%M%S")` in local time. */
function timestampNow(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** Execute LUT merge: primary + multiple secondary LUTs, saved to the Custom folder. */
router.post("/merge", { body: MergeRequest, headers: PROJECT_CONTEXT, response: MergeResponse }, async ({ body: request, headers }) => {
  const projectContext = headers["x-lumina-project-context"];
  if (request.secondary_names.length === 0) throw new HTTPException(400, "At least one secondary LUT is required");

  const primaryPath = await resolveProjectLut(request.primary_name, projectContext);
  if (primaryPath === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);

  try {
    const [primaryMode] = await LUTMerger.detectColorMode(primaryPath);
    if (!VALID_PRIMARY_MODES.has(primaryMode as string)) {
      throw new HTTPException(400, "Primary LUT must be 6-Color or 8-Color");
    }

    const [primaryRgb, primaryStacks] = await LUTMerger.loadLutWithStacks(primaryPath, primaryMode as string);
    const entries: LutEntry[] = [[primaryRgb, primaryStacks, primaryMode as string]];
    const allModes: unknown[] = [primaryMode];
    const allPaths: string[] = [primaryPath];
    const allNames: string[] = [request.primary_name];

    for (const secondaryName of request.secondary_names) {
      const secondaryPath = await resolveProjectLut(secondaryName, projectContext);
      if (secondaryPath === null) continue;
      const [secondaryMode] = await LUTMerger.detectColorMode(secondaryPath);
      if (secondaryMode === "Merged") continue;
      const [secondaryRgb, secondaryStacks] = await LUTMerger.loadLutWithStacks(secondaryPath, secondaryMode as string);
      entries.push([secondaryRgb, secondaryStacks, secondaryMode as string]);
      allModes.push(secondaryMode);
      allPaths.push(secondaryPath);
      allNames.push(secondaryName);
    }

    if (entries.length < 2) throw new HTTPException(400, "At least one secondary LUT is required");

    const [valid, errorMessage] = LUTMerger.validateCompatibility(allModes);
    if (!valid) throw new HTTPException(400, errorMessage);

    const allJson = allPaths.every((path) => pyLower(path).endsWith(".json"));
    let metadataList: LUTMetadata[] | null = null;
    if (allJson) {
      metadataList = [];
      for (const path of allPaths) metadataList.push((await LUTManager.loadLutWithMetadata(path)).metadata);
    }

    const [mergedRgb, mergedStacks, stats] = await LUTMerger.mergeLuts(
      entries, request.dedup_threshold, metadataList, null, allNames,
    );

    const modeText = allModes.map((mode) => pyStr(mode)).join("+");
    const outputExtension = allJson ? ".json" : ".npz";
    const outputName = `Merged_${modeText}_${timestampNow()}${outputExtension}`;
    const outputPath = `${LUTManager.customLutDir()}/${outputName}`;

    let mergedMetadata = stats.merged_metadata;
    if (allJson) {
      mergedMetadata ??= (await LUTManager.loadLutWithMetadata(primaryPath)).metadata;
      const jsonStacks = LUTMerger.reindexCanonicalStacksForPalette(mergedStacks, mergedMetadata.palette);
      await LUTManager.saveKeyedJson(outputPath, mergedRgb, jsonStacks, mergedMetadata, { sources: stats.entry_sources });
    } else {
      await LUTMerger.saveMergedLut(mergedRgb, mergedStacks, outputPath);
    }

    invalidateLutDetailsServiceCache();
    log.info("LUT merge complete", {
      event: "lut_merge_done",
      primary_lut_name: request.primary_name,
      secondary_count: request.secondary_names.length,
      merged_filename: outputName,
      total_before: stats.total_before,
      total_after: stats.total_after,
      exact_dupes: stats.exact_dupes,
      similar_removed: stats.similar_removed,
      palette_size: mergedMetadata ? mergedMetadata.palette.length : 0,
      warning_count: stats.warnings.length,
    });
    return MergeResponse.create({
      status: "success",
      message: `Merged ${stats.total_before} colors → ${stats.total_after} colors`,
      filename: outputName,
      stats: {
        total_before: stats.total_before,
        total_after: stats.total_after,
        exact_dupes: stats.exact_dupes,
        similar_removed: stats.similar_removed,
      },
      palette: (stats.merged_metadata?.palette ?? []).map((entry) => PaletteEntrySchema.create({
        color: entry.color,
        material: entry.material,
        hex_color: entry.hex_color as string | null,
        color_name: entry.color_name as string | null,
      })),
      warnings: dedupeWarnings([...stats.warnings]),
    });
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    rethrowSiteErrors(error);
    throw withCause(new HTTPException(500, LUT_MERGE_FAILED_DETAIL), error);
  }
});

/** Compare two LUTs by shared recipe keys. */
router.post("/compare", { body: CompareRequest, headers: PROJECT_CONTEXT, response: CompareResponse }, async ({ body: request, headers }) => {
  const projectContext = headers["x-lumina-project-context"];
  const pathA = await resolveProjectLut(request.lut_a_name, projectContext);
  if (pathA === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);
  const pathB = await resolveProjectLut(request.lut_b_name, projectContext);
  if (pathB === null) throw new HTTPException(404, LUT_NOT_FOUND_DETAIL);

  try {
    const [modeA] = await LUTMerger.detectColorMode(pathA);
    const [modeB] = await LUTMerger.detectColorMode(pathB);
    const [rgbA, stacksA] = await LUTMerger.loadLutWithStacks(pathA, modeA as string);
    const [rgbB, stacksB] = await LUTMerger.loadLutWithStacks(pathB, modeB as string);

    const metadataOf = async (path: string, mode: unknown) => {
      try {
        return (await LUTManager.loadLutWithMetadata(path)).metadata;
      } catch (error) {
        rethrowSiteErrors(error);
        return new LUTMetadata({ color_mode: mode });
      }
    };
    const metadataA = await metadataOf(pathA, modeA);
    const metadataB = await metadataOf(pathB, modeB);

    const compareResult = LUTMerger.compareLutsByRecipe(rgbA, stacksA, rgbB, stacksB, request.top_n);
    let warnings = [...compareResult.warnings];
    if (modeA !== modeB) warnings.push(`color_mode 不一致: ${pyStr(modeA)} vs ${pyStr(modeB)}`);
    if (stacksA.shape.length === 2 && stacksB.shape.length === 2 && stacksA.shape[1] !== stacksB.shape[1]) {
      warnings.push(`recipe layer count differs: ${stacksA.shape[1]} vs ${stacksB.shape[1]}`);
    }
    const [, paramWarnings] = LUTMerger.validatePrintParams([metadataA, metadataB]);
    warnings.push(...paramWarnings);
    const pyBoolText = (value: boolean) => (value ? "True" : "False");
    if (getSchemaVersion(metadataA) !== getSchemaVersion(metadataB)) {
      warnings.push(`schema_version differs: ${getSchemaVersion(metadataA)} vs ${getSchemaVersion(metadataB)}`);
    }
    if (metadataA.supportsPredictiveMatch() !== metadataB.supportsPredictiveMatch()) {
      warnings.push("predictive support differs: " +
        `${pyBoolText(metadataA.supportsPredictiveMatch())} vs ${pyBoolText(metadataB.supportsPredictiveMatch())}`);
    }
    if (metadataA.supportsDynamicLayerHeight() !== metadataB.supportsDynamicLayerHeight()) {
      warnings.push("dynamic_layer_height support differs: " +
        `${pyBoolText(metadataA.supportsDynamicLayerHeight())} vs ${pyBoolText(metadataB.supportsDynamicLayerHeight())}`);
    }

    const stats = compareResult.stats;
    if (stats.matched_recipe_count === 0) warnings.push("No shared recipes found; comparison metrics are zeroed.");
    warnings = dedupeWarnings(warnings);
    log.info("LUT compare complete", {
      event: "lut_compare_done",
      lut_a_name: request.lut_a_name,
      lut_b_name: request.lut_b_name,
      lut_a_mode: modeA,
      lut_b_mode: modeB,
      matched_recipe_count: stats.matched_recipe_count,
      warning_count: warnings.length,
      top_n: request.top_n,
      worst_diffs_count: compareResult.worst_diffs.length,
    });
    return CompareResponse.create({
      status: "success",
      message: `Compared ${stats.matched_recipe_count} shared recipes between ${request.lut_a_name} and ${request.lut_b_name}`,
      lut_a_name: request.lut_a_name,
      lut_b_name: request.lut_b_name,
      lut_a_mode: modeA as string,
      lut_b_mode: modeB as string,
      stats,
      warnings,
      worst_diffs: compareResult.worst_diffs as never,
    });
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    rethrowSiteErrors(error);
    throw withCause(new HTTPException(500, LUT_COMPARE_FAILED_DETAIL), error);
  }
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
    if (session === null) throw previewSessionExpired();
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
    throw withCause(new HTTPException(500, LUT_DETAILS_FAILED_DETAIL), error);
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
