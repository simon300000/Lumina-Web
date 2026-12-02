// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_hosted.py and api/feedback_materials_bundle.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { registerError } from "../engine/errors";

/** Upload failure with a stable category that contains no sensitive data. */
export class HostedSubmissionError extends Error {
  constructor(readonly error_type: string, message: string, readonly http_status: number | null = null) {
    super(message);
  }
}
registerError("HostedSubmissionError", HostedSubmissionError);

/** Packing materials took longer than its time limit. */
export class PackagingTimeoutError extends Error {}
registerError("PackagingTimeoutError", PackagingTimeoutError);
