// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/container.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Secure ZIP container I/O for `.lum` project revisions.
 *
 * `.lum` 工程修订的安全 ZIP 容器读写。
 *
 * Differences: paths are engine storage paths (engine/storage.ts). `writeProject` writes the target with the
 * storage writer, which has no rename; the package is checked with `readProject` before the target is written,
 * as the original checks its temporary file before `os.replace`. ZIP archives are written without ZIP64
 * (lib/zip.ts), so a package above 2 GiB raises LargeZipFile where the original writes ZIP64.
 */
import { Sha256 } from "../../api/feedback_sha256";
import {
  BadZipFile, FileNotFoundError, JSONDecodeError, KeyError, OSError, PyTypeError, UnicodeDecodeError,
  UnicodeEncodeError, ValueError,
} from "../../engine/errors";
import { newTempPath, openFileWriter, readFile, removeFile } from "../../engine/storage";
import { pyCasefold, pyLower } from "../../lib/py_builtins";
import { pyJsonDumps } from "../../lib/python_json";
import { decodeUtf8 } from "../../lib/utf8";
import { type ZipEntry, ZipReader, writeZip } from "../../lib/zip";
import { ZipBudgetError, preflightZipDirectory } from "../zip_budget";
import {
  ProjectFormatError, ProjectResourceLimitError, ProjectSecurityError, ProjectValidationError,
} from "./errors";
import {
  AssetBlob, PROJECT_CONTAINER_VERSION, PROJECT_FORMAT, PROJECT_SCHEMA_VERSION, ProjectSnapshot, WorkflowDocument,
  dictGet, getItem, isDict, isPyInt, pyEq, pyLen, projectJsonLoads,
} from "./schema";

/** Bounded package-reading limits. / 工程包读取资源上限。 */
export class ProjectLimits {
  readonly max_archive_bytes: number = 512 * 1024 * 1024;
  readonly max_entries: number = 4096;
  readonly max_member_bytes: number = 256 * 1024 * 1024;
  readonly max_total_uncompressed_bytes: number = 1024 * 1024 * 1024;
  readonly max_json_bytes: number = 32 * 1024 * 1024;
  readonly max_thumbnail_pixels: number = 16 * 1024 * 1024;

  constructor(fields: Partial<ProjectLimits> = {}) {
    Object.assign(this, fields);
  }
}

/** The first lone surrogate of a string, or -1 (as a code point index). */
function loneSurrogate(text: string): number {
  let index = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return index;
    index++;
  }
  return -1;
}

export function canonicalJsonBytes(value: unknown): Uint8Array {
  try {
    const text = pyJsonDumps(value, { ensureAscii: false, sortKeys: true, separators: [",", ":"], allowNan: false });
    const surrogate = loneSurrogate(text);
    if (surrogate >= 0) throw new UnicodeEncodeError("utf-8", text, surrogate, surrogate + 1, "surrogates not allowed");
    return new TextEncoder().encode(text);
  } catch (exc) {
    if (exc instanceof PyTypeError || exc instanceof ValueError) {
      throw new ProjectFormatError("project JSON is not canonicalizable", { cause: exc });
    }
    throw exc;
  }
}

/** `posixpath.normpath`. */
function normpath(path: string): string {
  if (path === "") return ".";
  const initialSlashes = path.startsWith("//") && !path.startsWith("///") ? 2 : path.startsWith("/") ? 1 : 0;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== ".." || (!initialSlashes && parts.length === 0) || parts.at(-1) === "..") parts.push(part);
    else if (parts.length > 0) parts.pop();
  }
  return "/".repeat(initialSlashes) + parts.join("/") || ".";
}

