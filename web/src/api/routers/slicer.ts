// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/slicer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Slicer detection and launch. A browser cannot find or start a slicer (see `core/slicer.ts`), so detection
// finds nothing, a custom path is never recognised, and a launch ends at "slicer not found" after the 3MF
// was checked. Left out because it cannot run: `_create_launch_copy`, `_remove_launch_copy`, the launch-failure
// logging helpers and the process launch of `launch_slicer_endpoint` (they only run after a slicer was
// found), and `_to_slicer_info` for a non-empty list is kept. `require_local_app_origin` is not ported
// (the page is the only client; plan section 3).
import { HttpResponse, jsonResponse } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import { fileExists } from "../../engine/storage";
import { type DetectedSlicer, detectInstalledSlicers, validateCustomSlicerPath } from "../../core/slicer";
import { fileRegistry } from "../dependencies";
import {
  SlicerCustomPathRequest,
  SlicerCustomPathResponse,
  SlicerDetectResponse,
  SlicerInfo,
  SlicerLaunchRequest,
  SlicerLaunchResponse,
} from "../schemas/slicer";

export const router = new APIRouter("/api/slicer");

const ALLOWED_SLICER_LAUNCH_SUFFIXES = new Set([".3mf"]);
export const SLICER_LAUNCH_SOURCE_MISSING_MESSAGE = "找不到要打开的 3MF 文件，请重新生成 3MF 后再试。";
const API_FILES_PREFIX = "/api/files/";

/** `os.path.splitext(path)[1]`. */
function splitExt(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/**
 * Validate that a slicer launch source is a Lumina-generated 3MF.
 * The original output directory is the engine's file storage: `<engine id>/<name>`.
 */
async function resolveLaunchSourcePath(filePath: string): Promise<[string | null, string | null]> {
  if (!ALLOWED_SLICER_LAUNCH_SUFFIXES.has(splitExt(filePath).toLowerCase())) {
    return [null, "仅支持打开 Lumina 生成的 3MF 文件"];
  }
  const parts = filePath.split("/");
  const insideStorage = parts.length === 2 && parts.every((part) => /^[\w.-]+$/.test(part) && !/^\.+$/.test(part));
  if (!insideStorage) return [null, "只能打开 Lumina 输出目录中的 3MF 文件"];
  if (!(await fileExists(filePath))) return [null, SLICER_LAUNCH_SOURCE_MISSING_MESSAGE];
  return [filePath, null];
}

function extractFileIdFromDownloadUrl(downloadUrl: string | null): string | null {
  if (typeof downloadUrl !== "string" || !downloadUrl.trim()) return null;
  const text = downloadUrl.trim();
  // `urlparse`: a scheme or a host means it is not a relative reference.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text) || text.startsWith("//")) return null;
  let path = text.split(/[?#]/)[0];
  // `;params` belong to the last path segment and are not part of the path.
  const lastSlash = path.lastIndexOf("/");
  const semicolon = path.indexOf(";", lastSlash + 1);
  if (semicolon >= 0) path = path.slice(0, semicolon);
  if (!path.startsWith(API_FILES_PREFIX)) return null;
  const fileId = path.slice(API_FILES_PREFIX.length).trim();
  if (!fileId || fileId === "." || fileId === ".." || fileId.includes("/") || fileId.includes("\\") ||
    /\s/.test(fileId)) return null;
  return fileId;
}

async function resolveLaunchDownloadUrlPath(downloadUrl: string): Promise<[string | null, string | null]> {
  const fileId = extractFileIdFromDownloadUrl(downloadUrl);
  if (fileId === null) return [null, SLICER_LAUNCH_SOURCE_MISSING_MESSAGE];
  const entry = await fileRegistry.getEntry(fileId);
  if (entry === null || entry.is_public === false) return [null, SLICER_LAUNCH_SOURCE_MISSING_MESSAGE];
  const resolved = await fileRegistry.resolve(fileId);
  if (resolved === null) return [null, SLICER_LAUNCH_SOURCE_MISSING_MESSAGE];
  return resolveLaunchSourcePath(resolved.path);
}

async function resolveLaunchRequestSourcePath(request: SlicerLaunchRequest): Promise<[string | null, string | null]> {
  if (request.download_url) return resolveLaunchDownloadUrlPath(request.download_url);
  if (request.file_path) return resolveLaunchSourcePath(request.file_path);
  return [null, SLICER_LAUNCH_SOURCE_MISSING_MESSAGE];
}

/** Build public slicer metadata without exposing local executable paths. */
function toSlicerInfo(slicer: DetectedSlicer): SlicerInfo {
  return SlicerInfo.create({ id: slicer.id, display_name: slicer.display_name, source: slicer.source });
}

/** 扫描系统已安装的切片软件。 */
router.get("/detect", {}, () =>
  SlicerDetectResponse.create({ slicers: detectInstalledSlicers().map(toSlicerInfo) }));

/** 校验用户手动提供的切片软件路径。 */
router.post("/custom-path/validate", { body: SlicerCustomPathRequest }, ({ body }) => {
  const slicer = validateCustomSlicerPath(body.path);
  if (slicer === null) {
    return jsonResponse(SlicerCustomPathResponse.create({
      status: "error",
      message: "未识别到受支持的切片软件，请确认路径指向 .app 应用包。",
      slicer: null,
    }), { status: 400 });
  }
  return SlicerCustomPathResponse.create({
    status: "success",
    message: `已识别 ${slicer.display_name}`,
    slicer: toSlicerInfo(slicer),
  });
});

function errorResponse(status: number, message: string): HttpResponse {
  return jsonResponse(SlicerLaunchResponse.create({ status: "error", message }), { status });
}

/** 启动切片软件打开指定文件。 */
router.post("/launch", { body: SlicerLaunchRequest }, async ({ body }) => {
  // 1) Validate launch source before touching slicer detection.
  const [sourceFilePath, validationError] = await resolveLaunchRequestSourcePath(body);
  if (validationError !== null) return errorResponse(400, validationError);
  if (sourceFilePath === null) throw new Error("launch source must exist after validation");

  // 2) Get fresh slicer list
  let slicers = detectInstalledSlicers();
  if (body.slicer_path) {
    const custom = validateCustomSlicerPath(body.slicer_path);
    if (custom !== null && custom.id === body.slicer_id) {
      slicers = [custom, ...slicers.filter((slicer) => slicer.id !== custom.id)];
    }
  }
  if (!slicers.some((slicer) => slicer.id === body.slicer_id)) {
    return errorResponse(404, `未找到切片软件: ${body.slicer_id}`);
  }
  // Unreachable: both lists are always empty here.
  throw new Error("A slicer cannot be launched from a browser");
});
