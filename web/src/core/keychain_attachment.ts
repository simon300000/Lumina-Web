// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/keychain_attachment.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Places keychain loops in artwork millimetres and checks the joint of the final scene. Call initGeos() first.

import { ValueError } from "../engine/errors";
import { pyRoundInt } from "../lib/py_builtins";
import type { Scene, Trimesh } from "../lib/trimesh";
import type { ImageArray } from "../lib/types";
import {
  type Geometry,
  GeometryCollection,
  MultiPoint,
  Point,
  Polygon,
  area,
  box,
  convexHull,
  getParts,
  intersection,
  nearestPoints,
  scale,
  translate,
  unionAll,
} from "../wasm/geos";
import { KeychainPlacementError } from "./errors";
import { KEYCHAIN_JOINT_INSET_MM, keychainLoopFootprint } from "./geometry_utils";
import { sectionPolygons, solidFromMesh, withManifoldScope } from "./keychain_fit";
import { dilateRasterOutline } from "./outline_geometry";
import { checkTaskCancelled } from "./task_cancellation";
import { VectorStructurePlan, resolveStructurePlan } from "./vector_structure";

const AREA_EPSILON_MM2 = 1e-6;
const CLEARANCE_EPSILON_MM = 1e-5;
/** Rounding of the meshes can cover this much of the hole. */
const MAX_COVERED_BORE_MM2 = 0.005;
const EDGES_PER_BATCH = 2048;
const FACES_PER_BATCH = 65536;

type Bounds = readonly [number, number, number, number];
type XY = [x: number, y: number];

export class LoopProfile {
  readonly width: number;
  readonly length: number;
  readonly hole: number;
  readonly angle: number;

  constructor(width: number, length: number, hole: number, angle: number) {
    this.width = width;
    this.length = length;
    this.hole = hole;
    this.angle = angle;
  }

  footprint(): Polygon {
    return keychainLoopFootprint(this.width, this.length, this.hole, 0, 0, this.angle);
  }
}

/** `vector_keychain_body`: the vector footprint in artwork millimetres, with its outline. */
export function vectorKeychainBody(analysis: { structure_plan?: unknown }): Geometry {
  const plan = analysis.structure_plan;
  const structure = plan instanceof VectorStructurePlan ? plan : resolveStructurePlan(analysis);
  return scale(structure.envelope, structure.mmPerUnit, -structure.mmPerUnit, [0, 0]);
}

function presetTarget([x0, y0, x1, y1]: Bounds, preset: string): Point {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const cornerInset = Math.min(2 * KEYCHAIN_JOINT_INSET_MM, (x1 - x0) / 2);
  switch (preset) {
    case "top-left": return new Point(x0 + cornerInset, y1);
    case "top-right": return new Point(x1 - cornerInset, y1);
    case "left-center": return new Point(x0, cy);
    case "right-center": return new Point(x1, cy);
    case "bottom-center": return new Point(cx, y0);
    default: return new Point(cx, y1);
  }
}

const localBounds = (point: Point, radius: number): Bounds =>
  [point.x - radius, point.y - radius, point.x + radius, point.y + radius];

/**
 * The translations for which a convex profile touches the body: body ⊕ (-profile). The reflected profile is
 * swept along every edge, and the body is added at one of its corners. This keeps bays and holes.
 */
function contactRegion(body: Geometry, shape: Polygon): Geometry {
  if (body.isEmpty || shape.isEmpty) return new GeometryCollection();
  const kernel: XY[] = [];
  const outline = shape.rings[0];
  for (let i = 0; i < outline.length - 2; i += 2) kernel.push([-outline[i], -outline[i + 1]]);

  const pieces: Geometry[] = [translate(body, kernel[0][0], kernel[0][1])];
  for (const polygon of getParts(getParts(body))) {
    if (!(polygon instanceof Polygon)) continue;
    for (const ring of polygon.rings) {
      const edges = ring.length / 2 - 1;
      for (let start = 0; start < edges; start += EDGES_PER_BATCH) {
        checkTaskCancelled();
        const swept: MultiPoint[] = [];
        for (let edge = start; edge < Math.min(edges, start + EDGES_PER_BATCH); edge++) {
          const corners: XY[] = [];
          for (const end of [edge, edge + 1]) {
            for (const [x, y] of kernel) corners.push([ring[end * 2] + x, ring[end * 2 + 1] + y]);
          }
          swept.push(new MultiPoint(corners));
        }
        pieces.push(unionAll(convexHull(swept)));
      }
    }
  }
  return unionAll(pieces);
}

