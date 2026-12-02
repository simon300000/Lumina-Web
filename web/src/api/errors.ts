// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/errors.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  CoreDependencyError,
  CoreError,
  CoreValidationError,
  MaterialArchiveUnavailableError,
  MaterialRegistryNetworkError,
  MaterialRegistryPackageError,
  MaterialRegistryTimeoutError,
  MaterialSyncBusyError,
  NativeMaterialSelectionError,
  PreviewCacheStorageError,
  TemplateLayoutError,
  TemplateMaterialMappingError,
  TemplateSlotCapacityError,
} from "../core/errors";
import { DynamicMaterialCandidateError, DynamicMaterialSolverError } from "../core/material_dynamic_errors";
import { WorkshopBackendError } from "../core/workshop/errors";
import { ResourceLoadError } from "../engine/site_files";
import { HTTPException } from "../engine/http";

/** Response for a file of the site that could not be loaded. The user can try again. */
export function resourceLoadException(): HTTPException {
  return new HTTPException(503, {
    code: "resource_load_failed",
    message: "A program file could not be loaded. Check the network connection and try again.",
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

type MaterialSelection = Record<string, unknown>;
let presentMaterialSelection: ((selection: MaterialSelection) => MaterialSelection) | null = null;

/**
 * Connect `core/export_material_selection.present_material_selection`. Python imports it on first use; here
 * that module calls this function, so small error paths do not load the export code.
 */
export function setMaterialSelectionPresenter(present: (selection: MaterialSelection) => MaterialSelection): void {
  presentMaterialSelection = present;
}

/** Map domain/unknown errors to a stable HTTPException. */
export function toHttpException(exc: unknown, context: string): HTTPException {
  if (exc instanceof HTTPException) return exc;
  if (exc instanceof ResourceLoadError) return resourceLoadException();
  if (exc instanceof PreviewCacheStorageError) {
    return new HTTPException(507, {
      code: exc.error_type,
      message: exc.detail,
      field: exc.field,
      requested_bytes: exc.requested_bytes,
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
    return new HTTPException(status, { code: exc.error_type, message: exc.detail });
  }
  if (exc instanceof MaterialArchiveUnavailableError) {
    return new HTTPException(422, { code: exc.error_type, message: exc.detail });
  }
  if (exc instanceof CoreValidationError) return new HTTPException(422, exc.detail);
  if (exc instanceof CoreDependencyError) return new HTTPException(502, exc.detail);
  if (exc instanceof CoreError) return new HTTPException(500, exc.detail);
  return new HTTPException(500, `${context} failed. Check the server log for details.`);
}
