// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/project_resources.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Session-owned project resources; never install into the user's library.
 *
 * Differences:
 * - The root is a {@link TempDirectory} in engine storage. `root` lists its files, which the routes register with
 *   the session one by one (the original registers the directory).
 * - The materials are written to user files below `project_resources/<engine id>/<id>/materials`, because the
 *   material code (MaterialTree) reads materials from user files, not from engine storage. An empty file
 *   `materials.zip` in the root marks them as alive: when the session or the engine deletes it,
 *   {@link cleanupProjectMaterials} removes the materials. That runs when the engine starts, before each import and
 *   when resources are discarded, so materials of a closed session stay until one of these happens.
 */
import { BadZipFile, FileNotFoundError, KeyError, OSError, ValueError } from "../engine/errors";
import { HTTPException, withCause } from "../engine/http";
import { fileExists, getEngineId } from "../engine/storage";
import { changeUserFiles, listUserFiles } from "../engine/user_files";
import { loadMultipleMaterials } from "../core/material_lut_synthesis";
import { MAX_DEPENDENCY_BYTES, unpackLutSource } from "../core/projects/dependencies";
import { MaterialSourceError, unpackMaterialSource } from "../core/projects/materials";
import { TempDirectory } from "../core/projects/temp_directory";
import { MaterialNotInProject } from "../core/single_stage/material_files";
import { getLogger } from "./structured_logging";

const log = getLogger("api.project_resources");

/** `material_resource_error`: an error for the page, without names or contents of the project. */
export function materialResourceError(exc: Error, operation: "create" | "save" | "open"): HTTPException {
  let code = "corrupt_archive";
  if (exc instanceof MaterialSourceError) code = exc.code;
  else if (exc instanceof MaterialNotInProject) code = "material_not_in_project";
  else if (exc instanceof FileNotFoundError && operation === "save") code = "missing_material_file";
  else if (exc instanceof OSError) code = "filesystem_error";
  log.warning("Project material resource failed", {
    event: "project_material_error", error_code: code, operation, error_type: exc.name,
    errno: exc instanceof OSError ? exc.errno : null,
  });
  return withCause(new HTTPException(422, { stage: "project_material", code }), exc);
}

/** Session-owned project resources; never installed into the user's library. */
export interface ProjectResources {
  /** Every file staged for the project; Python keeps them below one temporary directory. */
  root: string[];
  lut_path: string | null;
  materials_dir: string | null;
  /** The temporary directory of `root`. */
  directory: TempDirectory;
}

const MATERIALS_ROOT = "project_resources";
const LABEL = "project_resources";

/** `await upload.read(MAX_DEPENDENCY_BYTES + 1)`, with 413 above the limit. */
export async function readResource(upload: File): Promise<Uint8Array<ArrayBuffer>> {
  const data = new Uint8Array(await upload.slice(0, MAX_DEPENDENCY_BYTES + 1).arrayBuffer());
  if (data.length > MAX_DEPENDENCY_BYTES) throw new HTTPException(413, "Project resource exceeds its size limit");
  return data;
}

/** The id part of a root prefix `<engine>/project_resources_<id>.`. */
function rootId(directory: TempDirectory): string {
  return directory.prefix.slice(directory.prefix.indexOf("/") + 1 + LABEL.length + 1, -1);
}

const materialsDirectory = (engineId: string, id: string) => `${MATERIALS_ROOT}/${engineId}/${id}`;

/** Remove imported project materials whose `materials.zip` no longer exists. Returns how many were removed. */
export async function cleanupProjectMaterials(): Promise<number> {
  const owners = new Set<string>();
  for (const file of await listUserFiles(MATERIALS_ROOT)) {
    const [, engineId, id] = file.path.split("/");
    if (engineId && id) owners.add(`${engineId}/${id}`);
  }
  let removed = 0;
  for (const owner of owners) {
    const [engineId, id] = owner.split("/") as [string, string];
    if (await fileExists(`${engineId}/${LABEL}_${id}.materials.zip`).catch(() => false)) continue;
    await changeUserFiles((files) => files.removeDirectory(materialsDirectory(engineId, id)));
    removed++;
  }
  return removed;
}

export async function stageProjectResources(
  lut: File | null,
  materials: File | null,
  selectedMaterials: string[],
): Promise<ProjectResources | null> {
  if (lut === null && materials === null) return null;
  const root = TempDirectory.create(LABEL);
  try {
    let lutPath: string | null = null;
    if (lut !== null) {
      const data = await readResource(lut);
      try {
        lutPath = await unpackLutSource(data, root.subdirectory("lut"));
      } catch (exc) {
        if (exc instanceof ValueError || exc instanceof KeyError || exc instanceof OSError || exc instanceof BadZipFile) {
          throw new HTTPException(422, `Invalid project color resources: ${exc.message}`);
        }
        throw exc;
      }
    }
    let materialsDir: string | null = null;
    if (materials !== null) {
      const data = await readResource(materials);
      try {
        await root.write("materials.zip", new Uint8Array(0));
        await cleanupProjectMaterials();
        materialsDir = await unpackMaterialSource(
          data, `${materialsDirectory(getEngineId(), rootId(root))}/materials`, selectedMaterials);
        await loadMultipleMaterials(selectedMaterials, { materialsDir });
      } catch (exc) {
        if (exc instanceof ValueError || exc instanceof OSError) throw materialResourceError(exc, "open");
        throw exc;
      }
    }
    return { root: await root.paths(), lut_path: lutPath, materials_dir: materialsDir, directory: root };
  } catch (exc) {
    await discardDirectory(root);
    throw exc;
  }
}

async function discardDirectory(root: TempDirectory): Promise<void> {
  await root.remove();
  await cleanupProjectMaterials().catch(() => 0);
}

export async function discardProjectResources(resources: ProjectResources | null): Promise<void> {
  if (resources === null) return;
  await discardDirectory(resources.directory);
}
