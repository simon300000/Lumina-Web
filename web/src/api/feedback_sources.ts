// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_sources.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences: local paths are paths in the engine's storage or in the user's library. There are no Python
// logs, so the log archive contains the log of the web engine, and its name, contents and manifest say so.
import { transaction } from "../engine/db";
import { FileNotFoundError, OSError } from "../engine/errors";
import { listLargeFiles, readLargeFile } from "../engine/large_files";
import { holdFile, readFile } from "../engine/storage";
import { getUserFile } from "../engine/user_files";
import { pyBool } from "../lib/py_builtins";
import { compareCodePoints, pyJsonDumps } from "../lib/python_json";
import { workerPool } from "./dependencies";
import {
  type PyDict, asOSError, comparePaths, errorMessage, errorName, isDict, pathName, pathSuffix,
} from "./feedback_python";
import type { TicketDir } from "./feedback_ticket_store";
import type { FileEntry, FileRegistry } from "./file_registry";
import type { SessionData, SessionStore } from "./session_store";
import { encodeSessionValue } from "./session_value_codec";
import { type LogRecord, flushLogs, getLogger } from "./structured_logging";
import type { ArchiveEntry } from "./workers/feedback_worker";

const log = getLogger("api.feedback_sources");

/** `core.material_cache.default_cache_directory()`: large files below this key. */
const SOLVER_CACHE_PREFIX = "solver_cache/";

/** Save every uploaded source file without changes. Its original name is only metadata. */
export async function collectSourceUploads(ticketDir: TicketDir, uploads: readonly File[]): Promise<PyDict[]> {
  const results: PyDict[] = [];
  for (const [index, upload] of uploads.entries()) {
    const originalName = upload.name || "source";
    const suffix = pathSuffix(originalName.replaceAll("\\", "/"));
    const filename = `source_${String(index).padStart(4, "0")}${suffix}`;
    const result: PyDict = { original_filename: originalName, filename };
    try {
      const size = await ticketDir.writeAttachment(filename, upload);
      Object.assign(result, { status: "attached", size_bytes: size });
    } catch (error) {
      if (!(error instanceof OSError)) throw error;
      Object.assign(result, { status: "failed", error_type: error.name, error_message: error.message });
      log.warning("Source attachment could not be saved.", {
        event: "feedback_attachment_collection_failed",
        attachment_kind: "source_file",
        ticket_id: ticketDir.name,
        error_type: error.name,
        error_message: error.message,
      });
    }
    results.push(result);
  }
  return results;
}

function* strings(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* strings(item);
  else if (value instanceof Map) for (const item of value.values()) yield* strings(item);
  else if (isDict(value)) for (const item of Object.values(value)) yield* strings(item);
}

/** The file at a local path, or null. Text that is not a path is not an error. */
async function readLocalFile(path: string): Promise<Blob | null> {
  if (path.length > 1024 || !path.includes("/")) return null;
  try {
    const stored = /^[\w.-]+\/[\w.-]+$/.test(path) ? await readFile(path) : null;
    if (stored !== null) return stored;
    if (path.startsWith(SOLVER_CACHE_PREFIX)) return (await readLargeFile(path))?.file ?? null;
    return (await getUserFile(path))?.blob ?? null;
  } catch (error) {
    if (asOSError(error) instanceof OSError) return null;
    throw error;
  }
}

async function publishArchive(
  ticketDir: TicketDir,
  filename: string,
  entries: ArchiveEntry[],
): Promise<{ status: "attached"; filename: string; size_bytes: number }> {
  const archive = await workerPool.submit("feedback.archive", { entries });
  return { status: "attached", filename, size_bytes: await ticketDir.publish(filename, archive.path) };
}

interface SessionSource {
  originalFilename: string;
  fileIds: Set<string>;
  sessionIds: Set<string>;
}

class SessionCapture {
  private readonly sources = new Map<string, SessionSource>();
  private readonly states: Record<string, SessionData | { status: string }> = {};
  private readonly registryEntries: Record<string, FileEntry> = {};
  private readonly missingFiles: PyDict[] = [];

  constructor(
    private readonly fileRegistry: FileRegistry,
    private readonly sessionStore: SessionStore | null,
  ) {}

  private addSource(path: string, sessionId: string | null = null): SessionSource {
    let source = this.sources.get(path);
    if (source === undefined) {
      source = { originalFilename: pathName(path), fileIds: new Set(), sessionIds: new Set() };
      this.sources.set(path, source);
    }
    if (sessionId) source.sessionIds.add(sessionId);
    return source;
  }

  private addRegisteredFile(fileId: string, entry: FileEntry): void {
    this.registryEntries[fileId] = entry;
    const source = this.addSource(entry.path, entry.session_id);
    source.originalFilename = entry.filename || pathName(entry.path);
    source.fileIds.add(fileId);
  }

  private async collectSession(sessionId: string): Promise<void> {
    for (const [fileId, entry] of await this.fileRegistry.getSessionEntries(sessionId)) {
      if (entry.path) this.addRegisteredFile(fileId, entry);
    }
    const state = this.sessionStore?.getSnapshot(sessionId) ?? null;
    if (state === null) {
      this.states[sessionId] = { status: "unavailable_after_cleanup" };
      return;
    }
    this.states[sessionId] = state;
    for (const value of new Set(strings(state))) {
      if (await readLocalFile(value)) this.addSource(value, sessionId);
    }
    for (const path of this.sessionStore!.getTempFilePaths(sessionId)) this.addSource(path, sessionId);
  }

