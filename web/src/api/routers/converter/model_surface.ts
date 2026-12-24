// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/model_surface.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The model analysis of /upload runs in the engine, as upstream runs it in a thread of the API process.
import type { RenderedSurfaceArtwork } from "../../../core/model_surface/artwork";
import { buildSurfaceFootprint } from "../../../core/model_surface/footprint";
import { type LoadedSurfaceMesh, ModelSurfaceError } from "../../../core/model_surface/types";
import { loadModelSurfaceMesh, pathSuffix } from "../../../core/model_surface/loader";
import {
  faceIndexFromSurfaceCandidateId, listPlanarSurfaceCandidates, selectPlanarComponent,
} from "../../../core/model_surface/selection";
import { surfacePlacementFromPayload } from "../../../core/model_surface/serialization";
import {
  type SurfaceCandidate, type SurfaceFootprint, type SurfaceSelection, meshSummaryToPublicDict,
} from "../../../core/model_surface/types";
import { MODEL_SURFACE_INVALID_FILE, validateModelSurfaceMeshForBoolean } from "../../../core/model_surface/validation";
import { KeyError, PyTypeError, ValueError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { readFile, removeFile, writeFile } from "../../../engine/storage";
import { pyFloatValue, pyGet, pyLower } from "../../../lib/py_builtins";
import { pyJsonLoads } from "../../../lib/python_json";
import { initGeos } from "../../../wasm/geos";
import { initManifold } from "../../../wasm/manifold";
import { fileRegistry, workerPool } from "../../dependencies";
import type { FileRegistry } from "../../file_registry";
import {
  ModelSurfaceSelectRequest, ModelSurfaceSelectResponse, ModelSurfaceUploadResponse,
} from "../../schemas/model_surface";
import { getLogger } from "../../structured_logging";
import { publicModelSurfaceErrorDetail } from "./common";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const router = new APIRouter("/model-surface");
const log = getLogger("api.routers.converter.model_surface");
const SUPPORTED_MODEL_EXTENSIONS = new Set([".stl", ".obj"]);
const MODEL_SURFACE_FILE_TTL_SECONDS = 3600;
const MODEL_SURFACE_UPLOAD_LIMIT_BYTES = 256 * 1024 * 1024;
const MODEL_SURFACE_UPLOAD_CHUNK_BYTES = 1024 * 1024;
const SURFACE_CANDIDATE_CACHE_LIMIT = 128;
/** model_file_id -> (model path, candidates), in insertion order. */
const SURFACE_CANDIDATE_CACHE = new Map<string, [string, readonly SurfaceCandidate[]]>();
/** (model_file_id, face indices) -> (model path, footprint). */
const SURFACE_SELECTION_CACHE = new Map<string, { modelFileId: string; value: [string, SurfaceFootprint] }>();
const selectionKey = (modelFileId: string, faceIndices: readonly unknown[]): string =>
  JSON.stringify([modelFileId, faceIndices.map((index) => String(index))]);

async function loadMesh(path: string): Promise<LoadedSurfaceMesh> {
  const file = await readFile(path);
  return loadModelSurfaceMesh(path, file === null ? null : new Uint8Array(await file.arrayBuffer()));
}

router.post("/upload", {
  form: { model: t.file() },
  response: ModelSurfaceUploadResponse,
}, async ({ form }) => {
  const model = form.model;
  const suffix = pyLower(pathSuffix(model.name || ""));
  if (!SUPPORTED_MODEL_EXTENSIONS.has(suffix)) {
    throw new HTTPException(422, "Only STL and OBJ model files are supported.");
  }
  await Promise.all([initGeos(), initManifold()]);

  let tempPath: string | null = null;
  let registered = false;
  let fileId: string;
  let loaded: LoadedSurfaceMesh;
  let surfaceCandidates: SurfaceCandidate[];
  try {
    // The upload is read in chunks; the limit applies before anything past it is kept.
    let totalBytes = 0;
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < model.size; offset += MODEL_SURFACE_UPLOAD_CHUNK_BYTES) {
      const chunk = new Uint8Array(await model.slice(offset, offset + MODEL_SURFACE_UPLOAD_CHUNK_BYTES).arrayBuffer());
      totalBytes += chunk.length;
      if (totalBytes > MODEL_SURFACE_UPLOAD_LIMIT_BYTES) {
        throw new HTTPException(413, "Model file exceeds the 256 MB upload limit.");
      }
      chunks.push(chunk);
    }
    tempPath = await writeFile(new Blob(chunks as BlobPart[]), suffix);
    try {
      loaded = await loadMesh(tempPath);
      surfaceCandidates = listPlanarSurfaceCandidates(loaded.mesh);
      validateModelSurfaceMeshForBoolean(loaded.mesh);
    } catch (error) {
      if (error instanceof ModelSurfaceError) {
        const detail = publicModelSurfaceErrorDetail(error) ?? publicModelSurfaceErrorDetail(MODEL_SURFACE_INVALID_FILE);
        throw new HTTPException(422, detail);
      }
      throw error;
    }
    fileId = await fileRegistry.registerPath(`model-surface-${crypto.randomUUID()}`, tempPath, model.name || `model${suffix}`, {
      ttlSeconds: MODEL_SURFACE_FILE_TTL_SECONDS,
      isPublic: false,
      purpose: "model_surface_source",
    });
    cacheSurfaceCandidates(fileId, tempPath, surfaceCandidates);
    registered = true;
  } finally {
    if (!registered && tempPath !== null) await removeFile(tempPath);
  }

  const warnings = loaded.summary.unit_warning ? [loaded.summary.unit_warning] : [];
  log.info("Model surface source uploaded", {
    event: "model_surface_upload_done",
    model_file_id: fileId,
    upload_filename: model.name || "",
    vertex_count: loaded.summary.vertex_count,
    face_count: loaded.summary.face_count,
    surface_candidate_count: surfaceCandidates.length,
    warning_count: warnings.length,
  });
  return {
    status: "ok",
    model_file_id: fileId,
    summary: meshSummaryToPublicDict(loaded.summary),
    surface_candidates: surfaceCandidates.map(surfaceCandidateToPublicDict),
    warnings,
  };
});