function normalizedMemberName(name: string): string {
  if (!name || name.includes("\\") || name.includes("\x00")) {
    throw new ProjectSecurityError("project ZIP member name is invalid");
  }
  if (name.startsWith("/")) throw new ProjectSecurityError("project ZIP member path must be relative");
  if (pyLen(name) >= 2 && Array.from(name)[1] === ":") {
    throw new ProjectSecurityError("project ZIP member path must not have a drive");
  }
  const parts = name.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new ProjectSecurityError("project ZIP member path is not normalized");
  }
  if (normpath(name) !== name) throw new ProjectSecurityError("project ZIP member path is not normalized");
  return pyCasefold(name.normalize("NFC"));
}

function validateZipMembers(archive: ZipReader, packageSize: number, limits: ProjectLimits): Map<string, string> {
  if (packageSize > limits.max_archive_bytes) {
    throw new ProjectResourceLimitError("project ZIP exceeds compressed size limit");
  }
  const infos = archive.entries;
  if (infos.length > limits.max_entries) throw new ProjectResourceLimitError("project ZIP has too many entries");
  const seen = new Map<string, string>();
  let totalSize = 0;
  for (const info of infos) {
    const normalized = normalizedMemberName(info.name);
    if (seen.has(normalized)) {
      throw new ProjectSecurityError(`project ZIP has duplicate normalized member: ${info.name}`);
    }
    seen.set(normalized, info.name);
    if (info.isDir || info.name.endsWith("/")) {
      throw new ProjectSecurityError("project ZIP directories are not supported");
    }
    if (info.createSystem === 3 && ((info.externalAttr >>> 16) & 0o170000) === 0o120000) {
      throw new ProjectSecurityError("project ZIP symlinks are not supported");
    }
    if (info.size > limits.max_member_bytes) {
      throw new ProjectResourceLimitError(`project ZIP member exceeds size limit: ${info.name}`);
    }
    totalSize += info.size;
    if (totalSize > limits.max_total_uncompressed_bytes) {
      throw new ProjectResourceLimitError("project ZIP exceeds total uncompressed size limit");
    }
  }
  return seen;
}

function readJson(archive: ZipReader, member: string, limits: ProjectLimits): Map<string, unknown> {
  let data: Uint8Array;
  try {
    data = archive.read(member);
  } catch (exc) {
    if (exc instanceof KeyError) throw new ProjectFormatError(`project ZIP is missing ${member}`, { cause: exc });
    throw exc;
  }
  if (data.length > limits.max_json_bytes) {
    throw new ProjectResourceLimitError(`project JSON exceeds size limit: ${member}`);
  }
  let value: unknown;
  try {
    value = projectJsonLoads(decodeUtf8(data));
  } catch (exc) {
    if (exc instanceof UnicodeDecodeError || exc instanceof JSONDecodeError) {
      throw new ProjectFormatError(`project JSON is invalid: ${member}`, { cause: exc });
    }
    throw exc;
  }
  if (!isDict(value)) throw new ProjectFormatError(`project JSON must be an object: ${member}`);
  return value;
}

function readMember(archive: ZipReader, path: string, limits: ProjectLimits): Uint8Array {
  const info: ZipEntry | undefined = archive.get(path);
  if (info === undefined) {
    throw new ProjectFormatError(`project ZIP is missing ${path}`, {
      cause: new KeyError(`There is no item named ${new KeyError(path).message} in the archive`),
    });
  }
  if (info.size > limits.max_member_bytes) throw new ProjectResourceLimitError(`project member exceeds size limit: ${path}`);
  const data = archive.read(path);
  if (data.length > limits.max_member_bytes) {
    throw new ProjectResourceLimitError(`project member exceeds size limit: ${path}`);
  }
  return data;
}

function stringList(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
    throw new ProjectFormatError(`${fieldName} must be a list of non-empty strings`);
  }
  return value as string[];
}

function sha256Field(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || pyLen(value) !== 64) {
    throw new ProjectFormatError(`${fieldName} must be a SHA-256 hex digest`);
  }
  const normalized = pyLower(value);
  if (Array.from(normalized).some((character) => !"0123456789abcdef".includes(character))) {
    throw new ProjectFormatError(`${fieldName} must be a SHA-256 hex digest`);
  }
  return normalized;
}

