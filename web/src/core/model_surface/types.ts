// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/types.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { IndexError, MemoryError, ValueError, registerError } from "../../engine/errors.ts";
import { pyRound } from "../../lib/py_builtins.ts";
import type { Trimesh } from "../../lib/trimesh.ts";

/** `MODEL_SURFACE_FATAL_ERRORS = (MemoryError,)`: errors that are re-raised instead of wrapped. */
export const isModelSurfaceFatalError = (error: unknown): boolean => error instanceof MemoryError;
export const MODEL_SURFACE_ARTWORK_NO_OVERLAP = "model_surface_artwork_no_overlap";
export const MODEL_SURFACE_SELECTION_TOO_COMPLEX = "model_surface_selection_too_complex";

export const DEFAULT_SURFACE_ANGLE_TOLERANCE_DEG = 5.0;
export const MIN_SURFACE_ANGLE_TOLERANCE_DEG = 0.5;
export const MAX_SURFACE_ANGLE_TOLERANCE_DEG = 35.0;
export const DEFAULT_SURFACE_PLANE_TOLERANCE_MM = 0.25;
export const MIN_SURFACE_PLANE_TOLERANCE_MM = 0.02;
export const MAX_SURFACE_PLANE_TOLERANCE_MM = 5.0;
const SURFACE_ANGLE_TOLERANCE_DECIMALS = 4;
const SURFACE_PLANE_TOLERANCE_DECIMALS = 4;

/** User-configurable tolerance parameters for region growing. */
export interface SurfaceSelectionOptions {
  angleToleranceDeg: number;
  planeToleranceMm: number;
}

/** Python `max(low, min(high, value))`: a NaN gives `high`. */
const clamp = (low: number, high: number, value: number): number => {
  const upper = value < high ? value : high;
  return upper > low ? upper : low;
};

/** `SurfaceSelectionOptions(...).clamped()`. */
export function clampedSurfaceSelectionOptions(
  {
    angleToleranceDeg = DEFAULT_SURFACE_ANGLE_TOLERANCE_DEG, planeToleranceMm = DEFAULT_SURFACE_PLANE_TOLERANCE_MM,
  }: Partial<SurfaceSelectionOptions> = {},
): SurfaceSelectionOptions {
  return {
    angleToleranceDeg: pyRound(
      clamp(MIN_SURFACE_ANGLE_TOLERANCE_DEG, MAX_SURFACE_ANGLE_TOLERANCE_DEG, angleToleranceDeg),
      SURFACE_ANGLE_TOLERANCE_DECIMALS,
    ),
    planeToleranceMm: pyRound(
      clamp(MIN_SURFACE_PLANE_TOLERANCE_MM, MAX_SURFACE_PLANE_TOLERANCE_MM, planeToleranceMm),
      SURFACE_PLANE_TOLERANCE_DECIMALS,
    ),
  };
}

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

/** `MeshCleanupReport.to_public_dict()`: what the topology cleanup of an upload changed. */
export interface MeshCleanupReport {
  welded_vertices: number;
  removed_degenerate_faces: number;
  repaired_winding: boolean;
}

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
  /** Null when the cleanup changed nothing. */
  cleanup: MeshCleanupReport | null;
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
    cleanup: summary.cleanup === null ? null : { ...summary.cleanup },
  };
}

/** Loaded mesh plus immutable summary for model-surface operations. */
export interface LoadedSurfaceMesh {
  path: string;
  mesh: Trimesh;
  summary: MeshSummary;
  /** File face index → face index of the cleaned mesh, -1 for a dropped face. */
  originalToCleanedFaceMap: Int32Array;
  /** Face index of the cleaned mesh → file face index. */
  cleanedToOriginalFaceMap: Int32Array;
}

/**
 * `LoadedSurfaceMesh.map_original_face_index`: null for a face that the cleanup dropped, and an IndexError
 * for an index outside the file.
 */
export function mapOriginalFaceIndex(loaded: LoadedSurfaceMesh, fileFaceIndex: number): number | null {
  const mapped = loaded.originalToCleanedFaceMap[fileFaceIndex];
  if (mapped === undefined) throw new IndexError(String(fileFaceIndex));
  return mapped < 0 ? null : mapped;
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
  seed_mode: string | null;
  seed_face_index: number | null;
  candidate_id: string | null;
  angle_tolerance_deg: number | null;
  plane_tolerance_mm: number | null;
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
  /** The seed face in the numbering of the file. */
  face_index: number;
  /** Faces of the cleaned mesh. */
  face_indices: readonly number[];
  normal: Vec3;
  plane_origin: Vec3;
  area_mm2: number;
  face_count: number;
  footprint: SurfaceFootprint;
  cleaned_face_index: number | null;
  /** Face range of the boolean union that this candidate belongs to. */
  union_group: readonly [number, number] | null;
}