function sourceUnavailableError(): HTTPException {
  return new HTTPException(409, {
    code: "model_surface_source_unavailable",
    message: "Upload the surface model again and select a surface.",
    stage: "model_surface",
    recoverable: true,
  });
}

router.post("/select", {
  body: ModelSurfaceSelectRequest,
  response: ModelSurfaceSelectResponse,
}, async ({ body: request }) => {
  const resolved = await fileRegistry.resolve(request.model_file_id);
  if (resolved === null) throw sourceUnavailableError();
  const modelPath = resolved.path;
  await Promise.all([initGeos(), initManifold()]);

  let selection: SurfaceSelection;
  let footprint: SurfaceFootprint;
  try {
    if (request.hit.candidate_id) {
      let candidate = resolveCachedSurfaceCandidate(request.model_file_id, modelPath, request.hit.candidate_id);
      if (candidate === null) {
        const loaded = await loadMesh(modelPath);
        candidate = resolveSurfaceCandidate(request.model_file_id, modelPath, request.hit.candidate_id, loaded);
      }
      selection = selectionFromCandidate(candidate);
      footprint = candidate.footprint;
    } else {
      const loaded = await loadMesh(modelPath);
      const faceIndex = request.hit.face_index;
      if (faceIndex === null || faceIndex === undefined) {
        throw new ModelSurfaceError("A face_index is required for model-surface selection.");
      }
      selection = selectPlanarComponent(loaded.mesh, faceIndex);
      footprint = buildSurfaceFootprint(loaded.mesh, selection.face_indices);
    }
  } catch (error) {
    if (error instanceof ModelSurfaceError) throw new HTTPException(422, error.message);
    throw error;
  }

  const selectionId = crypto.randomUUID();
  cacheSurfaceSelection(request.model_file_id, modelPath, selection.face_indices, footprint);
  log.info("Model surface selected", {
    event: "model_surface_select_done",
    model_file_id: request.model_file_id,
    selection_id: selectionId,
    face_count: selection.face_count,
    area_mm2: Math.round(selection.area_mm2 * 1e6) / 1e6,
    footprint_hole_count: footprint.hole_count,
  });
  return { status: "ok", selection_id: selectionId, selection: { ...selection }, footprint: { ...footprint }, warnings: [] };
});

