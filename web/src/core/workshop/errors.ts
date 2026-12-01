// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/workshop/errors.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { registerError } from "../../engine/errors";

/** Base error for Workshop domain operations. */
export class WorkshopError extends Error {}
registerError("WorkshopError", WorkshopError);

/** Raised when a Workshop package fails closed validation. */
export class WorkshopPackageError extends WorkshopError {}
registerError("WorkshopPackageError", WorkshopPackageError);

/** Raised when a Registry index or signature is not trustworthy. */
export class WorkshopRegistryError extends WorkshopError {}
registerError("WorkshopRegistryError", WorkshopRegistryError);

/** Raised when a remote module release fails its trust boundary. */
export class WorkshopReleaseError extends WorkshopError {}
registerError("WorkshopReleaseError", WorkshopReleaseError);

/** Raised when an install-state transaction cannot converge safely. */
export class WorkshopInstallError extends WorkshopError {}
registerError("WorkshopInstallError", WorkshopInstallError);

/** Raised by the module backend runtime with a stable error code. */
export class WorkshopBackendError extends WorkshopError {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
registerError("WorkshopBackendError", WorkshopBackendError);