function seatLoop(body: Geometry, profile: LoopProfile, target: Point): XY {
  const loop = profile.footprint();
  const outer = new Polygon(loop.exterior);
  const bore = new Polygon(loop.interiors[0]);
  const occupiedBore = contactRegion(body, bore).buffer(CLEARANCE_EPSILON_MM);
  // If these smaller outlines touch, the overlap contains a disk with a diameter of 0.4 mm, also at corners.
  const radius = KEYCHAIN_JOINT_INSET_MM / 2;
  const joint = contactRegion(body.buffer(-radius), outer.buffer(-radius) as Polygon);
  let viable = joint.difference(occupiedBore);
  if (viable.isEmpty) {
    // A narrow feature may be too small for that disk. Keep the hole clear and overlap as much as possible.
    const contact = contactRegion(body, outer);
    viable = contact.buffer(-CLEARANCE_EPSILON_MM).difference(occupiedBore);
    // The draft can still be edited when there is no place that keeps the hole clear.
    if (viable.isEmpty) viable = joint.isEmpty ? contact : joint;
  }
  if (viable.isEmpty) throw KeychainPlacementError.detached();
  const [anchor] = nearestPoints(viable, target);
  return [anchor.x, anchor.y];
}

/** The anchor for a vector body. */
export function solveVectorLoop(body: Geometry, profile: LoopProfile, preset: string): XY {
  if (body.isEmpty) throw KeychainPlacementError.detached();
  const target = presetTarget(body.bounds, preset);
  // The nearest point of the body limits the search, also if the target is between separate islands.
  const reach = Math.max(profile.width, profile.length);
  const radius = target.distance(body) + 3 * reach;
  return seatLoop(body.intersection(box(...localBounds(target, radius))), profile, target);
}

/** The polygon of all nonzero pixels, with its holes. `col` and `row` are the position of the first pixel. */
export function rasterFootprint(mask: ImageArray, col: number, row: number): Geometry {
  const { data, height, width } = mask;
  const boxes: Polygon[] = [];
  // Equal rows make one stripe, so that large areas need few boxes.
  for (let top = 0, bottom: number; top < height; top = bottom) {
    bottom = top + 1;
    const start = top * width;
    while (bottom < height) {
      let same = true;
      for (let x = 0; same && x < width; x++) same = !data[start + x] === !data[bottom * width + x];
      if (!same) break;
      bottom++;
    }
    for (let x = 0; x < width; x++) {
      if (!data[start + x]) continue;
      const left = x;
      while (x < width && data[start + x]) x++;
      // "0 -" because integers in Python have no -0
      boxes.push(box(col + left, 0 - row - bottom, col + x, 0 - row - top));
    }
  }
  return unionAll(boxes);
}

/**
 * The anchor, and the center of the body, for a raster. Both use artwork millimetres. With `outlineWidth` (mm) the
 * loop sits on a frame of that width, inside and outside; the coordinates still belong to the mask without the frame.
 */
