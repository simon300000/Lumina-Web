// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/lut_seed.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The offline LUT collection. The web version is never distributed with one and has no setting to select
 * another file, so these functions always behave as upstream does when the ZIP file is missing. Upstream
 * only reads, checks and installs the collection when it exists.
 */
import { FileNotFoundError } from "../engine/errors";
import { listUserFiles } from "../engine/user_files";
import type { Dict } from "../core/single_stage/python_support";
import { ALLOWED_LUT_EXTENSIONS, CLOUD_LUT_SYNC_DIR, LUT_PRESET_DIR } from "./services/lut_registry_sync";
import { resourceSeedPort } from "./services/lut_registry_ports";

export async function lutSeedStatus(): Promise<Dict> {
  return { ...(await resourceSeedPort().readSeedState(CLOUD_LUT_SYNC_DIR)), available: false };
}

/** Custom and Cloud are inside `LUT_PRESET_DIR`, so this covers all three directories. */
async function hasUserLuts(): Promise<boolean> {
  return (await listUserFiles(LUT_PRESET_DIR)).some(({ path }) => {
    const extension = /(?<=[^/])\.[^./]+$/.exec(path)?.[0].toLowerCase();
    return extension !== undefined && ALLOWED_LUT_EXTENSIONS.has(extension) && !path.split("/").includes("_sync");
  });
}

export function lutSeedCatalog(): { items: Dict[]; dataset_version: string | null } {
  return { items: [], dataset_version: null };
}

/** Older online catalogs can reuse artwork from identical bytes in the offline bundle. */
export function addMatchingSeedPreviews(catalog: Dict): Dict {
  return catalog;
}

export function installLutSeedRevision(_resourceId: string, _revisionId: string): Promise<{ installed_count: number }> {
  return Promise.reject(new FileNotFoundError("The offline LUT collection is unavailable"));
}

const install = (): Promise<Dict | null> => Promise.resolve(null);

export function installLutSeedIfNeeded(): Promise<Dict | null> {
  return resourceSeedPort().initializeSeed({ stateDir: CLOUD_LUT_SYNC_DIR, hasContent: hasUserLuts, install });
}

export async function restoreLutSeed(): Promise<Dict> {
  const result = await resourceSeedPort().initializeSeed({
    stateDir: CLOUD_LUT_SYNC_DIR,
    hasContent: hasUserLuts,
    install,
    restore: true,
  });
  if (result === null) throw new FileNotFoundError("No LUT starter resource is available");
  return result;
}
