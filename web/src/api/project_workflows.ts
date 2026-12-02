// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/project_workflows.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Portable checkpoints for the editable extraction owners and scoped LUTs.
 *
 * Only explicit JSON fields and data files cross this boundary. Runtime IDs and server paths are reconstructed,
 * never deserialized from a project.
 *
 * Differences:
 * - The checkpoint directory is a {@link TempDirectory}; the pages directory (`project_extractor_pages_dir`) is the
 *   prefix of its `pages` subdirectory, and file paths in the session are storage paths.
 * - Fields and files are visited in the order written in the original (Python iterates sets, whose order depends
 *   on the hash seed), and pages in name order (the original uses the directory order).
 * - Session values are plain JSON (objects, numbers), as all session data in the engine; a float such as 1.0 in a
 *   restored field is the number 1 and is written again as 1.
 */
import { LUTMetadata } from "../config/lut_metadata";
import { AttributeError, OverflowError, PyTypeError, ValueError } from "../engine/errors";
import { HTTPException } from "../engine/http";
import { readFileBytes } from "../engine/storage";
import { pyBool, pyIntNumber, pyStr, pyTypeName } from "../lib/py_builtins";
import { PyFloat, pyJsonDumps } from "../lib/python_json";
import { decodeUtf8 } from "../lib/utf8";
import { ZipReader, writeZip } from "../lib/zip";
import { LUTManager } from "../utils/lut_manager";
import { lutJsonLoads } from "../core/lut_payload";
import { readNativeFile } from "../core/native_reference";
import { validateNpzBudget } from "../core/projects/dependencies";
import { pyEq } from "../core/projects/schema";
import { TempDirectory } from "../core/projects/temp_directory";
import { sessionStore } from "./dependencies";
import type { SessionStore } from "./session_store";

export const MAX_CHECKPOINT_BYTES = 256 * 1024 * 1024;
export const SESSION_FIELDS: Record<string, readonly string[]> = {
  extractor: ["color_mode", "page", "eight_color_full_export", "lut_metadata", "project_extractor_merged"],
  "single-stage": [
    "single_stage_dataset_summary", "single_stage_warnings", "stage_a_fit_summary",
    "gradient_card_stage_a_params", "gradient_card_fit_summary",
    "gradient_card_material_summary", "gradient_card_source_summary",
  ],
};
export const FILE_FIELDS: Record<string, readonly string[]> = {
  extractor: ["lut_path"],
  "single-stage": ["single_stage_stage_json_path", "stage_a_params_path"],
};
const PAGE_NAME = /^temp_(?:5c_ext|8c(?:_full)?)_page_\d+\.json$/;

const hasOwn = (target: object, key: string) => Object.prototype.hasOwnProperty.call(target, key);
const isKind = (kind: string) => hasOwn(SESSION_FIELDS, kind);

function isMapping(value: unknown): value is Map<string, unknown> | Record<string, unknown> {
  return value instanceof Map ||
    (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat) &&
      !(value instanceof LUTMetadata) && !ArrayBuffer.isView(value));
}

const entriesOf = (value: Map<string, unknown> | Record<string, unknown>): [string, unknown][] =>
  value instanceof Map ? [...value] : Object.entries(value);

