// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) config.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Directory of the material library in `engine/user_files.ts`. */
export const MATERIALS_DIR = "materials";

/** `config.PrinterConfig`. Only the field that `core/lut_board_preview.py` reads is ported. */
export const PrinterConfig = { NOZZLE_WIDTH: 0.42 } as const;
