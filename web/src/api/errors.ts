// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/errors.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  CachedPreviewAnalysisError,
  CoreDependencyError,
  CoreValidationError,
  ExportStorageError,
  MaterialArchiveUnavailableError,
  MaterialRegistryNetworkError,
  MaterialRegistryPackageError,
  MaterialRegistryTimeoutError,
  MaterialSyncBusyError,
  NativeMaterialSelectionError,
  PreviewCacheStorageError,
  PuzzleLayoutError,
  SourceImageTooLargeError,
  TemplateLayoutError,
  TemplateMaterialMappingError,
  TemplateSlotCapacityError,
  isAllocationError,
} from "../core/errors";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../core/material_dynamic_errors";
import { HTTPStatusError, TimeoutException, TransportError } from "../core/http_client";
import { WorkshopBackendError } from "../core/workshop/errors";
import { ZipBudgetError } from "../core/zip_budget";
import { BrokenProcessPool } from "../engine/compute_client";
import { OSError, PermissionError, TimeoutError } from "../engine/errors";
import { HTTPException } from "../engine/http";
import { ResourceLoadError } from "../engine/site_files";
import { getLogger } from "./structured_logging";

const log = getLogger("api.errors");

/** Response for a file of the site that could not be loaded. The user can try again. */
export function resourceLoadException(): HTTPException {
  return new HTTPException(503, {
    code: "resource_load_failed",
    message: "A program file could not be loaded. Check the network connection and try again.",
    recoverable: true,
  });
}

// Creative Workshop module backends: stable `{code, message}` details.
// Unlisted codes are request problems the user can correct (422).
export const WORKSHOP_BACKEND_STATUS_BY_CODE: Readonly<Record<string, number>> = {
  "task-not-found": 404,
  "task-output-not-found": 404,
  "module-not-installed": 404,
  "module-version-unavailable": 404,
  "backend-not-declared": 404,
  "model-not-retained": 404,
  "backend-authorization-required": 409,
  "unreviewed-confirmation-required": 409,
  "module-disabled": 409,
  "module-version-blocked": 409,
  "backend-not-prepared": 409,
  "backend-identity-unknown": 409,
  "task-active": 409,
  "task-output-unavailable": 409,
  "backend-stopping": 409,
  "platform-unsupported": 409,
  "task-input-too-large": 413,
  "backend-tool-unavailable": 503,
  "backend-state-invalid": 503,
};

