// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/extractor.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Extractor domain API router: the ordinary LUT extraction routes, in upstream's order: /rotate, /preview-wb,
// (the colorchecker-* routes belong between these two and /extract), /extract, /manual-fix, /resolve-cell,
// /merge-5color-extended, /merge-8color, /confirm-palette and /{session_id}/install-lut.
//
// Differences from the server version:
// - Files: see core/extractor.ts. A pages folder made for a new workspace is a {@link TempDirectory} prefix, like the
//   ones api/project_workflows.ts restores; the files written into it are deleted with that workspace session.
// - `/manual-fix` with `lut_path` and no `session_id`: upstream edits any path on the server. Here only a LUT file
//   that the extractor wrote is accepted; any other path is "not found" (404).
import {
  EIGHT_COLOR_FULL_TOTAL_PAGES, applyAutoWhiteBalance, extractorLutExists, isExtractorLutPath, joinDir, logicalName, lutFilePath, assetsDir as engineAssetsDir,
  loadExtractorLut, manualFixCell, normalize6colorMode, registerExtractorFolder, rotateImage, runExtraction,
  saveExtractorLut,
} from "../../core/extractor";
import { canonicalizeLutManufacturer } from "../../core/lut_details/identity";
import {
  LutCardLayout, LutCardPage, cellForRowIndex, cellFromNormalizedPoint, localizePageLayout, overlayBboxForCell,
  resolveExtractionPageLayout, resolveLutLayout, rgbToHex,
} from "../../core/lut_card_layout";
import { rethrowSiteErrors } from "../../core/native_reference";
import { ColorSystem } from "../../config/color_system";
import { TempDirectory } from "../../core/projects/temp_directory";
import { LUTMetadata, paletteEntry } from "../../config/lut_metadata";
import {
  AttributeError, IndexError, JSONDecodeError, KeyError, OSError, OverflowError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors";
import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { getEngineId, openFileWriter, readFileBytes, removeFile } from "../../engine/storage";
import { listUserFiles, readUserFileBytes } from "../../engine/user_files";
import type { NpyArray } from "../../lib/npy";
import { pyFloatValue, pyLower, pyRepr, pyRoundInt, pyStrip, pyTypeName } from "../../lib/py_builtins";
import { pyJsonLoads } from "../../lib/python_json";
import type { ImageArray } from "../../lib/types";
import { LUTManager } from "../../utils/lut_manager";
import { fileRegistry, sessionStore } from "../dependencies";
import { loadColorcheckerFullRgb, scaleCornerPoints } from "../colorchecker_artifacts";
import { toHttpException } from "../errors";
import { uploadToNdarray } from "../file_bridge";
import type { FileRegistry } from "../file_registry";
import { extractorPagesDir } from "../project_workflows";
import {
  ConfirmPaletteRequest, ExtractorManualFixRequest, ExtractorMergeEightColorRequest, ExtractorResolveCellRequest,
} from "../schemas/extractor";
import { ExtractResponse, LutPreviewResolvedCell, ManualFixResponse } from "../schemas/responses";
import { captureCalibration } from "../services/contribution_queue";
import type { SessionData, SessionStore } from "../session_store";
import { getLogger } from "../structured_logging";
import { imageToPngBytes } from "./converter/common";
import { invalidateLutDetailsServiceCache, uploadLut } from "./lut";

export const router = new APIRouter("/api/extractor");
export const EPHEMERAL_PREVIEW_TTL_SECONDS = 600;
export const EXTRACTOR_LUT_DOWNLOAD_TTL_SECONDS = 8 * 60 * 60;
const log = getLogger("api.routers.extractor");

export const EXTRACTOR_LUT_DOWNLOAD_REGISTRATION_FAILED_DETAIL =
  "Extractor LUT download could not be prepared. Try the extraction again.";
export const EXTRACTOR_EXTRACT_FAILED_DETAIL =
  "Color extraction failed. Recheck the source image or calibration corners and try again.";
export const MANUAL_FIX_TARGET_OUT_OF_RANGE_DETAIL =
  "Manual correction target is outside the current LUT. Refresh the preview and try again.";
export const MANUAL_FIX_INVALID_COLOR_DETAIL = "Manual correction color is invalid. Use a valid hex or RGB color.";
export const MANUAL_FIX_FAILED_DETAIL = "Manual fix failed";

/** `except EXTRACTOR_HANDLED_ERRORS` (JSONDecodeError is a ValueError). */
export const isExtractorHandledError = (error: unknown): error is Error =>
  error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
  error instanceof IndexError || error instanceof AttributeError || error instanceof OSError ||
  error instanceof RuntimeError;

/** `except LUT_PERSIST_WARNING_ERRORS`. */
const isLutPersistWarningError = (error: unknown): error is Error =>
  error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError ||
  error instanceof OSError || error instanceof RuntimeError;

const errorFields = (error: Error) => ({ error_type: error.name.replace(/^Py/, ""), error_message: error.message });

export function invalidJsonFormDetail(fieldName: string): string {
  return `Invalid ${fieldName} JSON. Check the form value and try again.`;
}

export function parseJsonFormValue(rawValue: string, fieldName: string): unknown {
  try {
    return pyJsonLoads(rawValue);
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new HTTPException(422, invalidJsonFormDetail(fieldName));
    throw error;
  }
}

/** `_handle_core_error`: log the core exception and raise its HTTP error. */
export function handleCoreError(error: Error, context: string): never {
  log.error("Extractor operation failed", { event: "extractor_error", ...errorFields(error), context, error });
  throw toHttpException(error, context);
}

/** Run `body`; errors upstream catches with `except EXTRACTOR_HANDLED_ERRORS` go through `handleCoreError`. */
async function handled<T>(context: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    rethrowSiteErrors(error);
    if (isExtractorHandledError(error)) handleCoreError(error, context);
    throw error;
  }
}

