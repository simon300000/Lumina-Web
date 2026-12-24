// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s05_preview_generation.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
import { getLogger } from "../../api/structured_logging";
import { KeyError, ValueError } from "../../engine/errors";
import { LoopMaterialError } from "../errors";
import { Image } from "../../lib/pillow_image";
import { pyIntNumber } from "../../lib/py_builtins";
import { keychainLoopFootprint } from "../geometry_utils";
import { drawKeychainFootprint } from "./p06_bed_rendering";
import { asUint8Image, toImage } from "./pipeline_context";
import { buildMaterialPreviewWarningExtra, resolveMaterialPreview } from "./preview_color_utils";
import { argsort, negative, unique } from "../../lib/np_sort";
import type { ImageArray, TypedArray } from "../../lib/types";
import { LoopProfile, solveRasterLoop } from "../keychain_attachment";
import { outlineWidths } from "../outline_geometry";
import { expandedMask, outlineRadiusPx } from "../raster_frame";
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
  /** The physical footprint, with the same padding on every side if it includes the outline. */
  envelope?: ImageArray | null;
  /** The model has an outline: a click is a position on the canvas and does not snap to the model. */
  framed?: boolean;
}

const clip = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * Where the loop goes and which material it gets, or null without solid pixels. A click snaps to a solid
 * pixel unless the model is framed, a preset seats the rotated loop on the outline; both then add the offsets.
 */
