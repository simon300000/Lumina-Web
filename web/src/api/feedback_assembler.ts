// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_assembler.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences: ticket directories are in the browser's storage (see `feedback_ticket_store.ts`), session files
// are in the engine's storage, and LUTs are in the user's library, always below `lut-preset/`. If the page is
// closed, assembly and upload stop, like when the upstream server stops. Several tabs can be open, so the
// startup cleanup skips tickets that another tab is working on.
import { tryLock } from "../engine/db";
import {
  AttributeError, FileNotFoundError, JSONDecodeError, OSError, OverflowError, PyTypeError,
} from "../engine/errors";
import { readFile } from "../engine/storage";
import { getUserFile, listUserFiles } from "../engine/user_files";
import { pyBool, pyGet, pyStrip } from "../lib/py_builtins";
import { pyJsonLoads } from "../lib/python_json";
import { getEnv } from "./environ";
import { materialsBundleTimeoutS, ticketAttachmentTtlDays } from "./feedback_config";
import { submitTicketDirectory } from "./feedback_hosted";
import { generateIndexMarkdown, generateSummaryText } from "./feedback_index";
import { packMaterials } from "./feedback_materials_bundle";
import { guessMime } from "./feedback_mime";
import { getLutPath } from "./feedback_ports";
import {
  type PyDict, asOSError, dumpIndented, errorMessage, errorName, isDict, isNonEmptyString, pathName, pathParts,
  pathStem, pathSuffix, removeSpaces,
} from "./feedback_python";
import {
  type TicketDir, activeTicketIds, listTicketDirs, withActiveTicket, withTicketLock,
} from "./feedback_ticket_store";
import { SUPPORTED_UPLOAD_IMAGE_EXTENSIONS } from "./file_bridge";
import type { FileEntry, FileRegistry } from "./file_registry";
import type { SessionStore } from "./session_store";
import { getLogger } from "./structured_logging";

const log = getLogger("api.feedback_assembler");

const IMAGE_EXTENSIONS = SUPPORTED_UPLOAD_IMAGE_EXTENSIONS;
const FINAL_ARTIFACT_EXTENSIONS = new Set([".3mf", ".zip"]);
const LUT_EXTENSIONS = [".npy", ".json", ".npz", ".msgpack"];
const PREVIEW_STOPWORDS = ["preview", "layer", "swatch", "overlay", "warp"];
/** `LUTManager.LUT_PRESET_DIR`. It also contains the `Custom` and `Cloud` directories. */
const LUT_PRESET_DIR = "lut-preset";

/** The last file is the web engine log, which replaces `backend-logs.zip`. */
const BULKY_ATTACHMENTS = new RegExp(
  "^((original|final|lut|screenshot)\\..*|source_.*|(materials|session-data|backend-logs|web-engine-logs)\\.zip)$",
  "s",
);
const STARTUP_INTERRUPTED_AFTER_MINUTES = 10;

// ---------------------------------------------------------------------------
// Attachment collection
// ---------------------------------------------------------------------------

export function emptyOriginalImage(): PyDict {
  return {
    status: "not_applicable",
    filename: null,
    size_bytes: null,
    mime_type: null,
    source_session_id: null,
    capture_source: null,
    direct_upload_status: "not_provided",
  };
}

export function emptyFinalArtifact(): PyDict {
  return {
    status: "not_applicable",
    filename: null,
    size_bytes: null,
    artifact_type: null,
    source_session_id: null,
    generated_at: null,
    history_count: 0,
  };
}

export function emptyLut(): PyDict {
  return {
    status: "not_applicable",
    kind: null,
    name: null,
    preset_relative_path: null,
    filename: null,
    size_bytes: null,
    metadata: {},
  };
}

function directOriginalResult(
  status: string,
  sessionId: string | null,
  errorType: string | null = null,
  message: string | null = null,
): PyDict {
  const result: PyDict = {
    ...emptyOriginalImage(), status, source_session_id: sessionId, direct_upload_status: status,
  };
  if (errorType !== null) result.error_type = errorType;
  if (message !== null) result.error_message = message;
  return result;
}

/** Save the image that the browser sent, without changes. */
export async function collectDirectOriginalUpload(
  ticketDir: TicketDir,
  upload: File | null,
  sessionId: string | null,
  omissionReason: string | null = null,
): Promise<PyDict> {
  if (omissionReason === "too_large") {
    return directOriginalResult(
      "too_large", sessionId, "OriginalImageTooLarge",
      "The older client omitted the original image because of its upload limit.",
    );
  }
  if (upload === null) return directOriginalResult("not_provided", sessionId);

  const filename = `original${pathSuffix((upload.name || "source.bin").replaceAll("\\", "/")) || ".bin"}`;
  let size: number;
  try {
    size = await ticketDir.writeAttachment(filename, upload);
  } catch (error) {
    log.warning("Direct original-image upload failed.", {
      event: "feedback_attachment_collection_failed",
      attachment_kind: "original_image",
      error_type: errorName(error),
      error_message: errorMessage(error),
      ticket_id: ticketDir.name,
    });
    return directOriginalResult("failed", sessionId, errorName(error), errorMessage(error));
  }
  return {
    status: "attached",
    filename,
    size_bytes: size,
    mime_type: guessMime(filename),
    source_session_id: sessionId,
    capture_source: "browser_upload",
    direct_upload_status: "attached",
  };
}

