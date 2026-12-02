// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_lut_provider.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Material archives for the conversion hot path. This file has load_materials and clear_memo_caches. The solver
// cache and candidate runtimes (load_solver_cache, load_solver_runtime, load_dynamic_candidate_runtime and their
// helpers) need core/material_cache and core/material_candidate_cache and are not ported here yet.
//
// Difference: upstream memoizes loaded palettes in the process, keyed by the archive files' contents; here every call
// reads the archives again. The results are the same (the key compares the contents), only the work is repeated.
import { FileNotFoundError, ValueError } from "../engine/errors";
import { MaterialArchiveUnavailableError } from "./errors";
import type { MaterialParams } from "./material_color_solver";
import { type LoadMaterialOptions, loadMultipleMaterials } from "./material_lut_synthesis";

export const DYNAMIC_LAYER_RUNTIME_SUBDIRECTORY = "dynamic-layer-runtimes";

/**
 * `load_materials()`: the material archives in the given order. A missing or unusable archive is a
 * MaterialArchiveUnavailableError (a conversion input error). The returned list and its MaterialParams are
 * read-only.
 */
export async function loadMaterials(
  directoryNames: readonly string[], options: LoadMaterialOptions & { useCache?: boolean } = {},
): Promise<readonly MaterialParams[]> {
  const { useCache: _useCache, ...loadOptions } = options;
  try {
    return Object.freeze(await loadMultipleMaterials(directoryNames, loadOptions));
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      throw new MaterialArchiveUnavailableError(
        `${error.message} Select an available material or import a complete material archive.`,
      );
    }
    if (error instanceof ValueError) throw new MaterialArchiveUnavailableError(error.message);
    throw error;
  }
}

/** `clear_memo_caches()`: nothing is memoized here (see the header). */
export function clearMemoCaches(): void {}
