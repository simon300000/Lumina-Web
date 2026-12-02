// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/artwork.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { EdgeMode } from "./types.ts";

/** Artwork placement parameters in selected-surface coordinates. */
export interface SurfacePlacement {
  mode: EdgeMode;
  offset_x_mm: number;
  offset_y_mm: number;
  scale: number;
  rotation_deg: number;
  inset_mm: number;
}

/** `SurfacePlacement(...)` with the dataclass defaults. */
export function surfacePlacement(fields: Partial<SurfacePlacement> = {}): SurfacePlacement {
  return {
    mode: fields.mode ?? EdgeMode.EDGE_TO_EDGE,
    offset_x_mm: fields.offset_x_mm ?? 0.0,
    offset_y_mm: fields.offset_y_mm ?? 0.0,
    scale: fields.scale ?? 1.0,
    rotation_deg: fields.rotation_deg ?? 0.0,
    inset_mm: fields.inset_mm ?? 0.0,
  };
}