/** Map legacy manual-fix sentinel messages to safe client errors. */
function manualFixValidationDetail(statusMsg: string | null): string | null {
  if (typeof statusMsg !== "string") return null;
  if (statusMsg.includes("索引超出范围")) return MANUAL_FIX_TARGET_OUT_OF_RANGE_DETAIL;
  if (statusMsg.includes("格式错误")) return MANUAL_FIX_INVALID_COLOR_DETAIL;
  return null;
}

/** `os.path.basename(path)` */
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** `os.path.splitext(path)[1]` */
function splitExt(path: string): string {
  const name = baseName(path);
  return /^\.*[^.].*?(\.[^.]*)$/s.exec(name)?.[1] ?? "";
}

/** `_register_final_lut_download`: a stable copy with an 8-hour TTL for user-facing LUT downloads. */
export async function registerFinalLutDownload(registry: FileRegistry, lutPath: string): Promise<[string, string]> {
  const suffix = splitExt(lutPath) || ".json";
  // tempfile.mkstemp(prefix="extractor_lut_", suffix=suffix, dir=TEMP_DIR); suffix is ".json" for every caller.
  const downloadPath = `${getEngineId()}/extractor_lut_${crypto.randomUUID().replaceAll("-", "")}${suffix}`;
  const writer = await openFileWriter(downloadPath);
  try {
    writer.write(await readFileBytes(lutPath));
  } catch (error) {
    await writer.abort();
    throw error;
  }
  await writer.close();
  const filename = logicalName(lutPath) || "lumina_lut.json";
  try {
    const downloadId = await registry.registerPath(`extractor-lut:${crypto.randomUUID().replaceAll("-", "")}`,
      downloadPath, filename, { ttlSeconds: EXTRACTOR_LUT_DOWNLOAD_TTL_SECONDS });
    return [downloadId, downloadPath];
  } catch (error) {
    rethrowSiteErrors(error);
    await removeFile(downloadPath);
    const fields = error instanceof Error ? errorFields(error) : { error_type: typeof error, error_message: String(error) };
    log.error("Extractor LUT download registration failed", {
      event: "extractor_lut_download_registration_failed", status_code: 500, ...fields, lut_filename: filename, suffix,
      ttl_seconds: EXTRACTOR_LUT_DOWNLOAD_TTL_SECONDS,
    });
    throw new HTTPException(500, EXTRACTOR_LUT_DOWNLOAD_REGISTRATION_FAILED_DETAIL);
  }
}

/** Resolve a session-bound LUT path or raise a deterministic API error. */
async function resolveSessionLutPathOrError(store: SessionStore, sessionId: string): Promise<[SessionData, string]> {
  const sessionData = store.get(sessionId);
  if (sessionData === null) {
    throw new HTTPException(404,
      "Manual correction session not found or expired. Re-run extraction before editing the LUT.");
  }
  const rawLutPath: unknown = sessionData.lut_path;
  if (typeof rawLutPath !== "string" || !pyStrip(rawLutPath)) {
    throw new HTTPException(409,
      "Manual correction LUT is missing from the session. Re-run extraction before editing the LUT.");
  }
  const lutPath = pyStrip(rawLutPath);
  if (!(await extractorLutExists(lutPath))) {
    throw new HTTPException(409, "Manual correction LUT file is missing. Re-run extraction before editing the LUT.");
  }
  return [sessionData, lutPath];
}

/** `f"#{r:02x}{g:02x}{b:02x}"` */
const hex02 = (value: number) => (value < 0 ? `-${(-value).toString(16).padStart(2, "0")}` : value.toString(16).padStart(2, "0"));

/**
 * `_build_default_palette`: default palette entries of the raw color mode. The raw mode (not the 6-color
 * normalized one) keeps each 6-color subtype's own slot names.
 */
export function buildDefaultPalette(colorMode: string) {
  const colorConf = ColorSystem.get(colorMode);
  const slots = colorConf.slots ?? [];
  const preview = colorConf.preview ?? {};
  return slots.map((slotName, i) => {
    let hexColor: string | null = null;
    if (Object.hasOwn(preview, i)) {
      const [r, g, b] = preview[i]!;
      hexColor = `#${hex02(r!)}${hex02(g!)}${hex02(b!)}`;
    }
    return { color: slotName, material: "PLA Basic", hex_color: hexColor, color_name: slotName };
  });
}

/** `_build_merged_metadata`: merged metadata that keeps user-entered fields when available. */
function buildMergedMetadata(
  primary: LUTMetadata, secondary: LUTMetadata, colorMode: string, outputPath: string, colorCount: number,
): LUTMetadata {
  const source = primary.palette.length > 0 ? primary : secondary;
  const manufacturer = primary.manufacturer || secondary.manufacturer;
  const lutType = primary.type || secondary.type;

  if (source.palette.length > 0) {
    return new LUTMetadata({
      palette: source.palette.map((entry) => paletteEntry({
        color: entry.color, material: entry.material, hex_color: entry.hex_color, color_name: entry.color_name,
      })),
      manufacturer,
      type: lutType,
      color_mode: colorMode,
      max_color_layers: source.max_color_layers,
      layer_height_mm: source.layer_height_mm,
      line_width_mm: source.line_width_mm,
      base_layers: source.base_layers,
      base_channel_idx: source.base_channel_idx,
      layer_order: source.layer_order,
    });
  }
  const metadata = LUTManager.inferDefaultMetadata("lumina_lut", outputPath, colorCount, colorMode);
  metadata.manufacturer = manufacturer;
  metadata.type = lutType;
  return metadata;
}

/** Rows of an int array as an int32 (rows, columns) array; a 1-D array becomes one column per element row. */
function stackRows(stacks: NpyArray): { rows: number; width: number; data: Int32Array } {
  const values = Int32Array.from(stacks.data as ArrayLike<number>, Number);
  const rows = stacks.shape.length === 0 ? 1 : stacks.shape[0]!;
  const width = rows === 0 ? 0 : values.length / rows;
  return { rows, width, data: values };
}

