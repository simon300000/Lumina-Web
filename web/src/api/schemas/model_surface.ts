// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/model_surface.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";

/** Response for model-surface source upload. */
export const ModelSurfaceUploadResponse = t.model("ModelSurfaceUploadResponse", {
  status: t.str(),
  model_file_id: t.str(),
  summary: t.dict(t.any()),
  surface_candidates: t.list(t.dict(t.any())).default(() => []),
  preview_glb_url: t.str().nullable().default(null),
  warnings: t.list(t.str()).default(() => []),
});

const Point3 = () => t.tuple(t.float(), t.float(), t.float());

/** Triangle hit payload from the frontend model viewer. */
export const ModelSurfaceHitTriangle = t.model("ModelSurfaceHitTriangle", {
  face_index: t.int().nullable().default(null),
  candidate_id: t.str().nullable().default(null),
  point: Point3().nullable().default(null),
  normal: Point3().nullable().default(null),
  vertices: t.tuple(Point3(), Point3(), Point3()).nullable().default(null),
});

/** Rotation applied to the uploaded model in the surface editor. */
export const ModelSurfaceModelRotation = t.model("ModelSurfaceModelRotation", {
  x: t.float().default(0.0),
  y: t.float().default(0.0),
  z: t.float().default(0.0),
});

/** Model transform payload used to keep selection and generation aligned. */
export const ModelSurfaceModelTransform = t.model("ModelSurfaceModelTransform", {
  rotation_deg: ModelSurfaceModelRotation.default(() => ModelSurfaceModelRotation.parse({})),
});

/** Request to select a printable planar model surface. */
export const ModelSurfaceSelectRequest = t.model("ModelSurfaceSelectRequest", {
  model_file_id: t.str(),
  hit: ModelSurfaceHitTriangle,
  model_transform: ModelSurfaceModelTransform.default(() => ModelSurfaceModelTransform.parse({})),
  include_same_plane_disconnected: t.bool().default(false),
});

/** Response containing planar selection and projected footprint. */
export const ModelSurfaceSelectResponse = t.model("ModelSurfaceSelectResponse", {
  status: t.str(),
  selection_id: t.str(),
  selection: t.dict(t.any()),
  footprint: t.dict(t.any()),
  warnings: t.list(t.str()).default(() => []),
});
