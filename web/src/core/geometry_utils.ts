// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/geometry_utils.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { getLogger } from "../api/structured_logging";
import { linspace } from "../lib/np_math";
import { matmul } from "../lib/np_reduce";
import type { Trimesh } from "../lib/trimesh";
import { extrudePolygon } from "../lib/trimesh_ops";
import { Polygon } from "../wasm/geos";

const log = getLogger("core.geometry_utils");

export const KEYCHAIN_JOINT_INSET_MM = 0.4;
const KEYCHAIN_ARC_SEGMENTS = 32;

/**
 * The outline of a keychain loop in artwork XY, with its hole. It is rotated about the middle of its foot,
 * which is then placed at the attachment point. Call initGeos() first.
 */
export function keychainLoopFootprint(
  widthMm: number,
  lengthMm: number,
  holeDiaMm: number,
  attachXMm: number,
  attachYMm: number,
  angleDeg = 0.0,
): Polygon {
  const radius = widthMm / 2;
  const rectHeight = Math.max(0.2, lengthMm - radius);
  const holeRadius = Math.min(holeDiaMm / 2, radius * 0.8, rectHeight * 0.8);

  const outer = [-radius, 0.0, radius, 0.0];
  for (const angle of linspace(0.0, Math.PI, KEYCHAIN_ARC_SEGMENTS + 1)) {
    outer.push(radius * Math.cos(angle), rectHeight + radius * Math.sin(angle));
  }
  const hole: number[] = [];
  for (const angle of linspace(0.0, 2 * Math.PI, KEYCHAIN_ARC_SEGMENTS, false)) {
    hole.push(holeRadius * Math.cos(angle), rectHeight + holeRadius * Math.sin(angle));
  }

  const radians = angleDeg * (Math.PI / 180);
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const rotation = Float64Array.of(cosine, sine, -sine, cosine);
  const place = (ring: number[]): Float64Array =>
    Float64Array.from(matmul(Float64Array.from(ring), rotation, 2), (value, i) =>
      value + (i % 2 === 0 ? attachXMm : attachYMm));
  return new Polygon(place(outer), [place(hole)]);
}

/**
 * The mesh of a keychain loop: {@link keychainLoopFootprint} extruded from z = 0 to `thicknessMm`, with
 * trimesh's earcut. Call initGeos() and initEarcut() first.
 */
export function createKeychainLoop(
  widthMm: number,
  lengthMm: number,
  holeDiaMm: number,
  thicknessMm: number,
  attachXMm: number,
  attachYMm: number,
  angleDeg = 0.0,
): Trimesh {
  log.debug("Creating keychain loop mesh", {
    event: "keychain_loop_mesh_started",
    width_mm: widthMm,
    length_mm: lengthMm,
    hole_dia_mm: holeDiaMm,
    thickness_mm: thicknessMm,
    attach_x_mm: attachXMm,
    attach_y_mm: attachYMm,
    angle_deg: angleDeg,
  });
  const polygon = keychainLoopFootprint(widthMm, lengthMm, holeDiaMm, attachXMm, attachYMm, angleDeg);
  const mesh = extrudePolygon(polygon, thicknessMm);
  log.debug("Keychain loop mesh created", {
    event: "keychain_loop_mesh_created",
    vertex_count: mesh.vertexCount,
    face_count: mesh.faceCount,
  });
  return mesh;
}