/** `_pad_stacks_to_width`: pad stack rows to a common layer count. */
function padStacksToWidth(stacks: NpyArray, targetWidth: number, padValue = -1, prepend = true): NpyArray {
  const { rows, width, data } = stackRows(stacks);
  if (width >= targetWidth) return { dtype: "int32", shape: [rows, width], data };
  const out = new Int32Array(rows * targetWidth).fill(padValue);
  const offset = prepend ? targetWidth - width : 0;
  for (let r = 0; r < rows; r++) out.set(data.subarray(r * width, (r + 1) * width), r * targetWidth + offset);
  return { dtype: "int32", shape: [rows, targetWidth], data: out };
}

/** `_basic_material_type`: the default LUT type of a material family. */
function basicMaterialType(material: string | null): string {
  const normalized = pyStrip(material || "PLA") || "PLA";
  if (pyLower(normalized).endsWith(" basic")) return normalized;
  return `${normalized} Basic`;
}

/** `_get_assets_dir` (the frozen-app folder does not exist here). */
const getAssetsDir = engineAssetsDir;

/** `_parse_page_number`: all digits of the page text. */
function parsePageNumber(page: string, defaultValue = 1): number {
  const digits = Array.from(String(page)).filter((ch) => ch >= "0" && ch <= "9").join("");
  if (!digits) return defaultValue;
  const pageNumber = Number(digits);
  return pageNumber >= 1 ? pageNumber : defaultValue;
}

const withCardIndex0 = (page: LutCardPage) => new LutCardPage({ ...page.to_dict(), card_index: 0 });

export function resolveSessionLutLayout(options: {
  colorMode: string; totalCount: number; page?: string; eightColorFullExport?: boolean; currentPage?: boolean;
}): LutCardLayout {
  const { colorMode, totalCount, page = "Page 1", eightColorFullExport = false, currentPage = false } = options;
  if (currentPage) {
    const pageLayout = resolveExtractionPageLayout(colorMode, null, { page, eightColorFullExport });
    if (totalCount <= pageLayout.capacity) return localizePageLayout(pageLayout, totalCount);
    const layout = resolveLutLayout(colorMode, totalCount);
    const pageIndex = Math.min(Math.max(parsePageNumber(page) - 1, 0), layout.pages.length - 1);
    // A merged LUT keeps global row indexes while showing one physical card.
    return new LutCardLayout(layout.color_mode, layout.total_count, [withCardIndex0(layout.pages[pageIndex]!)]);
  }
  return resolveLutLayout(colorMode, totalCount);
}

function resolveSessionLutPreviewLayout(
  sessionData: SessionData | null, rgbCount: number, rowIndex: number | null = null,
): LutCardLayout | null {
  if (!sessionData || Object.keys(sessionData).length === 0) return null;
  const colorMode = String(sessionData.color_mode || "");
  if (!colorMode) return null;
  let page = String(sessionData.page || "Page 1");
  if (rowIndex !== null) {
    const layout = resolveLutLayout(colorMode, rgbCount);
    if (layout.pages.length > 1) page = String(cellForRowIndex(layout, rowIndex).page_index + 1);
  }
  return resolveSessionLutLayout({
    colorMode, totalCount: rgbCount, page, eightColorFullExport: Boolean(sessionData.eight_color_full_export),
    currentPage: true,
  });
}

function get8colorTempPath(assetsDir: string, pageNumber: number, eightColorFullExport: boolean): string {
  return eightColorFullExport
    ? joinDir(assetsDir, `temp_8c_full_page_${pageNumber}.json`)
    : joinDir(assetsDir, `temp_8c_page_${pageNumber}.json`);
}

const lengthOf = (array: NpyArray) => (array.shape.length === 0 ? 0 : array.shape[0]!);
const emptyStacks = (rows: number): NpyArray => ({ dtype: "int32", shape: [rows, 0], data: new Int32Array(0) });

/** Copy a LUT under a new name, like `save_keyed_json(temp_path, *load_lut_with_metadata(lut_path))`. */
async function copyLut(lutPath: string, name: string): Promise<void> {
  const { rgb, stacks, metadata } = await loadExtractorLut(lutPath);
  await saveExtractorLut(name, rgb, stacks ?? emptyStacks(lengthOf(rgb)), metadata);
}

const elapsedMs = (start: number) => Math.round((performance.now() - start) * 100) / 100;

const ROTATE_DIRECTION_TO_LABEL: Record<string, string> = { ccw: "Rotate Left 90°", cw: "Rotate Right 90°" };

type Image = ImageArray<Uint8Array>;

async function uploadedImage(file: File): Promise<Image> {
  try {
    return await uploadToNdarray(file);
  } catch (error) {
    if (error instanceof ValueError) throw new HTTPException(422, error.message);
    throw error;
  }
}

/** Rotate an image 90 degrees and return the rotated PNG. */
router.post("/rotate", {
  query: { direction: t.str().default("ccw") },
  form: { image: t.file() },
}, async ({ query: { direction }, form: { image } }) => {
  const directionKey = pyLower(pyStrip(direction));
  const rotationLabel = Object.hasOwn(ROTATE_DIRECTION_TO_LABEL, directionKey) ? ROTATE_DIRECTION_TO_LABEL[directionKey] : undefined;
  if (rotationLabel === undefined) {
    throw new HTTPException(422, `Invalid rotation direction ${pyRepr(direction)}; expected 'cw' or 'ccw'.`);
  }
  const imgArr = await uploadedImage(image);

  const rotateStart = performance.now();
  const rotated = await rotateImage(imgArr, rotationLabel);
  if (rotated === null) throw new HTTPException(500, "Image rotation failed");
  const rotatedBytes = await imageToPngBytes(rotated);
  const { height: h, width: w } = rotated;
  const fileId = await fileRegistry.registerBytes(crypto.randomUUID(), rotatedBytes, "rotated.png", {
    ttlSeconds: EPHEMERAL_PREVIEW_TTL_SECONDS,
  });
  log.info("Extractor rotate completed", {
    event: "extractor_rotate_done", direction: directionKey, output_width: w, output_height: h,
    rotate_ms: elapsedMs(rotateStart),
  });
  return { preview_url: `/api/files/${fileId}`, width: w, height: h };
});

