// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/visible_region_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only the generation counter that `editor_commit.ts` needs. The converter module ports the rest.
import type { SessionData, SessionStore } from "./session_store";

export const VISIBLE_REGION_GENERATION_KEY = "visible_region_cache_generation";
export const VISIBLE_REGION_CACHE_KEY = "visible_region_component_cache";

/** Return the current visible-region cache generation. */
export function getVisibleRegionGeneration(sessionData: SessionData): number {
  const value = Math.trunc(Number(sessionData[VISIBLE_REGION_GENERATION_KEY] || 0));
  return Number.isFinite(value) ? value : 0;
}

/** Invalidate cached visible connected components after RGB changes. */
export function invalidateVisibleRegionCache(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
): void {
  const generation = getVisibleRegionGeneration(sessionData) + 1;
  sessionData[VISIBLE_REGION_GENERATION_KEY] = generation;
  sessionData[VISIBLE_REGION_CACHE_KEY] = null;
  store.put(sessionId, VISIBLE_REGION_GENERATION_KEY, generation);
  store.put(sessionId, VISIBLE_REGION_CACHE_KEY, null);
}
