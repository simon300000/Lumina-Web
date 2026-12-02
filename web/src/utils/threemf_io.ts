// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/threemf_io.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Publish native 3MF output only after its complete archive has been written. */
import { getLogger } from "../api/structured_logging";
import { checkTaskCancelled } from "../core/task_cancellation";
import { OSError } from "../engine/errors.ts";
import { type FileWriter, newTempPath, openFileWriter } from "../engine/storage";
import type { DocumentBuilder, WriteOptions } from "../wasm/n3mf.ts";

const log = getLogger("utils.threemf_io");

/** Write a complete file through a sink. Nothing remains if writing fails or is cancelled. */
export async function publishFile(
  path: string,
  write: (file: FileWriter) => void | Promise<void>,
): Promise<string> {
  let file: FileWriter | null = null;
  let stage = "write";
  try {
    file = await openFileWriter(path);
    await write(file);
    stage = "publish";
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
  });
}
