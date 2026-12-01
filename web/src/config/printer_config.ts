// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py (PrinterConfig) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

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
