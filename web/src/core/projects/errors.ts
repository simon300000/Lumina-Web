// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/errors.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { registerError } from "../../engine/errors.ts";

/** Domain errors for editable Lumina project packages. Only the ones used by `export.ts` are ported. */

/** Base class for project package failures. */
export class ProjectError extends Error {
  readonly code: string = "project_error";
}
registerError("ProjectError", ProjectError);

/** Raised when an in-memory project snapshot is invalid. */
export class ProjectValidationError extends ProjectError {
  override readonly code = "project_validation_error";
}
registerError("ProjectValidationError", ProjectValidationError);