function resourcePath(role: string, sha256: string): string {
  if (role !== "asset" && role !== "resource") throw new ProjectFormatError("resource role is invalid");
  return `${role === "resource" ? "resources" : "assets"}/${sha256}`;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function validateThumbnailPng(data: Uint8Array, maxPixels: number): void {
  if (
    data.length < 24 || PNG_SIGNATURE.some((byte, index) => data[index] !== byte) ||
    String.fromCharCode(...data.subarray(12, 16)) !== "IHDR"
  ) {
    throw new ProjectFormatError("project thumbnail is not a valid PNG");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = BigInt(view.getUint32(16));
  const height = BigInt(view.getUint32(20));
  if (width <= 0n || height <= 0n) throw new ProjectFormatError("project thumbnail dimensions are invalid");
  if (width * height > BigInt(maxPixels)) {
    throw new ProjectResourceLimitError("project thumbnail exceeds decoded pixel limit");
  }
}

/** `time.localtime()[:6]`, the time zipfile.writestr() stores. */
function localDateTime(): [number, number, number, number, number, number] {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()];
}

export function buildProjectBytes(snapshot: ProjectSnapshot): Uint8Array {
  snapshot.validate();
  if (snapshot.thumbnail !== null) validateThumbnailPng(snapshot.thumbnail.data, new ProjectLimits().max_thumbnail_pixels);
  const manifest = snapshot.manifestDict();
  const project = snapshot.projectDict();
  const dateTime = localDateTime();
  const entries: { name: string; data: Uint8Array; dateTime: typeof dateTime }[] = [];
  const write = (name: string, data: Uint8Array) => entries.push({ name, data, dateTime });
  write("manifest.json", canonicalJsonBytes(manifest));
  write("project.json", canonicalJsonBytes(project));
  for (const document of snapshot.documents) {
    write(`documents/${document.document_id}.json`, canonicalJsonBytes(document.toDict()));
  }
  const writtenPaths = new Set<string>();
  for (const asset of snapshot.assets.values()) {
    const prefix = asset.role === "resource" ? "resources" : "assets";
    const path = `${prefix}/${asset.sha256}`;
    if (writtenPaths.has(path)) continue;
    write(path, asset.data);
    writtenPaths.add(path);
  }
  if (snapshot.thumbnail !== null) write("preview/thumbnail.png", snapshot.thumbnail.data);
  return writeZip(entries);
}

const isMetadataError = (exc: unknown) =>
  exc instanceof KeyError || exc instanceof PyTypeError || exc instanceof ValueError || exc instanceof ProjectValidationError;

function readFromBytes(data: Uint8Array, limits: ProjectLimits): ProjectSnapshot {
  if (data.length > limits.max_archive_bytes) {
    throw new ProjectResourceLimitError("project ZIP exceeds compressed size limit");
  }
  let archive: ZipReader;
  try {
    archive = new ZipReader(data);
  } catch (exc) {
    if (exc instanceof BadZipFile || exc instanceof OSError) {
      throw new ProjectFormatError("project ZIP is invalid", { cause: exc });
    }
    throw exc;
  }
  validateZipMembers(archive, data.length, limits);
  const manifest = readJson(archive, "manifest.json", limits);
  const project = readJson(archive, "project.json", limits);
  if (
    !pyEq(dictGet(manifest, "format"), PROJECT_FORMAT) ||
    !pyEq(dictGet(manifest, "containerVersion"), PROJECT_CONTAINER_VERSION) ||
    !pyEq(dictGet(manifest, "schemaVersion"), PROJECT_SCHEMA_VERSION)
  ) {
    throw new ProjectFormatError("unsupported lumina-project manifest");
  }
  if (
    !pyEq(dictGet(project, "projectId"), dictGet(manifest, "projectId")) ||
    !pyEq(dictGet(project, "revisionId"), dictGet(manifest, "revisionId"))
  ) {
    throw new ProjectFormatError("manifest and project identities disagree");
  }

  const rawDocumentDescriptors = dictGet(manifest, "documents");
  if (!Array.isArray(rawDocumentDescriptors) || rawDocumentDescriptors.length === 0) {
    throw new ProjectFormatError("manifest documents are missing");
  }
  const documents: WorkflowDocument[] = [];
  const documentIds = new Set<string>();
  for (const descriptor of rawDocumentDescriptors) {
    if (!isDict(descriptor)) throw new ProjectFormatError("document descriptor must be an object");
    const documentId = dictGet(descriptor, "documentId");
    const kind = dictGet(descriptor, "kind");
    const schemaVersion = dictGet(descriptor, "schemaVersion");
    const path = dictGet(descriptor, "path");
    if (
      typeof documentId !== "string" || typeof kind !== "string" || !isPyInt(schemaVersion) ||
      typeof schemaVersion === "boolean" || Number(schemaVersion) < 1 || typeof path !== "string"
    ) {
      throw new ProjectFormatError("document descriptor is incomplete");
    }
    if (documentIds.has(documentId)) throw new ProjectFormatError("duplicate document descriptor");
    documentIds.add(documentId);
    const expectedPath = `documents/${documentId}.json`;
    if (path !== expectedPath) throw new ProjectSecurityError("document path is not canonical");
    const rawDocument = readJson(archive, path, limits);
    const inputRevisionIds = dictGet(rawDocument, "inputRevisionIds", []);
    const resourceRefs = dictGet(rawDocument, "resourceRefs", []);
    const requiredCapabilities = dictGet(rawDocument, "requiredCapabilities", []);
    if (!Array.isArray(inputRevisionIds)) throw new ProjectFormatError("document inputRevisionIds must be a list");
    if (!Array.isArray(resourceRefs)) throw new ProjectFormatError("document resourceRefs must be a list");
    if (!Array.isArray(requiredCapabilities)) {
      throw new ProjectFormatError("document requiredCapabilities must be a list");
    }
    if (
      !pyEq(dictGet(rawDocument, "documentId"), documentId) || !pyEq(dictGet(rawDocument, "kind"), kind) ||
      !pyEq(dictGet(rawDocument, "schemaVersion"), schemaVersion)
    ) {
      throw new ProjectFormatError(`document descriptor does not match payload: ${documentId}`);
    }
    try {
      documents.push(new WorkflowDocument({
        document_id: getItem(rawDocument, "documentId"),
        kind: getItem(rawDocument, "kind"),
        schema_version: getItem(rawDocument, "schemaVersion"),
        payload: getItem(rawDocument, "payload"),
        input_revision_ids: inputRevisionIds,
        resource_refs: resourceRefs,
        required_capabilities: requiredCapabilities,
      }));
    } catch (exc) {
      if (isMetadataError(exc)) throw new ProjectFormatError(`invalid document: ${documentId}`, { cause: exc });
      throw exc;
    }
  }

  const rawResourceDescriptors = dictGet(manifest, "resources");
  if (!Array.isArray(rawResourceDescriptors)) throw new ProjectFormatError("manifest resources are missing");
  const assets = new Map<string, AssetBlob>();
  const resourceIds = new Set<string>();
  for (const descriptor of rawResourceDescriptors) {
    if (!isDict(descriptor)) throw new ProjectFormatError("resource descriptor must be an object");
    let assetId: unknown, path: unknown, expectedHash: unknown, mediaType: unknown, role: unknown, byteSize: unknown;
    try {
      assetId = getItem(descriptor, "assetId");
      path = getItem(descriptor, "path");
      expectedHash = getItem(descriptor, "sha256");
      mediaType = getItem(descriptor, "mediaType");
      role = getItem(descriptor, "role");
      byteSize = getItem(descriptor, "byteSize");
    } catch (exc) {
      if (exc instanceof KeyError) throw new ProjectFormatError("resource descriptor is incomplete", { cause: exc });
      throw exc;
    }
    if (typeof assetId !== "string" || !assetId || resourceIds.has(assetId)) {
      throw new ProjectFormatError("resource identity is invalid or duplicated");
    }
    resourceIds.add(assetId);
    if (typeof role !== "string") throw new ProjectFormatError("resource role is invalid");
    const normalizedHash = sha256Field(expectedHash, `resource ${assetId} sha256`);
    const expectedPath = resourcePath(role, normalizedHash);
    if (!pyEq(path, expectedPath)) throw new ProjectSecurityError(`resource path is not canonical: ${assetId}`);
    if (!isPyInt(byteSize) || typeof byteSize === "boolean" || Number(byteSize) < 0) {
      throw new ProjectFormatError(`resource byteSize is invalid: ${assetId}`);
    }
    if (typeof mediaType !== "string" || !mediaType) {
      throw new ProjectFormatError(`resource mediaType is invalid: ${assetId}`);
    }
    const filename = dictGet(descriptor, "filename");
    if (
      filename !== null &&
      (typeof filename !== "string" || !filename || filename.includes("/") || filename.includes("\\"))
    ) {
      throw new ProjectFormatError(`resource filename is invalid: ${assetId}`);
    }
    const data = readMember(archive, expectedPath, limits);
    if (sha256Hex(data) !== normalizedHash) throw new ProjectFormatError(`resource checksum mismatch: ${assetId}`);
    if (!pyEq(byteSize, data.length)) throw new ProjectFormatError(`resource byte size mismatch: ${assetId}`);
    try {
      assets.set(assetId, new AssetBlob({ asset_id: assetId, data, media_type: mediaType, filename, role }));
    } catch (exc) {
      if (exc instanceof ProjectValidationError) {
        throw new ProjectFormatError(`invalid resource: ${assetId}`, { cause: exc });
      }
      throw exc;
    }
  }

  let thumbnail: AssetBlob | null = null;
  const thumbnailDescriptor = dictGet(manifest, "thumbnail");
  if (thumbnailDescriptor !== null) {
    if (!isDict(thumbnailDescriptor)) throw new ProjectFormatError("thumbnail descriptor must be an object");
    const thumbnailPath = dictGet(thumbnailDescriptor, "path");
    const thumbnailHash = sha256Field(dictGet(thumbnailDescriptor, "sha256"), "thumbnail sha256");
    if (thumbnailPath !== "preview/thumbnail.png") throw new ProjectSecurityError("thumbnail path is not canonical");
    const thumbnailSize = dictGet(thumbnailDescriptor, "byteSize");
    const thumbnailMediaType = dictGet(thumbnailDescriptor, "mediaType");
    if (
      !isPyInt(thumbnailSize) || typeof thumbnailSize === "boolean" || Number(thumbnailSize) < 0 ||
      typeof thumbnailMediaType !== "string" || !thumbnailMediaType
    ) {
      throw new ProjectFormatError("thumbnail descriptor is invalid");
    }
    const thumbnailData = readMember(archive, thumbnailPath, limits);
    if (sha256Hex(thumbnailData) !== thumbnailHash) throw new ProjectFormatError("thumbnail checksum mismatch");
    if (!pyEq(thumbnailData.length, thumbnailSize)) throw new ProjectFormatError("thumbnail byte size mismatch");
    if (pyLower(thumbnailMediaType) !== "image/png") throw new ProjectFormatError("project thumbnail must use image/png");
    validateThumbnailPng(thumbnailData, limits.max_thumbnail_pixels);
    thumbnail = new AssetBlob({
      asset_id: "thumbnail", data: thumbnailData, media_type: thumbnailMediaType, role: "resource",
    });
  }

  try {
    const workflowKinds = stringList(dictGet(manifest, "workflowKinds"), "manifest workflowKinds");
    const requiredCapabilities = stringList(dictGet(manifest, "requiredCapabilities", []), "manifest requiredCapabilities");
    const degradedFields = stringList(dictGet(manifest, "degradedFields", []), "manifest degradedFields");
    const warnings = stringList(dictGet(manifest, "warnings", []), "manifest warnings");
    const manifestDocumentIds = rawDocumentDescriptors.map((descriptor) => getItem(descriptor as Map<string, unknown>, "documentId"));
    if (!pyEq(dictGet(project, "documentIds"), manifestDocumentIds)) {
      throw new ProjectFormatError("project document index is inconsistent");
    }
    if (!pyEq(dictGet(project, "resourceRefs"), [...assets.keys()])) {
      throw new ProjectFormatError("project resource index is inconsistent");
    }
    const snapshot = new ProjectSnapshot({
      project_id: getItem(manifest, "projectId"),
      revision_id: getItem(manifest, "revisionId"),
      name: getItem(manifest, "name"),
      workflow_kinds: [...workflowKinds],
      entry_document_id: getItem(manifest, "entryDocumentId"),
      documents,
      assets,
      thumbnail,
      created_at: getItem(manifest, "createdAt"),
      modified_at: getItem(manifest, "modifiedAt"),
      source_project_id: dictGet(project, "sourceProjectId"),
      source_revision_id: dictGet(project, "sourceRevisionId"),
      required_capabilities: [...requiredCapabilities],
      degraded_fields: [...degradedFields],
      warnings: [...warnings],
    });
    snapshot.validate();
    return snapshot;
  } catch (exc) {
    if (isMetadataError(exc)) throw new ProjectFormatError("project metadata is invalid", { cause: exc });
    throw exc;
  }
}

/** `hashlib.sha256(data).hexdigest()`. */
function sha256Hex(data: Uint8Array): string {
  return new Sha256().update(data).hexdigest();
}

/**
 * Read and validate a project from bytes or a file in engine storage.
 *
 * 从字节或本地文件读取并校验工程。
 */
export async function readProject(
  source: string | Uint8Array,
  options: { limits?: ProjectLimits | null } = {},
): Promise<ProjectSnapshot> {
  const activeLimits = options.limits ?? new ProjectLimits();
  let data: Uint8Array;
  if (typeof source === "string") {
    try {
      const file = await readFile(source);
      if (file === null) throw new FileNotFoundError(2, "No such file or directory", source);
      if (file.size > activeLimits.max_archive_bytes) {
        throw new ProjectResourceLimitError("project ZIP exceeds compressed size limit");
      }
      data = new Uint8Array(await file.arrayBuffer());
    } catch (exc) {
      if (exc instanceof OSError) throw new ProjectFormatError("project file cannot be read", { cause: exc });
      throw exc;
    }
  } else {
    data = source;
  }
  if (data.length <= activeLimits.max_archive_bytes) await checkDirectory(data, activeLimits);
  return readFromBytes(data, activeLimits);
}

/** Check the number of entries before all of them are read. `readFromBytes` reports packages that are not ZIP files. */
async function checkDirectory(data: Uint8Array, limits: ProjectLimits): Promise<void> {
  try {
    await preflightZipDirectory(data as Uint8Array<ArrayBuffer>, limits.max_entries);
  } catch (exc) {
    if (exc instanceof ZipBudgetError) throw new ProjectResourceLimitError("project ZIP has too many entries");
    if (!(exc instanceof BadZipFile)) throw exc;
  }
}

/**
 * Write a validated project. The package is built and read back before the target is written.
 *
 * 在同目录通过临时文件和原子替换写入已校验工程。
 */
export async function writeProject(path: string, snapshot: ProjectSnapshot): Promise<void> {
  const packageBytes = buildProjectBytes(snapshot);
  const temporary = newTempPath(".tmp");
  try {
    const writer = await openFileWriter(temporary);
    writer.write(packageBytes as Uint8Array<ArrayBuffer>);
    await writer.close();
    await readProject(temporary);
    const target = await openFileWriter(path);
    try {
      target.write(packageBytes as Uint8Array<ArrayBuffer>);
    } catch (exc) {
      await target.abort();
      throw exc;
    }
    await target.close();
  } finally {
    await removeFile(temporary);
  }
}