/** Apply auto white balance to an image and return the preview PNG. */
router.post("/preview-wb", { form: { image: t.file() } }, async ({ form: { image } }) => {
  const imgArr = await uploadedImage(image);
  const wbStart = performance.now();
  const balanced = await applyAutoWhiteBalance(imgArr);
  const balancedBytes = await imageToPngBytes(balanced);
  const { height: h, width: w } = balanced;
  const fileId = await fileRegistry.registerBytes(crypto.randomUUID(), balancedBytes, "wb_preview.png", {
    ttlSeconds: EPHEMERAL_PREVIEW_TTL_SECONDS,
  });
  log.info("Extractor white-balance preview completed", {
    event: "extractor_preview_wb_done", output_width: w, output_height: h, wb_ms: elapsedMs(wbStart),
  });
  return { preview_url: `/api/files/${fileId}`, width: w, height: h };
});

// The colorchecker-* routes go here (upstream order).

/** `value[index]` of a JSON value, with Python's errors. */
function pyIndex(value: unknown, index: number): unknown {
  if (Array.isArray(value)) {
    if (index >= value.length) throw new IndexError("list index out of range");
    return value[index];
  }
  if (typeof value === "string") {
    const chars = Array.from(value);
    if (index >= chars.length) throw new IndexError("string index out of range");
    return chars[index];
  }
  if (value !== null && typeof value === "object" && !(typeof (value as { value?: unknown }).value === "number")) {
    // A JSON object: a dict without integer keys.
    throw new KeyError(String(index));
  }
  throw new PyTypeError(`'${pyTypeName(value)}' object is not subscriptable`);
}

/** `int(round(float(value)))` */
function roundedInt(value: unknown): number {
  const number = pyFloatValue(value);
  if (Number.isNaN(number)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(number)) throw new OverflowError("cannot convert float infinity to integer");
  return pyRoundInt(number);
}

