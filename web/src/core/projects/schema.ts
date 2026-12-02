// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/schema.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Versioned domain model for the editable lumina-project format.
 *
 * 可编辑 lumina-project 格式的版本化领域模型。
 *
 * JSON values are Python's `json.loads` values: dicts are `Map`s (key order and duplicate keys as in Python),
 * integers are integral numbers or bigints, floats are other numbers or {@link PyFloat}. Values that the original
 * does not check keep any JSON type (`unknown`), and later checks see them as Python would.
 */
import { Sha256 } from "../../api/feedback_sha256";
import { AttributeError, KeyError, PyTypeError } from "../../engine/errors";
import { pyBool, pyLower, pyRepr, pyTypeName } from "../../lib/py_builtins";
import { type JsonValue, PyFloat, compareCodePoints, pyJsonLoads } from "../../lib/python_json";
import { ProjectValidationError } from "./errors";

export const PROJECT_FORMAT = "lumina-project";
export const PROJECT_CONTAINER_VERSION = 1;
export const PROJECT_SCHEMA_VERSION = 1;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_RUNTIME_KEYS = new Set([
  "sessionId", "session_id", "fileId", "file_id", "previewUrl", "preview_url", "modelUrl", "model_url",
  "downloadUrl", "download_url", "localPath", "local_path", "machineIp", "machine_ip", "accessToken",
  "access_token", "command", "commands", "commandLine", "executable", "download", "downloadUrl", "externalUrl",
  "script",
]);
const MAX_JSON_DEPTH = 32;
/** `re.compile(rb"…", re.IGNORECASE)` on bytes: ASCII case folding, `\s` and `\b` of bytes patterns. */
const SVG_UNSAFE =
  /<[ \t\n\r\f\v]*script(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])on[a-z0-9_-]+[ \t\n\r\f\v]*=|(?:href|src|action)[ \t\n\r\f\v]*=[ \t\n\r\f\v]*['"](?:https?:|file:|javascript:|\/\/)|@import[ \t\n\r\f\v]+url\(/i;

// ---------------------------------------------------------------- Python value helpers

/** A JSON value as `json.loads` returns it, with dicts as Maps. */
export type ProjectJson = null | boolean | number | bigint | string | PyFloat | ProjectJson[] | Map<string, ProjectJson>;

/** `json.loads(text)` with dicts as Maps. Errors are Python's (JSONDecodeError, RecursionError, ValueError). */
export function projectJsonLoads(text: string): ProjectJson {
  return pyJsonLoads(text, { objectPairsHook: (pairs) => new Map(pairs) as unknown as JsonValue }) as ProjectJson;
}

export const isDict = (value: unknown): value is Map<string, unknown> => value instanceof Map;
export const isStr = (value: unknown): value is string => typeof value === "string";

/** `isinstance(value, int)` (bool is an int). */
export function isPyInt(value: unknown): value is number | bigint | boolean {
  return typeof value === "boolean" || typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));
}

/** `isinstance(value, float)`. */
export function isPyFloat(value: unknown): value is number | PyFloat {
  return value instanceof PyFloat || (typeof value === "number" && !Number.isInteger(value));
}

function numberOf(value: unknown): number | bigint | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "bigint") return value;
  if (value instanceof PyFloat) return value.value;
  return null;
}

/** Python `==` for JSON values (`1 == 1.0 == True`, dicts without order). */
export function pyEq(left: unknown, right: unknown): boolean {
  const a = numberOf(left);
  const b = numberOf(right);
  if (a !== null || b !== null) {
    if (a === null || b === null) return false;
    if (typeof a === "bigint" || typeof b === "bigint") {
      const x = typeof a === "bigint" ? a : Number.isInteger(a) ? BigInt(a) : null;
      const y = typeof b === "bigint" ? b : Number.isInteger(b) ? BigInt(b) : null;
      return x !== null && y !== null && x === y;
    }
    return a === b;
  }
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left ?? null) === (right ?? null);
  }
  if (typeof left === "string" || typeof right === "string") return left === right;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => pyEq(item, right[index]));
  }
  if (left instanceof Map && right instanceof Map) {
    if (left.size !== right.size) return false;
    for (const [key, item] of left) if (!right.has(key) || !pyEq(item, right.get(key))) return false;
    return true;
  }
  return left === right;
}