function surfaceCandidateToPublicDict(candidate: SurfaceCandidate): Record<string, unknown> {
  const { face_indices: _faceIndices, ...payload } = candidate;
  return payload;
}

function cacheSurfaceCandidates(modelFileId: string, modelPath: string, candidates: readonly SurfaceCandidate[]): void {
  // dict assignment keeps the first insertion position of an existing key.
  SURFACE_CANDIDATE_CACHE.set(modelFileId, [String(modelPath), candidates]);
  while (SURFACE_CANDIDATE_CACHE.size > SURFACE_CANDIDATE_CACHE_LIMIT) {
    const oldestKey = SURFACE_CANDIDATE_CACHE.keys().next().value!;
    SURFACE_CANDIDATE_CACHE.delete(oldestKey);
    for (const [key, entry] of [...SURFACE_SELECTION_CACHE]) {
      if (entry.modelFileId === oldestKey) SURFACE_SELECTION_CACHE.delete(key);
    }
  }
}

function cacheSurfaceSelection(
  modelFileId: string, modelPath: string, faceIndices: readonly number[], footprint: SurfaceFootprint,
): void {
  SURFACE_SELECTION_CACHE.set(selectionKey(modelFileId, faceIndices), {
    modelFileId, value: [String(modelPath), footprint],
  });
}

function resolveSurfaceCandidate(
  modelFileId: string, modelPath: string, candidateId: string, loaded: LoadedSurfaceMesh,
): SurfaceCandidate {
  faceIndexFromSurfaceCandidateId(candidateId);
  let candidates = getCachedSurfaceCandidates(modelFileId, modelPath);
  if (candidates === null) {
    candidates = listPlanarSurfaceCandidates(loaded.mesh);
    cacheSurfaceCandidates(modelFileId, modelPath, candidates);
  }
  const found = candidates.find((candidate) => candidate.id === candidateId);
  if (found === undefined) throw new ModelSurfaceError("Selected surface candidate is unavailable.");
  return found;
}

function resolveCachedSurfaceCandidate(modelFileId: string, modelPath: string, candidateId: string): SurfaceCandidate | null {
  faceIndexFromSurfaceCandidateId(candidateId);
  const candidates = getCachedSurfaceCandidates(modelFileId, modelPath);
  if (candidates === null) return null;
  const found = candidates.find((candidate) => candidate.id === candidateId);
  if (found === undefined) throw new ModelSurfaceError("Selected surface candidate is unavailable.");
  return found;
}

function getCachedSurfaceCandidates(modelFileId: string, modelPath: string): readonly SurfaceCandidate[] | null {
  const cached = SURFACE_CANDIDATE_CACHE.get(modelFileId);
  if (cached === undefined) return null;
  const [cachedPath, candidates] = cached;
  if (cachedPath !== String(modelPath)) return null;
  return candidates;
}

function selectionFromCandidate(candidate: SurfaceCandidate): SurfaceSelection {
  return {
    face_indices: candidate.face_indices,
    normal: candidate.normal,
    plane_origin: candidate.plane_origin,
    area_mm2: candidate.area_mm2,
    face_count: candidate.face_count,
  };
}