function failedOriginalImage(sessionId: string | null, errorType: string): PyDict {
  return {
    ...emptyOriginalImage(),
    status: "failed",
    source_session_id: sessionId,
    error_type: errorType,
    error_message: "Original image could not be saved.",
  };
}

function failedFinalArtifact(
  sessionId: string | null,
  artifactType: string | null,
  errorType: string,
  historyCount = 0,
): PyDict {
  return {
    ...emptyFinalArtifact(),
    status: "failed",
    artifact_type: artifactType,
    source_session_id: sessionId,
    history_count: historyCount,
    error_type: errorType,
    error_message: "Final artifact could not be saved.",
  };
}

function failedLut(
  name: string | null,
  kind: string | null,
  errorType: string,
  message = "LUT could not be saved.",
): PyDict {
  return { ...emptyLut(), status: "failed", kind, name, error_type: errorType, error_message: message };
}

function originalImageExpected(context: PyDict): boolean {
  const ref = context.active_original_image_ref;
  return isDict(ref) &&
    (isNonEmptyString(ref.session_id) || (ref.source === "converter" && isNonEmptyString(ref.filename)));
}

function finalArtifactExpected(context: PyDict): boolean {
  const ref = context.active_final_artifact_ref;
  return isDict(ref) &&
    (isNonEmptyString(ref.session_id) || isNonEmptyString(ref.download_url) || isNonEmptyString(ref.disk_path));
}

/** Every selected LUT, including those of other workflows, without duplicates. */
function lutNamesFromContext(context: PyDict): string[] {
  const names = new Set<string>();
  const isLegacy = context.source_version !== "material" && context.source_version !== "native";
  if (isLegacy && isNonEmptyString(context.lut_name)) names.add(pyStrip(context.lut_name));
  for (const field of isLegacy ? ["lut_names", "source_lut_names"] : ["source_lut_names"]) {
    const items = context[field];
    if (!Array.isArray(items)) continue;
    for (const item of items as unknown[]) if (isNonEmptyString(item)) names.add(pyStrip(item));
  }
  return [...names];
}

function lutCriticalForFinalize(context: PyDict): boolean {
  return pyBool(context.source_lut_names) ||
    (context.active_tab === "converter" && lutNamesFromContext(context).length > 0);
}

/** Registered files of a session. Problems with the registry must not stop the report. */
async function registryEntriesFor(fileRegistry: FileRegistry, sessionId: string | null): Promise<FileEntry[]> {
  if (!sessionId) return [];
  try {
    const entries = [...(await fileRegistry.getSessionEntries(sessionId)).values()];
    // Python returns them in the order in which they were registered; here they are sorted by ID.
    return entries.sort((left, right) => left.created_at - right.created_at);
  } catch {
    return [];
  }
}

const entryName = (entry: FileEntry): string => (entry.filename || pathName(entry.path)).toLowerCase();

/** The oldest image whose name does not look like a generated image. */
function pickOriginalImageEntry(entries: readonly FileEntry[]): FileEntry | undefined {
  return entries.find((entry) => {
    const name = entryName(entry);
    return IMAGE_EXTENSIONS.has(pathSuffix(name)) && !PREVIEW_STOPWORDS.some((word) => name.includes(word));
  });
}

/** The newest 3MF or ZIP file, and how many there are. */
function pickFinalArtifactEntry(entries: readonly FileEntry[]): [entry: FileEntry | undefined, count: number] {
  const matches = entries.filter((entry) => FINAL_ARTIFACT_EXTENSIONS.has(pathSuffix(entryName(entry))));
  const newest = Math.max(...matches.map((entry) => entry.created_at));
  return [matches.find((entry) => entry.created_at === newest), matches.length];
}

