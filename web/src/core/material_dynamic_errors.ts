// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_dynamic_solver.py (error types) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { RuntimeError, ValueError, registerError } from "../engine/errors";

/** Raised when every exact dynamic search engine fails. */
export class DynamicMaterialSolverError extends RuntimeError {}
registerError("DynamicMaterialSolverError", DynamicMaterialSolverError);

/** Report a failed dynamic candidate construction stage. */
export class DynamicMaterialCandidateError extends RuntimeError {
  /** Python's `message` field. Here, `message` is `str(error)`. */
  readonly raw_message: string;
  readonly layer_count: number;
  readonly phase: string;
  readonly target_srgb: [number, number, number] | null;

  constructor(
    message: string,
    options: { layer_count: number; phase: string; target_srgb?: readonly number[] | null },
  ) {
    const target = options.target_srgb ? options.target_srgb.map(Math.trunc) : null;
    if (target !== null && target.length !== 3) {
      throw new ValueError("target_srgb must contain exactly three channels");
    }
    const targetText = target !== null ? ` target_srgb=(${target.join(", ")})` : "";
    super(
      `dynamic material candidate failed: layer_count=${options.layer_count} ` +
        `phase=${options.phase}${targetText}: ${message}`,
    );
    this.raw_message = message;
    this.layer_count = options.layer_count;
    this.phase = options.phase;
    this.target_srgb = target as [number, number, number] | null;
  }
}
registerError("DynamicMaterialCandidateError", DynamicMaterialCandidateError);