/** Plain JSON for the session and for responses: objects instead of Maps, numbers instead of PyFloat. */
export function plain(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(plain);
  if (isMapping(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of entriesOf(value)) {
      Object.defineProperty(out, key, { value: plain(item), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return value;
}

export function cleanJson(value: unknown): unknown {
  if (isMapping(value)) {
    const out = new Map<string, unknown>();
    for (const [key, item] of entriesOf(value)) {
      if (key.endsWith("_path") || key.endsWith("_paths") || key === "source_references" || key === "path_hint") continue;
      out.set(key, cleanJson(item));
    }
    return out;
  }
  if (Array.isArray(value)) return value.map(cleanJson);
  return value;
}

/** `dict.get` of a JSON value; AttributeError for other types, as in the original. */
function get(value: unknown, key: string, fallback: unknown = null): unknown {
  if (!(value instanceof Map)) throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'get'`);
  return value.has(key) ? value.get(key) : fallback;
}

/** `Path(path).suffix`. */
function suffixOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const index = name.lastIndexOf(".");
  return index > 0 && index < name.length - 1 ? name.slice(index) : "";
}

/** `time.localtime()[:6]`, the time zipfile.writestr() stores. */
function localDateTime(): [number, number, number, number, number, number] {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()];
}

export async function packWorkflowSession(kind: string, session: Record<string, unknown>): Promise<Uint8Array> {
  if (!isKind(kind)) throw new ValueError("Unsupported checkpoint workflow");
  const entries = new Map<string, Uint8Array>();
  const fields = new Map<string, unknown>();
  for (const key of SESSION_FIELDS[kind]!) if (hasOwn(session, key)) fields.set(key, session[key]);
  const metadata = fields.get("lut_metadata");
  if (metadata instanceof LUTMetadata) fields.set("lut_metadata", metadata.toDict());
  else if (metadata !== undefined && metadata !== null && !isMapping(metadata)) {
    throw new ValueError("Invalid extraction LUT metadata");
  }
  const cleaned = cleanJson(fields);
  const files = new Map<string, string>();
  for (const key of FILE_FIELDS[kind]!) {
    if (pyBool(session[key])) {
      const path = session[key] as string;
      const name = key + suffixOf(path).toLowerCase();
      entries.set(name, await readNativeFile(path));
      files.set(key, name);
    }
  }
  const pages = session.project_extractor_pages_dir;
  if (kind === "extractor" && pyBool(pages)) {
    const directory = TempDirectory.at(pages as string);
    for (const name of await directory.names()) {
      if (!name.includes("/") && PAGE_NAME.test(name)) entries.set(`pages/${name}`, await readFileBytes(directory.path(name)));
    }
  }
  const header = new Map<string, unknown>([["version", 1], ["kind", kind], ["fields", cleaned], ["files", files]]);
  entries.set("checkpoint.json", new TextEncoder().encode(pyJsonDumps(header, { allowNan: false })));
  let total = 0;
  for (const data of entries.values()) total += data.length;
  if (total > MAX_CHECKPOINT_BYTES) throw new ValueError("Workflow checkpoint is too large");
  const dateTime = localDateTime();
  return writeZip([...entries].map(([name, data]) => ({ name, data, dateTime })));
}

/** `json.loads(bytes)` (a UTF-8 byte order mark is skipped, as json.detect_encoding does). */
function jsonLoadsBytes(data: Uint8Array): unknown {
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  return lutJsonLoads(decodeUtf8(bom ? data.subarray(3) : data));
}

/** Restore a checkpoint below `root`. Returns the session state. */
export async function unpackWorkflowSession(
  kind: string, data: Uint8Array, root: TempDirectory,
): Promise<Record<string, unknown>> {
  if (!isKind(kind) || data.length > MAX_CHECKPOINT_BYTES) throw new ValueError("Invalid workflow checkpoint");
  const archive = new ZipReader(data);
  const items = archive.entries;
  const names = items.map((item) => item.name);
  if (
    names.length > 256 || new Set(names).size !== names.length ||
    items.reduce((total, item) => total + item.size, 0) > MAX_CHECKPOINT_BYTES
  ) {
    throw new ValueError("Workflow checkpoint exceeds its limits");
  }
  if (!names.includes("checkpoint.json") || archive.get("checkpoint.json")!.size > 16 * 1024 * 1024) {
    throw new ValueError("Invalid workflow checkpoint header");
  }
  const header = jsonLoadsBytes(archive.read("checkpoint.json"));
  if (!pyEq(get(header, "version"), 1) || !pyEq(get(header, "kind"), kind)) {
    throw new ValueError("Unsupported workflow checkpoint");
  }
  const fields = get(header, "fields");
  const files = get(header, "files");
  if (
    !(fields instanceof Map) || !(files instanceof Map) ||
    [...fields.keys()].some((key) => !SESSION_FIELDS[kind]!.includes(key)) ||
    [...files.keys()].some((key) => !FILE_FIELDS[kind]!.includes(key))
  ) {
    throw new ValueError("Invalid workflow checkpoint fields");
  }
  const cleaned = cleanJson(fields) as Map<string, unknown>;
  const session: Record<string, unknown> = {};
  for (const [key, value] of cleaned) {
    Object.defineProperty(session, key, { value: plain(value), writable: true, enumerable: true, configurable: true });
  }
  const metadata = cleaned.get("lut_metadata");
  if (metadata !== undefined && metadata !== null) {
    if (!(metadata instanceof Map)) throw new ValueError("Invalid extraction LUT metadata");
    try {
      session.lut_metadata = LUTMetadata.fromDict(metadata);
    } catch (exc) {
      if (exc instanceof PyTypeError || exc instanceof ValueError || exc instanceof OverflowError) {
        throw new ValueError("Invalid extraction LUT metadata", { cause: exc });
      }
      throw exc;
    }
  }
  const allowed = new Set(["checkpoint.json"]);
  for (const [key, name] of files) {
    if (typeof name !== "string" || ![".json", ".npz", ".npy"].some((extension) => name === key + extension)) {
      throw new ValueError("Invalid workflow checkpoint filename");
    }
    const content = archive.read(name);
    if (suffixOf(name) === ".npz") validateNpzBudget(content);
    const path = await root.write(name, content);
    if (key === "lut_path") await LUTManager.loadLutWithMetadata(path);
    else jsonLoadsBytes(await readFileBytes(path));
    session[key] = path;
    allowed.add(name);
  }
  if (kind === "extractor") {
    const pageRoot = root.subdirectory("pages");
    session.project_extractor_pages_dir = pageRoot.prefix;
    const written = new Set<string>();
    for (const name of names) {
      if (name.startsWith("pages/") && PAGE_NAME.test(name.slice(6))) {
        const path = await pageRoot.write(name.slice(6), archive.read(name));
        written.add(name.slice(6));
        await LUTManager.loadLutWithMetadata(path);
        allowed.add(name);
      }
    }
    // The currently editable LUT must be the same page that merge reads.
    const page = /\p{Nd}+/u.exec(pyStr(hasOwn(session, "page") ? session.page : "1"));
    const number = page ? pyIntNumber(page[0]) : 1;
    const mode = pyStr(hasOwn(session, "color_mode") ? session.color_mode : "");
    let current: string | null = null;
    if (mode.includes("5-Color")) current = `temp_5c_ext_page_${number}.json`;
    else if (mode.includes("8-Color")) {
      current = `temp_${pyBool(session.eight_color_full_export) ? "8c_full" : "8c"}_page_${number}.json`;
    }
    if (current !== null && written.has(current) && !pyBool(session.project_extractor_merged)) {
      session.lut_path = pageRoot.path(current);
    }
  }
  if (names.length !== allowed.size || names.some((name) => !allowed.has(name))) {
    throw new ValueError("Unexpected workflow checkpoint member");
  }
  return session;
}

/** The path of a LUT name: from the project's own LUTs when a project context is given, else from the library. */
export async function resolveProjectLut(
  name: string, contextId: string | null, store: SessionStore | null = null,
): Promise<string | null> {
  if (contextId) {
    const session = (store ?? sessionStore).get(contextId);
    if (session === null || !("project_luts" in session)) {
      throw new HTTPException(404, "Project color resources have expired; reopen the project");
    }
    const projectLuts = session.project_luts as Record<string, string> | Map<string, string>;
    if (projectLuts instanceof Map ? projectLuts.has(name) : Object.hasOwn(projectLuts, name)) {
      return projectLuts instanceof Map ? projectLuts.get(name)! : projectLuts[name]!;
    }
  }
  return LUTManager.getLutPath(name);
}

/** The pages directory of an extraction workspace session. */
export function extractorPagesDir(store: SessionStore, sessionId: string | null): string | null {
  if (!sessionId) return null;
  const session = store.get(sessionId);
  if (!pyBool(session) || !pyBool(session!.project_extractor_pages_dir)) {
    throw new HTTPException(404, "Extraction workspace has expired; reopen the project");
  }
  return session!.project_extractor_pages_dir as string;
}