/** The file ID in an `/api/files/<id>` URL. */
export function extractFileIdFromDownloadUrl(downloadUrl: unknown): string | null {
  if (!isNonEmptyString(downloadUrl)) return null;
  let url = pyStrip(downloadUrl).replace(/[\t\r\n]/g, "");
  if (url.startsWith("//")) {
    const end = /[/?#]/.exec(url.slice(2))?.index ?? url.length;
    if (end > 0) return null;
    url = url.slice(2);
  }
  // Like `urlparse`, end at the fragment, the query and the parameters of the last segment.
  const path = url.split("#", 1)[0].split("?", 1)[0].replace(/;[^/]*$/, "");
  const prefix = "/api/files/";
  if (!path.startsWith(prefix)) return null;
  const fileId = pyStrip(path.slice(prefix.length));
  if (fileId === "" || fileId === "." || fileId === ".." || /[/\\]/.test(fileId) || removeSpaces(fileId) !== fileId) {
    return null;
  }
  return fileId;
}

async function saveFinalArtifact(
  ticketDir: TicketDir,
  data: Blob,
  suffix: string,
  entry: FileEntry,
  artifactType: string | null,
  sessionId: string | null,
  historyCount: number,
): Promise<PyDict> {
  const filename = `final${suffix}`;
  let size: number;
  try {
    size = await ticketDir.writeAttachment(filename, data);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    return failedFinalArtifact(sessionId, artifactType, error.name, historyCount);
  }
  return {
    status: "attached",
    filename,
    size_bytes: size,
    artifact_type: suffix.slice(1) || artifactType,
    source_session_id: sessionId,
    generated_at: formatCreatedAt(entry.created_at),
    history_count: historyCount,
  };
}

/** Save the file that the interface offers for download. Returns null if it cannot be used. */
async function collectFinalArtifactFromDownloadUrl(
  ticketDir: TicketDir,
  fileRegistry: FileRegistry,
  downloadUrl: string,
  artifactType: string | null,
  sessionId: string | null,
): Promise<PyDict | null> {
  const fileId = extractFileIdFromDownloadUrl(downloadUrl);
  if (fileId === null) return null;
  let entry: FileEntry | null;
  let resolved: { path: string; filename: string } | null;
  try {
    entry = await fileRegistry.getEntry(fileId);
    if (entry === null || !entry.is_public) return null;
    if (entry.lifecycle === "session_bound" && entry.session_id !== sessionId) return null;
    resolved = await fileRegistry.resolve(fileId);
  } catch (error) {
    return failedFinalArtifact(sessionId, artifactType, errorName(error));
  }
  if (resolved === null) return null;
  const suffix = pathSuffix(resolved.filename || pathName(resolved.path)).toLowerCase() ||
    pathSuffix(resolved.path).toLowerCase();
  const data = await readFile(resolved.path);
  if (!FINAL_ARTIFACT_EXTENSIONS.has(suffix) || data === null) return null;
  return saveFinalArtifact(ticketDir, data, suffix, entry, artifactType, sessionId, 1);
}

/** Whether a LUT name from the interface can be used to look up a file. */
function isLutNamePathSafe(name: unknown): name is string {
  if (!isNonEmptyString(name) || /[/\\]/.test(name)) return false;
  return name !== ".." && !/^.:\.\.$/s.test(name);
}

/** The LUT file at this library path, or null. */
async function lutFile(path: string): Promise<{ path: string; blob: Blob } | null> {
  if (!path.startsWith(`${LUT_PRESET_DIR}/`) || !LUT_EXTENSIONS.includes(pathSuffix(path).toLowerCase())) return null;
  try {
    return (await getUserFile(path)) ?? null;
  } catch (error) {
    if (error instanceof OSError) return null;
    throw error;
  }
}

/** Find a LUT by its display name, then by its exact file name, then ignoring case. */
async function findLutFile(name: string): Promise<{ path: string; blob: Blob } | null> {
  const displayMatch = await getLutPath(name);
  const found = displayMatch === null ? null : await lutFile(displayMatch);
  if (found !== null) return found;
  for (const extension of LUT_EXTENSIONS) {
    const exact = await lutFile(`${LUT_PRESET_DIR}/${name}${extension}`);
    if (exact !== null) return exact;
  }
  const lowered = name.toLowerCase();
  return (await listUserFiles(LUT_PRESET_DIR)).find(({ path }) =>
    pathStem(path).toLowerCase() === lowered && LUT_EXTENSIONS.includes(pathSuffix(path).toLowerCase())) ?? null;
}

/** Seconds since the epoch as ISO 8601 in UTC. */
function formatCreatedAt(seconds: number): string {
  const microseconds = Math.round(seconds * 1e6);
  const base = new Date(Math.floor(microseconds / 1e6) * 1000).toISOString().slice(0, 19);
  const fraction = ((microseconds % 1e6) + 1e6) % 1e6;
  return `${base}${fraction === 0 ? "" : `.${String(fraction).padStart(6, "0")}`}Z`;
}

export interface SyncCollectionResult {
  original_image: PyDict;
  final_artifact: PyDict;
  lut: PyDict;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

function refField(context: PyDict, ref: string, field: string): string | null {
  const value = context[ref];
  return isDict(value) ? textOrNull(value[field]) : null;
}

/**
 * Save the original image, the final artifact and the LUTs in the ticket, and return their manifest sections.
 * If one of them fails, the other ones are still saved. The caller updates `ticket.json`.
 */
export async function collectSyncAttachments(
  ticketDir: TicketDir,
  payload: PyDict,
  fileRegistry: FileRegistry,
  sessionStore: SessionStore | null = null,
): Promise<SyncCollectionResult> {
  const ticketId = payload.ticket_id;
  const context = isDict(payload.context) ? payload.context : {};
  const collected = (kind: string, section: PyDict, extra: PyDict = {}) =>
    log.info("Attachment collected.", {
      event: "feedback_attachment_collected",
      attachment_kind: kind,
      status: section.status,
      ...extra,
      ticket_id: ticketId,
    });
  const crashed = (message: string, kind: string, error: unknown) =>
    log.warning(message, {
      event: "feedback_attachment_collection_failed",
      attachment_kind: kind,
      error_type: errorName(error),
      error_message: errorMessage(error),
      ticket_id: ticketId,
    });

  let original = emptyOriginalImage();
  const imageSessionId = refField(context, "active_original_image_ref", "session_id");
  try {
    const manifest = isDict(payload.attachments) ? payload.attachments.original_image : null;
    const direct = isDict(manifest) &&
        ["attached", "too_large", "failed"].includes(manifest.direct_upload_status as string)
      ? manifest
      : directOriginalResult("not_provided", imageSessionId);
    if (direct.status === "attached") original = direct;
    else {
      const fallback = await collectOriginalImage(ticketDir, fileRegistry, imageSessionId, sessionStore);
      if (fallback.status === "not_applicable" && originalImageExpected(context)) {
        fallback.status = "unavailable_after_cleanup";
      }
      original = fallback.status !== "attached" && (direct.status === "too_large" || direct.status === "failed")
        ? { ...direct, source_session_id: imageSessionId }
        : { ...fallback, direct_upload_status: direct.direct_upload_status ?? "not_provided" };
    }
    collected("original_image", original, {
      capture_source: original.capture_source, direct_upload_status: original.direct_upload_status,
    });
  } catch (error) {
    if (originalImageExpected(context)) original = failedOriginalImage(imageSessionId, errorName(error));
    crashed("Original-image collection crashed.", "original_image", error);
  }

  let final = emptyFinalArtifact();
  const finalSessionId = refField(context, "active_final_artifact_ref", "session_id");
  const artifactType = refField(context, "active_final_artifact_ref", "artifact_type");
  try {
    final = await collectFinalArtifact(
      ticketDir, fileRegistry, finalSessionId, artifactType,
      refField(context, "active_final_artifact_ref", "download_url"),
    );
    if (finalArtifactExpected(context) && final.status === "not_applicable") final.status = "expired_ttl";
    collected("final_artifact", final);
  } catch (error) {
    if (finalArtifactExpected(context)) {
      final = failedFinalArtifact(finalSessionId, artifactType, errorName(error));
    }
    crashed("Final-artifact collection crashed.", "final_artifact", error);
  }

  let lut = emptyLut();
  try {
    lut = await collectLut(ticketDir, context);
    collected("lut", lut);
  } catch (error) {
    const names = lutNamesFromContext(context);
    if (names.length > 0) {
      lut = failedLut(names[0], null, errorName(error));
      if (names.length > 1) lut.names = names;
    }
    crashed("LUT collection crashed.", "lut", error);
  }

  return { original_image: original, final_artifact: final, lut };
}

async function collectOriginalImage(
  ticketDir: TicketDir,
  fileRegistry: FileRegistry,
  sessionId: string | null,
  sessionStore: SessionStore | null,
): Promise<PyDict> {
  const missing = { ...emptyOriginalImage(), source_session_id: sessionId };
  if (!sessionId) return missing;

  const entry = pickOriginalImageEntry(await registryEntriesFor(fileRegistry, sessionId));
  if (entry) {
    const attached = await copyOriginalImage(ticketDir, entry.path, sessionId, "file_registry");
    if (attached !== null) return attached;
  }

  const imagePath: unknown = sessionStore?.get(sessionId)?.image_path;
  if (isNonEmptyString(imagePath) && pathSuffix(imagePath) !== "") {
    const attached = await copyOriginalImage(ticketDir, imagePath, sessionId, "session_store");
    if (attached !== null) return attached;
  }
  return { ...missing, status: "unavailable_after_cleanup" };
}

/** Copy an image from the engine's storage. Returns null if it is missing or not an image. */
async function copyOriginalImage(
  ticketDir: TicketDir,
  path: string,
  sessionId: string,
  captureSource: string,
): Promise<PyDict | null> {
  const suffix = pathSuffix(path).toLowerCase() || ".png";
  if (!IMAGE_EXTENSIONS.has(suffix)) return null;
  let data: File | null;
  try {
    data = await readFile(path);
  } catch (error) {
    // Not a path in the engine's storage, like a path outside TEMP_DIR.
    if (error instanceof OSError) return null;
    throw error;
  }
  if (data === null) return null;
  const filename = `original${suffix}`;
  let size: number;
  try {
    size = await ticketDir.writeAttachment(filename, data);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    if ((await readFile(path)) === null) return null;
    return failedOriginalImage(sessionId, error.name);
  }
  return {
    status: "attached",
    filename,
    size_bytes: size,
    mime_type: guessMime(filename),
    source_session_id: sessionId,
    capture_source: captureSource,
    direct_upload_status: "not_provided",
  };
}

/**
 * The download URL is used first, because it is the file that the user can currently download. Otherwise, use
 * the newest file of the session. A `disk_path` from the client is never read.
 */
async function collectFinalArtifact(
  ticketDir: TicketDir,
  fileRegistry: FileRegistry,
  sessionId: string | null,
  artifactType: string | null,
  downloadUrl: string | null,
): Promise<PyDict> {
  const base = { ...emptyFinalArtifact(), artifact_type: artifactType, source_session_id: sessionId };
  if (!sessionId && !downloadUrl) return base;
  if (downloadUrl) {
    const attached = await collectFinalArtifactFromDownloadUrl(
      ticketDir, fileRegistry, downloadUrl, artifactType, sessionId,
    );
    if (attached !== null) return attached;
  }
  const [entry, historyCount] = pickFinalArtifactEntry(await registryEntriesFor(fileRegistry, sessionId));
  const data = entry ? await readFile(entry.path) : null;
  if (entry && data !== null) {
    const suffix = pathSuffix(entry.path).toLowerCase() || ".3mf";
    return saveFinalArtifact(ticketDir, data, suffix, entry, artifactType, sessionId, historyCount);
  }
  return { ...base, status: "expired_ttl" };
}

async function collectLut(ticketDir: TicketDir, context: PyDict): Promise<PyDict> {
  const names = lutNamesFromContext(context);
  if (names.length === 0) return emptyLut();
  const items: PyDict[] = [];
  for (const [index, name] of names.entries()) {
    items.push(await collectSingleLut(ticketDir, name, names.length === 1 ? "lut" : `lut_${index + 1}`));
  }
  if (items.length === 1) return items[0];

  const complete = items.every(({ status }) => status === "attached" || status === "preset_reference_only");
  return {
    ...emptyLut(),
    status: complete ? "attached" : "partial",
    kind: "multiple",
    name: names[0],
    names,
    items,
    ...(complete ? {} : {
      error_type: "PartialLutCollection", error_message: "One or more LUTs could not be saved.",
    }),
  };
}

/** Copy one LUT without changes. This includes presets. */
async function collectSingleLut(ticketDir: TicketDir, name: string, filenamePrefix: string): Promise<PyDict> {
  if (!isLutNamePathSafe(name)) return failedLut(name, null, "InvalidLutName");
  const found = await findLutFile(name);
  if (found === null) return { ...emptyLut(), status: "unavailable", name };

  // Custom LUTs have a name that starts with "Custom", or are in a directory whose name contains "custom".
  const directories = pathParts(found.path).slice(1, -1);
  const isCustom = name.toLowerCase().startsWith("custom") ||
    directories.some((part) => part.toLowerCase().includes("custom"));
  const kind = isCustom ? "custom" : "preset";
  const filename = `${filenamePrefix}${pathSuffix(found.path).toLowerCase()}`;
  let size: number;
  try {
    size = await ticketDir.writeAttachment(filename, found.blob);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    return failedLut(name, kind, error.name, error.message);
  }
  return {
    status: "attached",
    kind,
    name,
    preset_relative_path: isCustom ? null : found.path,
    filename,
    size_bytes: size,
    metadata: {},
  };
}

// ---------------------------------------------------------------------------
// Attachment manifest checks
// ---------------------------------------------------------------------------

/** The file of a manifest section. If it is missing, the section is marked as failed. */
async function attachmentFile(
  ticketDir: TicketDir,
  attachment: PyDict,
  failureMessage: string,
): Promise<{ name: string; size: number } | null> {
  const { filename } = attachment;
  if (isNonEmptyString(filename)) {
    // The name must not contain a POSIX or Windows path.
    const isPlainName = !/[/\\]/.test(filename) && !/^.:/s.test(filename) && filename !== ".";
    const file = isPlainName ? await ticketDir.attachment(filename) : null;
    if (file !== null) return { name: filename, size: file.size };
  }
  Object.assign(attachment, {
    status: "failed", size_bytes: null, error_type: "AttachmentFileMissing", error_message: failureMessage,
  });
  return null;
}

function markInvalidManifest(attachment: PyDict): false {
  Object.assign(attachment, {
    status: "failed",
    filename: null,
    size_bytes: null,
    error_type: "InvalidAttachmentManifest",
    error_message: "Attachment manifest is invalid.",
  });
  return false;
}

function isSafePresetRelativePath(value: unknown): value is string {
  if (!isNonEmptyString(value) || value.includes("\\") || value.startsWith("/") || /^.:\//s.test(value)) return false;
  const parts = pathParts(value);
  return parts[0] === LUT_PRESET_DIR && !parts.includes("..") &&
    LUT_EXTENSIONS.includes(pathSuffix(value).toLowerCase());
}

function metadataIsValid(attachment: PyDict, textFields: readonly string[], size: number): boolean {
  if (attachment.size_bytes !== size || textFields.some((field) => !isNonEmptyString(attachment[field]))) {
    return markInvalidManifest(attachment);
  }
  return true;
}

async function presetLutManifestIsValid(attachment: PyDict): Promise<boolean> {
  const path = attachment.preset_relative_path;
  if (attachment.kind !== "preset" || !isNonEmptyString(attachment.name) || !isSafePresetRelativePath(path)) {
    return markInvalidManifest(attachment);
  }
  const file = await lutFile(pathParts(path).join("/"));
  return file === null ? markInvalidManifest(attachment) : metadataIsValid(attachment, [], file.blob.size);
}

async function originalImageIsComplete(ticketDir: TicketDir, original: PyDict): Promise<boolean> {
  if (original.status !== "attached") return false;
  const file = await attachmentFile(ticketDir, original, "Original image is missing from the ticket directory.");
  if (file === null) return false;
  if (original.mime_type !== guessMime(file.name)) return markInvalidManifest(original);
  return metadataIsValid(original, ["mime_type"], file.size);
}

async function finalArtifactIsComplete(ticketDir: TicketDir, final: PyDict): Promise<boolean> {
  if (final.status !== "attached") return false;
  const file = await attachmentFile(ticketDir, final, "Final artifact is missing from the ticket directory.");
  if (file === null) return false;
  const suffix = pathSuffix(file.name).toLowerCase();
  if (!FINAL_ARTIFACT_EXTENSIONS.has(suffix) || final.artifact_type !== suffix.slice(1)) {
    return markInvalidManifest(final);
  }
  return metadataIsValid(final, ["artifact_type"], file.size);
}

async function lutIsComplete(ticketDir: TicketDir, lut: PyDict): Promise<boolean> {
  if (lut.status === "preset_reference_only") return presetLutManifestIsValid(lut);
  if (lut.status !== "attached") return false;
  const file = await attachmentFile(ticketDir, lut, "LUT is missing from the ticket directory.");
  if (file === null) return false;
  if ((lut.kind !== "custom" && lut.kind !== "preset") ||
      !LUT_EXTENSIONS.includes(pathSuffix(file.name).toLowerCase())) {
    return markInvalidManifest(lut);
  }
  return metadataIsValid(lut, ["kind", "name"], file.size);
}

function attachmentSection(attachments: PyDict, key: string): PyDict {
  const value = attachments[key];
  if (isDict(value)) return value;
  const replacement: PyDict = {
    status: "failed",
    filename: null,
    error_type: "InvalidAttachmentManifest",
    error_message: "Attachment manifest is invalid.",
  };
  attachments[key] = replacement;
  return replacement;
}

/** Check that the expected files are saved and match the manifest. Sections with problems are updated. */
export async function criticalSyncAttachmentsComplete(payload: PyDict, ticketDir: TicketDir): Promise<boolean> {
  const context = isDict(payload.context) ? payload.context : {};
  if (!isDict(payload.attachments)) payload.attachments = {};
  const attachments = payload.attachments as PyDict;
  let complete = true;
  if (originalImageExpected(context)) {
    complete = (await originalImageIsComplete(ticketDir, attachmentSection(attachments, "original_image"))) && complete;
  }
  if (finalArtifactExpected(context)) {
    complete = (await finalArtifactIsComplete(ticketDir, attachmentSection(attachments, "final_artifact"))) && complete;
  }
  if (lutCriticalForFinalize(context)) {
    const lut = attachmentSection(attachments, "lut");
    const items: unknown[] = Array.isArray(lut.items) && lut.items.length > 0 ? lut.items : [lut];
    for (const item of items) complete = isDict(item) && (await lutIsComplete(ticketDir, item)) && complete;
  }
  return complete;
}

// ---------------------------------------------------------------------------
// Finalization and upload
// ---------------------------------------------------------------------------

export async function readTicket(ticketDir: TicketDir): Promise<unknown> {
  return pyJsonLoads(await ticketDir.readText("ticket.json"));
}

export function writeTicket(ticketDir: TicketDir, payload: unknown): Promise<void> {
  return ticketDir.writeText({ "ticket.json": dumpIndented(payload) });
}

/**
 * Try to upload a ticket again and return its updated content. A ticket that was uploaded is returned as it is.
 * A ticket whose assembly was interrupted is assembled again first. A ticket that is being assembled is not
 * changed.
 */
export function resubmitTicket(ticketDir: TicketDir, signal?: AbortSignal): Promise<unknown> {
  return withActiveTicket(ticketDir.name, async () => {
    if (pyGet(await readTicket(ticketDir), "assembly_status") === "interrupted") {
      await tryLock(`feedback-resume:${ticketDir.name}`, async () => {
        await finalizeTicket(ticketDir, signal);
        return true;
      });
      return readTicket(ticketDir);
    }
    return withTicketLock(ticketDir.name, async () => {
      const payload = await readTicket(ticketDir) as PyDict;
      const { submission } = payload;
      const status = isDict(submission) ? submission.status : null;
      if (
        status === "submitted" || status === "pending" ||
        (payload.assembly_status !== "done" && payload.assembly_status !== "partial_failed")
      ) return payload;
      payload.submission = await submitTicketDirectory(ticketDir, payload, signal);
      await writeTicket(ticketDir, payload);
      return payload;
    });
  });
}

/** `(entry or {}).get("status")`. */
const sectionStatus = (section: unknown): unknown => (pyBool(section) ? pyGet(section, "status") : null);

const asArray = (value: unknown): unknown[] => (pyBool(value) ? value as unknown[] : []);

async function assembleTicket(ticketDir: TicketDir, signal?: AbortSignal): Promise<void> {
  let payload: PyDict;
  try {
    payload = await readTicket(ticketDir) as PyDict;
  } catch (error) {
    if (error instanceof FileNotFoundError) return;
    throw error;
  }
  const ticketId = pyGet(payload, "ticket_id", "<unknown>") as string;
  log.info("Assembly started.", { event: "feedback_ticket_assembled_init", ticket_id: ticketId });
  if (!isDict(payload.context)) payload.context = {};
  const context = payload.context as PyDict;
  if (!isDict(payload.attachments)) payload.attachments = {};
  const attachments = payload.attachments as PyDict;

  const sessionFiles = pyBool(attachments.session_data) ? pyGet(attachments.session_data, "files") : [];
  let partial =
    [...asArray(attachments.source_files), ...asArray(sessionFiles)]
      .some((entry) => pyGet(entry, "status") === "failed") ||
    ["backend_diagnostics", "session_data", "backend_logs"]
      .some((kind) => sectionStatus(attachments[kind]) === "failed");

  const materialDirs = [...new Set([
    ...asArray(context.source_material_dir_names),
    ...(context.source_version === "material" ? asArray(context.selected_material_dir_names) : []),
  ])] as string[];
  if (materialDirs.length > 0) {
    try {
      const bundle = await packMaterials(materialDirs, ticketDir, "materials.zip", Number(materialsBundleTimeoutS()));
      const missingDirs = materialDirs.filter((name) => !bundle.included_dirs.includes(name));
      attachments.materials_bundle = { ...bundle, missing_dirs: missingDirs };
      if (missingDirs.length > 0) partial = true;
      if (bundle.status === "attached") {
        log.info("Materials bundle packed.", {
          event: "feedback_materials_bundle_packed_done", ticket_id: ticketId, entry_count: bundle.entry_count,
        });
      } else {
        partial = true;
        log.error("Materials bundle not attached.", {
          event: "feedback_materials_bundle_packed_failed",
          ticket_id: ticketId,
          error_type: "MaterialsBundleNotAttached",
          error_message: `status=${bundle.status}`,
        });
      }
    } catch (error) {
      partial = true;
      log.error("Materials bundle packing crashed.", {
        event: "feedback_materials_bundle_packed_failed",
        ticket_id: ticketId,
        error_type: errorName(error),
        error_message: errorMessage(error),
      });
    }
  }

  if (!(await criticalSyncAttachmentsComplete(payload, ticketDir))) partial = true;

  try {
    await ticketDir.writeText({
      "index.md": generateIndexMarkdown(ticketId, payload),
      "summary.txt": generateSummaryText(ticketId, payload),
    });
  } catch (error) {
    partial = true;
    log.error("Index / summary render failed.", {
      event: "feedback_ticket_assembled_failed",
      ticket_id: ticketId,
      error_type: errorName(error),
      error_message: errorMessage(error),
    });
  }

  // A failed upload does not make the ticket incomplete: the user can try again. The assembly status is set
  // before the upload, so that every attempt sends the same ticket.
  payload.assembly_status = partial ? "partial_failed" : "done";
  payload.submission = { status: "pending" };
  await writeTicket(ticketDir, payload);
  const submission = await withTicketLock(ticketId, async () => {
    const section = await submitTicketDirectory(ticketDir, payload, signal);
    payload.submission = section;
    await writeTicket(ticketDir, payload);
    return section;
  });
  log.info("Assembly finished.", {
    event: "feedback_ticket_assembled_done",
    ticket_id: ticketId,
    partial,
    submission_status: submission.status,
  });
}

/**
 * Background work after a report was saved: pack the materials, render the index and the summary, and upload
 * the ticket. A failed step makes the ticket `partial_failed`, and the other steps still run. This never throws.
 */
export async function finalizeTicket(ticketDir: TicketDir, signal?: AbortSignal): Promise<void> {
  try {
    await assembleTicket(ticketDir, signal);
  } catch (error) {
    log.error("finalize_ticket_async crashed.", {
      event: "feedback_ticket_assembled_failed",
      error_type: errorName(error),
      error_message: errorMessage(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Startup cleanup
// ---------------------------------------------------------------------------

/** `datetime.fromisoformat(value)` in milliseconds, or null. */
function parseReceivedCst(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:.(\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/s.exec(value);
  if (!match) return null;
  const [, date, time = "00:00", offset] = match;
  const parsed = Date.parse(`${date}T${time.replace(",", ".")}${offset ?? "Z"}`);
  if (Number.isNaN(parsed)) return null;
  if (offset === undefined) throw new PyTypeError("can't compare offset-naive and offset-aware datetimes");
  return parsed;
}

/** `now - timedelta(days=days)` in milliseconds, for a `now` in Beijing time. */
function subtractDays(now: Date, days: number | bigint): number {
  if (days > 0x7fffffff) throw new OverflowError("Python int too large to convert to C int");
  if (days > 999_999_999) throw new OverflowError(`days=${days}; must have magnitude <= 999999999`);
  const cutoff = now.getTime() - Number(days) * 24 * 60 * 60 * 1000;
  // Python has no local time before the year 1.
  if (cutoff + 8 * 60 * 60 * 1000 < Date.parse("0001-01-01T00:00:00Z")) {
    throw new OverflowError("date value out of range");
  }
  return cutoff;
}

/**
 * Remove large attachments of old tickets, and mark tickets whose assembly or upload was interrupted. Returns
 * how many tickets were marked as interrupted, and how many lost attachments.
 */
export async function runStartupCleanup(now = new Date()): Promise<{ interrupted: number; pruned: number }> {
  const counters = { interrupted: 0, pruned: 0 };
  if ((getEnv("LUMINA_FEEDBACK_STARTUP_CLEANUP") ?? "").toLowerCase() === "false") return counters;
  const ticketDirs = await listTicketDirs();
  if (ticketDirs.length === 0) return counters; // upstream: the directory does not exist
  // Same as the original code: with zero days the cutoff is "now", so every earlier ticket loses its attachments.
  const attachmentCutoff = subtractDays(now, ticketAttachmentTtlDays());
  const interruptedCutoff = now.getTime() - STARTUP_INTERRUPTED_AFTER_MINUTES * 60 * 1000;

  const active = await activeTicketIds();
  for (const ticketDir of ticketDirs) {
    if (active.has(ticketDir.name)) continue;
    try {
      // Another tab can start to work on this ticket now, so check and change it under its lock.
      await withTicketLock(ticketDir.name, async () => {
        if ((await activeTicketIds()).has(ticketDir.name)) return;
        await cleanUpTicket(ticketDir, attachmentCutoff, interruptedCutoff, counters);
      });
    } catch (error) {
      log.error("Startup cleanup failed for ticket.", {
        event: "feedback_startup_cleanup_failed",
        error_type: errorName(error),
        error_message: errorMessage(error),
        path: ticketDir.path,
      });
    }
  }
  return counters;
}

async function cleanUpTicket(
  ticketDir: TicketDir,
  attachmentCutoff: number,
  interruptedCutoff: number,
  counters: { interrupted: number; pruned: number },
): Promise<void> {
  let payload: unknown;
  try {
    payload = await readTicket(ticketDir);
  } catch (error) {
    if (error instanceof OSError || error instanceof JSONDecodeError) return;
    throw error;
  }
  if (!isDict(payload)) throw new AttributeError("ticket.json does not contain an object");
  const received = parseReceivedCst(payload.received_at_cst);
  if (received === null) return;
  let changed = false;

  const status = payload.assembly_status;
  if ((status === "pending" || status === "in_progress") && received < interruptedCutoff) {
    payload.assembly_status = "interrupted";
    changed = true;
    counters.interrupted += 1;
    log.warning("Ticket assembly interrupted; marking for follow-up.", {
      event: "feedback_ticket_assembly_interrupted",
      ticket_id: payload.ticket_id,
      error_type: "AssemblyInterrupted",
      error_message: "ticket.assembly_status was still pending/in_progress past the grace window",
      path: ticketDir.path,
    });
  }

  const { submission } = payload;
  if (isDict(submission) && submission.status === "pending" && received < interruptedCutoff) {
    Object.assign(submission, { status: "failed", error_type: "UploadInterrupted" });
    changed = true;
  }

  if (received < attachmentCutoff) {
    let removed = false;
    for (const name of await ticketDir.listAttachments()) {
      if (!BULKY_ATTACHMENTS.test(name)) continue;
      try {
        removed = (await ticketDir.removeAttachment(name)) || removed;
      } catch (error) {
        if (!(asOSError(error) instanceof OSError)) throw error;
      }
    }
    if (removed) counters.pruned += 1;
  }

  if (changed) await writeTicket(ticketDir, payload);
}

/** Startup task. Errors are only logged, so they never stop the app from starting. */
export function startFeedbackCleanup(): void {
  runStartupCleanup().catch((error: unknown) => {
    log.error("Feedback startup cleanup raised.", {
      event: "feedback_ticket_assembled_failed",
      error_type: errorName(error),
      error_message: errorMessage(error),
    });
  });
}