export function calculateLoopInfo({
  loopPos, loopWidth, loopLength, loopHole, maskSolid, materialMatrix, targetW, targetH, pixelScale,
  angleDeg = 0.0, offsetX = 0.0, offsetY = 0.0, positionPreset = "top-center", envelope = null,
  framed = false,
}: LoopInfoOptions): LoopInfo | null {
  const { data: solid, width } = maskSolid;
  const isSolid = (row: number, col: number) => solid[row * width + col] !== 0;
  let firstSolidRow = -1;
  for (let i = 0; i < solid.length && firstSolidRow < 0; i++) if (solid[i]) firstSolidRow = Math.floor(i / width);
  if (firstSolidRow < 0) return null;

  let attachXMm: number;
  let attachYMm: number;
  if (loopPos !== null && framed) {
    attachXMm = loopPos[0] * pixelScale + offsetX;
    attachYMm = (targetH - 1 - loopPos[1]) * pixelScale + offsetY;
  } else if (loopPos !== null) {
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
    const footprint = envelope ?? maskSolid;
    const padMm = ((footprint.width - targetW) * pixelScale) / 2;
    [attachXMm, attachYMm] = calculateLoopPosition(
      positionPreset, offsetX - padMm, offsetY - padMm, footprint, targetW, targetH, pixelScale,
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

const log = getLogger("core.pipeline.s05_preview_generation");

function required(ctx: Record<string, any>, key: string): any {
  if (!(key in ctx)) throw new KeyError(key);
  return ctx[key];
}

/** Draws the loop on the RGBA preview with its resolved colour, or the colour of its material. */
function drawLoopOnPreview(
  previewRgba: ImageArray,
  loopInfo: Record<string, any>,
  colorConf: Record<string, any>,
  pixelScale: number,
): ImageArray {
  const preview = Image.fromArray(previewRgba);
  let rgba = loopInfo.color_rgba;
  if (rgba === null || rgba === undefined) {
    const resolution = resolveMaterialPreview({
      materialId: loopInfo.color_id, slotNames: colorConf.slots, previewColors: colorConf.preview, colorConf,
    });
    if (!resolution.isResolved) throw new ValueError("Loop material preview color is unavailable for drawing");
    rgba = resolution.rgba;
  }
  const footprint = keychainLoopFootprint(
    loopInfo.width_mm, loopInfo.length_mm, loopInfo.hole_dia_mm, loopInfo.attach_x_mm, loopInfo.attach_y_mm,
    loopInfo.angle_deg ?? 0.0,
  );
  drawKeychainFootprint(preview, footprint, [0, preview.height], 1 / pixelScale, rgba);
  return preview.toUint8Array();
}

/** S05: the 2D preview, with the keychain loop if one is wanted. Call initGeos() first when it is. */
export function run(ctx: Record<string, any>): Record<string, any> {
  const started = performance.now();
  const matchedRgb = required(ctx, "matched_rgb");
  const maskSolid: ImageArray = toImage(required(ctx, "mask_solid"));
  const targetW: number = required(ctx, "target_w");
  const targetH: number = required(ctx, "target_h");
  const pixelScale: number = required(ctx, "pixel_scale");
  const colorConf = required(ctx, "color_conf");

  // preview_rgba[mask_solid, :3] = matched_rgb[mask_solid]; the assignment converts to uint8.
  const source = asUint8Image(matchedRgb).data;
  let previewRgba: ImageArray = { data: new Uint8Array(targetH * targetW * 4), height: targetH, width: targetW, channels: 4 };
  for (let i = 0; i < maskSolid.data.length; i++) {
    if (!maskSolid.data[i]) continue;
    previewRgba.data.set(source.subarray(i * 3, i * 3 + 3), i * 4);
    previewRgba.data[i * 4 + 3] = 255;
  }

  let loopInfo: Record<string, any> | null = null;
  const addLoop = ctx.add_loop ?? false;
  if (addLoop) {
    let envelope = maskSolid;
    if (ctx.backing_mask) {
      const backing = toImage(ctx.backing_mask).data;
      envelope = { ...maskSolid, data: Uint8Array.from(maskSolid.data, (value, i) => (value || backing[i] ? 1 : 0)) };
    }
    const widths = outlineWidths(ctx);
    const framed = widths.some(Boolean);
    if (framed && (ctx.loop_pos ?? null) === null) {
      const [outer, inner] = widths.map((width) => outlineRadiusPx(width, pixelScale));
      const { padded, envelope: expanded } = expandedMask(envelope, outer, inner);
      envelope = { ...expanded, channels: 1 };
      // S06 reshapes cloisonné artwork for the nozzle. Only ordinary raster jobs keep the same footprint.
      if (!ctx.enable_cloisonne) {
        const data = expanded.data.map((value, i) => value & (padded.data[i] ^ 1));
        ctx.outline_ring = { data, height: expanded.height, width: expanded.width };
      }
    }
    loopInfo = calculateLoopInfo({
      loopPos: ctx.loop_pos ?? null,
      loopWidth: ctx.loop_width ?? 5.0,
      loopLength: ctx.loop_length ?? 10.0,
      loopHole: ctx.loop_hole ?? 3.0,
      maskSolid,
      materialMatrix: required(ctx, "material_matrix"),
      targetW, targetH, pixelScale,
      angleDeg: ctx.loop_angle ?? 0.0,
      offsetX: ctx.loop_offset_x ?? 0.0,
      offsetY: ctx.loop_offset_y ?? 0.0,
      positionPreset: ctx.loop_position_preset || "top-center",
      envelope,
      framed,
    }) as Record<string, any> | null;
    if (loopInfo) {
      const slotNames = ctx.slot_names;
      const previewColors = ctx.preview_colors;
      const resolution = resolveMaterialPreview({ materialId: loopInfo.color_id, slotNames, previewColors, colorConf });
      if (!resolution.isResolved) {
        log.warning("Loop material preview metadata is unresolved", buildMaterialPreviewWarningExtra(resolution, {
          slotNames, previewColors, colorConf, materialSource: ctx.material_source ?? "lut",
        }));
        throw LoopMaterialError.unresolved(resolution.material_id, resolution.source);
      }
      loopInfo.material_name = resolution.material_name;
      loopInfo.color_rgba = [...resolution.rgba!];
      loopInfo.color_source = resolution.source;
      previewRgba = drawLoopOnPreview(previewRgba, loopInfo, colorConf, pixelScale);
    }
  }

  ctx.preview_rgba = previewRgba;
  ctx.preview_img = Image.fromArray(previewRgba);
  ctx.loop_info = loopInfo;
  const elapsed = (performance.now() - started) / 1000;
  const timings = ctx._hifi_timings ?? {};
  timings.preview_gen_s = elapsed;
  ctx._hifi_timings = timings;
  log.debug(`preview_gen done: ${elapsed.toFixed(3)}s`, {
    event: "s05_preview_gen_done", duration_ms: Math.round(elapsed * 1e6) / 1000, width: targetW, height: targetH,
    loop_enabled: Boolean(addLoop), loop_added: loopInfo !== null,
  });
  return ctx;
}
