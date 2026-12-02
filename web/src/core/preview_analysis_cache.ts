// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/preview_analysis_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

export const REQUIRED_PREVIEW_ANALYSIS_REUSE = "required";
export type PreviewAnalysisReuse = boolean | typeof REQUIRED_PREVIEW_ANALYSIS_REUSE;

/** Whether this generation must use the cached analysis. If so, it may not analyse the image again instead. */
export function previewAnalysisReuseIsRequired(value: unknown): boolean {
  return value === REQUIRED_PREVIEW_ANALYSIS_REUSE;
}
