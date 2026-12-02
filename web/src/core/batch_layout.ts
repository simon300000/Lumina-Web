// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/batch_layout/layout_helper.py (and core/batch_layout/__init__.py)
// @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Single-plate shelf-by-row layout for batch-mode merged 3MF. No I/O; the gap is the module constant GAP_MM.
// Invalid input only raises CoreValidationError.

import { floatRepr } from "../lib/python_json";
import { CoreValidationError } from "./errors";

/** Layout gap in millimetres. Not a parameter. */
export const GAP_MM = 2.0;

/** XY footprint of one object in millimetres. */
export interface XYBBox {
  readonly width_mm: number;
  readonly depth_mm: number;
}

/** Translation (lower-left bbox corner) of one object on the plate. May be negative when the group is larger. */
export interface Placement {
  readonly tx_mm: number;
  readonly ty_mm: number;
}

export interface LayoutResult {
  /** One per input, in input order. */
  readonly placements: readonly Placement[];
  /** True if any placed bbox extends outside [0, plate_width_mm] x [0, plate_depth_mm]. */
  readonly exceeds_plate: boolean;
}

function validateInputs(bboxes: readonly XYBBox[], plateWidthMm: number, plateDepthMm: number): void {
  if (plateWidthMm <= 0) throw new CoreValidationError(`plate_width_mm must be > 0, got ${floatRepr(plateWidthMm)}`);
  if (plateDepthMm <= 0) throw new CoreValidationError(`plate_depth_mm must be > 0, got ${floatRepr(plateDepthMm)}`);
  bboxes.forEach((bb, idx) => {
    if (bb.width_mm <= 0) {
      throw new CoreValidationError(`bboxes[${idx}].width_mm must be > 0, got ${floatRepr(bb.width_mm)}`);
    }
    if (bb.depth_mm <= 0) {
      throw new CoreValidationError(`bboxes[${idx}].depth_mm must be > 0, got ${floatRepr(bb.depth_mm)}`);
    }
  });
}

/** `layout_shelf_by_row`: place the boxes row by row from the left, then centre the group on the plate. */
export function layoutShelfByRow(
  bboxes: readonly XYBBox[],
  plateWidthMm: number,
  plateDepthMm: number,
): LayoutResult {
  validateInputs(bboxes, plateWidthMm, plateDepthMm);
  if (bboxes.length === 0) return { placements: [], exceeds_plate: false };

  const placements: Placement[] = [];
  let rowOriginY = 0.0;
  let cursorX = 0.0;
  let rowMaxDepth = 0.0;
  let isFirstInRow = true;

  for (const bb of bboxes) {
    if (isFirstInRow) {
      const tx = 0.0;
      placements.push({ tx_mm: tx, ty_mm: rowOriginY });
      cursorX = tx + bb.width_mm;
      rowMaxDepth = bb.depth_mm;
      isFirstInRow = false;
      continue;
    }
    const candidateTx = cursorX + GAP_MM;
    const candidateRight = candidateTx + bb.width_mm;
    if (candidateRight <= plateWidthMm) {
      placements.push({ tx_mm: candidateTx, ty_mm: rowOriginY });
      cursorX = candidateRight;
      if (bb.depth_mm > rowMaxDepth) rowMaxDepth = bb.depth_mm;
    } else {
      rowOriginY = rowOriginY + rowMaxDepth + GAP_MM;
      const tx = 0.0;
      placements.push({ tx_mm: tx, ty_mm: rowOriginY });
      cursorX = tx + bb.width_mm;
      rowMaxDepth = bb.depth_mm;
    }
  }

  // Python's min()/max() over the same values in the same order.
  const minX = Math.min(...placements.map((p) => p.tx_mm));
  const minY = Math.min(...placements.map((p) => p.ty_mm));
  const maxX = Math.max(...placements.map((p, i) => p.tx_mm + bboxes[i]!.width_mm));
  const maxY = Math.max(...placements.map((p, i) => p.ty_mm + bboxes[i]!.depth_mm));
  const groupWidth = maxX - minX;
  const groupDepth = maxY - minY;
  const offsetX = (plateWidthMm - groupWidth) / 2.0 - minX;
  const offsetY = (plateDepthMm - groupDepth) / 2.0 - minY;
  const centered = placements.map((p) => ({ tx_mm: p.tx_mm + offsetX, ty_mm: p.ty_mm + offsetY }));

  const exceedsPlate = centered.some((p, i) => {
    const bb = bboxes[i]!;
    return p.tx_mm + bb.width_mm > plateWidthMm || p.ty_mm + bb.depth_mm > plateDepthMm || p.tx_mm < 0 || p.ty_mm < 0;
  });
  return { placements: centered, exceeds_plate: exceedsPlate };
}