  async collect(context: PyDict): Promise<void> {
    const sessionIds = new Set(strings(context.active_session_ids ?? {}));
    for (const entry of (context.session_history ?? []) as unknown[]) {
      if (isDict(entry) && typeof entry.session_id === "string") sessionIds.add(entry.session_id);
    }
    const fileIds = new Set(strings(pyBool(context.source_file_ids) ? context.source_file_ids : []));
    for (const value of strings(context)) {
      if (value.startsWith("/api/files/")) fileIds.add(value.slice("/api/files/".length).split("?", 1)[0]);
    }
    for (const fileId of [...fileIds].sort(compareCodePoints)) {
      const entry = await this.fileRegistry.getEntry(fileId);
      if (!entry?.path) {
        this.missingFiles.push({
          file_ids: [fileId],
          status: "failed",
          error_type: "FileNotFoundError",
          error_message: `Registered source file is unavailable: ${fileId}`,
        });
        continue;
      }
      this.addRegisteredFile(fileId, entry);
      if (typeof entry.session_id === "string") sessionIds.add(entry.session_id);
    }
    for (const sessionId of [...sessionIds].sort(compareCodePoints)) await this.collectSession(sessionId);
    for (const record of await listLargeFiles(SOLVER_CACHE_PREFIX)) this.addSource(record.key);
  }

  async write(ticketDir: TicketDir, filename: string): Promise<PyDict> {
    const inventory: PyDict[] = [];
    const entries: ArchiveEntry[] = [];
    const releases: (() => void)[] = [];
    try {
      const sources = [...this.sources].sort(([left], [right]) => comparePaths(left, right));
      for (const [index, [path, source]] of sources.entries()) {
        const basename = pathName(source.originalFilename.replaceAll("\\", "/"));
        const member = `files/${String(index).padStart(4, "0")}_${basename}`;
        const entry: PyDict = {
          path,
          original_filename: source.originalFilename,
          archive_path: member,
          file_ids: [...source.fileIds].sort(compareCodePoints),
          session_ids: [...source.sessionIds].sort(compareCodePoints),
        };
        // Files must not be deleted until the archive is complete.
        releases.push(await holdFile(path));
        const data = await readLocalFile(path);
        if (data === null) {
          const error = new FileNotFoundError(2, "No such file or directory", path);
          Object.assign(entry, { status: "failed", error_type: error.name, error_message: error.message });
        } else {
          entry.status = "attached";
          entries.push({
            name: member, parts: [data], modified: data instanceof File ? data.lastModified : Date.now(),
          });
        }
        inventory.push(entry);
      }
      inventory.push(...this.missingFiles);
      const json = (value: unknown) => pyJsonDumps(value, { ensureAscii: false });
      const modified = Date.now();
      entries.push(
        { name: "session-values.json", parts: encodeSessionValue(this.states), modified },
        { name: "file-registry.json", parts: [json(this.registryEntries)], modified },
        { name: "files.json", parts: [json(inventory)], modified },
      );
      return { ...(await publishArchive(ticketDir, filename, entries)), files: inventory };
    } finally {
      for (const release of releases) release();
    }
  }
}

/** Marks the log archive in the manifest, so that nobody takes it for Python logs. */
export const WEB_ENGINE_LOG_SOURCE = "web_engine";
export const WEB_ENGINE_LOG_ARCHIVE = "web-engine-logs.zip";

const WEB_ENGINE_LOG_README =
  "这是 Lumina-Web 浏览器引擎的日志（JSON Lines），不是 Python 后端日志。Lumina-Web 没有 Python 后端。\n" +
  "This is the log of the Lumina-Web browser engine (JSON Lines). It is not a Python backend log.\n" +
  "Lumina-Web has no Python backend.\n";

async function collectLogArchive(ticketDir: TicketDir): Promise<PyDict> {
  await flushLogs();
  const lines = await transaction("logs", "readonly", (tx) => tx.getAll<LogRecord>("logs"));
  const modified = Date.now();
  return {
    ...(await publishArchive(ticketDir, WEB_ENGINE_LOG_ARCHIVE, [
      { name: "README.txt", parts: [WEB_ENGINE_LOG_README], modified },
      { name: "logs/0000_lumina-web-engine.log", parts: [new Blob(lines.map((line) => `${line.text}\n`))], modified },
    ])),
    log_source: WEB_ENGINE_LOG_SOURCE,
    description: "Lumina-Web browser engine log; not a Python backend log",
  };
}

/** Archive the sessions and the engine log. If one of them fails, the other one is still saved. */
export async function collectBackendDiagnostics(
  ticketDir: TicketDir,
  context: PyDict,
  fileRegistry: FileRegistry,
  sessionStore: SessionStore | null,
): Promise<PyDict> {
  const sections: PyDict = {};
  const collectors: [kind: string, collect: () => Promise<PyDict>][] = [
    ["session_data", async () => {
      const capture = new SessionCapture(fileRegistry, sessionStore);
      await capture.collect(context);
      return capture.write(ticketDir, "session-data.zip");
    }],
    ["backend_logs", () => collectLogArchive(ticketDir)],
  ];
  for (const [kind, collect] of collectors) {
    try {
      sections[kind] = await collect();
    } catch (error) {
      sections[kind] = {
        status: "failed",
        error_type: errorName(error),
        error_message: errorMessage(error),
        error_stack: error instanceof Error ? (error.stack ?? "") : "",
      };
      log.warning("Diagnostic archive collection failed.", {
        event: "feedback_attachment_collection_failed",
        attachment_kind: kind,
        ticket_id: ticketDir.name,
        error_type: errorName(error),
        error_message: errorMessage(error),
        error,
      });
    }
  }
  return sections;
}

