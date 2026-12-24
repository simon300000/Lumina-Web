// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/processing.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only up to the point where upstream needs reference/ChromaPrint3D, which the standard install does not have.
// The user decided not to port ChromaPrint3D, so these functions keep the answers of the standard install:
// extract_single_stage_dataset() checks the ZIP and its directories as upstream and then raises
// FileNotFoundError from _reference_root(); fit_stage_a_from_stage_json() does the same after its input check.
// The code after that point (running the reference modules and reading their output) is not ported.
//
// The ZIP is not written to a directory: the tree that extractall() would make is built from the member
// names, and every file member is decompressed to check its CRC, as extracting
// does. Names are case-sensitive; on the reference's case-insensitive disk, names that differ only in case
// would share a directory. That case is not covered.
import {
  BadZipFile, FileExistsError, FileNotFoundError, IsADirectoryError, NotADirectoryError, UnicodeDecodeError,
  ValueError, registerError,
} from "../../engine/errors";
import { fileExists, readFile } from "../../engine/storage";
import { openZipFile } from "../../lib/zip_file";
import { CoreValidationError } from "../errors";
import { ZipBudget, checkZipArchiveSize, preflightZipDirectory } from "../zip_budget";

/** A directory of the extracted tree: subdirectories and file names */
interface Directory {
  dirs: Map<string, Directory>;
  files: Set<string>;
}

// Leave room for camera images plus LabelMe annotations embedding image data.
export const DATASET_MAX_ARCHIVE_BYTES = 1024 ** 3;
export const DATASET_MAX_ENTRIES = 4096;
export const DATASET_MAX_ENTRY_BYTES = 256 * 1024 ** 2;
export const DATASET_MAX_EXPANDED_BYTES = 4 * 1024 ** 3;

export class UnsupportedDatasetCompressionError extends CoreValidationError {
  constructor() {
    super("Dataset ZIP supports only Stored or Deflate compression. Recompress the dataset and retry.");
    this.error_type = "zip_unsupported_compression";
  }
}
registerError("UnsupportedDatasetCompressionError", UnsupportedDatasetCompressionError);

const newDirectory = (): Directory => ({ dirs: new Map(), files: new Set() });

/** `_reference_root()` of the standard install */
function referenceRoot(): never {
  throw new FileNotFoundError("reference/ChromaPrint3D not found. Clone the reference project first.");
}

/** `_safe_extract_zip`: the tree of the extracted ZIP and the dataset root inside it (a path of names). */
async function safeExtractZip(zipPath: string): Promise<{ tree: Directory; rootPath: string[] }> {
  const tree = newDirectory();
  try {
    const file = await readFile(zipPath);
    if (file === null) throw new FileNotFoundError(`[Errno 2] No such file or directory: '${zipPath}'`);
    checkZipArchiveSize(file.size, DATASET_MAX_ARCHIVE_BYTES);
    await preflightZipDirectory(file, DATASET_MAX_ENTRIES);
    const archive = await openZipFile(file);
    const budget = new ZipBudget(DATASET_MAX_ENTRIES, DATASET_MAX_ENTRY_BYTES, DATASET_MAX_EXPANDED_BYTES);
    budget.preflight(archive.entries);
    for (const { method, name } of archive.entries) {
      if (method !== 0 && method !== 8) throw new UnsupportedDatasetCompressionError();
      if (
        name.split("/").every((part) => part === "" || part === ".") || /^(?:[\\/]|.:)/su.test(name) ||
        name.split(/[\\/]/).includes("..")
      ) {
        throw new ValueError(`Unsafe zip entry: ${name}`);
      }
    }
    for (const entry of archive.entries) {
      const parts = entry.name.split("/").filter((part) => part !== "" && part !== ".");
      const isDir = entry.name.endsWith("/");
      if (isDir) {
        for await (const chunk of budget.chunks(archive, entry)) {
          if (chunk.length > 0) throw new BadZipFile("Unexpected data in ZIP directory");
        }
      }
      let current = tree;
      const parents = isDir ? parts : parts.slice(0, -1);
      for (const part of parents) {
        if (current.files.has(part)) {
          throw isDir && part === parents.at(-1)
            ? new FileExistsError(`[Errno 17] File exists: '${part}'`)
            : new NotADirectoryError(`[Errno 20] Not a directory: '${part}'`);
        }
        let next = current.dirs.get(part);
        if (!next) current.dirs.set(part, (next = newDirectory()));
        current = next;
      }
      if (isDir) continue;
      const name = parts.at(-1)!;
      if (current.dirs.has(name)) throw new IsADirectoryError(`[Errno 21] Is a directory: '${name}'`);
      // Reading the member checks its CRC and its size, as extracting does.
      for await (const chunk of budget.chunks(archive, entry)) void chunk;
      current.files.add(name);
    }
  } catch (error) {
    if (error instanceof BadZipFile || error instanceof UnicodeDecodeError) throw new ValueError("Malformed ZIP archive", { cause: error });
    throw error;
  }
  const children = [...tree.dirs.keys()];
  return { tree, rootPath: children.length === 1 ? children : [] };
}

const sortedNames = (names: Iterable<string>) => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** `_validate_dataset_root`: only its errors matter (the summary is not used), because upstream fails right after it. */
function validateDatasetRoot(root: Directory): void {
  const datasetDirs: [string, string, Directory][] = [];
  for (const substrate of sortedNames(root.dirs.keys())) {
    const substrateDir = root.dirs.get(substrate)!;
    for (const color of sortedNames(substrateDir.dirs.keys())) datasetDirs.push([substrate, color, substrateDir.dirs.get(color)!]);
  }
  if (!datasetDirs.length) throw new ValueError("Dataset zip must contain {substrate_id}/{color_name}/ directories.");
  for (const [substrate, color, dir] of datasetDirs) {
    // color_dir.glob("*.json"): case-sensitive on POSIX
    if (![...dir.files].some((name) => name.endsWith(".json"))) {
      throw new ValueError(`Missing LabelMe JSON files in dataset directory: ${substrate}/${color}`);
    }
  }
}

/**
 * `extract_single_stage_dataset(zip_path)`. Raises the errors of upstream's checks (ValueError, OSError), and
 * otherwise FileNotFoundError, because the reference project is not installed.
 */
export async function extractSingleStageDataset(zipPath: string): Promise<never> {
  const { tree, rootPath } = await safeExtractZip(zipPath);
  let root = tree;
  for (const name of rootPath) root = root.dirs.get(name)!;
  validateDatasetRoot(root);
  // resolve_single_stage_colorchecker_assets() looks in the reference project first.
  return referenceRoot();
}

/** `fit_stage_a_from_stage_json(stage_json_path)`: after its input check, the reference project is needed. */
export async function fitStageAFromStageJson(stageJsonPath: string): Promise<never> {
  if (!(await fileExists(stageJsonPath))) throw new FileNotFoundError(`Stage JSON not found: ${stageJsonPath}`);
  return referenceRoot();
}