/** Extract colors from a photographed calibration board. */
router.post("/extract", {
  form: {
    image: t.file().nullable().default(null),
    corner_points: t.str(),
    color_mode: t.str().default("4-Color (RYBW)"),
    page: t.str().default("Page 1"),
    eight_color_full_export: t.bool().default(false),
    offset_x: t.int().default(0),
    offset_y: t.int().default(0),
    zoom: t.float().default(1.0),
    distortion: t.float().default(0.0),
    vignette_correction: t.bool().default(false),
    auto_wb: t.bool().default(false),
    colorchecker_calibrated_file_id: t.str().nullable().default(null),
    corner_points_width: t.float().nullable().default(null),
    corner_points_height: t.float().nullable().default(null),
    workspace_session_id: t.str().nullable().default(null),
  },
  response: ExtractResponse,
}, async ({ form }) => {
  const store = sessionStore;
  const registry = fileRegistry;
  const pointsRaw = parseJsonFormValue(form.corner_points, "corner_points");
  if (!Array.isArray(pointsRaw) || pointsRaw.length !== 4) {
    throw new HTTPException(422,
      `corner_points must contain exactly 4 points, got ${Array.isArray(pointsRaw) ? pointsRaw.length : "non-list"}`);
  }
  let points: number[][];
  try {
    points = pointsRaw.map((point: unknown) => [roundedInt(pyIndex(point, 0)), roundedInt(pyIndex(point, 1))]);
  } catch (error) {
    if (error instanceof IndexError || error instanceof KeyError || error instanceof PyTypeError || error instanceof ValueError) {
      const message = error instanceof KeyError ? error.message : error.message;
      throw new HTTPException(422, `Invalid corner_points coordinates: ${message}`);
    }
    throw error;
  }

  const requestedColorMode = (LUTManager.canonicalizeLegacyColorMode(form.color_mode) as string) || form.color_mode;
  const effectiveColorMode = normalize6colorMode(requestedColorMode);

  let imgArr: Image;
  if (form.colorchecker_calibrated_file_id) {
    if (form.auto_wb) {
      throw new HTTPException(422, "auto_wb cannot be used with a ColorChecker calibrated image");
    }
    imgArr = await loadColorcheckerFullRgb(registry, form.colorchecker_calibrated_file_id);
    points = scaleCornerPoints(points, {
      sourceWidth: form.corner_points_width, sourceHeight: form.corner_points_height,
      targetWidth: imgArr.width, targetHeight: imgArr.height,
    });
  } else {
    if (form.image === null) throw new HTTPException(422, "image is required");
    imgArr = await uploadedImage(form.image);
  }

  // Field names: distortion -> barrel, vignette_correction -> bright.
  const extractStart = performance.now();
  const [visImg, previewImg, extractedPath, statusMsg] = await handled("Color extraction", () => runExtraction(imgArr, points, {
    offsetX: form.offset_x, offsetY: form.offset_y, zoom: form.zoom, barrel: form.distortion,
    bright: form.vignette_correction, colorMode: requestedColorMode, pageChoice: form.page, autoWb: form.auto_wb,
    eightColorFullExport: form.eight_color_full_export,
  }));
  const extractMs = Math.round((performance.now() - extractStart) * 10) / 10;

  if (extractedPath === null) {
    const errorMessage = typeof statusMsg === "string" && pyStrip(statusMsg)
      ? pyStrip(statusMsg) : "run_extraction returned no LUT path";
    log.error("Extractor extraction returned no LUT path", {
      event: "extractor_extract_failed", status_code: 500, error_type: "ExtractorMissingLutPath",
      error_message: errorMessage, color_mode: requestedColorMode, page: form.page,
      eight_color_full_export: form.eight_color_full_export, extract_ms: extractMs,
    });
    throw new HTTPException(500, EXTRACTOR_EXTRACT_FAILED_DETAIL);
  }
  let lutPath = extractedPath;

  // Keep all pages for this editor under a session-owned folder. The optional workspace ID preserves the legacy
  // HTTP contract.
  let workspaceSessionId = form.workspace_session_id;
  let pagesDir = workspaceSessionId && workspaceSessionId !== "new" ? extractorPagesDir(store, workspaceSessionId) : null;
  if (workspaceSessionId === "new") {
    pagesDir = TempDirectory.create("extractor_pages").prefix;
    workspaceSessionId = store.create();
    registerExtractorFolder(pagesDir, store, workspaceSessionId);
    store.put(workspaceSessionId, "project_extractor_pages_dir", pagesDir);
  }
  // Create session and store state
  const sessionId = store.create();
  if (pagesDir) store.put(sessionId, "project_extractor_pages_dir", pagesDir);
  store.put(sessionId, "lut_path", lutPath);
  store.put(sessionId, "color_mode", requestedColorMode);
  store.put(sessionId, "page", form.page);
  store.put(sessionId, "eight_color_full_export", form.eight_color_full_export);

  // For 8-Color mode: save page-specific temp file
  if (effectiveColorMode.includes("8-Color") && lutPath) {
    const assetsDir = pagesDir || getAssetsDir();
    const maxPage = form.eight_color_full_export ? EIGHT_COLOR_FULL_TOTAL_PAGES : 2;
    const pageIdx = Math.min(Math.max(parsePageNumber(form.page), 1), maxPage);
    const tempPath = get8colorTempPath(assetsDir, pageIdx, form.eight_color_full_export);
    try {
      await copyLut(lutPath, tempPath);
      store.put(sessionId, "lut_path", tempPath);
      lutPath = tempPath;
    } catch (error) {
      rethrowSiteErrors(error);
      if (!isLutPersistWarningError(error)) throw error;
      log.warning("Failed to save 8-color temp LUT page", {
        event: "extractor_temp_lut_save_failed", page_idx: pageIdx, ...errorFields(error),
      });
    }
  }

  // For 5-Color Extended mode: save page-specific temp file
  if (effectiveColorMode.includes("5-Color") && lutPath) {
    const assetsDir = pagesDir || getAssetsDir();
    const pageIdx = String(form.page).includes("1") ? 1 : 2;
    const tempPath = joinDir(assetsDir, `temp_5c_ext_page_${pageIdx}.json`);
    try {
      await copyLut(lutPath, tempPath);
      store.put(sessionId, "lut_path", tempPath);
      lutPath = tempPath;
    } catch (error) {
      rethrowSiteErrors(error);
      if (!isLutPersistWarningError(error)) throw error;
      log.warning("Failed to save 5-color-ext temp LUT page", {
        event: "extractor_temp_lut_save_failed", page_idx: pageIdx, ...errorFields(error),
      });
    }
  }

  // A stable final LUT download, separate from the editable session LUT: paged manual-fix flows must keep editing
  // the temp page that the merge routes read.
  let lutDownloadId: string;
  try {
    [lutDownloadId] = await registerFinalLutDownload(registry, lutPath);
  } catch (error) {
    if (error instanceof OSError) handleCoreError(error, "Extractor LUT download registration");
    throw error;
  }
  let lutLayout: LutCardLayout | null;
  try {
    const { rgb } = await loadExtractorLut(lutPath);
    lutLayout = resolveSessionLutLayout({
      colorMode: requestedColorMode, totalCount: lengthOf(rgb), page: form.page,
      eightColorFullExport: form.eight_color_full_export, currentPage: true,
    });
  } catch (error) {
    rethrowSiteErrors(error);
    if (!isLutPersistWarningError(error)) throw error;
    lutLayout = null;
  }

  // Register warp view (visualization) and LUT preview
  let warpViewId = "";
  if (visImg !== null) warpViewId = await registry.registerBytes(sessionId, await imageToPngBytes(visImg), "warp_view.png");
  let lutPreviewId = "";
  if (previewImg !== null) {
    lutPreviewId = await registry.registerBytes(sessionId, await imageToPngBytes(previewImg), "lut_preview.png");
  }

  log.info("Extractor extract completed", {
    event: "extractor_extract_done", color_mode: requestedColorMode, page: form.page,
    eight_color_full_export: form.eight_color_full_export, lut_path: lutPath, extract_ms: extractMs,
  });

  return {
    session_id: sessionId,
    workspace_session_id: workspaceSessionId,
    status: "ok",
    message: statusMsg || "Extraction complete",
    lut_download_url: `/api/files/${lutDownloadId}`,
    warp_view_url: warpViewId ? `/api/files/${warpViewId}` : "",
    lut_preview_url: lutPreviewId ? `/api/files/${lutPreviewId}` : "",
    default_palette: buildDefaultPalette(requestedColorMode),
    lut_layout: lutLayout !== null ? lutLayout.to_dict() : null,
  };
});

