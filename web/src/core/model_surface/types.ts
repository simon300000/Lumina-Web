// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/types.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { MemoryError, ValueError, registerError } from "../../engine/errors.ts";
import type { Trimesh } from "../../lib/trimesh.ts";

/** `MODEL_SURFACE_FATAL_ERRORS = (MemoryError,)`: errors that are re-raised instead of wrapped. */
export const isModelSurfaceFatalError = (error: unknown): boolean => error instanceof MemoryError;
export const MODEL_SURFACE_ARTWORK_NO_OVERLAP = "model_surface_artwork_no_overlap";

/** Domain error for model-surface workflow. */
export class ModelSurfaceError extends ValueError {}
registerError("ModelSurfaceError", ModelSurfaceError);

/** Artwork edge handling mode for selected model surfaces (a `str` Enum). */
export const EdgeMode = {
  EDGE_TO_EDGE: "edge_to_edge",
  INSET: "inset",
} as const;
export type EdgeMode = (typeof EdgeMode)[keyof typeof EdgeMode];

/** `EdgeMode(value)`: the member with that value, else ValueError as in Python. */
export function edgeMode(value: string): EdgeMode {
  for (const member of Object.values(EdgeMode)) if (member === value) return member;
  throw new ValueError(`'${value}' is not a valid EdgeMode`);
}

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

/** Public mesh quality summary in millimeters (field order of the dataclass). */
export interface MeshSummary {
  vertex_count: number;
  face_count: number;
  bounds_min_mm: Vec3;
  bounds_max_mm: Vec3;
  extents_mm: Vec3;
  is_watertight: boolean;
  is_winding_consistent: boolean;
  body_count: number;
  unit_warning: string | null;
}

/** `MeshSummary.to_public_dict()` (`asdict`). */
export function meshSummaryToPublicDict(summary: MeshSummary): MeshSummary {
  return {
    vertex_count: summary.vertex_count,
    face_count: summary.face_count,
    bounds_min_mm: [...summary.bounds_min_mm],
    bounds_max_mm: [...summary.bounds_max_mm],
    extents_mm: [...summary.extents_mm],
    is_watertight: summary.is_watertight,
    is_winding_consistent: summary.is_winding_consistent,
    body_count: summary.body_count,
    unit_warning: summary.unit_warning,
  };
}

/** Loaded mesh plus immutable summary for model-surface operations. */
export interface LoadedSurfaceMesh {
  path: string;
  mesh: Trimesh;
  summary: MeshSummary;
}

/** Local 2D frame anchored on a selected 3D plane. */
export interface PlaneFrame {
  origin: Vec3;
  normal: Vec3;
  u_axis: Vec3;
  v_axis: Vec3;
}

/** Connected planar face selection from a triangle mesh. */
export interface SurfaceSelection {
  face_indices: readonly number[];
  normal: Vec3;
  plane_origin: Vec3;
  area_mm2: number;
  face_count: number;
}

/** Projected 2D footprint of a selected model surface. */
export interface SurfaceFootprint {
  frame: PlaneFrame;
  outer: readonly Vec2[];
  holes: readonly (readonly Vec2[])[];
  bounds_min: Vec2;
  bounds_max: Vec2;
  bounds_width_mm: number;
  bounds_height_mm: number;
  area_mm2: number;
  hole_count: number;
  /**
   * Mesh provenance anchors thickness rays to the selected surface, even when its fitted plane
   * crosses a shallow cavity. Defaults to `()`.
   */
  face_indices: readonly number[];
}

/** Printable planar candidate surfaced for interactive selection. */
export interface SurfaceCandidate {
  id: string;
  face_index: number;
  face_indices: readonly number[];
  normal: Vec3;
  plane_origin: Vec3;
  area_mm2: number;
  face_count: number;
  footprint: SurfaceFootprint;
}