const CONVERT_STAGES: Readonly<Record<string, string>> = {
  generate: "export", "generate-large-format": "large_format",
  "generate-puzzle": "puzzle", "puzzle-layout-preview": "puzzle",
  crop: "crop", "bed-preview": "bed_preview", batch: "batch",
  "glb-status": "preview_3d", "layer-images": "layer_images",
  "export-materials": "preflight", "project-export-materials": "preflight",
  "color-card": "export",
};
const NAMESPACE_STAGES: Readonly<Record<string, string>> = {
  "material-sync": "material_sync", "preview-resources": "preview",
  extractor: "extractor", calibration: "calibration", lut: "lut",
  vectorize: "vectorizer", vectorizer: "vectorizer", workshop: "workshop",
  "five-color": "five_color", slicer: "slicer", feedback: "feedback", projects: "project",
  "single-stage": "calibration",
};
const lookup = (stages: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.hasOwn(stages, key) ? stages[key] : undefined;

/** A stable public operation name of a request path. The frontend has a text for each. */
export function processingStage(path: string): string {
  const parts = path.replace(/^\/+|\/+$/g, "").split("/");
  const namespace = parts[1] ?? "";
  const route = parts[2] ?? "";
  if (namespace === "convert") {
    return route.startsWith("model-surface") ? "model_surface" : lookup(CONVERT_STAGES, route) ?? "preview";
  }
  if (namespace === "system") {
    return route.includes("settings") ? "settings" : route.includes("preview") ? "preview" : "system";
  }
  return lookup(NAMESPACE_STAGES, namespace) ?? "api";
}

/**
 * The preview of a session is gone or cannot be used. The frontend offers to run the preview again because of
 * `action`; it ignores the status and the text.
 */
export function previewSessionExpired(message = "Preview data has expired. Run preview again."): HTTPException {
  return new HTTPException(409, {
    code: "preview_session_expired", message, recoverable: true, action: "rerun_preview",
  });
}

export function internalProcessingError(stage: string): HTTPException {
  return new HTTPException(500, {
    code: "internal_processing_error", stage,
    message: "Processing failed. Use the request ID to locate the error.",
    recoverable: false,
  });
}

const EBUSY = 16;
const ENOSPC = 28;
const EACCES = 13;
const EPERM = 1;
const EROFS = 30;

function isStorageFull(exc: unknown): boolean {
  // Most code gets StorageQuotaError (engine/db.ts), but some browser calls are not wrapped.
  if (typeof DOMException !== "undefined" && exc instanceof DOMException) return exc.name === "QuotaExceededError";
  return exc instanceof OSError && exc.errno === ENOSPC;
}

/** Classify allocation, storage, transport and Worker failures. Returns null for every other error. */
export function resourceError(exc: unknown, stage: string): HTTPException | null {
  if (exc instanceof ResourceLoadError) return resourceLoadException();
  if (isAllocationError(exc)) {
    return new HTTPException(507, {
      code: "processing_out_of_memory", stage, recoverable: true,
      message: "Reduce the target size or pixel density, or close other programs and retry.",
    });
  }
  if (stage === "material_sync") {
    if (exc instanceof HTTPStatusError) {
      const status = exc.response.status_code;
      if (status === 408 || status === 504) return toHttpException(new MaterialRegistryTimeoutError(), stage);
      if (status >= 500 && status < 600) return toHttpException(new MaterialRegistryNetworkError(), stage);
    }
    if (exc instanceof TimeoutError || exc instanceof TimeoutException) {
      return toHttpException(new MaterialRegistryTimeoutError(), stage);
    }
    if (exc instanceof TransportError) return toHttpException(new MaterialRegistryNetworkError(), stage);
  }
  if (exc instanceof TimeoutError) {
    return new HTTPException(504, {
      code: "processing_timeout", stage, recoverable: true,
      message: "Processing timed out. Retry with a smaller input.",
    });
  }
  if (exc instanceof BrokenProcessPool) {
    return new HTTPException(503, {
      code: "processing_worker_unavailable", stage, recoverable: true,
      message: "The processing worker stopped. Retry the operation.",
    });
  }
  let status: number;
  let code: string;
  let message: string;
  if (isStorageFull(exc)) {
    [status, code, message] = [507, "insufficient_storage", "Free up space on the destination drive and retry."];
  } else if (!(exc instanceof OSError)) {
    return null;
  } else if (exc.errno === EBUSY) {
    [status, code, message] = [409, "file_in_use", "Close the program using the file and retry."];
  } else if (exc instanceof PermissionError || [EACCES, EPERM, EROFS].includes(exc.errno ?? 0)) {
    [status, code, message] = [403, "file_permission_denied", "Check write access to the destination folder."];
  } else {
    return null;
  }
  return new HTTPException(status, { code, stage, message, recoverable: true });
}

/** Keep actionable storage errors when wrapping editor archive failures. */
export function editorProjectError(exc: Error, { exporting = false } = {}): HTTPException {
  return resourceError(exc, "project") ?? new HTTPException(422, {
    code: exporting ? "editor_project_export_failed" : "editor_project_invalid",
    message: exc.message, recoverable: false, stage: "project",
  });
}

type MaterialSelection = Record<string, unknown>;
let presentMaterialSelection: ((selection: MaterialSelection) => MaterialSelection) | null = null;

/**
 * Connect `core/export_material_selection.present_material_selection`. Python imports it on first use; here
 * that module calls this function, so small error paths do not load the export code.
 */
export function setMaterialSelectionPresenter(present: (selection: MaterialSelection) => MaterialSelection): void {
  presentMaterialSelection = present;
}

/**
 * Map domain/unknown errors to a stable HTTPException. `context` is a stage of `processingStage`, or another label:
 * `api/app.ts` replaces an unknown stage of an internal error with the one of the request.
 */
export function toHttpException(exc: unknown, context: string): HTTPException {
  if (exc instanceof HTTPException) return exc;
  if (context === "preview" && exc instanceof BrokenProcessPool) {
    return new HTTPException(503, {
      code: "preview_worker_crashed", stage: "preview", recoverable: true,
      message: "The preview process stopped unexpectedly. Complex paths or a large image " +
        "may have exhausted memory. Your image and settings are intact. Simplify the paths " +
        "or lower the image resolution and retry.",
    });
  }
  if (exc instanceof ZipBudgetError) {
    return new HTTPException(413, { code: exc.error_type, message: exc.detail, recoverable: true });
  }
  if (exc instanceof CachedPreviewAnalysisError) return previewSessionExpired();
  const resource = resourceError(exc, context);
  if (resource !== null) return resource;
  if (exc instanceof ExportStorageError) {
    const statuses: Record<string, number> = {
      export_insufficient_storage: 507, export_permission_denied: 403, export_file_in_use: 409,
    };
    const status = statuses[exc.error_type] ?? 500;
    return new HTTPException(status, {
      code: exc.error_type, message: exc.detail, volume: exc.volume,
      stage: exc.stage, available_bytes: exc.available_bytes,
      errno: exc.errno, winerror: exc.winerror, recoverable: status !== 500,
    });
  }
  if (exc instanceof PreviewCacheStorageError) {
    return new HTTPException(507, {
      code: exc.error_type,
      message: exc.detail,
      field: exc.field,
      requested_bytes: exc.requested_bytes,
      recoverable: true,
      free_bytes: exc.free_bytes,
    });
  }
  if (exc instanceof TemplateLayoutError) {
    return new HTTPException(422, { code: exc.error_type, message: exc.detail, ...exc.layout });
  }
  if (exc instanceof TemplateSlotCapacityError) {
    return new HTTPException(422, {
      code: exc.error_type,
      message: exc.detail,
      required_slots: exc.required_slots,
      available_slots: exc.available_slots,
      source_slots: exc.available_slots,
      target_slots: exc.required_slots,
      field: "filament_settings_id",
      ...exc.source,
    });
  }
  if (exc instanceof TemplateMaterialMappingError) {
    return new HTTPException(422, {
      code: exc.error_type,
      message: exc.detail,
      field: exc.field,
      material_count: exc.material_count,
      value_count: exc.value_count,
      mapping_mode: exc.mapping_mode,
      source_slots: exc.material_count,
      ...exc.projection,
    });
  }
  if (exc instanceof NativeMaterialSelectionError) {
    let selection = exc.material_selection;
    if (!selection.device_profile_id) {
      if (presentMaterialSelection === null) throw new Error("present_material_selection is not connected");
      selection = presentMaterialSelection(selection);
    }
    return new HTTPException(422, {
      error: exc.error_type,
      message: exc.detail,
      material_selection: selection,
    });
  }
  if (exc instanceof DynamicMaterialCandidateError) {
    const noCandidate = exc.phase === "exact_search" || exc.phase === "fixed_max_baseline";
    return new HTTPException(noCandidate ? 409 : 503, {
      code: noCandidate ? "dynamic_material_no_candidate" : "dynamic_material_solver_unavailable",
      message: noCandidate
        ? "No exact dynamic material candidate is available for this target."
        : "The exact dynamic material solver is temporarily unavailable.",
      recoverable: true,
      target_srgb: exc.target_srgb !== null ? [...exc.target_srgb] : null,
      layer_count: exc.layer_count,
      stage: exc.phase,
    });
  }
  if (exc instanceof DynamicMaterialSolverError) {
    return new HTTPException(503, {
      code: "dynamic_material_solver_unavailable",
      message: "The exact dynamic material solver is temporarily unavailable.",
      target_srgb: null,
      recoverable: true,
      layer_count: null,
      stage: "exact_search_engine",
    });
  }
  if (exc instanceof WorkshopBackendError) {
    return new HTTPException(WORKSHOP_BACKEND_STATUS_BY_CODE[exc.code] ?? 422, {
      code: exc.code,
      message: exc.message,
    });
  }
  if (
    exc instanceof MaterialSyncBusyError ||
    exc instanceof MaterialRegistryNetworkError ||
    exc instanceof MaterialRegistryPackageError
  ) {
    const status =
      exc instanceof MaterialSyncBusyError ? 409
        : exc instanceof MaterialRegistryTimeoutError ? 504
          : exc instanceof MaterialRegistryNetworkError ? 502
            : 422;
    return new HTTPException(status, { code: exc.error_type, message: exc.detail, recoverable: true });
  }
  if (exc instanceof MaterialArchiveUnavailableError) {
    return new HTTPException(422, { code: exc.error_type, message: exc.detail });
  }
  if (exc instanceof PuzzleLayoutError) {
    return new HTTPException(422, {
      code: exc.error_type, reason: exc.reason, message: exc.detail, recoverable: true, ...exc.measurements,
    });
  }
  if (exc instanceof SourceImageTooLargeError) {
    return new HTTPException(413, { error: exc.error_type, code: exc.error_type, message: exc.detail });
  }
  if (exc instanceof CoreValidationError) {
    const guidance: Record<string, string> = {
      cloisonne_no_printable_chamber: "请增大画幅、减小丝宽或选择含可见图形的原图。",
      cloisonne_geometry_budget_exceeded: "请缩小画幅、降低采样密度或简化 SVG 路径。",
    };
    const text = guidance[exc.error_type];
    return new HTTPException(422, {
      code: exc.error_type, message: text ? `${text} / ${exc.detail}` : exc.detail, recoverable: true,
    });
  }
  if (exc instanceof CoreDependencyError) {
    log.warning("Required processing component is unavailable", {
      event: "core_dependency_unavailable", stage: context, error_type: exc.name, error_message: exc.detail,
    });
    return new HTTPException(502, {
      code: exc.error_type, recoverable: true,
      message: "A required processing component is unavailable. Restart the application and retry, or repair the installation.",
    });
  }
  return internalProcessingError(context);
}