/** Manually override a single LUT cell color value. */
router.post("/manual-fix", { body: ExtractorManualFixRequest, response: ManualFixResponse }, async ({ body: request }) => {
  const store = sessionStore;
  // Resolve lut_path: prefer the session, fall back to the given path
  let lutPath = pyStrip(request.lut_path);
  let sessionData: SessionData | null = null;
  if (request.session_id) {
    [sessionData, lutPath] = await resolveSessionLutPathOrError(store, request.session_id);
  } else if (!lutPath) {
    throw new HTTPException(422, "manual fix requires session_id or lut_path");
  }

  // Only LUTs that the extractor wrote (see the header).
  if ((!request.session_id && !isExtractorLutPath(lutPath)) || !(await extractorLutExists(lutPath))) {
    throw new HTTPException(404, "Manual correction LUT file not found.");
  }

  const manualFixStart = performance.now();
  const [previewLayout, previewResult, statusMsg] = await handled("Manual fix", async () => {
    let layout: LutCardLayout | null = null;
    if (lutPath) {
      const { rgb } = await loadExtractorLut(lutPath);
      layout = resolveSessionLutPreviewLayout(sessionData, lengthOf(rgb), request.row_index);
    }
    const pageLayout = layout !== null ? layout.pages[0]! : null;
    const [preview, status] = await manualFixCell({
      coord: request.cell_coord as [number, number] | null, rowIndex: request.row_index,
      colorInput: request.override_color, lutPath, pageLayout,
    });
    return [layout, preview, status] as const;
  });
  const manualFixMs = elapsedMs(manualFixStart);

  if (previewResult === null) {
    const validationDetail = manualFixValidationDetail(statusMsg);
    if (validationDetail) throw new HTTPException(422, validationDetail);
    throw new HTTPException(500, MANUAL_FIX_FAILED_DETAIL);
  }

  // Register updated preview
  const previewBytes = await imageToPngBytes(previewResult);
  const hasValidSession = Boolean(request.session_id && store.exists(request.session_id));
  const sidForRegistry = hasValidSession ? request.session_id : crypto.randomUUID();
  const previewId = await fileRegistry.registerBytes(sidForRegistry, previewBytes, "lut_preview.png", {
    ttlSeconds: hasValidSession ? null : EPHEMERAL_PREVIEW_TTL_SECONDS,
  });
  const pageLayout = previewLayout !== null ? previewLayout.pages[0]! : null;
  if (hasValidSession && pageLayout !== null) store.put(request.session_id, "page", `Page ${pageLayout.page_index + 1}`);

  log.info("Extractor manual fix completed", {
    event: "extractor_manual_fix_done",
    cell_coord_row: request.cell_coord !== null ? request.cell_coord[0] : null,
    cell_coord_col: request.cell_coord !== null ? request.cell_coord[1] : null,
    row_index: request.row_index, override_color: request.override_color, has_session: hasValidSession,
    manual_fix_ms: manualFixMs,
  });

  return {
    status: "ok",
    message: statusMsg || "Cell updated",
    lut_preview_url: `/api/files/${previewId}`,
    lut_layout: previewLayout !== null ? previewLayout.to_dict() : null,
  };
});

/** Resolve a LUT preview click using the backend LUT card layout. */
router.post("/resolve-cell", {
  body: ExtractorResolveCellRequest, response: LutPreviewResolvedCell,
}, async ({ body: request }) => {
  const [sessionData, lutPath] = await resolveSessionLutPathOrError(sessionStore, request.session_id);
  const { rgb } = await handled("Resolve LUT preview cell", () => loadExtractorLut(lutPath));

  const layout = resolveSessionLutLayout({
    colorMode: String(sessionData.color_mode || ""), totalCount: lengthOf(rgb),
    page: String(sessionData.page || "Page 1"), eightColorFullExport: Boolean(sessionData.eight_color_full_export),
    currentPage: request.card_index === 0,
  });
  let cell;
  try {
    cell = cellFromNormalizedPoint(layout, { card_index: request.card_index, x: request.x, y: request.y });
  } catch (error) {
    if (error instanceof ValueError) throw new HTTPException(422, `Invalid card_index: ${error.message}`);
    throw error;
  }
  if (cell === null) throw new HTTPException(404, "Clicked cell is outside the valid LUT area");

  const data = rgb.data as ArrayLike<number>;
  const cellRgb: [number, number, number] = [0, 1, 2].map((j) => Number(data[cell.row_index * 3 + j])) as [number, number, number];
  return { cell, rgb: cellRgb, hex: rgbToHex(cellRgb), overlay_bbox: overlayBboxForCell(cell) };
});

const mergeQuery = { workspace_session_id: t.str().nullable().default(null) };

/** Vertical stack of (N, 3) RGB arrays. */
function vstackRgb(parts: NpyArray[]): NpyArray {
  const total = parts.reduce((sum, part) => sum + (part.data as ArrayLike<number>).length, 0);
  const data = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    data.set(part.data as ArrayLike<number>, offset);
    offset += (part.data as ArrayLike<number>).length;
  }
  return { dtype: "uint8", shape: [total / 3, 3], data };
}

function vstackStacks(parts: NpyArray[], width: number): NpyArray {
  const rows = parts.reduce((sum, part) => sum + part.shape[0]!, 0);
  const data = new Int32Array(rows * width);
  let offset = 0;
  for (const part of parts) {
    data.set(Int32Array.from(part.data as ArrayLike<number>, Number), offset);
    offset += part.shape[0]! * width;
  }
  return { dtype: "int32", shape: [rows, width], data };
}

