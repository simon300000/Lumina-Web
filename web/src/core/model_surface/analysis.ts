// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/model_surface.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The mesh analysis of the model-surface routes. Upstream runs it in a thread; here it is a compute Worker task,
// because a mesh with some 100,000 faces takes seconds.

import { IndexError } from "../../engine/errors.ts";
import { readFile } from "../../engine/storage.ts";
import { initGeos } from "../../wasm/geos.ts";
import { initManifold } from "../../wasm/manifold.ts";
import { buildSurfaceFootprint } from "./footprint.ts";
import { loadModelSurfaceMesh } from "./loader.ts";
import { MIN_SELECTABLE_SURFACE_AREA_MM2, listPlanarSurfaceCandidates, selectPlanarComponent } from "./selection.ts";
import {
  type LoadedSurfaceMesh, type MeshSummary, ModelSurfaceError, type SurfaceCandidate, type SurfaceFootprint,
  type SurfaceSelection, type SurfaceSelectionOptions, mapOriginalFaceIndex,
} from "./types.ts";
import {
  MODEL_SURFACE_AREA_TOO_SMALL, MODEL_SURFACE_INVALID_FACE_INDEX, MODEL_SURFACE_NO_PLANAR_REGION,
  validateModelSurfaceMeshForBoolean,
} from "./validation.ts";

/** Load a model from the storage and check that a pocket can be cut from it. */
async function loadCheckedMesh(path: string): Promise<LoadedSurfaceMesh> {
  await Promise.all([initGeos(), initManifold()]);
  const file = await readFile(path);
  const loaded = loadModelSurfaceMesh(path, file === null ? null : new Uint8Array(await file.arrayBuffer()));
  validateModelSurfaceMeshForBoolean(loaded.mesh);
  return loaded;
}

/** `_analyze_uploaded_model_surface`. */
export async function analyzeModelSurface(
  { modelPath, options }: { modelPath: string; options: SurfaceSelectionOptions },
): Promise<{ summary: MeshSummary; candidates: SurfaceCandidate[] }> {
  const { mesh, summary, cleanedToOriginalFaceMap } = await loadCheckedMesh(modelPath);
  return { summary, candidates: listPlanarSurfaceCandidates(mesh, { ...options, cleanedToOriginalFaceMap }) };
}

/** `_compute_direct_face_selection`. `faceIndex` is the number of the face in the file. */
export async function selectModelSurfaceFace(
  { modelPath, faceIndex, options }: { modelPath: string; faceIndex: number; options: SurfaceSelectionOptions },
): Promise<{ selection: SurfaceSelection; footprint: SurfaceFootprint }> {
  const loaded = await loadCheckedMesh(modelPath);
  let mapped: number | null;
  try {
    mapped = mapOriginalFaceIndex(loaded, faceIndex);
  } catch (error) {
    if (!(error instanceof IndexError)) throw error;
    throw new ModelSurfaceError(MODEL_SURFACE_INVALID_FACE_INDEX);
  }
  if (mapped === null) throw new ModelSurfaceError(MODEL_SURFACE_NO_PLANAR_REGION);
  const selection = selectPlanarComponent(loaded.mesh, mapped, { ...options, minAreaMm2: MIN_SELECTABLE_SURFACE_AREA_MM2 });
  const footprint = buildSurfaceFootprint(loaded.mesh, selection.face_indices);
  if (footprint.area_mm2 < MIN_SELECTABLE_SURFACE_AREA_MM2) throw new ModelSurfaceError(MODEL_SURFACE_AREA_TOO_SMALL);
  // Part of the selection can be inside another shell of the model.
  const isClipped = footprint.area_mm2 < selection.area_mm2 - 1e-3 ||
    footprint.frame.origin.some((value, axis) => Math.abs(value - selection.plane_origin[axis]!) > 1e-3);
  return {
    selection: isClipped
      ? { ...selection, area_mm2: footprint.area_mm2, plane_origin: footprint.frame.origin } : selection,
    footprint,
  };
}
