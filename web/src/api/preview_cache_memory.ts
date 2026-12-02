// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/preview_cache_memory.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Difference: browsers cannot report the resident memory of a page, so getProcessRssBytes() is always null, as
// upstream returns when psutil is missing.
import { isNdArray } from "../core/ndarray";
import { pyBool, pyLower, pyStrip } from "../lib/py_builtins";
import { type GetEnv, noEnv } from "./preview_cache_artifacts";

const INFO_FLAG = "LUMINA_PREVIEW_CACHE_MEMORY_PROFILE_INFO";
const MAX_ARRAYS_REPORTED = 12;

/** Whether the memory profile of preview caches is logged at INFO. */
export function shouldLogPreviewCacheMemoryProfileAtInfo(getEnv: GetEnv = noEnv): boolean {
  return ["1", "true", "yes", "on"].includes(pyLower(pyStrip(getEnv(INFO_FLAG) ?? "")));
}

export function getProcessRssBytes(): number | null {
  return null;
}

export interface ArrayProfile {
  field: string;
  shape: number[];
  dtype: string;
  nbytes: number;
}

/** One structured-log payload describing the arrays of a preview cache. */
export function buildPreviewCacheMemoryProfile(
  cacheData: Record<string, unknown> | null,
  options: {
    session_id: string;
    modeling_mode: string | null;
    cache_data_bytes: number | null;
    process_rss_bytes: number | null;
  },
): Record<string, unknown> {
  const arrays: ArrayProfile[] = [];
  if (pyBool(cacheData)) {
    for (const [key, value] of Object.entries(cacheData!)) {
      if (isNdArray(value)) {
        arrays.push({ field: key, shape: [...value.shape], dtype: value.dtype, nbytes: value.data.byteLength });
      }
    }
  }
  arrays.sort((a, b) => b.nbytes - a.nbytes);
  return {
    event: "preview_cache_memory_profile",
    session_id: options.session_id,
    modeling_mode: options.modeling_mode,
    cache_data_bytes: options.cache_data_bytes,
    process_rss_bytes: options.process_rss_bytes,
    array_count: arrays.length,
    array_total_bytes: arrays.reduce((total, item) => total + item.nbytes, 0),
    largest_arrays: arrays.slice(0, MAX_ARRAYS_REPORTED),
  };
}
