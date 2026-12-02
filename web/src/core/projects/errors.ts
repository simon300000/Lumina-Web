// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/errors.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { registerError } from "../../engine/errors.ts";

/**
 * Domain errors for editable Lumina project packages.
 *
 * They are registered with the module name (`core.projects.…`) because `wasm/fatcat.ts` registers FatCat's own
 * `ProjectValidationError`; `name` is still the Python class name.
 */

/** Base class for project package failures. */
export class ProjectError extends Error {
  readonly code: string = "project_error";
}
registerError("core.projects.ProjectError", ProjectError);

/** Raised when an in-memory project snapshot is invalid. */
export class ProjectValidationError extends ProjectError {
  override readonly code: string = "project_validation_error";
}
registerError("core.projects.ProjectValidationError", ProjectValidationError);

/** Raised when a package is not a supported lumina-project. */
export class ProjectFormatError extends ProjectError {
  override readonly code: string = "project_format_error";
}
registerError("core.projects.ProjectFormatError", ProjectFormatError);

/** Raised when untrusted package input violates safety limits. */
export class ProjectSecurityError extends ProjectError {
  override readonly code: string = "project_security_error";
}
registerError("core.projects.ProjectSecurityError", ProjectSecurityError);

/** Raised when a package exceeds a bounded resource budget. */
export class ProjectResourceLimitError extends ProjectSecurityError {
  override readonly code: string = "project_resource_limit";
}
registerError("core.projects.ProjectResourceLimitError", ProjectResourceLimitError);
