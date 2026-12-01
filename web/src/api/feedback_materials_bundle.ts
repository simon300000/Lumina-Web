// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_materials_bundle.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Materials are files in the user's library. It has no symbolic links, so the checks for them are not needed.
import { type UserFile, listUserFiles } from "../engine/user_files";
import { pyStrip } from "../lib/py_builtins";
import { workerPool } from "./dependencies";
import { PackagingTimeoutError } from "./feedback_errors";
import { pathParts } from "./feedback_python";
import type { TicketDir } from "./feedback_ticket_store";
import { getLogger } from "./structured_logging";

const log = getLogger("api.feedback_materials_bundle");

/** `config.MATERIALS_DIR`: the materials directory in the user's library. */
const MATERIALS_DIR = "materials";

export interface MaterialsBundleResult {
  status: "attached" | "packaging_timeout" | "not_applicable";
  filename: string | null;
  compressed_size_bytes: number | null;
  entry_count: number;
  /** Directories with at least one file in the ZIP. */
  included_dirs: string[];
  /** Always empty, because caches are kept. */
  excluded_cache_keys: string[];
}

function emptyResult(status: "packaging_timeout" | "not_applicable"): MaterialsBundleResult {
  return {
    status,
    filename: null,
    compressed_size_bytes: null,
    entry_count: 0,
    included_dirs: [],
    excluded_cache_keys: [],
  };
}

/** Reject empty names, absolute paths and paths that leave the materials directory. */
function isInvalidDirName(name: string): boolean {
  return pyStrip(name) === "" || name.startsWith("/") || pathParts(name).includes("..");
}

/** The files of a material directory, or null if it does not exist. */
async function listMaterialDir(name: string): Promise<UserFile[] | null> {
  const parts = pathParts(name);
  // These characters cannot be used in library paths.
  if (parts.some((part) => /[\\\0]/.test(part))) return null;
  const files = await listUserFiles([MATERIALS_DIR, ...parts].join("/"));
  return files.length > 0 ? files : null;
}

/** Pack the selected material directories, including their `_solver_cache`, into a ZIP in the ticket. */
export async function packMaterials(
  selectedDirs: readonly string[],
  ticketDir: TicketDir,
  filename: string,
  timeoutS = 0,
): Promise<MaterialsBundleResult> {
  if (selectedDirs.length === 0) return emptyResult("not_applicable");
  const startedAt = Date.now();

  const validDirs: [name: string, files: UserFile[]][] = [];
  for (const name of selectedDirs) {
    if (isInvalidDirName(name)) {
      log.warning("Requested material directory name is invalid; skipping.", {
        event: "feedback_materials_dir_invalid",
        error_type: "MaterialDirInvalid",
        error_message: `dir_name '${name}' is invalid (absolute, traversal, or escapes materials root)`,
        path: MATERIALS_DIR,
        dir_name: name,
      });
      continue;
    }
    const files = await listMaterialDir(name);
    if (files === null) {
      log.warning("Requested material directory is missing; skipping.", {
        event: "feedback_materials_dir_missing",
        error_type: "MaterialDirMissing",
        error_message: `materials/${name} does not exist under ${MATERIALS_DIR}`,
        path: `${MATERIALS_DIR}/${name}`,
        dir_name: name,
      });
      continue;
    }
    validDirs.push([name, files]);
  }
  if (validDirs.length === 0) return emptyResult("not_applicable");

  const entries = validDirs.flatMap(([, files]) => files.map((file) => ({
    name: file.path.slice(MATERIALS_DIR.length + 1),
    parts: [file.blob],
    modified: file.mtime * 1000,
  })));
  let archive: { path: string; size: number };
  try {
    archive = await workerPool.submit("feedback.archive", { entries, timeout: { startedAt, seconds: timeoutS } });
  } catch (error) {
    if (!(error instanceof PackagingTimeoutError)) throw error;
    log.error("Materials bundle packing timed out.", {
      event: "feedback_materials_bundle_timeout",
      error_type: "PackagingTimeoutError",
      error_message: error.message,
      path: `${ticketDir.path}/${filename}`,
      timeout_s: timeoutS,
    });
    return emptyResult("packaging_timeout");
  }
  return {
    status: "attached",
    filename,
    compressed_size_bytes: await ticketDir.publish(filename, archive.path),
    entry_count: entries.length,
    included_dirs: validDirs.map(([name]) => name),
    excluded_cache_keys: [],
  };
}
