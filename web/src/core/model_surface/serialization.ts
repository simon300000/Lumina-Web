// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/serialization.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Payloads are parsed JSON. The polygon area fallback needs `await initGeos()` first.

import { ValueError } from "../../engine/errors.ts";
import { pyBool, pyFloatValue, pyGet, pyGetItem, pyIntNumber, pyIterate, pyStr } from "../../lib/py_builtins.ts";
import { Polygon } from "../../wasm/geos.ts";
import { type SurfacePlacement, surfacePlacement } from "./artwork.ts";
import { EdgeMode, type SurfaceFootprint, type Vec2, type Vec3, edgeMode } from "./types.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** `value or fallback` for JSON values. */
const or = (value: any, fallback: () => any): any => (pyBool(value) ? value : fallback());

/** Deserialize a JSON-compatible payload into a surface footprint. */
export function surfaceFootprintFromPayload(payload: any): SurfaceFootprint {
  const framePayload = pyGetItem(payload, "frame");
  if (framePayload === null || typeof framePayload !== "object" || Array.isArray(framePayload)) {
    throw new ValueError("footprint.frame must be an object");
  }

  const outer = points2d(pyGetItem(payload, "outer"));
  const holes = pyIterate(pyGet(payload, "holes", [])).map(points2d);
  const boundsMin = pyGet(payload, "bounds_min") !== null ? point2d(pyGet(payload, "bounds_min")) : boundsMinOf(outer);
  const boundsMax = pyGet(payload, "bounds_max") !== null ? point2d(pyGet(payload, "bounds_max")) : boundsMaxOf(outer);
  const width = pyFloatValue(or(pyGet(payload, "bounds_width_mm"), () => boundsMax[0] - boundsMin[0]));
  const height = pyFloatValue(or(pyGet(payload, "bounds_height_mm"), () => boundsMax[1] - boundsMin[1]));
  const area = pyFloatValue(or(pyGet(payload, "area_mm2"), () => polygonArea(outer, holes)));
  return {
    frame: {
      origin: point3d(pyGetItem(framePayload, "origin")),
      normal: point3d(pyGetItem(framePayload, "normal")),
      u_axis: point3d(pyGetItem(framePayload, "u_axis")),
      v_axis: point3d(pyGetItem(framePayload, "v_axis")),
    },
    outer,
    holes,
    bounds_min: boundsMin,
    bounds_max: boundsMax,
    bounds_width_mm: width,
    bounds_height_mm: height,
    area_mm2: area,
    hole_count: pyIntNumber(pyGet(payload, "hole_count", holes.length)),
    face_indices: pyIterate(pyGet(payload, "face_indices", [])),
  };
}

/** Deserialize artwork placement settings from a JSON payload. */
export function surfacePlacementFromPayload(payload: any): SurfacePlacement {
  return surfacePlacement({
    mode: edgeMode(pyStr(pyGet(payload, "mode", EdgeMode.EDGE_TO_EDGE))),
    offset_x_mm: pyFloatValue(pyGet(payload, "offset_x_mm", 0.0)),
    offset_y_mm: pyFloatValue(pyGet(payload, "offset_y_mm", 0.0)),
    scale: pyFloatValue(pyGet(payload, "scale", 1.0)),
    rotation_deg: pyFloatValue(pyGet(payload, "rotation_deg", 0.0)),
    inset_mm: pyFloatValue(pyGet(payload, "inset_mm", 0.0)),
  });
}

function points2d(raw: any): Vec2[] {
  if (!Array.isArray(raw)) throw new ValueError("2D point ring must be a list");
  const points = raw.map(point2d);
  if (points.length < 3) throw new ValueError("2D point ring must contain at least three points");
  return points;
}

function point2d(raw: any): Vec2 {
  if (!Array.isArray(raw) || raw.length !== 2) throw new ValueError("2D point must have two numbers");
  return [pyFloatValue(raw[0]), pyFloatValue(raw[1])];
}

function point3d(raw: any): Vec3 {
  if (!Array.isArray(raw) || raw.length !== 3) throw new ValueError("3D point must have three numbers");
  return [pyFloatValue(raw[0]), pyFloatValue(raw[1]), pyFloatValue(raw[2])];
}

/** Python min()/max() keep the first of equal values; NaN never compares smaller or larger. */
function boundsMinOf(points: readonly Vec2[]): Vec2 {
  let x = points[0]![0];
  let y = points[0]![1];
  for (const point of points.slice(1)) {
    if (point[0] < x) x = point[0];
    if (point[1] < y) y = point[1];
  }
  return [x, y];
}

function boundsMaxOf(points: readonly Vec2[]): Vec2 {
  let x = points[0]![0];
  let y = points[0]![1];
  for (const point of points.slice(1)) {
    if (point[0] > x) x = point[0];
    if (point[1] > y) y = point[1];
  }
  return [x, y];
}

function polygonArea(outer: readonly Vec2[], holes: readonly (readonly Vec2[])[]): number {
  let polygon = new Polygon(outer as [number, number][], holes as [number, number][][]);
  if (!polygon.isValid) return polygon.buffer(0).area;
  return polygon.area;
}
