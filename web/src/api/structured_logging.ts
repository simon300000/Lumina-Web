// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/structured_logging.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Python writes JSON Lines to a log file. The engine keeps the same lines in the `logs` store, and a compute
// Worker sends its lines to the engine. Python also adds the request and session ID from context variables.
// Browsers have no equivalent, so pass `request_id` and `session_id` in `extra` where they matter.
import { type Transaction, transaction } from "../engine/db";

export type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR";
export type LogExtra = { event?: string; error?: unknown } & Record<string, unknown>;

/**
 * Size limits of the `logs` store. The oldest lines are deleted when it holds more than `maxBytes` (UTF-8, with
 * a newline per line). It is checked after every `trimEveryBytes` of new lines, and in the first flush.
 *
 * Known difference: Python writes one file per start and never deletes logs, and a ticket contains all of them.
 * The browser has a storage quota, so only the newest lines are kept, in one log for all tabs.
 */
export const logLimits = { maxBytes: 50 * 1024 * 1024, trimEveryBytes: 1024 * 1024 };

const LEVELS: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };
const MINIMUM_LEVEL = LEVELS.INFO;

export type LogSink = (text: string, level: LogLevel) => void;

let sink: LogSink = () => {};

export function setLogSink(next: LogSink): void {
  sink = next;
}

/** Pass on a line that was already formatted in another Worker. */
export function forwardLogLine(text: string, level: LogLevel): void {
  sink(text, level);
}

function coerceJsonable(value: unknown): unknown {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : coerceJsonable(item)));
  if (value instanceof Set) return [...value].map(coerceJsonable);
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value as object)
        .filter(([, item]) => item !== null && item !== undefined)
        .map(([key, item]) => [key, coerceJsonable(item)]),
    );
  }
  return String(value);
}

const ORDERED_FIELDS = [
  "request_id", "session_id", "path", "method", "status_code", "duration_ms", "error_type", "error_message",
];

function formatLine(name: string, level: LogLevel, message: string, extra: LogExtra): string {
  const { event, error, ...fields } = extra;
  const payload: Record<string, unknown> = {
    timestamp: new Date().toISOString().replace("Z", "+00:00"),
    level,
    event: event ?? "external",
    module: name,
  };
  for (const key of ORDERED_FIELDS) {
    if (fields[key] !== null && fields[key] !== undefined) payload[key] = coerceJsonable(fields[key]);
  }
  payload.message = message;
  for (const [key, value] of Object.entries(fields)) {
    if (!(key in payload) && value !== null && value !== undefined) payload[key] = coerceJsonable(value);
  }
  if (error !== undefined) payload.exception = error instanceof Error ? (error.stack ?? String(error)) : String(error);
  return JSON.stringify(payload);
}

export interface Logger {
  debug(message: string, extra?: LogExtra): void;
  info(message: string, extra?: LogExtra): void;
  warning(message: string, extra?: LogExtra): void;
  /** Pass `{ error }` to include a stack trace, like `exc_info=True` or `log.exception`. */
  error(message: string, extra?: LogExtra): void;
}

export function getLogger(name: string): Logger {
  const fullName = name.startsWith("lumina.") ? name : `lumina.${name}`;
  const write = (level: LogLevel) => (message: string, extra: LogExtra = {}) => {
    if (LEVELS[level] >= MINIMUM_LEVEL) sink(formatLine(fullName, level, message, extra), level);
  };
  return { debug: write("DEBUG"), info: write("INFO"), warning: write("WARNING"), error: write("ERROR") };
}

export interface LogRecord {
  id: number;
  /** Milliseconds since the epoch. */
  time: number;
  text: string;
}

let pending: Omit<LogRecord, "id">[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/** Bytes written since the last size check. */
let writtenSinceTrim = Number.POSITIVE_INFINITY;
const encoder = new TextEncoder();

/** Delete the oldest lines until the store holds at most `logLimits.maxBytes`. */
async function trimLogs(tx: Transaction): Promise<void> {
  const records = await tx.getAll<LogRecord>("logs");
  let total = 0;
  for (let index = records.length - 1; index >= 0; index--) {
    total += encoder.encode(records[index].text).byteLength + 1;
    if (total > logLimits.maxBytes) {
      await tx.delete("logs", IDBKeyRange.upperBound(records[index].id));
      return;
    }
  }
}

/** Write pending lines to the database. Call it before reading `logs`. */
export async function flushLogs(): Promise<void> {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  const lines = pending;
  pending = [];
  if (lines.length === 0) return;
  try {
    await transaction("logs", "readwrite", async (tx) => {
      for (const line of lines) {
        await tx.put("logs", line);
        writtenSinceTrim += encoder.encode(line.text).byteLength + 1;
      }
      if (writtenSinceTrim >= logLimits.trimEveryBytes) {
        await trimLogs(tx);
        writtenSinceTrim = 0;
      }
    });
  } catch (error) {
    console.warn("Could not save the log", error);
  }
}

/** Save log lines in the database and show them in the browser console. */
export const databaseLogSink: LogSink = (text, level) => {
  if (level === "ERROR") console.error(text);
  else if (level === "WARNING") console.warn(text);
  else console.debug(text);
  pending.push({ time: Date.now(), text });
  flushTimer ??= setTimeout(() => void flushLogs(), 500);
};
