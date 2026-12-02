// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s05_preview_generation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only _calculate_loop_position and _calculate_loop_info so far. run() and _draw_loop_on_preview need
// preview_color_utils, which is not ported yet, so S05 is not complete.

import { pyIntNumber } from "../../lib/py_builtins";
import { argsort, negative, unique } from "../../lib/np_sort";
import type { ImageArray, TypedArray } from "../../lib/types";
import { LoopProfile, solveRasterLoop } from "../keychain_attachment";
import type { MaterialMatrix } from "../recipe_order";

/** Seats the rotated loop on the outline of the raster, then adds the signed offsets. */
function calculateLoopPosition(
  positionPreset: string,
  offsetX: number,
  offsetY: number,
  maskSolid: ImageArray,
  targetW: number,
  targetH: number,
  pixelScale: number,
  profile = new LoopProfile(4.0, 8.0, 2.5, 0.0),
): [number, number] {
  let x: number;
  let y: number;
  if (maskSolid.data.some((value) => value !== 0)) {
    [[x, y]] = solveRasterLoop(maskSolid, pixelScale, pixelScale, profile, positionPreset);
  } else {
    x = (targetW * pixelScale) / 2;
    y = (targetH * pixelScale) / 2;
  }
  return [x + offsetX, y + offsetY];
}

export interface LoopInfo {
  attach_x_mm: number;
  attach_y_mm: number;
  width_mm: number;
  length_mm: number;
  hole_dia_mm: number;
  color_id: number;
  angle_deg: number;
}

export interface LoopInfoOptions {
  /** A click in pixels, or null to use the preset. */
  loopPos: readonly [number, number] | null;
  loopWidth: number;
  loopLength: number;
  loopHole: number;
  maskSolid: ImageArray;
  materialMatrix: MaterialMatrix;
  targetW: number;
  targetH: number;
  /** mm per pixel */
  pixelScale: number;
  angleDeg?: number;
  offsetX?: number;
  offsetY?: number;
  positionPreset?: string;
  backingMask?: ImageArray | null;
}

const clip = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * Where the loop goes and which material it gets, or null without solid pixels. A click snaps to a solid
 * pixel, a preset seats the rotated loop on the outline; both then add the offsets.
 */
export function calculateLoopInfo({
  loopPos, loopWidth, loopLength, loopHole, maskSolid, materialMatrix, targetW, targetH, pixelScale,
  angleDeg = 0.0, offsetX = 0.0, offsetY = 0.0, positionPreset = "top-center", backingMask = null,
}: LoopInfoOptions): LoopInfo | null {
  const { data: solid, width } = maskSolid;
  const isSolid = (row: number, col: number) => solid[row * width + col] !== 0;
  let firstSolidRow = -1;
  for (let i = 0; i < solid.length && firstSolidRow < 0; i++) if (solid[i]) firstSolidRow = Math.floor(i / width);
  if (firstSolidRow < 0) return null;

  let attachXMm: number;
  let attachYMm: number;
  if (loopPos !== null) {
    let attachCol = clip(pyIntNumber(loopPos[0]), 0, targetW - 1);
    const attachRow = clip(pyIntNumber(loopPos[1]), 0, targetH - 1);
    let topRow = -1;
    let best = Infinity;
    // The nearest solid pixel in the column; the first one of equal distances.
    for (let row = 0; row < maskSolid.height; row++) {
      if (isSolid(row, attachCol) && Math.abs(row - attachRow) < best) {
        best = Math.abs(row - attachRow);
        topRow = row;
      }
    }
    if (topRow < 0) {
      topRow = firstSolidRow;
      best = Infinity;
      let nearest = -1;
      for (let col = 0; col < width; col++) {
        if (isSolid(topRow, col) && Math.abs(col - attachCol) < best) {
          best = Math.abs(col - attachCol);
          nearest = col;
        }
      }
      attachCol = nearest >= 0 ? nearest : Math.floor(targetW / 2);
    }
    attachCol = clip(attachCol, 0, targetW - 1);
    attachXMm = attachCol * pixelScale + offsetX;
    attachYMm = (targetH - 1 - topRow) * pixelScale + offsetY;
  } else {
    let footprint = maskSolid;
    if (backingMask !== null) {
      footprint = { ...maskSolid, data: solid.map((value, i) => (value || backingMask.data[i] ? 1 : 0)) };
    }
    [attachXMm, attachYMm] = calculateLoopPosition(
      positionPreset, offsetX, offsetY, footprint, targetW, targetH, pixelScale,
      new LoopProfile(loopWidth, loopLength, loopHole, angleDeg),
    );
  }

  // Like int(np.clip(...)): NaN and infinity raise the errors of int().
  const attachCol = pyIntNumber(clip(attachXMm / pixelScale, 0, targetW - 1));
  const topRow = pyIntNumber(clip(targetH - 1 - attachYMm / pixelScale, 0, targetH - 1));

  // The most common material near the anchor, other than 0. Ties follow NumPy's argsort.
  const [rows, cols, layers] = materialMatrix.shape;
  const values: number[] = [];
  for (let row = Math.max(0, topRow - 2); row < Math.min(rows, topRow + 3); row++) {
    for (let col = Math.max(0, attachCol - 3); col < Math.min(cols, attachCol + 4); col++) {
      for (let layer = 0, at = (row * cols + col) * layers; layer < layers; layer++) {
        const value = Number(materialMatrix.data[at + layer]);
        if (value >= 0) values.push(value);
      }
    }
  }
  let colorId = 0;
  if (values.length > 0) {
    const { values: ids, counts } = unique(Float64Array.from(values), { counts: true });
    for (const index of argsort(negative(Float64Array.from(counts)) as TypedArray)) {
      if (ids[index] !== 0) {
        colorId = ids[index];
        break;
      }
    }
  }
  return {
    attach_x_mm: attachXMm,
    attach_y_mm: attachYMm,
    width_mm: loopWidth,
    length_mm: loopLength,
    hole_dia_mm: loopHole,
    color_id: colorId,
    angle_deg: angleDeg,
  };
}