/** `len(value)`: code points for strings. */
export function pyLen(value: unknown): number {
  if (typeof value === "string") return Array.from(value).length;
  if (Array.isArray(value)) return value.length;
  if (value instanceof Map) return value.size;
  throw new PyTypeError(`object of type '${pyTypeName(value)}' has no len()`);
}

/** `needle in haystack` for a string needle. */
export function pyContains(haystack: unknown, needle: string): boolean {
  if (typeof haystack === "string") return haystack.includes(needle);
  if (Array.isArray(haystack)) return haystack.some((item) => pyEq(item, needle));
  if (haystack instanceof Map) return haystack.has(needle);
  throw new PyTypeError(`argument of type '${pyTypeName(haystack)}' is not iterable`);
}

/** `str.lower()` of a value that must be a string. */
export function pyStrLower(value: unknown): string {
  if (typeof value !== "string") throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'lower'`);
  return pyLower(value);
}

/** `value in some_set`: Python's TypeError for unhashable values. */
export function pyInSet(set: ReadonlySet<unknown>, value: unknown): boolean {
  if (Array.isArray(value) || value instanceof Map) throw new PyTypeError(`unhashable type: '${pyTypeName(value)}'`);
  if (typeof value === "string") return set.has(value);
  for (const item of set) if (pyEq(item, value)) return true;
  return false;
}

/** `mapping[key]` of a dict: KeyError when missing. */
export function getItem(mapping: Map<string, unknown>, key: string): unknown {
  if (!mapping.has(key)) throw new KeyError(key);
  return mapping.get(key);
}

/** `mapping.get(key, fallback)`. */
export function dictGet(mapping: Map<string, unknown>, key: string, fallback: unknown = null): unknown {
  return mapping.has(key) ? mapping.get(key) : fallback;
}

// ---------------------------------------------------------------- schema

/** Return an ISO-8601 UTC timestamp. / 返回 ISO-8601 UTC 时间戳。 */
export function utcNow(): string {
  return new Date().toISOString();
}

/** Return a stable project/document identity. / 返回稳定的工程/文档身份。 */
export function newIdentity(): string {
  return crypto.randomUUID();
}

function validateJsonValue(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) throw new ProjectValidationError("project payload exceeds JSON nesting limit");
  if (value === null || typeof value === "string" || isPyInt(value)) return;
  if (isPyFloat(value)) {
    if (!Number.isFinite(value instanceof PyFloat ? value.value : value)) {
      throw new ProjectValidationError("project payload contains a non-finite number");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) validateJsonValue(item, depth + 1);
    return;
  }
  if (value instanceof Map) {
    for (const [key, item] of value) {
      if (typeof key !== "string") throw new ProjectValidationError("project payload keys must be strings");
      if (FORBIDDEN_RUNTIME_KEYS.has(key)) {
        throw new ProjectValidationError(`runtime-only field is not project data: ${key}`);
      }
      validateJsonValue(item, depth + 1);
    }
    return;
  }
  throw new ProjectValidationError(`project payload contains unsupported value type: ${pyTypeName(value)}`);
}

function validateIdentity(value: unknown, fieldName: string): void {
  if (typeof value !== "string" || !SAFE_ID.test(value)) {
    throw new ProjectValidationError(`${fieldName} is not a valid project identity`);
  }
}

function latin1(data: Uint8Array): string {
  let text = "";
  for (let start = 0; start < data.length; start += 0x8000) {
    text += String.fromCharCode(...data.subarray(start, start + 0x8000));
  }
  return text;
}

export interface AssetBlobFields {
  asset_id: unknown;
  data: Uint8Array;
  media_type: string;
  filename?: unknown;
  role?: unknown;
}

/** A content-addressed project asset. / 工程中的内容寻址资源。 */
export class AssetBlob {
  readonly asset_id: string;
  readonly data: Uint8Array;
  readonly media_type: string;
  readonly filename: string | null;
  readonly role: string;
  #sha256: string | null = null;

  constructor(fields: AssetBlobFields) {
    this.asset_id = fields.asset_id as string;
    this.data = fields.data;
    this.media_type = fields.media_type;
    this.filename = (fields.filename ?? null) as string | null;
    this.role = (fields.role ?? "asset") as string;
    validateIdentity(this.asset_id, "asset_id");
    if (!(this.data instanceof Uint8Array)) throw new ProjectValidationError("asset data must be bytes");
    if (!pyBool(this.media_type) || !pyContains(this.media_type, "/")) {
      throw new ProjectValidationError("asset media_type is invalid");
    }
    if (this.role !== "asset" && this.role !== "resource") {
      throw new ProjectValidationError("asset role must be asset or resource");
    }
    if (this.filename !== null && (!pyBool(this.filename) || pyContains(this.filename, "/") || pyContains(this.filename, "\\"))) {
      throw new ProjectValidationError("asset filename must be a plain filename");
    }
    if (
      (pyStrLower(this.media_type) === "image/svg+xml" || (this.filename !== null && pyStrLower(this.filename).endsWith(".svg"))) &&
      SVG_UNSAFE.test(latin1(this.data))
    ) {
      throw new ProjectValidationError("SVG assets must not contain scripts or external references");
    }
  }

  get sha256(): string {
    this.#sha256 ??= new Sha256().update(this.data).hexdigest();
    return this.#sha256;
  }
}

export interface WorkflowDocumentFields {
  document_id: unknown;
  kind: unknown;
  schema_version: unknown;
  payload: unknown;
  input_revision_ids?: readonly unknown[];
  resource_refs?: readonly unknown[];
  required_capabilities?: readonly unknown[];
}

/** One versioned editable workflow document. / 一个版本化、可继续编辑的工作流文档。 */
export class WorkflowDocument {
  readonly document_id: string;
  readonly kind: string;
  readonly schema_version: number | bigint | boolean;
  readonly payload: Map<string, unknown>;
  readonly input_revision_ids: readonly string[];
  readonly resource_refs: readonly string[];
  readonly required_capabilities: readonly string[];

  constructor(fields: WorkflowDocumentFields) {
    this.document_id = fields.document_id as string;
    this.kind = fields.kind as string;
    this.schema_version = fields.schema_version as number;
    this.payload = fields.payload as Map<string, unknown>;
    this.input_revision_ids = [...(fields.input_revision_ids ?? [])] as string[];
    this.resource_refs = [...(fields.resource_refs ?? [])] as string[];
    this.required_capabilities = [...(fields.required_capabilities ?? [])] as string[];
    this.postInit();
  }

  /** `__post_init__`: also re-run by ProjectSnapshot.validate(). */
  postInit(): void {
    validateIdentity(this.document_id, "document_id");
    if (!pyBool(this.kind) || typeof this.kind !== "string") throw new ProjectValidationError("document kind is required");
    if (!isPyInt(this.schema_version) || Number(this.schema_version) < 1) {
      throw new ProjectValidationError("document schema_version must be positive");
    }
    if (!(this.payload instanceof Map)) throw new ProjectValidationError("document payload must be an object");
    validateJsonValue(this.payload);
    for (const revisionId of this.input_revision_ids) validateIdentity(revisionId, "input_revision_id");
    for (const assetId of this.resource_refs) validateIdentity(assetId, "resource_ref");
    for (const capability of this.required_capabilities) {
      if (typeof capability !== "string" || !capability) {
        throw new ProjectValidationError("required capabilities must be non-empty strings");
      }
    }
  }

  toDict(): Map<string, unknown> {
    return new Map<string, unknown>([
      ["documentId", this.document_id],
      ["kind", this.kind],
      ["schemaVersion", this.schema_version],
      ["payload", this.payload],
      ["inputRevisionIds", [...this.input_revision_ids]],
      ["resourceRefs", [...this.resource_refs]],
      ["requiredCapabilities", [...this.required_capabilities]],
    ]);
  }
}

export interface ProjectSnapshotFields {
  project_id: unknown;
  revision_id: unknown;
  name: unknown;
  workflow_kinds: readonly unknown[];
  entry_document_id: unknown;
  documents: readonly WorkflowDocument[];
  assets?: Map<string, AssetBlob>;
  thumbnail?: AssetBlob | null;
  created_at?: unknown;
  modified_at?: unknown;
  source_project_id?: unknown;
  source_revision_id?: unknown;
  required_capabilities?: readonly unknown[];
  degraded_fields?: readonly unknown[];
  warnings?: readonly unknown[];
}

/** An immutable-at-save project revision in memory. / 内存中的工程修订；成功写盘后按 revisionId 视为不可变。 */
export class ProjectSnapshot {
  project_id: string;
  revision_id: string;
  name: unknown;
  workflow_kinds: string[];
  entry_document_id: unknown;
  documents: WorkflowDocument[];
  assets: Map<string, AssetBlob>;
  thumbnail: AssetBlob | null;
  created_at: unknown;
  modified_at: unknown;
  source_project_id: string | null;
  source_revision_id: string | null;
  required_capabilities: string[];
  degraded_fields: string[];
  warnings: string[];

  constructor(fields: ProjectSnapshotFields) {
    this.project_id = fields.project_id as string;
    this.revision_id = fields.revision_id as string;
    this.name = fields.name;
    this.workflow_kinds = [...fields.workflow_kinds] as string[];
    this.entry_document_id = fields.entry_document_id;
    this.documents = [...fields.documents];
    this.assets = fields.assets ?? new Map();
    this.thumbnail = fields.thumbnail ?? null;
    this.created_at = fields.created_at === undefined ? utcNow() : fields.created_at;
    this.modified_at = fields.modified_at === undefined ? utcNow() : fields.modified_at;
    this.source_project_id = (fields.source_project_id ?? null) as string | null;
    this.source_revision_id = (fields.source_revision_id ?? null) as string | null;
    this.required_capabilities = [...(fields.required_capabilities ?? [])] as string[];
    this.degraded_fields = [...(fields.degraded_fields ?? [])] as string[];
    this.warnings = [...(fields.warnings ?? [])] as string[];
  }

  static new(fields: {
    name: unknown;
    workflow_kinds: readonly unknown[];
    documents: readonly WorkflowDocument[];
    assets?: readonly AssetBlob[];
    thumbnail?: AssetBlob | null;
    source_project_id?: string | null;
    source_revision_id?: string | null;
    required_capabilities?: readonly string[];
    degraded_fields?: readonly string[];
    warnings?: readonly string[];
  }): ProjectSnapshot {
    const assetList = [...(fields.assets ?? [])];
    if (new Set(assetList.map((asset) => asset.asset_id)).size !== assetList.length) {
      throw new ProjectValidationError("asset identities must be unique");
    }
    const projectId = newIdentity();
    return new ProjectSnapshot({
      project_id: projectId,
      revision_id: newIdentity(),
      name: fields.name,
      workflow_kinds: [...fields.workflow_kinds],
      entry_document_id: fields.documents.length ? fields.documents[0]!.document_id : "",
      documents: [...fields.documents],
      assets: new Map(assetList.map((asset) => [asset.asset_id, asset])),
      thumbnail: fields.thumbnail ?? null,
      source_project_id: fields.source_project_id ?? null,
      source_revision_id: fields.source_revision_id ?? null,
      required_capabilities: [...(fields.required_capabilities ?? [])],
      degraded_fields: [...(fields.degraded_fields ?? [])],
      warnings: [...(fields.warnings ?? [])],
    });
  }

  validate(): void {
    validateIdentity(this.project_id, "project_id");
    validateIdentity(this.revision_id, "revision_id");
    if (!pyBool(this.name) || pyLen(this.name) > 500) {
      throw new ProjectValidationError("project name is required and bounded");
    }
    if (this.workflow_kinds.length === 0 || this.workflow_kinds.some((kind) => typeof kind !== "string" || !kind)) {
      throw new ProjectValidationError("workflow_kinds must be non-empty strings");
    }
    if (this.documents.length === 0) throw new ProjectValidationError("project must contain at least one document");
    const documentIds = new Set<unknown>(this.documents.map((document) => document.document_id));
    if (documentIds.size !== this.documents.length) {
      throw new ProjectValidationError("document identities must be unique");
    }
    if (!pyInSet(documentIds, this.entry_document_id)) {
      throw new ProjectValidationError("entry_document_id is not present");
    }
    for (const [assetId, asset] of this.assets) {
      if (assetId !== asset.asset_id) throw new ProjectValidationError("asset map key does not match asset_id");
    }
    for (const document of this.documents) {
      // Documents are intentionally mutable while an editor is building a revision. Re-run the boundary checks
      // here instead of trusting only the constructor-time validation.
      document.postInit();
      const missing = [...new Set(document.resource_refs)].filter((ref) => !this.assets.has(ref));
      if (missing.length > 0) {
        throw new ProjectValidationError(
          `document references missing assets: ${pyRepr(missing.sort(compareCodePoints))}`,
        );
      }
    }
    if (this.thumbnail !== null && this.thumbnail.role !== "resource") {
      throw new ProjectValidationError("thumbnail must use the resource role");
    }
    if (this.source_project_id !== null) validateIdentity(this.source_project_id, "source_project_id");
    if (this.source_revision_id !== null) validateIdentity(this.source_revision_id, "source_revision_id");
    for (const capability of this.required_capabilities) {
      if (typeof capability !== "string" || !capability) {
        throw new ProjectValidationError("required capabilities must be non-empty strings");
      }
    }
    for (const [fieldName, values] of [["degraded_fields", this.degraded_fields], ["warnings", this.warnings]] as const) {
      if (values.some((value) => typeof value !== "string" || !value)) {
        throw new ProjectValidationError(`${fieldName} must contain non-empty strings`);
      }
    }
  }

  resourceDescriptors(): Map<string, unknown>[] {
    const descriptors: Map<string, unknown>[] = [];
    for (const asset of this.assets.values()) {
      const prefix = asset.role === "resource" ? "resources" : "assets";
      const descriptor = new Map<string, unknown>([
        ["assetId", asset.asset_id],
        ["sha256", asset.sha256],
        ["path", `${prefix}/${asset.sha256}`],
        ["byteSize", asset.data.length],
        ["mediaType", asset.media_type],
      ]);
      if (pyBool(asset.filename)) descriptor.set("filename", asset.filename);
      descriptor.set("role", asset.role);
      descriptors.push(descriptor);
    }
    return descriptors;
  }

  manifestDict(): Map<string, unknown> {
    this.validate();
    return new Map<string, unknown>([
      ["format", PROJECT_FORMAT],
      ["containerVersion", PROJECT_CONTAINER_VERSION],
      ["schemaVersion", PROJECT_SCHEMA_VERSION],
      ["projectId", this.project_id],
      ["revisionId", this.revision_id],
      ["name", this.name],
      ["workflowKinds", [...this.workflow_kinds]],
      ["createdAt", this.created_at],
      ["modifiedAt", this.modified_at],
      ["entryDocumentId", this.entry_document_id],
      ["documents", this.documents.map((document) => new Map<string, unknown>([
        ["documentId", document.document_id],
        ["kind", document.kind],
        ["schemaVersion", document.schema_version],
        ["path", `documents/${document.document_id}.json`],
      ]))],
      ["resources", this.resourceDescriptors()],
      ["thumbnail", this.thumbnail === null ? null : new Map<string, unknown>([
        ["path", "preview/thumbnail.png"],
        ["sha256", this.thumbnail.sha256],
        ["byteSize", this.thumbnail.data.length],
        ["mediaType", this.thumbnail.media_type],
      ])],
      ["requiredCapabilities", [...this.required_capabilities]],
      ["degradedFields", [...this.degraded_fields]],
      ["warnings", [...this.warnings]],
    ]);
  }

  projectDict(): Map<string, unknown> {
    this.validate();
    return new Map<string, unknown>([
      ["projectId", this.project_id],
      ["revisionId", this.revision_id],
      ["name", this.name],
      ["workflowKinds", [...this.workflow_kinds]],
      ["entryDocumentId", this.entry_document_id],
      ["sourceProjectId", this.source_project_id],
      ["sourceRevisionId", this.source_revision_id],
      ["documentIds", this.documents.map((document) => document.document_id)],
      ["resourceRefs", [...this.assets.keys()]],
    ]);
  }
}
