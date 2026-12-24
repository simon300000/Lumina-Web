// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py (PrinterConfig, cloisonne_wire_width_limits) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors.ts";
import { formatGeneral } from "../lib/py_builtins.ts";

/** Physical printer parameters (layer height, nozzle, backing). */
export class PrinterConfig {
  static LAYER_HEIGHT = 0.08;
  static NOZZLE_WIDTH = 0.42;
  static COLOR_LAYERS = 5;
  static BACKING_MM = 1.2;
  static MAX_BACKING_THICKNESS_MM = 10.0;
  static BACKING_INFILL_DENSITY_MIN_PERCENT = 5;
  static BACKING_INFILL_DENSITY_DEFAULT_PERCENT = 100;
  static BACKING_INFILL_DENSITY_MAX_PERCENT = 100;
  static VIEWING_SURFACE_SOLID_DEPTH_MM = 3.0;
  static SHRINK_OFFSET = 0.02;
}

/** The printable nominal wall width and the maximum local diameter, in mm. */
export function cloisonneWireWidthLimits(requestedWidth: number, nozzle: number): [width: number, limit: number] {
  const width = Math.max(requestedWidth, 1.125 * nozzle);
  const limit = 2.2 * requestedWidth;
  if (width > limit) {
    throw new ValueError(
      `Cloisonné wire_width_mm=${formatGeneral(requestedWidth)} allows at most ${formatGeneral(limit)} mm, ` +
        `but this nozzle needs a ${formatGeneral(width)} mm wall. Increase wire_width_mm or use a smaller nozzle.`,
    );
  }
  return [width, limit];
}
