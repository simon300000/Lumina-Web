// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/backing_infill.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Backing infill rules shared by converter export paths.
 *
 * The slicer receives one global sparse-infill density for deep backing plus
 * 100-percent object-height ranges adjacent to each viewing surface. Keeping
 * the geometry math here prevents raster, vector, batch, and tiled exports from
 * drifting apart.
 */

import { PyTypeError, ValueError } from "../engine/errors.ts";
import { PrinterConfig } from "../config/printer_config.ts";
import { pyFloatValue, pyRepr, pyStrip } from "../lib/py_builtins.ts";

const VALID_FACES: readonly string[] = ["down", "up", "double"];

/** Model Z range in millimetres. */
export type ZRange = [minZ: number, maxZ: number];

/** Validate and normalize a backing infill percentage. Integer-valued floats are accepted. */
export function normalizeBackingInfillDensityPercent(value: unknown): number {
  let density = NaN;
  try {
    if (typeof value !== "boolean") density = pyFloatValue(value);
  } catch (error) {
    if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
  }
  if (!Number.isInteger(density)) {
    throw new ValueError("Backing infill density must be an integer percentage.");
  }
  const minimum = PrinterConfig.BACKING_INFILL_DENSITY_MIN_PERCENT;
  const maximum = PrinterConfig.BACKING_INFILL_DENSITY_MAX_PERCENT;
  if (density < minimum || density > maximum) {
    throw new ValueError(`Backing infill density must be between ${minimum}% and ${maximum}%.`);
  }
  return density;
}

function normalizeFace(face: string): string {
  const normalized = pyStrip(face).toLowerCase();
  if (!VALID_FACES.includes(normalized)) {
    throw new ValueError(`Unsupported viewing-surface orientation: ${pyRepr(face)}`);
  }
  return normalized;
}

/**
 * Resolve the global density after applying the solid-surface contract.
 *
 * A backing that is no deeper than the protected surface zone is globally
 * solid. For double-sided work, both protected zones are considered and an
 * overlapping pair likewise makes the whole backing solid. `solidDepthMm`
 * overrides the canonical configuration value.
 */
export function resolveEffectiveBackingInfillDensityPercent(
  requestedDensityPercent: unknown,
  options: { baseHeightMm: number; face: string; solidDepthMm?: number | null },
): number {
  const requested = normalizeBackingInfillDensityPercent(requestedDensityPercent);
  const baseHeight = options.baseHeightMm;
  if (!Number.isFinite(baseHeight) || baseHeight < 0) {
    throw new ValueError("Backing height must be a finite non-negative value.");
  }
  const face = normalizeFace(options.face);
  const depth = resolveSolidDepthMm(options.solidDepthMm);
  if (baseHeight <= 0) return PrinterConfig.BACKING_INFILL_DENSITY_MAX_PERCENT;
  const protectedBackingDepth = depth * (face === "double" ? 2 : 1);
  if (baseHeight <= protectedBackingDepth + 1e-9) {
    return PrinterConfig.BACKING_INFILL_DENSITY_MAX_PERCENT;
  }
  return requested;
}

/**
 * Return sorted, non-overlapping model Z ranges that must use 100-percent infill.
 *
 * The configured depth is measured through the backing starting at the
 * colour/backing interface. Optical colour layers are included in the same
 * protected range so the complete viewing-side volume remains solid.
 * `colorHeightMm` is the optical colour height per viewing side.
 */
export function getViewingSurfaceSolidZRanges(options: {
  baseHeightMm: number;
  colorHeightMm: number;
  face: string;
  solidDepthMm?: number | null;
}): ZRange[] {
  const baseHeight = options.baseHeightMm;
  const colorHeight = options.colorHeightMm;
  if (!Number.isFinite(baseHeight) || baseHeight <= 0) return [];
  if (!Number.isFinite(colorHeight) || colorHeight < 0) {
    throw new ValueError("Color height must be a finite non-negative value.");
  }
  const face = normalizeFace(options.face);
  const depth = Math.min(resolveSolidDepthMm(options.solidDepthMm), baseHeight);
  if (face === "down") return [[0.0, colorHeight + depth]];
  if (face === "up") return [[baseHeight - depth, baseHeight + colorHeight]];

  const totalHeight = baseHeight + 2.0 * colorHeight;
  return mergeTouchingRanges([
    [0.0, colorHeight + depth],
    [colorHeight + baseHeight - depth, totalHeight],
  ]);
}

function resolveSolidDepthMm(value: number | null | undefined): number {
  const depth = value ?? PrinterConfig.VIEWING_SURFACE_SOLID_DEPTH_MM;
  if (!Number.isFinite(depth) || depth <= 0) {
    throw new ValueError("Viewing-surface solid depth must be a positive value.");
  }
  return depth;
}

function mergeTouchingRanges(ranges: ZRange[]): ZRange[] {
  const normalized = ranges
    .filter(([start, end]) => end > start + 1e-9)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: ZRange[] = [];
  for (const [start, end] of normalized) {
    const last = merged[merged.length - 1];
    if (!last || start > last[1] + 1e-9) merged.push([start, end]);
    else last[1] = Math.max(last[1], end);
  }
  return merged;
}