/** Merge two 5-Color Extended pages into a single LUT. */
router.post("/merge-5color-extended", { query: mergeQuery, response: ExtractResponse }, async ({ query }) => {
  const store = sessionStore;
  const workspaceSessionId = query.workspace_session_id;
  const assetsDir = extractorPagesDir(store, workspaceSessionId) || getAssetsDir();
  const path1 = joinDir(assetsDir, "temp_5c_ext_page_1.json");
  const path2 = joinDir(assetsDir, "temp_5c_ext_page_2.json");

  if (!(await extractorLutExists(path1)) || !(await extractorLutExists(path2))) {
    throw new HTTPException(400, "Missing temp pages. Please extract Page 1 and Page 2 first.");
  }

  const outputPath = workspaceSessionId ? joinDir(assetsDir, "merged.json") : lutFilePath();
  const mergeStart = performance.now();
  const { mergedCount, stacksCompatible } = await handled("5-Color Extended merge", async () => {
    const first = await loadExtractorLut(path1);
    const second = await loadExtractorLut(path2);
    const mergedRgb = vstackRgb([first.rgb, second.rgb]);
    const count = mergedRgb.shape[0]!;

    // Page 1 is the 5-layer base page, Page 2 the 6-layer extended page: Page 1 gets a viewing-side Air layer, so
    // that the merged JSON has one 6-layer recipe set.
    const compatible = first.stacks !== null && second.stacks !== null;
    let mergedStacks: NpyArray;
    if (compatible) {
      const width = Math.max(first.stacks!.shape[1]!, second.stacks!.shape[1]!, 6);
      mergedStacks = vstackStacks(
        [padStacksToWidth(first.stacks!, width, -1, true), padStacksToWidth(second.stacks!, width, -1, true)], width,
      );
    } else {
      mergedStacks = emptyStacks(count);
    }

    const metadata = buildMergedMetadata(first.metadata, second.metadata, "5-Color Extended", outputPath, count);
    if (mergedStacks.shape.length === 2 && mergedStacks.shape[1]! > 0) metadata.max_color_layers = mergedStacks.shape[1]!;
    await saveExtractorLut(outputPath, mergedRgb, mergedStacks, metadata);
    return { mergedCount: count, stacksCompatible: compatible };
  });
  const mergeMs = elapsedMs(mergeStart);

  // Create session for merged result
  const sessionId = store.create();
  if (workspaceSessionId) {
    store.put(sessionId, "project_extractor_pages_dir", assetsDir);
    store.put(sessionId, "project_extractor_merged", true);
  }
  let downloadId: string;
  let downloadPath: string;
  try {
    [downloadId, downloadPath] = await registerFinalLutDownload(fileRegistry, outputPath);
  } catch (error) {
    if (error instanceof OSError) handleCoreError(error, "5-Color Extended LUT download registration");
    throw error;
  }
  store.put(sessionId, "lut_path", downloadPath);
  store.put(sessionId, "color_mode", "5-Color Extended");

  log.info("Extractor 5-Color Extended merge completed", {
    event: "extractor_merge_5color_extended_done", merged_rgb_count: mergedCount, stacks_compatible: stacksCompatible,
    merge_ms: mergeMs,
  });

  return {
    session_id: sessionId,
    workspace_session_id: workspaceSessionId,
    status: "ok",
    message: `5-Color Extended LUT merged (${mergedCount}x3)`,
    lut_download_url: `/api/files/${downloadId}`,
    warp_view_url: "",
    lut_preview_url: "",
    default_palette: buildDefaultPalette("5-Color Extended"),
  };
});

/** Merge extracted 8-Color pages into a single LUT. */
router.post("/merge-8color", {
  query: mergeQuery, body: ExtractorMergeEightColorRequest.nullable().default(null), response: ExtractResponse,
}, async ({ query, body: request }) => {
  const store = sessionStore;
  const workspaceSessionId = query.workspace_session_id;
  const eightColorFullExport = request !== null ? Boolean(request.eight_color_full_export) : false;
  const assetsDir = extractorPagesDir(store, workspaceSessionId) || getAssetsDir();
  const totalPages = eightColorFullExport ? EIGHT_COLOR_FULL_TOTAL_PAGES : 2;
  const pagePaths = Array.from({ length: totalPages }, (_, i) => get8colorTempPath(assetsDir, i + 1, eightColorFullExport));
  const missingPages: string[] = [];
  for (const [index, pagePath] of pagePaths.entries()) {
    if (!(await extractorLutExists(pagePath))) missingPages.push(String(index + 1));
  }
  if (missingPages.length > 0) {
    let missingHint = missingPages.slice(0, 8).join(", ");
    if (missingPages.length > 8) missingHint += ", ...";
    throw new HTTPException(400, `Missing temp pages. Please extract all required pages first. Missing: ${missingHint}`);
  }

  const outputPath = workspaceSessionId ? joinDir(assetsDir, "merged.json") : lutFilePath();
  const mergeStart = performance.now();
  const { mergedCount, stacksCompatible } = await handled("8-Color merge", async () => {
    const rgbParts: NpyArray[] = [];
    const stackParts: NpyArray[] = [];
    const metadataParts: LUTMetadata[] = [];
    let compatible = true;
    let expectedStackWidth: number | null = null;
    for (const pagePath of pagePaths) {
      const { rgb, stacks, metadata } = await loadExtractorLut(pagePath);
      rgbParts.push(rgb);
      metadataParts.push(metadata);
      if (stacks === null) {
        compatible = false;
        continue;
      }
      const width = stackRows(stacks).width;
      if (expectedStackWidth === null) expectedStackWidth = width;
      else if (width !== expectedStackWidth) compatible = false;
      stackParts.push(stacks);
    }
    const mergedRgb = vstackRgb(rgbParts);
    const count = mergedRgb.shape[0]!;
    const mergedStacks = compatible && stackParts.length > 0 && stackParts.length === pagePaths.length
      ? vstackStacks(stackParts, expectedStackWidth!)
      : emptyStacks(count);
    const metadata = buildMergedMetadata(metadataParts[0]!, metadataParts.at(-1)!, "8-Color Max", outputPath, count);
    await saveExtractorLut(outputPath, mergedRgb, mergedStacks, metadata);
    return { mergedCount: count, stacksCompatible: compatible };
  });
  const mergeMs = elapsedMs(mergeStart);

  // Create session for merged result
  const sessionId = store.create();
  if (workspaceSessionId) {
    store.put(sessionId, "project_extractor_pages_dir", assetsDir);
    store.put(sessionId, "project_extractor_merged", true);
  }
  let downloadId: string;
  let downloadPath: string;
  try {
    [downloadId, downloadPath] = await registerFinalLutDownload(fileRegistry, outputPath);
  } catch (error) {
    if (error instanceof OSError) handleCoreError(error, "8-Color LUT download registration");
    throw error;
  }
  store.put(sessionId, "lut_path", downloadPath);
  store.put(sessionId, "color_mode", "8-Color Max");

  log.info("Extractor 8-Color merge completed", {
    event: "extractor_merge_8color_done", eight_color_full_export: eightColorFullExport, total_pages: totalPages,
    merged_rgb_count: mergedCount, stacks_compatible: stacksCompatible, merge_ms: mergeMs,
  });

  return {
    session_id: sessionId,
    workspace_session_id: workspaceSessionId,
    status: "ok",
    message: `8-Color${eightColorFullExport ? " Full" : ""} LUT merged (${mergedCount}x3)`,
    lut_download_url: `/api/files/${downloadId}`,
    warp_view_url: "",
    lut_preview_url: "",
    default_palette: buildDefaultPalette("8-Color Max"),
  };
});

