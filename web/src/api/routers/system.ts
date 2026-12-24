// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/system.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// System management: settings, statistics, printers and slicers, machine registry, 3MF templates, image
// previews and cache cleanup.
//
// Differences from the server version:
// - `require_local_app_origin` and the clear-cache origin check (`CLEAR_CACHE_FORBIDDEN_DETAIL`,
//   `_is_trusted_clear_cache_request` and helpers, the two `LUMINA_CLEAR_CACHE_*` variables) are not ported:
//   the page is the only client of its own engine (plan section 3). `CLEAR_CACHE_FORBIDDEN_DETAIL` is kept as
//   a constant.
// - `GET /machine-registry/assets/{path}` is served by the service worker from the built site
//   (`web/static-data.ts`), with the same media types and 400/404 answers. `sw/trim.ts` does `trim=true`.
// - `user_settings.json` is the `kv` row of the same name; `LUMINA_SETTINGS_PATH` has no meaning in a
//   browser, so `SETTINGS_FILE` is always the default (`resolveSettingsFile` is kept for its checks).
// - `OUTPUT_DIR` is the engine's file storage; see `cleanupOutputDir` and `performCacheCleanup`. Files that a
//   record, a session or `holdFile` still uses are kept, like upstream's `try_delete_unreferenced`. The library and
//   the slicer's working copies are not ported, so there are no protected paths for them.
// - Other modules come in through `api/system_ports.ts`.
import {
  FileNotFoundError, JSONDecodeError, KeyError, OSError, PyTypeError, RuntimeError, UnicodeError, ValueError,
} from "../../engine/errors";
import { getValue, transaction } from "../../engine/db";
import { HTTPException, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import {
  deleteFile, getEngineId, listFilePaths, readFile, removeFile, runningEngineIds, writeFile,
} from "../../engine/storage";
import { CoreValidationError, SourceImageTooLargeError } from "../../core/errors";
import { ZipBudgetError } from "../../core/zip_budget";
import { pyCasefold, pyStrip } from "../../lib/py_builtins";
import { compareCodePoints } from "../../lib/python_json";
import { Stats } from "../../utils/stats";
import { activeRequests, fileRegistry, sessionStore, workerPool } from "../dependencies";
import { toHttpException } from "../errors";
import { UploadedImageTooLargeError, ensurePngTempfile, uploadToTempfile } from "../file_bridge";
import type { FileEntry, FileRegistry } from "../file_registry";
import {
  CacheCleanupDetails,
  type ClearCacheResult,
  ClearCacheResponse,
  DeviceProfileInfo,
  PrinterInfo,
  PrinterListResponse,
  SaveSettingsResponse,
  SlicerInfo,
  SlicerListResponse,
  StatsResponse,
  UserSettings,
  UserSettingsResponse,
} from "../schemas/system";
import type { SessionStore } from "../session_store";
import { getLogger } from "../structured_logging";
import { type DeviceProfileView, type MachineRegistryView, systemPorts } from "../system_ports";

export const router = new APIRouter("/api/system");
const log = getLogger("api.routers.system");

export const CLEANABLE_EXTENSIONS: ReadonlySet<string> = new Set([".3mf", ".glb", ".png", ".jpg", ".txt"]);
export const PROTECTED_FILES: ReadonlySet<string> = new Set(["lumina_stats.txt", "lumina_lut.json"]);
export const EPHEMERAL_PREVIEW_TTL_SECONDS = 600;
const HEIGHTMAP_IMAGE_SUFFIXES = new Set([".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff"]);
const HEIGHTMAP_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/bmp", "image/tiff"]);
const HEIGHTMAP_UNREADABLE_DETAIL = "Invalid or damaged heightmap image.";
export const CLEAR_CACHE_FORBIDDEN_DETAIL = "Cache cleanup is only available from the Lumina Studio local app.";
export const MACHINE_REGISTRY_ASSET_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/** `os.path.splitext(name)[1]` (also `Path.suffix` for the names used here). */
function suffixOf(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

/** `Path(name).stem`. */
function stemOf(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(0, dot) : base;
}

// ---------------------------------------------------------------------------
// 3MF templates
// ---------------------------------------------------------------------------

/** List saved 3MF template metadata. 列出已保存的 3MF 模板信息。 */
router.get("/3mf-templates", {}, async () => ({ templates: await systemPorts().templates.listTemplates() }));

/** Import printer settings from a 3MF. 从 3MF 导入打印机设置。 */
router.post("/3mf-templates", {
  form: { file: t.file(), name: t.str().default(""), slicer: t.str().nullable().default(null) },
}, async ({ form }) => {
  const { file, name, slicer } = form;
  let metadata: Record<string, unknown> & { id: string };
  try {
    const payload = new Uint8Array(await file.arrayBuffer());
    metadata = await systemPorts().templates.importTemplate(
      payload,
      name.trim() || stemOf(file.name || "Template"),
      slicer ? { slicerHint: slicer } : {},
    );
  } catch (exc) {
    if (exc instanceof CoreValidationError || exc instanceof ZipBudgetError) throw toHttpException(exc, "Template import");
    if (exc instanceof ValueError) throw new HTTPException(422, exc.message);
    throw exc;
  }
  log.info("Custom 3MF template imported", { event: "system_3mf_template_import_done", template_id: metadata.id });
  return metadata;
});

/** Delete a saved 3MF template. 删除已保存的 3MF 模板。 */
router.delete("/3mf-templates/{template_id}", {}, async ({ path }) => {
  try {
    await systemPorts().templates.deleteTemplate(path.template_id);
  } catch (exc) {
    if (exc instanceof FileNotFoundError) throw new HTTPException(404, "Custom 3MF template was not found.");
    if (exc instanceof ValueError) throw new HTTPException(400, exc.message);
    throw exc;
  }
  log.info("Custom 3MF template deleted", { event: "system_3mf_template_delete_done", template_id: path.template_id });
  return { status: "ok" };
});

// ---------------------------------------------------------------------------
// Machine registry
// ---------------------------------------------------------------------------

/** Load optional generated machine registry, returning null on absence/failure. */
async function tryLoadMachineRegistry(): Promise<MachineRegistryView | null> {
  try {
    return await systemPorts().loadMachineRegistry();
  } catch (exc) {
    if (exc instanceof OSError || exc instanceof JSONDecodeError || exc instanceof KeyError ||
      exc instanceof PyTypeError || exc instanceof ValueError) {
      log.warning("Machine registry could not be loaded; using legacy printer profiles", {
        event: "system_machine_registry_load_failed",
        path: "machine_registry/registry.json",
        error_type: exc.name,
        error_message: exc.message,
      });
      return null;
    }
    throw exc;
  }
}

export function slugMachineId(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function uniquePreserveOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

export function registryPrinterId(displayName: string, brand: string, existingIds: ReadonlySet<string>): string {
  const base = slugMachineId(displayName) || slugMachineId(`${brand}-${displayName}`);
  const candidate = base || "registry-printer";
  if (!existingIds.has(candidate)) return candidate;
  const branded = slugMachineId(`${brand}-${displayName}`);
  if (branded && !existingIds.has(branded)) return branded;
  let suffix = 2;
  while (existingIds.has(`${candidate}-${suffix}`)) suffix += 1;
  return `${candidate}-${suffix}`;
}

interface RegistryMachine {
  display_name: string;
  brand: string;
  bed_width: number;
  bed_depth: number;
  bed_height: number;
  thumbnail: string;
  profiles: DeviceProfileInfo[];
}

/** A tuple key like Python's `(a, b)` for a Map. */
const machineKey = (name: string, brand: string): string => JSON.stringify([pyCasefold(name), pyCasefold(brand)]);

async function registryMachinesByKey(): Promise<Map<string, RegistryMachine>> {
  const registry = await tryLoadMachineRegistry();
  const machines = new Map<string, RegistryMachine>();
  if (registry === null) return machines;
  const devices = [...registry.devicesById.values()].sort((a, b) =>
    compareCodePoints(a.displayName, b.displayName) || compareCodePoints(a.brand, b.brand) ||
    compareCodePoints(a.slicerId, b.slicerId) || compareCodePoints(a.nozzleSize, b.nozzleSize));
  for (const device of devices) {
    const key = machineKey(device.displayName, device.brand);
    let machine = machines.get(key);
    if (machine === undefined) {
      machine = {
        display_name: device.displayName,
        brand: device.brand,
        bed_width: device.bedWidth,
        bed_depth: device.bedDepth,
        bed_height: device.bedHeight,
        thumbnail: device.thumbnail,
        profiles: [],
      };
      machines.set(key, machine);
    }
    if (device.thumbnail && !machine.thumbnail) machine.thumbnail = device.thumbnail;
    machine.profiles.push(DeviceProfileInfo.create({
      device_profile_id: device.deviceProfileId,
      machine_profile_id: device.machineProfileId,
      slicer_id: device.slicerId,
      nozzle_size: device.nozzleSize,
      source_profile_name: device.sourceProfileName,
      revision: device.revision,
      supported: device.supported,
      build_plates: device.buildPlates.map((plate) => ({
        id: plate.id,
        display_name: plate.displayName,
        display_name_zh: plate.displayNameZh,
        image_url: plate.image ? `/api/system/machine-registry/assets/${plate.image}` : "",
      })),
      default_build_plate_id: device.defaultBuildPlateId,
    }));
  }
  return machines;
}

/**
 * Normalize a relative path like `Path.resolve()` does for a path below a root: null when it leaves the root.
 * Returns the posix form of the path as `Path.as_posix()` gives it.
 */
function relativeInsideRoot(relativeValue: string): string | null {
  if (relativeValue.startsWith("/")) return null;
  const parts = relativeValue.split("/").filter((part) => part !== "" && part !== ".");
  let depth = 0;
  for (const part of parts) {
    depth += part === ".." ? -1 : 1;
    if (depth < 0) return null;
  }
  return parts.length === 0 ? "." : parts.join("/");
}

async function firstExistingRegistryThumbnail(...candidates: unknown[]): Promise<string> {
  for (const candidate of candidates) {
    const relativeValue = String(candidate || "").trim();
    if (!relativeValue) continue;
    const relative = relativeInsideRoot(relativeValue);
    if (relative === null) continue;
    // The resolved path (`..` removed) decides the suffix and the file; the returned text keeps the original.
    const resolved: string[] = [];
    for (const part of relative.split("/")) {
      if (part === "..") resolved.pop();
      else if (part !== ".") resolved.push(part);
    }
    const requested = resolved.join("/");
    if (!Object.hasOwn(MACHINE_REGISTRY_ASSET_MEDIA_TYPES, suffixOf(requested).toLowerCase())) continue;
    if (requested !== "" && (await systemPorts().machineRegistryAssetExists(requested))) return relative;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Cache cleanup
// ---------------------------------------------------------------------------

/** One entry of the output folder (`os.DirEntry`). */
export interface OutputEntry {
  readonly name: string;
  readonly isFile: boolean;
  /** `entry.stat().st_size` */
  size(): Promise<number>;
  /** `os.remove(entry.path)`; throws `OSError` when the file cannot be deleted. */
  remove(): Promise<void>;
}

/** The folder `OUTPUT_DIR` with its `temp/` and `models/` sub-folders. */
export interface OutputDir {
  /** `os.path.isdir(output_dir)` */
  exists(): Promise<boolean>;
  /** `os.path.isdir(os.path.join(output_dir, sub))` */
  isDir(sub: string): Promise<boolean>;
  /** `os.scandir`: of the folder itself (`null`) or of a sub-folder. */
  scan(sub: string | null): Promise<OutputEntry[]>;
}

/** Delete all files in a sub-folder, return `[count, bytes]`. */
async function purgeSubdir(outputDir: OutputDir, sub: string): Promise<[number, number]> {
  let count = 0;
  let freed = 0;
  if (!(await outputDir.isDir(sub))) return [count, freed];
  for (const entry of await outputDir.scan(sub)) {
    if (!entry.isFile) continue;
    try {
      const size = await entry.size();
      await entry.remove();
      count += 1;
      freed += size;
    } catch (exc) {
      if (!(exc instanceof OSError)) throw exc;
    }
  }
  return [count, freed];
}

/**
 * Scan the output folder and its `temp/` / `models/` sub-folders, deleting transient files.
 * `temp/` and `models/`: all files. Main folder: only files whose extension is in `CLEANABLE_EXTENSIONS`,
 * except `PROTECTED_FILES`. Returns `[deleted_count, freed_bytes]`; `[0, 0]` if the folder does not exist.
 */
export async function cleanupOutputDir(outputDir: OutputDir): Promise<[number, number]> {
  if (!(await outputDir.exists())) return [0, 0];
  let deletedCount = 0;
  let freedBytes = 0;
  for (const sub of ["temp", "models"]) {
    const [count, bytes] = await purgeSubdir(outputDir, sub);
    deletedCount += count;
    freedBytes += bytes;
  }
  for (const entry of await outputDir.scan(null)) {
    if (!entry.isFile) continue;
    if (PROTECTED_FILES.has(entry.name)) continue;
    if (!CLEANABLE_EXTENSIONS.has(suffixOf(entry.name).toLowerCase())) continue;
    try {
      const size = await entry.size();
      await entry.remove();
      deletedCount += 1;
      freedBytes += size;
    } catch (exc) {
      if (!(exc instanceof OSError)) throw exc;
    }
  }
  return [deletedCount, freedBytes];
}

/** The registry entries that point to the file, and whether a stored large file does. */
function getReferences(path: string): Promise<{ entries: FileEntry[]; isLargeFile: boolean }> {
  return transaction(["files", "large_files"], "readonly", async (tx) => {
    const range = IDBKeyRange.only(path);
    const [entries, large] = await Promise.all([
      tx.getAll<FileEntry>("files", range, "path"),
      tx.getAllKeys("large_files", range, "path"),
    ]);
    return { entries, isLargeFile: large.length > 0 };
  });
}

/** Does a session of this tab or any record use the file? */
async function isReferenced(path: string): Promise<boolean> {
  if (sessionStore.getAllTempFilePaths().includes(path)) return true;
  const { entries, isLargeFile } = await getReferences(path);
  return isLargeFile || entries.length > 0;
}

/** The IDs of the engines of other open tabs. */
async function otherEngineIds(): Promise<Set<string>> {
  const running = await runningEngineIds();
  running.delete(getEngineId());
  return running;
}

/** Does another open tab use the file, or is it user data such as a ticket attachment? */
async function isProtected(path: string): Promise<boolean> {
  const { entries, isLargeFile } = await getReferences(path);
  if (isLargeFile) return true;
  const others = await otherEngineIds();
  return others.has(path.split("/")[0]) || entries.some((entry) => others.has(entry.engine_id));
}

/**
 * The file storage as the output folder: the files that no record uses (`files`, `large_files`, a session)
 * and that no other open tab can still be writing. Files of this tab are left alone while `isBusy`: a task
 * or another request may have written a file that is not registered yet. Nothing in storage is called `temp`
 * or `models`.
 */
export async function storageOutputDir(isBusy: () => boolean): Promise<OutputDir> {
  // List the files before the engines: an engine that starts later cannot own a listed file. A request or
  // task that starts later cannot own one either, so it is enough to check `isBusy` here, before the records.
  const paths = await listFilePaths();
  const others = await otherEngineIds();
  const entries: OutputEntry[] = [];
  for (const path of paths) {
    const [engine, name] = path.split("/");
    if (others.has(engine)) continue;
    if (engine === getEngineId() && isBusy()) continue;
    if (await isReferenced(path)) continue;
    entries.push({
      name,
      isFile: true,
      size: async () => {
        const file = await readFile(path);
        if (file === null) throw new FileNotFoundError(2, "No such file or directory", path);
        return file.size;
      },
      remove: async () => {
        // A record may have been added since the scan.
        if (await isReferenced(path)) throw new OSError(`File is in use: ${path}`);
        const { removed, bytes } = await deleteFile(path);
        if (!removed) throw new OSError(`File is in use: ${path}`);
        // Something else deleted it first, so it does not count.
        if (bytes === null) throw new FileNotFoundError(2, "No such file or directory", path);
      },
    });
  }
  return {
    exists: async () => true,
    isDir: async () => false,
    scan: async (sub) => (sub === null ? entries : []),
  };
}

/**
 * Coordinate a full cache cleanup across all subsystems: the file registry, the sessions and the output
 * folder. The three `*_cleaned` numbers mean the same as in the original: registry entries, sessions and
 * output files. The totals count each file once, when it is deleted in any of the three steps. (The original
 * adds up the three numbers, and only counts the bytes of the output folder.)
 */
export async function performCacheCleanup(
  registry: FileRegistry,
  sessions: SessionStore,
  outputDir: OutputDir,
): Promise<ClearCacheResult> {
  let deletedFiles = 0;
  let freedBytes = 0;
  const remove = async (path: string): Promise<boolean> => {
    if (await isProtected(path)) return false;
    const { removed, bytes } = await deleteFile(path);
    if (bytes !== null) {
      deletedFiles += 1;
      freedBytes += bytes;
    }
    return removed;
  };
  const registryCleaned = await registry.clearAll(remove);
  const sessionsCleaned = await sessions.clearAll(remove);
  const [outputFilesCleaned, outputBytes] = await cleanupOutputDir(outputDir);
  return {
    registry_cleaned: registryCleaned,
    sessions_cleaned: sessionsCleaned,
    output_files_cleaned: outputFilesCleaned,
    total_deleted_files: deletedFiles + outputFilesCleaned,
    total_freed_bytes: freedBytes + outputBytes,
  };
}

/** Clear all cached/temporary files across subsystems. 清除所有子系统中的缓存和临时文件。 */
router.post("/clear-cache", { response: ClearCacheResponse }, async ({ request }) => {
  const outputDir = await storageOutputDir(() =>
    workerPool.outstandingTasks > 0 || [...activeRequests].some((other) => other !== request));
  const result = await performCacheCleanup(fileRegistry, sessionStore, outputDir);
  const totalDeleted = result.total_deleted_files;
  return ClearCacheResponse.create({
    status: "success",
    message: `Cache cleared: ${totalDeleted} files deleted`,
    deleted_files: totalDeleted,
    freed_bytes: result.total_freed_bytes,
    details: CacheCleanupDetails.create({
      registry_cleaned: result.registry_cleaned,
      sessions_cleaned: result.sessions_cleaned,
      output_files_cleaned: result.output_files_cleaned,
    }),
  });
});

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

/** Decode original heightmap bytes without altering any session or asset. 解码高度图原始字节。 */
router.post("/validate-heightmap", { form: { file: t.file() } }, async ({ form }) => {
  const { file } = form;
  const suffix = suffixOf(file.name || "").toLowerCase();
  if (!HEIGHTMAP_IMAGE_SUFFIXES.has(suffix) || !HEIGHTMAP_IMAGE_MIME_TYPES.has(file.type)) {
    throw new HTTPException(422, HEIGHTMAP_UNREADABLE_DETAIL);
  }
  const tempPath = await uploadToTempfile(file);
  try {
    const result = await systemPorts().heightmapLoadAndValidate(tempPath);
    if (!result.success || !result.original_size) throw new HTTPException(422, HEIGHTMAP_UNREADABLE_DETAIL);
    const [width, height] = result.original_size;
    if (width <= 0 || height <= 0) throw new HTTPException(422, HEIGHTMAP_UNREADABLE_DETAIL);
    return { width: Math.trunc(width), height: Math.trunc(height) };
  } catch (exc) {
    if (exc instanceof OSError || exc instanceof ValueError || exc instanceof PyTypeError ||
      exc instanceof RuntimeError) {
      throw new HTTPException(422, HEIGHTMAP_UNREADABLE_DETAIL);
    }
    throw exc;
  } finally {
    await removeFile(tempPath).catch(() => false);
  }
});

/** Best-effort cleanup for preview files not owned by FileRegistry. */
async function removePreviewPath(path: string | null): Promise<void> {
  if (!path) return;
  await removeFile(path).catch(() => false);
}

/** Convert any image (including RAW/HEIC) to PNG and return a preview URL. */
router.post("/image-preview", { form: { file: t.file() } }, async ({ form }) => {
  const { file } = form;
  const originalFilename = file.name || "unknown";
  let pngPath = await ensurePngTempfile(file);
  let width: number;
  let height: number;
  try {
    const prepared = await systemPorts().prepareBrowserPreview(pngPath);
    ({ width, height } = prepared);
    if (prepared.converted !== null || suffixOf(pngPath).toLowerCase() !== ".png") {
      // The file is served with a media type from its suffix, so it must be a `.png` file that holds a PNG.
      const next = await writeFile(prepared.converted ?? (await readFile(pngPath))!, ".png");
      await removeFile(pngPath).catch(() => false);
      pngPath = next;
    }
  } catch (exc) {
    if (exc instanceof SourceImageTooLargeError) {
      await removePreviewPath(pngPath);
      throw withCause(new HTTPException(413, new UploadedImageTooLargeError().http_detail), exc);
    }
    if (exc instanceof OSError || exc instanceof ValueError) {
      await removePreviewPath(pngPath);
      throw new HTTPException(422, "无法读取图片尺寸：无效或损坏的图片文件");
    }
    throw exc;
  }
  let fileId: string | null = null;
  try {
    fileId = await fileRegistry.registerPath(crypto.randomUUID(), pngPath, "preview.png", {
      ttlSeconds: EPHEMERAL_PREVIEW_TTL_SECONDS,
    });
    const fileSizeBytes = (await readFile(pngPath))?.size ?? 0;
    log.info("Image preview generated", {
      event: "system_image_preview_done",
      original_filename: originalFilename,
      file_id: fileId,
      image_width: Math.trunc(width),
      image_height: Math.trunc(height),
      file_size_bytes: fileSizeBytes,
    });
  } catch (exc) {
    if (exc instanceof OSError || exc instanceof RuntimeError || exc instanceof PyTypeError ||
      exc instanceof ValueError) {
      if (fileId !== null) await fileRegistry.cleanupFile(fileId).catch(() => 0);
      else await removePreviewPath(pngPath);
      log.error("Image preview registration failed", {
        event: "system_image_preview_registration_failed",
        error_type: exc.name,
        error_message: exc.message,
        original_filename: originalFilename,
      });
      throw withCause(toHttpException(exc, "preview"), exc);
    }
    throw exc;
  }
  return { preview_url: `/api/files/${fileId}`, width, height };
});

/** Register a private image resource and return a bounded public preview. */
router.post("/preview-resources", { form: { file: t.file(), context: t.str() } }, async ({ form }) => {
  const ports = systemPorts();
  const contextValue = ports.validatePreviewContext(form.context);
  const result = await ports.registerPreviewResourceUpload(fileRegistry, form.file, { context: contextValue });
  log.info("Preview resource registered", {
    event: "system_preview_resource_done",
    context: contextValue,
    full_width: result.full_width,
    full_height: result.full_height,
    preview_width: result.preview_width,
    preview_height: result.preview_height,
    source_type: result.source_type,
  });
  return {
    resource_id: result.resource_id,
    preview_id: result.preview_id,
    preview_url: result.preview_url,
    full_width: result.full_width,
    full_height: result.full_height,
    preview_width: result.preview_width,
    preview_height: result.preview_height,
    source_type: result.source_type,
  };
});

/** Return a bounded public preview for an existing private artifact. */
router.post("/preview-artifacts", { form: { resource_id: t.str(), context: t.str() } }, async ({ form }) => {
  const ports = systemPorts();
  const contextValue = ports.validatePreviewContext(form.context);
  const result = await ports.registerPreviewForArtifact(fileRegistry, {
    context: contextValue,
    resource_id: form.resource_id,
  });
  log.info("Preview artifact registered", {
    event: "system_preview_artifact_done",
    context: contextValue,
    preview_width: result.preview_width,
    preview_height: result.preview_height,
  });
  return {
    preview_id: result.preview_id,
    preview_url: result.preview_url,
    preview_width: result.preview_width,
    preview_height: result.preview_height,
  };
});

// ---------------------------------------------------------------------------
// Printers endpoint
// ---------------------------------------------------------------------------

/** Return all supported printer models. 返回所有支持的打印机型号列表。 */
router.get("/printers", { response: PrinterListResponse }, async () => {
  const ports = systemPorts();
  const profiles = ports.listPrinterProfiles();
  const registryMachines = await registryMachinesByKey();
  const printers: PrinterInfo[] = [];
  const existingIds = new Set(profiles.map((profile) => profile.id));
  const attachedRegistryKeys = new Set<string>();
  for (const p of profiles) {
    const key = machineKey(p.displayName, p.brand);
    const registryMachine = registryMachines.get(key);
    const registryDeviceProfiles = registryMachine?.profiles ?? [];
    const registrySlicers = registryDeviceProfiles.map((profile) => profile.slicer_id);
    const registryNozzles = registryDeviceProfiles.map((profile) => profile.nozzle_size);
    const uniqueSlicers = uniquePreserveOrder(registrySlicers);
    const defaultIndex = uniqueSlicers.indexOf(ports.defaultSlicerId);
    if (defaultIndex >= 0) {
      uniqueSlicers.splice(defaultIndex, 1);
      uniqueSlicers.unshift(ports.defaultSlicerId);
    }
    const uniqueNozzles = uniquePreserveOrder([...p.supportedNozzleSizes, ...registryNozzles]);
    attachedRegistryKeys.add(key);
    printers.push(PrinterInfo.create({
      id: p.id,
      display_name: p.displayName,
      brand: p.brand,
      bed_width: p.bedWidth,
      bed_depth: p.bedDepth,
      bed_height: p.bedHeight,
      supported_nozzle_sizes: uniqueNozzles,
      supported_slicers: uniqueSlicers,
      thumbnail: await firstExistingRegistryThumbnail(registryMachine?.thumbnail, p.thumbnail),
      device_profiles: registryDeviceProfiles,
    }));
  }
  for (const [key, registryMachine] of registryMachines) {
    if (attachedRegistryKeys.has(key)) continue;
    const deviceProfiles = registryMachine.profiles;
    const printerId = registryPrinterId(registryMachine.display_name, registryMachine.brand, existingIds);
    existingIds.add(printerId);
    printers.push(PrinterInfo.create({
      id: printerId,
      display_name: registryMachine.display_name,
      brand: registryMachine.brand,
      bed_width: Math.trunc(registryMachine.bed_width),
      bed_depth: Math.trunc(registryMachine.bed_depth),
      bed_height: Math.trunc(registryMachine.bed_height),
      supported_nozzle_sizes: uniquePreserveOrder(deviceProfiles.map((profile) => profile.nozzle_size)),
      supported_slicers: uniquePreserveOrder(deviceProfiles.map((profile) => profile.slicer_id)),
      thumbnail: await firstExistingRegistryThumbnail(registryMachine.thumbnail),
      device_profiles: deviceProfiles,
    }));
  }
  return PrinterListResponse.create({ status: "success", printers });
});

/** Serve an installed slicer's native bed model for one device profile. 返回本机切片软件原生热床模型。 */
router.get("/machine-registry/bed-model", { query: { device_profile_id: t.str() } }, async ({ query }) => {
  const registry = await tryLoadMachineRegistry();
  if (registry === null) throw new HTTPException(404, "Machine registry not found");
  let profile: DeviceProfileView;
  try {
    profile = registry.getDeviceProfile(query.device_profile_id);
  } catch (exc) {
    if (exc instanceof KeyError) throw new HTTPException(404, "Device profile not found");
    throw exc;
  }
  const modelPath = systemPorts().resolveInstalledBedModel(profile);
  if (modelPath === null) throw new HTTPException(404, "Bed model not found");
  // Not reachable: a browser has no installed slicer, so `resolveInstalledBedModel` always gives null.
  throw new RuntimeError("An installed bed model cannot be read in a browser");
});

// ---------------------------------------------------------------------------
// Slicers endpoint
// ---------------------------------------------------------------------------

/** Return all supported slicer software options. 返回所有支持的切片器软件列表。 */
router.get("/slicers", { response: SlicerListResponse }, () =>
  SlicerListResponse.create({
    status: "success",
    slicers: systemPorts().supportedSlicers.map((s) => SlicerInfo.create({ id: s.id, display_name: s.display_name })),
  }));

// ---------------------------------------------------------------------------
// Settings & Stats endpoints
// ---------------------------------------------------------------------------

/**
 * Resolve the user-settings file for development or launcher runtimes: the legacy relative name, or
 * `str(Path(…))` of an absolute launcher path. `~` is not expanded, because a browser has no home folder.
 * Throws `ValueError` if a launcher override is not absolute.
 */
export function resolveSettingsFile(env: Readonly<Record<string, string>>): string {
  const override = pyStrip(env.LUMINA_SETTINGS_PATH ?? "");
  if (!override) return "user_settings.json";
  if (!override.startsWith("/")) throw new ValueError("LUMINA_SETTINGS_PATH must be an absolute file path");
  // POSIX keeps exactly two slashes at the start.
  const root = /^\/\/(?!\/)/.test(override) ? "//" : "/";
  return root + override.split("/").filter((part) => part !== "" && part !== ".").join("/");
}

/** A browser has no process environment, so nothing overrides the default file. */
export const SETTINGS_FILE: string = resolveSettingsFile({});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `json.loads(text)` for the stored text; any error is a `JSONDecodeError`. */
function parseStored(text: unknown): unknown {
  if (typeof text !== "string") throw new PyTypeError("the stored settings are not text");
  try {
    return JSON.parse(text) as unknown;
  } catch (exc) {
    throw new JSONDecodeError((exc as Error).message, text, 0);
  }
}

/** Read persisted user settings with safe fallback. 读取用户设置；无法安全读取时返回默认设置。 */
router.get("/settings", { response: UserSettingsResponse }, async () => {
  try {
    const stored = await getValue<unknown>(SETTINGS_FILE);
    if (stored === undefined) return { status: "success", settings: UserSettings.create({}) };
    const data = parseStored(stored);
    if (!isPlainObject(data)) return { status: "success", settings: UserSettings.create({}) };
    return { status: "success", settings: UserSettings.parse(data) };
  } catch (exc) {
    if (exc instanceof OSError) {
      log.warning("User settings could not be loaded; using defaults", {
        event: "system_settings_load_failed",
        error_type: exc.name,
        error_message: exc.message,
        settings_path: SETTINGS_FILE,
      });
      return { status: "success", settings: UserSettings.create({}) };
    }
    if (exc instanceof JSONDecodeError || exc instanceof ValueError || exc instanceof PyTypeError) {
      return { status: "success", settings: UserSettings.create({}) };
    }
    throw exc;
  }
});

/** Save validated settings while preserving fields owned by newer versions. 保存已校验的用户设置。 */
router.post("/settings", { body: UserSettings, response: SaveSettingsResponse }, async ({ body }) => {
  try {
    const settingsPayload: Record<string, unknown> = { ...body };
    const fieldsSet = t.modelFieldsSet(body);
    for (const field of ["conversion_preferences", "filament_market"]) {
      if (!fieldsSet.has(field)) delete settingsPayload[field];
    }
    // One transaction reads the stored settings and writes the merged ones, so that two tabs cannot lose
    // each other's fields.
    const { count, bytes } = await transaction("kv", "readwrite", async (tx) => {
      let storedPayload: Record<string, unknown> = {};
      try {
        const row = await tx.get<{ value: unknown }>("kv", SETTINGS_FILE);
        if (row !== undefined) {
          const existing = parseStored(row.value);
          if (isPlainObject(existing)) storedPayload = { ...existing };
        }
      } catch (exc) {
        // A broken legacy file must not prevent the validated current settings from repairing it.
        if (!(exc instanceof FileNotFoundError || exc instanceof PyTypeError || exc instanceof UnicodeError ||
          exc instanceof JSONDecodeError)) throw exc;
        storedPayload = {};
      }
      Object.assign(storedPayload, settingsPayload);
      const serialized = JSON.stringify(storedPayload, null, 2);
      await tx.put("kv", { key: SETTINGS_FILE, value: serialized });
      return { count: Object.keys(storedPayload).length, bytes: new TextEncoder().encode(serialized).length };
    });
    log.info("User settings saved", {
      event: "system_save_settings_done",
      settings_field_count: count,
      bytes_written: bytes,
      settings_path: SETTINGS_FILE,
    });
    return { status: "success", message: "Settings saved" };
  } catch (exc) {
    if (exc instanceof OSError) {
      log.error("User settings save failed", {
        event: "system_save_settings_failed",
        error_type: exc.name,
        error_message: exc.message,
        settings_path: SETTINGS_FILE,
      });
      throw withCause(toHttpException(exc, "settings"), exc);
    }
    throw exc;
  }
});

/** 获取使用统计数据。 */
router.get("/stats", { response: StatsResponse }, async () => {
  const data = await Stats.getAll();
  return StatsResponse.create({
    calibrations: data.calibrations ?? 0,
    extractions: data.extractions ?? 0,
    conversions: data.conversions ?? 0,
  });
});
