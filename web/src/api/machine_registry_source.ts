// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The one machine registry of the site, like `core.machine_registry.resolve_machine_registry_root()` (the bundled
 * `machine_registry/` folder; `LUMINA_MACHINE_REGISTRY_DIR` has no browser counterpart). The system router
 * (`/printers`, `/machine-registry/bed-model`) and `api/export_device_validation.ts` both use it through
 * `ensureMachineRegistrySource()`, which injects the published files into `core/machine_registry.ts`
 * (`setMachineRegistrySource`) once per Worker.
 */
import { setMachineRegistrySource } from "../core/machine_registry";
import { registerError } from "../engine/errors";
import { ResourceLoadError } from "../engine/site_files";
import { readStaticData } from "../engine/static_data";
import { nativeProjectSourceCatalog } from "../utils/fatcat_metadata";
import { loadFatcat } from "../wasm/fatcat";

const ROOT = "machine_registry";

/** Whether `machine_registry/<path>` is published as a data file (`/data/machine_registry/<path>`). */
async function dataFileExists(path: string): Promise<boolean> {
  if (__MACHINE_REGISTRY_FILES__ !== null) return __MACHINE_REGISTRY_FILES__.data.includes(path);
  return nodeFileExists(path);
}

/** Node tests read `upstream/` directly, like `readStaticData`. */
async function nodeFileExists(path: string): Promise<boolean> {
  const fs = await import(/* @vite-ignore */ "node:fs/promises" as string) as typeof import("node:fs/promises");
  // Not a template inside `new URL`: Vite would publish every file of `upstream/` that it can match.
  const file = `../../../upstream/${ROOT}/${path}`;
  try {
    return (await fs.stat(new URL(/* @vite-ignore */ file, import.meta.url))).isFile();
  } catch {
    return false;
  }
}

/**
 * A registry file (`registry.json` or the picker asset index) could not be loaded. Python reads these files itself, so
 * this is its `OSError`: the system router treats the registry as absent (`_try_load_machine_registry`), while
 * `api/export_device_validation.ts` keeps answering 503 `resource_load_failed` like any other site file.
 */
export class MachineRegistryFileError extends ResourceLoadError {}
registerError("MachineRegistryFileError", MachineRegistryFileError);

async function readRegistryFile(path: string): Promise<string> {
  try {
    return new TextDecoder().decode(await readStaticData(`${ROOT}/${path}`));
  } catch (exc) {
    if (exc instanceof ResourceLoadError) throw new MachineRegistryFileError(exc.resource, { cause: exc });
    throw exc;
  }
}

let loading: Promise<void> | null = null;

async function load(): Promise<void> {
  // `load_machine_registry` reads `registry.json` and the picker asset index of FatCat's PrusaSlicer version.
  await loadFatcat();
  const registryJson = await readRegistryFile("registry.json");
  const version = String(nativeProjectSourceCatalog("PrusaSlicer")["application_version"]);
  const indexPath = `slicers/PrusaSlicer/${version}/picker-assets.json`;
  const assetIndexJson: Record<string, string> = {};
  if (await dataFileExists(indexPath)) {
    assetIndexJson[indexPath] = await readRegistryFile(indexPath);
  }
  setMachineRegistrySource({ registryJson, assetIndexJson });
}

/**
 * Load the published registry files and FatCat, once per Worker, and inject them with `setMachineRegistrySource`.
 * Afterwards `resolveMachineRegistryRoot()` and `loadMachineRegistry()` use them. A registry file that cannot be
 * downloaded rejects with `MachineRegistryFileError` (FatCat with `ResourceLoadError`), and the next call tries again.
 */
export function ensureMachineRegistrySource(): Promise<void> {
  if (loading === null) {
    const current = load();
    loading = current;
    current.catch(() => {
      if (loading === current) loading = null;
    });
  }
  return loading;
}

/**
 * `(registry_root / path).is_file()` for an image below the registry root: whether the site publishes it at
 * `/api/system/machine-registry/assets/<path>` (the list the build made from `web/static-data.ts`, the same files the
 * service worker serves). `path` is already normalized and inside the root.
 */
export async function machineRegistryAssetExists(path: string): Promise<boolean> {
  if (__MACHINE_REGISTRY_FILES__ !== null) return __MACHINE_REGISTRY_FILES__.assets.includes(path);
  return nodeFileExists(path);
}