export function solveRasterLoop(
  mask: ImageArray,
  pixelScaleX: number,
  pixelScaleY: number,
  profile: LoopProfile,
  preset: string,
  { outlineWidth = 0 }: { outlineWidth?: number } = {},
): [anchor: XY, center: XY] {
  if (outlineWidth) {
    const radius = Math.max(1, pyRoundInt(outlineWidth / pixelScaleX));
    const { pad, ...framed } = dilateRasterOutline(mask, radius);
    const [anchor, center] = solveRasterLoop({ ...framed, channels: 1 }, pixelScaleX, pixelScaleY, profile, preset);
    const [dx, dy] = [pad * pixelScaleX, pad * pixelScaleY];
    return [[anchor[0] - dx, anchor[1] - dy], [center[0] - dx, center[1] - dy]];
  }
  const { data, height, width } = mask;
  let [firstRow, lastRow, firstCol, lastCol] = [height, -1, width, -1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!data[y * width + x]) continue;
      firstRow = Math.min(firstRow, y);
      lastRow = y;
      firstCol = Math.min(firstCol, x);
      lastCol = Math.max(lastCol, x);
    }
  }
  if (lastRow < 0) throw KeychainPlacementError.detached();

  const bounds: Bounds = [
    firstCol * pixelScaleX, (height - lastRow - 1) * pixelScaleY,
    (lastCol + 1) * pixelScaleX, (height - firstRow) * pixelScaleY,
  ];
  const target = presetTarget(bounds, preset);
  const reach = Math.max(profile.width, profile.length);
  let radius = 3 * reach;
  let body: Geometry = new GeometryCollection();
  for (;;) {
    checkTaskCancelled();
    const [left, bottom, right, top] = localBounds(target, radius);
    const c0 = Math.max(0, Math.floor(left / pixelScaleX));
    const c1 = Math.min(width, Math.ceil(right / pixelScaleX));
    const r0 = Math.max(0, height - Math.ceil(top / pixelScaleY));
    const r1 = Math.min(height, height - Math.floor(bottom / pixelScaleY));
    const localWidth = Math.max(0, c1 - c0);
    const localHeight = Math.max(0, r1 - r0);
    const local = new Uint8Array(localWidth * localHeight);
    for (let y = 0; y < localHeight; y++) {
      const from = (r0 + y) * width + c0;
      local.set(data.subarray(from, from + localWidth), y * localWidth);
    }
    if (local.some((value) => value !== 0)) {
      const geometry = rasterFootprint({ data: local, height: localHeight, width: localWidth, channels: 1 }, c0, r0);
      body = translate(scale(geometry, pixelScaleX, pixelScaleY, [0, 0]), 0, height * pixelScaleY);
      if (radius >= target.distance(body) + 2 * reach) break;
    }
    if (r0 === 0 && c0 === 0 && r1 === height && c1 === width) break;
    radius *= 2;
  }
  const center: XY = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  return [seatLoop(body, profile, target), center];
}

/**
 * The union of the triangles of a mesh, seen from above, in batches. Triangles without area are left out.
 * With a window, only triangles whose bounds overlap it are used, clipped to it. The scene has identity
 * transforms, which upstream's matrix product does not change.
 */
function projectMesh(mesh: Trimesh, window: Polygon | null = null): Geometry {
  const bounds = window?.bounds ?? null;
  const { vertices: v, faces } = mesh;
  const parts: Geometry[] = [];
  for (let start = 0; start < faces.length; start += 3 * FACES_PER_BATCH) {
    checkTaskCancelled();
    let projected: Polygon[] = [];
    for (let i = start; i < Math.min(faces.length, start + 3 * FACES_PER_BATCH); i += 3) {
      const xy = Float64Array.of(
        v[faces[i] * 3], v[faces[i] * 3 + 1],
        v[faces[i + 1] * 3], v[faces[i + 1] * 3 + 1],
        v[faces[i + 2] * 3], v[faces[i + 2] * 3 + 1],
      );
      if (bounds !== null) {
        const overlaps = [0, 1].every((axis) => {
          const values = [xy[axis], xy[axis + 2], xy[axis + 4]];
          return Math.max(...values) > bounds[axis] && Math.min(...values) < bounds[axis + 2];
        });
        if (!overlaps) continue;
      }
      projected.push(new Polygon(xy));
    }
    const areas = area(projected);
    projected = projected.filter((_, index) => areas[index] > 0);
    if (projected.length > 0) {
      parts.push(unionAll(window !== null ? intersection(projected, window) : projected));
    }
  }
  return unionAll(parts);
}

/** `trimesh.bounds.corners(mesh.bounds)` reduced to its range: [minX, minY, minZ, maxX, maxY, maxZ]. */
function meshBounds(mesh: Trimesh): readonly number[] {
  const bounds = mesh.bounds;
  if (bounds === null) throw new ValueError("bounds must be (2,2) or (2,3)!");
  return bounds;
}

