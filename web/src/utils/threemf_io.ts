// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/threemf_io.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Publish native 3MF output only after its complete archive has been written. */
import { getLogger } from "../api/structured_logging";
import { checkTaskCancelled } from "../core/task_cancellation";
import { ExportStorageError } from "../core/errors";
import { OSError } from "../engine/errors.ts";
import { ShortWriteError, type FileWriter, newTempPath, openFileWriter } from "../engine/storage";
import type { DocumentBuilder, WriteOptions } from "../wasm/n3mf.ts";

const log = getLogger("utils.threemf_io");

const ENOSPC = 28;

/**
 * The export error of a storage failure. Browser storage has no volumes, permissions or file locks: only a
 * full storage, which can also accept fewer bytes than it was given, differs from the other failures.
 */
export function exportStorageError(path: string, stage: string, error: OSError): ExportStorageError {
  const full = error.errno === ENOSPC || error instanceof ShortWriteError;
  const failure = new ExportStorageError(
    full ? "export_insufficient_storage" : "export_write_failed", path, stage, "browser storage", null, error.errno,
  );
  failure.cause = error;
  return failure;
}

/**
 * Write a complete file through a sink. Nothing remains if writing fails or is cancelled. With
 * `asExportError`, an `OSError` becomes an `ExportStorageError`.
 */
export async function publishFile(
  path: string,
  write: (file: FileWriter) => void | Promise<void>,
  { asExportError = false }: { asExportError?: boolean } = {},
): Promise<string> {
  let file: FileWriter | null = null;
  let stage = "mkstemp";
  try {
    file = await openFileWriter(path);
    stage = "write";
    await write(file);
    stage = "replace";
    // close() flushes, checks the stored size and removes an incomplete file.
    await file.close();
    return file.path;
  } catch (error) {
    if (file && stage === "write") await file.abort();
    if (error instanceof OSError) {
      log.error(
        "Could not save the 3MF. Check available disk space and write access to the output folder.",
        {
          event: "native_3mf_write_failed", path, stage, error_type: error.name, error_message: error.message,
          os_error_number: error.errno, available_bytes: null, partial_bytes: file?.size ?? null, error,
        },
      );
      if (asExportError) throw exportStorageError(path, stage, error);
    }
    throw error;
  }
}

/**
 * Write the document to a new storage file and return its path. The original replaces the
 * destination; here the path is new, and callers publish it only after this call succeeds.
 */
export function write3mfDocument(
  builder: DocumentBuilder, options: WriteOptions, storagePath: string = newTempPath(".3mf"),
): Promise<string> {
  return publishFile(storagePath, (file) => {
    builder.write((chunk) => {
      checkTaskCancelled();
      file.write(chunk);
    }, options);
  }, { asExportError: true });
}
