// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/model_surface.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The model analysis runs in a compute Worker, as upstream runs it in a thread of the API process.
import type { RenderedSurfaceArtwork } from "../../../core/model_surface/artwork";
import { groupedSurfaceCandidate } from "../../../core/model_surface/footprint";
import { pathSuffix } from "../../../core/model_surface/loader";
import { faceIndexFromSurfaceCandidateId } from "../../../core/model_surface/selection";
import { surfacePlacementFromPayload } from "../../../core/model_surface/serialization";
import {
  MODEL_SURFACE_SELECTION_TOO_COMPLEX, type MeshSummary, ModelSurfaceError, type SurfaceCandidate,
  type SurfaceFootprint, type SurfaceSelection, type SurfaceSelectionOptions, clampedSurfaceSelectionOptions,
  meshSummaryToPublicDict,
} from "../../../core/model_surface/types";
import {
  MODEL_SURFACE_INVALID_FILE, MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED,
} from "../../../core/model_surface/validation";
import { KeyError, PyTypeError, ValueError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { removeFile, writeFile } from "../../../engine/storage";
import { pyFloatValue, pyGet, pyLower } from "../../../lib/py_builtins";
import { pyJsonLoads } from "../../../lib/python_json";
import { initGeos } from "../../../wasm/geos";
import { fileRegistry, workerPool } from "../../dependencies";
import type { FileRegistry } from "../../file_registry";
import {
  ModelSurfaceCandidatesRequest, ModelSurfaceCandidatesResponse, ModelSurfaceSelectRequest, ModelSurfaceSelectResponse,
  ModelSurfaceUploadResponse,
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
const MODEL_SURFACE_SOURCE_PURPOSE = "model_surface_source";

/** Entries are dropped after an hour, or the least recently used first when a limit is exceeded. */
class SurfaceCache<Value> {
  private readonly entries = new Map<string, { value: Value; expiresAt: number; bytes: number }>();
  private bytes = 0;

  constructor(private readonly maxEntries: number, private readonly maxBytes: number) {}

  get(key: string): Value | undefined {
    this.dropExpired();
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Returns false if the entry alone is over the limit. */
  set(key: string, value: Value, bytes: number): boolean {
    this.dropExpired();
    this.drop(key);
    if (bytes > this.maxBytes) return false;
    this.entries.set(key, { value, expiresAt: performance.now() + MODEL_SURFACE_FILE_TTL_SECONDS * 1000, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) this.drop(this.entries.keys().next().value!);
    return true;
  }

  private drop(key: string): void {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }

  private dropExpired(): void {
    const now = performance.now();
    for (const [key, { expiresAt }] of [...this.entries]) if (now >= expiresAt) this.drop(key);
  }
}

const SURFACE_CANDIDATE_CACHE = new SurfaceCache<{ modelPath: string; candidates: readonly SurfaceCandidate[] }>(
  128, 32 * 1024 * 1024,
);
const SURFACE_SELECTION_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SURFACE_SELECTION_CACHE = new SurfaceCache<{ modelPath: string; footprint: SurfaceFootprint }>(
  256, SURFACE_SELECTION_CACHE_MAX_BYTES,
);
const candidatesKey = (modelFileId: string, options: SurfaceSelectionOptions): string =>
  JSON.stringify([modelFileId, options.angleToleranceDeg, options.planeToleranceMm]);
const selectionKey = (modelFileId: string, faceIndices: readonly unknown[]): string =>
  JSON.stringify([modelFileId, faceIndices.map(String)]);

/** The sizes that upstream estimates for its Python objects, so that both keep the same entries. */
const footprintBytes = ({ outer, holes, face_indices: faces }: SurfaceFootprint): number =>
  1024 + holes.length * 64 + outer.length * 120 + holes.reduce((sum, ring) => sum + ring.length, 0) * 120 + faces.length * 40;
const candidatesBytes = (candidates: readonly SurfaceCandidate[]): number =>
  candidates.reduce((sum, { face_indices: faces, footprint }) => sum + 512 + faces.length * 40 + footprintBytes(footprint), 512);

const cacheSurfaceCandidates = (
  modelFileId: string, modelPath: string, options: SurfaceSelectionOptions, candidates: readonly SurfaceCandidate[],
): boolean =>
  SURFACE_CANDIDATE_CACHE.set(candidatesKey(modelFileId, options), { modelPath, candidates }, candidatesBytes(candidates));

const optionsOf = (request: { angle_tolerance_deg: number; plane_tolerance_mm: number }): SurfaceSelectionOptions =>
  clampedSurfaceSelectionOptions({
    angleToleranceDeg: request.angle_tolerance_deg, planeToleranceMm: request.plane_tolerance_mm,
  });

/** The answer for a surface that cannot be used. Errors without a public text get `message`. */
const invalidSelectionError = (error: Error, message = "Select a valid model surface."): HTTPException =>
  new HTTPException(422, publicModelSurfaceErrorDetail(error) ??
    { code: "model_surface_selection_invalid", message, recoverable: true });

router.post("/upload", {
  form: { model: t.file() },
  response: ModelSurfaceUploadResponse,
}, async ({ form }) => {
  const model = form.model;
  const suffix = pyLower(pathSuffix(model.name || ""));
  if (!SUPPORTED_MODEL_EXTENSIONS.has(suffix)) {
    throw new HTTPException(422, "Only STL and OBJ model files are supported.");
  }

  let tempPath: string | null = null;
  let registered = false;
  let fileId: string;
  let summary: MeshSummary;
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
    const options = clampedSurfaceSelectionOptions();
    try {
      ({ summary, candidates: surfaceCandidates } = await workerPool.submit(
        "converter.model_surface_candidates", { modelPath: tempPath, options },
      ));
    } catch (error) {
      if (!(error instanceof ModelSurfaceError)) throw error;
      const detail = publicModelSurfaceErrorDetail(error) ?? publicModelSurfaceErrorDetail(MODEL_SURFACE_INVALID_FILE);
      throw new HTTPException(422, detail);
    }
    fileId = await fileRegistry.registerPath(`model-surface-${crypto.randomUUID()}`, tempPath, model.name || `model${suffix}`, {
      ttlSeconds: MODEL_SURFACE_FILE_TTL_SECONDS,
      isPublic: false,
      purpose: MODEL_SURFACE_SOURCE_PURPOSE,
    });
    cacheSurfaceCandidates(fileId, tempPath, options, surfaceCandidates);
    registered = true;
  } finally {
    if (!registered && tempPath !== null) await removeFile(tempPath);
  }

  const warnings = summary.unit_warning ? [summary.unit_warning] : [];
  log.info("Model surface source uploaded", {
    event: "model_surface_upload_done",
    model_file_id: fileId,
    upload_filename: model.name || "",
    vertex_count: summary.vertex_count,
    face_count: summary.face_count,
    surface_candidate_count: surfaceCandidates.length,
    warning_count: warnings.length,
  });
  return {
    status: "ok",
    model_file_id: fileId,
    summary: meshSummaryToPublicDict(summary),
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

/** The storage path of an uploaded surface model. */
async function resolveModelSurfaceSource(registry: FileRegistry, modelFileId: string): Promise<string> {
  const resolved = await registry.resolve(modelFileId);
  if (resolved === null) throw sourceUnavailableError();
  const entry = await registry.getEntry(modelFileId);
  if (entry?.purpose !== MODEL_SURFACE_SOURCE_PURPOSE) throw sourceUnavailableError();
  return resolved.path;
}

async function surfaceCandidatesOf(
  modelFileId: string, modelPath: string, options: SurfaceSelectionOptions,
): Promise<readonly SurfaceCandidate[]> {
  const cached = SURFACE_CANDIDATE_CACHE.get(candidatesKey(modelFileId, options));
  if (cached?.modelPath === modelPath) return cached.candidates;
  const { candidates } = await workerPool.submit("converter.model_surface_candidates", { modelPath, options });
  cacheSurfaceCandidates(modelFileId, modelPath, options, candidates);
  return candidates;
}

/** Recompute the selectable surfaces with custom tolerances. */
router.post("/candidates", {
  body: ModelSurfaceCandidatesRequest,
  response: ModelSurfaceCandidatesResponse,
}, async ({ body: request }) => {
  const modelPath = await resolveModelSurfaceSource(fileRegistry, request.model_file_id);
  const options = optionsOf(request);
  let candidates: readonly SurfaceCandidate[];
  try {
    candidates = await surfaceCandidatesOf(request.model_file_id, modelPath, options);
  } catch (error) {
    if (error instanceof ModelSurfaceError) throw invalidSelectionError(error, "Could not analyze model surfaces.");
    throw error;
  }
  return {
    status: "ok",
    model_file_id: request.model_file_id,
    angle_tolerance_deg: options.angleToleranceDeg,
    plane_tolerance_mm: options.planeToleranceMm,
    surface_candidates: candidates.map(surfaceCandidateToPublicDict),
  };
});

router.post("/select", {
  body: ModelSurfaceSelectRequest,
  response: ModelSurfaceSelectResponse,
}, async ({ body: request }) => {
  const modelPath = await resolveModelSurfaceSource(fileRegistry, request.model_file_id);
  const options = optionsOf(request);
  let selection: SurfaceSelection;
  let footprint: SurfaceFootprint;
  try {
    if (request.include_same_plane_disconnected) throw new ModelSurfaceError(MODEL_SURFACE_MULTI_ISLAND_UNSUPPORTED);
    ({ selection, footprint } = request.hit.candidate_id
      ? await selectCandidate(request.model_file_id, modelPath, request.hit.candidate_id, options)
      : await selectFace(modelPath, request.hit.face_index, options));
    const bytes = footprintBytes(footprint);
    if (!SURFACE_SELECTION_CACHE.set(
      selectionKey(request.model_file_id, selection.face_indices), { modelPath, footprint }, bytes,
    )) {
      throw new ModelSurfaceError(
        `${MODEL_SURFACE_SELECTION_TOO_COMPLEX}: entry_bytes=${bytes}, budget=${SURFACE_SELECTION_CACHE_MAX_BYTES}`,
      );
    }
  } catch (error) {
    if (error instanceof ModelSurfaceError) throw invalidSelectionError(error);
    throw error;
  }

  const selectionId = crypto.randomUUID();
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

type Selected = { selection: SurfaceSelection; footprint: SurfaceFootprint };

async function selectCandidate(
  modelFileId: string, modelPath: string, candidateId: string, options: SurfaceSelectionOptions,
): Promise<Selected> {
  faceIndexFromSurfaceCandidateId(candidateId);
  const candidates = await surfaceCandidatesOf(modelFileId, modelPath, options);
  const found = candidates.find((candidate) => candidate.id === candidateId);
  if (found === undefined) throw new ModelSurfaceError("Selected surface candidate is unavailable.");
  await initGeos();
  const candidate = groupedSurfaceCandidate(found, candidates);
  return {
    selection: {
      face_indices: candidate.face_indices,
      normal: candidate.normal,
      plane_origin: candidate.plane_origin,
      area_mm2: candidate.area_mm2,
      face_count: candidate.face_count,
      seed_mode: "candidate",
      seed_face_index: candidate.face_index,
      candidate_id: candidate.id,
      angle_tolerance_deg: options.angleToleranceDeg,
      plane_tolerance_mm: options.planeToleranceMm,
    },
    footprint: candidate.footprint,
  };
}

async function selectFace(
  modelPath: string, faceIndex: number | null, options: SurfaceSelectionOptions,
): Promise<Selected> {
  if (faceIndex === null) throw new ModelSurfaceError("A face_index is required for model-surface selection.");
  const { selection, footprint } = await workerPool.submit(
    "converter.model_surface_face", { modelPath, faceIndex, options },
  );
  return {
    selection: {
      ...selection, seed_mode: "face", seed_face_index: faceIndex, angle_tolerance_deg: options.angleToleranceDeg,
      plane_tolerance_mm: options.planeToleranceMm,
    },
    footprint,
  };
}

function surfaceCandidateToPublicDict(candidate: SurfaceCandidate): Record<string, unknown> {
  const { face_indices: _faces, ...footprint } = candidate.footprint;
  return {
    id: candidate.id,
    face_index: candidate.face_index,
    normal: candidate.normal,
    plane_origin: candidate.plane_origin,
    area_mm2: candidate.area_mm2,
    face_count: candidate.face_count,
    footprint,
  };
}

/** Resolve and render optional model-surface preview config. Returns null when nothing was supplied. */
export async function resolveSurfacePreviewConfig({
  registry, modelFileId, selectionJson, footprintJson, placementJson, sourcePath, transformJson = null, signal,
}: {
  registry: FileRegistry;
  modelFileId: string | null;
  selectionJson: string | null;
  footprintJson: string | null;
  placementJson: string | null;
  sourcePath: string;
  transformJson?: string | null;
  /** Cancels the pattern rendering with the request. */
  signal?: AbortSignal;
}): Promise<Record<string, unknown> | null> {
  const requiredSupplied = [modelFileId, selectionJson, footprintJson, placementJson];
  const supplied = [...requiredSupplied, transformJson];
  if (!supplied.some((value) => value)) return null;
  if (!requiredSupplied.every((value) => value)) {
    throw new HTTPException(422, "Model surface preview requires model, selection, footprint, and placement.");
  }

  const modelPath = await resolveModelSurfaceSource(registry, modelFileId!);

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
    rendered = await workerPool.submit(
      "converter.surface_artwork", { sourcePath, footprint, placement }, { signal },
    );
  } catch (error) {
    if (error instanceof ValueError || error instanceof KeyError || error instanceof PyTypeError ||
      error instanceof ModelSurfaceError) {
      throw invalidSelectionError(error);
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
  if (cached === undefined || cached.modelPath !== modelPath) {
    throw new ModelSurfaceError("Surface selection does not belong to the uploaded model or has expired.");
  }
  return cached.footprint;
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