/** Accept the user-confirmed palette and save it to the session (and the session's LUT file). */
router.post("/confirm-palette", { body: ConfirmPaletteRequest }, async ({ body: request }) => {
  const store = sessionStore;
  for (const entry of request.palette) {
    if (!entry.color || !pyStrip(entry.color)) throw new HTTPException(422, "Color name cannot be blank");
  }

  const confirmStart = performance.now();
  const sessionData = store.get(request.session_id);
  if (sessionData === null) throw new HTTPException(404, `Session ${request.session_id} not found`);

  const manufacturer = await canonicalizeLutManufacturer(request.manufacturer);
  const paletteEntries = request.palette.map((e) => paletteEntry({
    color: pyStrip(e.color),
    material: e.material ? pyStrip(e.material) : "PLA Basic",
    hex_color: e.hex_color,
    color_name: e.color_name && pyStrip(e.color_name) ? pyStrip(e.color_name) : null,
  }));
  const lutType = pyStrip(request.type) || basicMaterialType(paletteEntries.length > 0 ? paletteEntries[0]!.material : null);

  let metadata = new LUTMetadata({
    palette: paletteEntries, manufacturer, type: lutType, color_mode: sessionData.color_mode ?? null,
  });

  // Persist the palette to the LUT JSON file
  const lutPath: unknown = sessionData.lut_path;
  let persistWarning: string | null = null;
  const lutExists = typeof lutPath === "string" && lutPath !== "" && await extractorLutExists(lutPath);
  if (lutExists) {
    try {
      const loaded = await loadExtractorLut(lutPath);
      const existingMetadata = loaded.metadata;
      existingMetadata.palette = paletteEntries;
      existingMetadata.manufacturer = manufacturer;
      existingMetadata.type = lutType;
      if (!existingMetadata.color_mode && sessionData.color_mode) existingMetadata.color_mode = sessionData.color_mode;
      const stacks = loaded.stacks ?? emptyStacks(lengthOf(loaded.rgb));
      metadata = existingMetadata;
      await saveExtractorLut(lutPath, loaded.rgb, stacks, existingMetadata);
    } catch (error) {
      rethrowSiteErrors(error);
      if (!isLutPersistWarningError(error)) throw error;
      persistWarning = `调色板已确认，但持久化到磁盘失败: ${error.message}`;
      log.warning("Failed to persist confirmed palette", { event: "extractor_persist_palette_failed", ...errorFields(error) });
    }
  }

  store.put(request.session_id, "lut_metadata", metadata);
  log.info("Extractor palette confirmation completed", {
    event: "extractor_confirm_palette_done", palette_size: request.palette.length, manufacturer, lut_type: lutType,
    persisted_to_disk: Boolean(lutExists && persistWarning === null), confirm_ms: elapsedMs(confirmStart),
  });

  if (persistWarning) return { status: "warning", message: persistWarning };
  return { status: "ok", message: "调色板已确认" };
});

const hexDigest = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, i) => value === b[i]);

/** Explicitly import the latest confirmed extraction into the local library. */
router.post("/{session_id}/install-lut", {}, async ({ path: { session_id: sessionId } }) => {
  const sessionData = sessionStore.get(sessionId);
  if (sessionData === null) throw new HTTPException(404, "Extraction session was not found. Extract the card again.");
  const metadata: unknown = sessionData.lut_metadata;
  const source: unknown = sessionData.lut_path;
  if (!(metadata instanceof LUTMetadata) || metadata.palette.length === 0) {
    throw new HTTPException(409, "Confirm the LUT palette before adding it to the local library.");
  }
  if (typeof source !== "string" || !source || !(await extractorLutExists(source))) {
    throw new HTTPException(404, "The extracted LUT is no longer available. Extract the card again.");
  }
  // The original download may predate palette confirmation. Rebuild from the current session and its confirmed
  // metadata, including a recoverable confirmation whose disk write failed.
  let prepared: string | null = null;
  try {
    const { rgb, stacks } = await loadExtractorLut(source);
    prepared = await LUTManager.saveKeyedJson("confirmed.json", rgb, stacks ?? emptyStacks(lengthOf(rgb)), metadata);
    const payload = await readFileBytes(prepared);
    const filename = `Calibration-${(await hexDigest(payload)).slice(0, 16)}.json`;
    const destination = LUTManager.customLutDir();
    const stem = filename.slice(0, -".json".length);
    const others = (await listUserFiles(destination))
      .map((file) => file.path)
      .filter((path) => path.lastIndexOf("/") === destination.length && baseName(path).startsWith(`${stem}_`) &&
        path.endsWith(".json"))
      .sort();
    for (const existing of [`${destination}/${filename}`, ...others]) {
      let bytes: Uint8Array;
      try {
        bytes = await readUserFileBytes(existing);
      } catch (error) {
        if (error instanceof OSError) continue; // not a file
        throw error;
      }
      if (sameBytes(bytes, payload)) {
        invalidateLutDetailsServiceCache();
        // Re-saving an identical installed LUT is not a new event.
        return { status: "ok", name: `Custom - ${baseName(existing).slice(0, -".json".length)}` };
      }
    }
    const result: Record<string, unknown> = await uploadLut(new File([payload], filename));
    result.contribution = await captureCalibration("luts", result.name as string);
    return result;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    rethrowSiteErrors(error);
    if (error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof KeyError) {
      log.warning("Confirmed LUT could not be added to the library", {
        event: "extractor_lut_install_failed", session_id: sessionId, ...errorFields(error),
      });
      throw new HTTPException(422, "The confirmed LUT could not be saved. Check the extraction and try again.");
    }
    throw error;
  } finally {
    if (prepared !== null) await removeFile(prepared);
  }
});