/** Resolve and render optional model-surface preview config. Returns null when nothing was supplied. */
export async function resolveSurfacePreviewConfig({
  registry, modelFileId, selectionJson, footprintJson, placementJson, sourcePath, transformJson = null,
}: {
  registry: FileRegistry;
  modelFileId: string | null;
  selectionJson: string | null;
  footprintJson: string | null;
  placementJson: string | null;
  sourcePath: string;
  transformJson?: string | null;
}): Promise<Record<string, unknown> | null> {
  const requiredSupplied = [modelFileId, selectionJson, footprintJson, placementJson];
  const supplied = [...requiredSupplied, transformJson];
  if (!supplied.some((value) => value)) return null;
  if (!requiredSupplied.every((value) => value)) {
    throw new HTTPException(422, "Model surface preview requires model, selection, footprint, and placement.");
  }

  const resolved = await registry.resolve(modelFileId!);
  if (resolved === null) throw sourceUnavailableError();
  const modelPath = resolved.path;
  await initGeos();

  let selectionPayload: any;
  let transformPayload: Record<string, unknown>;
  let footprint: SurfaceFootprint;
  let placement: ReturnType<typeof surfacePlacementFromPayload>;
  let rendered: RenderedSurfaceArtwork;
  try {
    selectionPayload = loadsObject(selectionJson);
    loadsObject(footprintJson);
    const placementPayload = loadsObject(placementJson);
    transformPayload = transformJson
      ? surfaceModelTransformFromPayload(loadsObject(transformJson))
      : defaultSurfaceModelTransform();
    footprint = canonicalSurfaceFootprint(modelFileId!, modelPath, selectionPayload);
    placement = surfacePlacementFromPayload(placementPayload);
    // In a compute Worker: the pool runs it again when svg-core cannot reserve its memory (WebKit).
    rendered = await workerPool.submit("converter.surface_artwork", { sourcePath, footprint, placement });
  } catch (error) {
    if (error instanceof ValueError || error instanceof KeyError || error instanceof PyTypeError ||
      error instanceof ModelSurfaceError) {
      throw new HTTPException(422, publicModelSurfaceErrorDetail(error) ??
        `Invalid model surface preview configuration: ${error.message}`);
    }
    throw error;
  }

  return {
    surface_model_file_id: modelFileId,
    surface_model_path: modelPath,
    surface_selection: selectionPayload,
    surface_footprint: { ...footprint },
    surface_placement: { ...placement },
    surface_model_transform: transformPayload,
    surface_artwork_path: rendered.output_path,
    target_width_mm: rendered.target_width_mm,
    target_height_mm: rendered.target_height_mm,
  };
}

function canonicalSurfaceFootprint(modelFileId: string, modelPath: string, selectionPayload: any): SurfaceFootprint {
  const raw = pyGet(selectionPayload, "face_indices");
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ModelSurfaceError("Surface selection must contain face_indices.");
  }
  // isinstance(index, int) and not bool: JSON integers only (floats are PyFloat or non-integers).
  if (raw.some((index) => !(typeof index === "bigint" || (typeof index === "number" && Number.isInteger(index))))) {
    throw new ModelSurfaceError("Surface selection face_indices must be integers.");
  }
  if (raw.some((index) => index < 0)) {
    throw new ModelSurfaceError("Surface selection face_indices must be non-negative.");
  }
  const cached = SURFACE_SELECTION_CACHE.get(selectionKey(modelFileId, raw));
  if (cached === undefined || cached.value[0] !== String(modelPath)) {
    throw new ModelSurfaceError("Surface selection does not belong to the uploaded model.");
  }
  return cached.value[1];
}

function loadsObject(raw: string | null): Record<string, unknown> {
  if (raw === null) throw new ValueError("missing JSON payload");
  const payload = pyJsonLoads(raw);
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ValueError("payload must be a JSON object");
  }
  return payload as Record<string, unknown>;
}

function defaultSurfaceModelTransform(): Record<string, unknown> {
  return { rotation_deg: { x: 0.0, y: 0.0, z: 0.0 } };
}

function surfaceModelTransformFromPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const rotation = pyGet(payload, "rotation_deg", {});
  if (rotation === null || typeof rotation !== "object" || Array.isArray(rotation)) {
    throw new ValueError("rotation_deg must be a JSON object");
  }
  const normalized: Record<string, number> = {};
  for (const axis of ["x", "y", "z"]) {
    const rawValue = pyGet(rotation, axis, 0.0);
    try {
      normalized[axis] = pyFloatValue(rawValue);
    } catch (error) {
      if (error instanceof PyTypeError || error instanceof ValueError) {
        throw new ValueError(`rotation_deg.${axis} must be a number`);
      }
      throw error;
    }
  }
  return { rotation_deg: normalized };
}