/** `mesh.is_empty`: no vertices and no faces. */
const isEmptyMesh = (mesh: Trimesh): boolean => mesh.vertices.length === 0 && mesh.faces.length === 0;

/** The Z range of the model before the loop is seated, without the independent backing. */
export function modelPlateZRange(scene: Scene): [bottom: number, top: number] {
  let [lower, upper] = [Infinity, -Infinity];
  for (const name of scene.nodes.values()) {
    const mesh = scene.geometry.get(name)!;
    if (name === "Keychain_Loop" || mesh.metadata.lumina_print_role === "backing" || isEmptyMesh(mesh)) continue;
    for (let at = 2; at < mesh.vertices.length; at += 3) {
      lower = Math.min(lower, mesh.vertices[at]);
      upper = Math.max(upper, mesh.vertices[at]);
    }
  }
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower >= upper) throw KeychainPlacementError.detached();
  return [lower, upper];
}

/**
 * The length of the wall that a fitted loop shares with a mesh. Parts that were cut to each other only share a
 * vertical face, so this compares a real section of each solid within their common Z interval.
 */
function sharedWallLength(mesh: Trimesh, ring: Trimesh, z: number): number {
  return withManifoldScope((scope) => {
    const [body, loop] = [mesh, ring].map((part) =>
      sectionPolygons(scope.keep(scope.keep(solidFromMesh(part)).slice(z))).boundary!);
    return intersection(body, loop.buffer(0.0002)).length;
  });
}

/**
 * `validate_keychain_export`: the loop "Keychain_Loop" must overlap another mesh of the final print scene in
 * XY and Z, and the model must not reach into its hole. A loop from fitKeychainLoop() may also just touch along a
 * wall. With `separateBacking`, the loop stands on the plate of the model: it must have the height of the model, and
 * the backing only counts for the hole. Throws KeychainPlacementError. Call initGeos() first; a fitted loop also
 * needs initManifold().
 */
export function validateKeychainExport(scene: Scene, { separateBacking = false } = {}): void {
  const ringName = scene.nodes.get("Keychain_Loop");
  if (ringName === undefined) throw KeychainPlacementError.detached();
  const ringMesh = scene.geometry.get(ringName)!;
  const ring = projectMesh(ringMesh);
  if (!(ring instanceof Polygon) || ring.rings.length < 2) throw KeychainPlacementError.blocked();
  // The first of the largest holes.
  let bore: Geometry = ring.interiors.map((hole) => new Polygon(hole)).reduce((a, b) => (b.area > a.area ? b : a));
  const nominalArea = bore.area;
  const window = box(...ring.bounds);
  const ringBounds = meshBounds(ringMesh);
  const [zMin, zMax] = [ringBounds[2], ringBounds[5]];
  if (separateBacking) {
    const [bottom, top] = modelPlateZRange(scene);
    if (!(Math.abs(zMin - bottom) <= 1e-5 && Math.abs(zMax - top) <= 1e-5)) throw KeychainPlacementError.detached();
  }
  let joined = false;
  for (const name of scene.nodes.values()) {
    if (name === ringName) continue;
    const mesh = scene.geometry.get(name)!;
    if (isEmptyMesh(mesh)) continue;
    const isOnOtherPlate = separateBacking && mesh.metadata.lumina_print_role === "backing";
    const bounds = meshBounds(mesh);
    if (!window.intersects(box(bounds[0], bounds[1], bounds[3], bounds[4]))) continue;
    const body = projectMesh(mesh, window);
    const [low, high] = [Math.max(zMin, bounds[2]), Math.min(zMax, bounds[5])];
    if (!isOnOtherPlate && high > low) {
      joined ||= ring.intersection(body).area > AREA_EPSILON_MM2;
      if (!joined && ringMesh.metadata.lumina_print_role === "fitted_keychain_loop") {
        joined = sharedWallLength(mesh, ringMesh, (high + low) / 2) >= KEYCHAIN_JOINT_INSET_MM;
      }
    }
    bore = bore.difference(body);
  }
  if (!joined) throw KeychainPlacementError.detached();
  if (nominalArea - bore.area > MAX_COVERED_BORE_MM2 || bore.area <= AREA_EPSILON_MM2) {
    throw KeychainPlacementError.blocked();
  }
}
