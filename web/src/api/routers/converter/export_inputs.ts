// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/export_inputs.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The input files of an export stay until its worker has finished, also when the session ends or runs a new
// preview meanwhile. Upstream makes hard links in a workspace of the request (`ExportInputs`); here the files are
// locked against deletion, so the worker gets the same paths.
import { fileExists, getEngineId, holdFile, listFilePaths } from "../../../engine/storage";
import { previewSessionExpired } from "../../errors";

const PROJECT_RESOURCES = "project_resources";

/**
 * Collects the files of this engine that the worker parameters name. An imported project's LUT needs the native
 * databases beside it, and its materials exist as long as a marker file does (see api/project_resources.ts); for
 * both, `prefixes` gets the prefix of all files of that project.
 */
function collectInputs(value: unknown, files: Set<string>, prefixes: Set<string>): void {
  if (typeof value === "string") {
    const [first, second, third] = value.split("/");
    if (first === PROJECT_RESOURCES && second === getEngineId() && third) {
      prefixes.add(`${second}/${PROJECT_RESOURCES}_${third}.`);
    } else if (first === getEngineId() && second) {
      files.add(value);
      const project = second.match(/^project_resources_[^.]+\./u);
      if (project) prefixes.add(`${first}/${project[0]}`);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectInputs(item, files, prefixes);
  } else if (value !== null && typeof value === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype) return;
    for (const item of Object.values(value)) collectInputs(item, files, prefixes);
  }
}

/** Keep the input files of a worker until the returned function is called. Throws when one no longer exists. */
export async function holdExportInputs(...values: unknown[]): Promise<() => void> {
  const files = new Set<string>();
  const prefixes = new Set<string>();
  collectInputs(values, files, prefixes);
  if (prefixes.size > 0) {
    for (const path of await listFilePaths()) {
      if ([...prefixes].some((prefix) => path.startsWith(prefix))) files.add(path);
    }
  }
  const releases: (() => void)[] = [];
  const release = () => {
    for (const end of releases.splice(0)) end();
  };
  try {
    for (const path of files) {
      releases.push(await holdFile(path));
      if (!(await fileExists(path))) {
        throw previewSessionExpired("An export input expired. Re-run preview and generate again.");
      }
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}
