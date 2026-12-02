// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/project_resources.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the entry points and their checks. Unpacking a project LUT (core/projects/dependencies.unpack_lut_source)
// and importing project material archives (core/single_stage, core/material_lut_synthesis) are not ported
// yet, so a request with project resources is answered with 501 instead of being staged.
import { HTTPException } from "../engine/http";
import { removeFile } from "../engine/storage";

/** Session-owned project resources; never installed into the user's library. */
export interface ProjectResources {
  /** Every file staged for the project; Python keeps them below one temporary directory. */
  root: string[];
  lut_path: string | null;
  materials_dir: string | null;
}

export async function stageProjectResources(
  lut: File | null,
  materials: File | null,
  _selectedMaterials: string[],
): Promise<ProjectResources | null> {
  if (lut === null && materials === null) return null;
  throw new HTTPException(
    501,
    "Project color resources are not supported yet: unpack_lut_source and the material archive import are not ported",
  );
}

export async function discardProjectResources(resources: ProjectResources | null): Promise<void> {
  if (resources === null) return;
  for (const path of resources.root) await removeFile(path).catch(() => false);
}
