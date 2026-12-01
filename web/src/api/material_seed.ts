// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/material_seed.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Lumina-Web has no offline collection (plan §2.2), and `LUMINA_MATERIALS_SEED_*` cannot be set in a browser.
// `_local_seed_path().is_file()` is therefore always false, and `_resolve_seed_path()` always returns None.
// The code after those checks cannot run and is not ported. Neither is `install_material_seed_if_needed`,
// which upstream only uses in tests.
import { MATERIALS_DIR } from "../config";
import { INTERNAL_MATERIAL_ROOT_NAMES } from "../core/single_stage/material_files";
import { MaterialTree, joinPath } from "../core/single_stage/material_tree";
import { type Dict, pyCasefold } from "../core/single_stage/python_support";
import { FileNotFoundError } from "../engine/errors";
import { resourceSeedPort } from "./services/lut_registry_ports";

const STATE_DIR = joinPath(MATERIALS_DIR, "_sync");

async function materialsRootHasUserContent(): Promise<boolean> {
  const tree = await MaterialTree.load(MATERIALS_DIR);
  return tree.children(MATERIALS_DIR).some((name) => !INTERNAL_MATERIAL_ROOT_NAMES.has(pyCasefold(name)));
}

/** Restore the materials of the offline collection. It always reports that there is none. */
export async function restoreMaterialSeed(): Promise<Dict> {
  const result = await resourceSeedPort().initializeSeed({
    stateDir: STATE_DIR,
    hasContent: materialsRootHasUserContent,
    install: () => Promise.resolve(null),
    restore: true,
  });
  if (result === null) throw new FileNotFoundError("No material starter resource is available");
  return result;
}

/** Report whether there is an offline collection. */
export async function materialSeedStatus(): Promise<Dict> {
  return { ...(await resourceSeedPort().readSeedState(STATE_DIR)), available: false };
}

export function materialSeedCatalog(): { items: Dict[]; dataset_version: string | null } {
  return { items: [], dataset_version: null };
}

export function installMaterialSeedRevision(_resourceId: string, _revisionId: string): Promise<Dict> {
  return Promise.reject(new FileNotFoundError("The offline material collection is unavailable"));
}
