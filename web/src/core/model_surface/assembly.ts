// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/assembly.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Needs `await initGeos()` and `await initManifold()` first. Meshes are transformed by replacing them in
// their scene (the shared trimesh port returns new meshes), keeping face colours and metadata.

import { BuiltinError, PyTypeError, ValueError } from "../../engine/errors.ts";
import { fma } from "../../lib/fma.ts";
import { linspace } from "../../lib/np_math.ts";
import { formatFixed, pyFloatValue } from "../../lib/py_builtins.ts";
import { Scene, Trimesh } from "../../lib/trimesh.ts";
import type { Matrix4 } from "../../lib/trimesh_ops.ts";
import {
  type Geometry, GeometryCollection, MultiPolygon, Point, Polygon, affineTransform, box, unionAll,
} from "../../wasm/geos.ts";
import { CrossSection, Manifold } from "../../wasm/manifold.ts";
import { type LayeredCoordinateDomain, readLayeredCoordinateDomain } from "../layered_coordinate_domain.ts";
import { transformMesh } from "../pipeline/s07_mesh_generation.ts";
import { ModelSurfaceError, type SurfaceFootprint, isModelSurfaceFatalError } from "./types.ts";
import {
  MODEL_SURFACE_INSUFFICIENT_THICKNESS, MODEL_SURFACE_THICKNESS_UNKNOWN, prepareModelSurfaceMeshForBoolean,
} from "./validation.ts";

export const MODEL_SURFACE_DISPLAY_Z_BOUNDS_KEY = "model_surface_display_z_bounds_mm";
export const MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY = "model_surface_display_layer_heights_mm";
export const MODEL_SURFACE_LOGICAL_XY_BOUNDS_KEY = "model_surface_logical_xy_bounds_mm";
export const MODEL_SURFACE_PROJECT_SLOT_NAMES_KEY = "model_surface_project_slot_names";

type Rgb = readonly [number, number, number];

/** Printable pattern geometry paired with its exact local XY footprint. */
export class PreparedSurfacePattern {
  constructor(readonly scene: Scene, readonly printableFootprint: Geometry) {}

  get geometry(): Map<string, Trimesh> {
    return this.scene.geometry;
  }

  get metadata(): Record<string, unknown> {
    return this.scene.metadata;
  }

  get bounds(): ReturnType<() => Scene["bounds"]> {
    return this.scene.bounds;
  }
}

/** Assembled model-surface overlay scene ready for export. */
export class OverlaySceneResult {
  constructor(
    readonly scene: Scene,
    readonly slotNames: string[],
    /** Insertion-ordered, like the Python dict. */
    readonly previewColors: Map<string, Rgb>,
  ) {}

  /** Return the selected material palette independently of object names. */
  get projectSlotNames(): string[] {
    const selected = this.scene.metadata[MODEL_SURFACE_PROJECT_SLOT_NAMES_KEY] as readonly string[] | undefined;
    if (selected !== undefined && selected !== null) return [...selected];
    const materials: string[] = [];
    for (const name of this.slotNames) {
      const mesh = this.scene.geometry.get(name);
      const metadata = mesh !== undefined ? mesh.metadata : {};
      const material = metadata.bambu_material_name;
      materials.push(material ? String(material) : name);
    }
    return [...new Set(materials)];
  }
}

/** Place color pattern meshes into the selected model surface frame. */
export function buildEmbeddedOverlayScene({
  baseMesh, patternScene, footprint, pocketDepthMm, baseSlotName, baseColor, allowUncutBase = false,
  takePatternOwnership = false,
}: {
  baseMesh: Trimesh;
  patternScene: PreparedSurfacePattern | Scene;
  footprint: SurfaceFootprint;
  pocketDepthMm: number;
  baseSlotName: string;
  baseColor: Rgb;
  allowUncutBase?: boolean;
  takePatternOwnership?: boolean;
}): OverlaySceneResult {
  if (pocketDepthMm <= 0.0) throw new ModelSurfaceError("Pocket depth must be positive.");

  const prepared = coercePreparedSurfacePattern(patternScene);
  const printableScene = prepared.scene;
  const resultScene = new Scene();
  const embedDepthMm = patternDepthMm(printableScene);
  const availableDepthMm = availableSurfaceDepthMm(baseMesh, footprint);
  if (embedDepthMm > availableDepthMm + 1e-6) {
    throw new ModelSurfaceError(
      `${MODEL_SURFACE_INSUFFICIENT_THICKNESS}: pattern=${formatFixed(embedDepthMm, 6)}, ` +
      `available=${formatFixed(availableDepthMm, 6)}`,
    );
  }
  const displayLayerHeightsMm = patternLayerHeightsMm(printableScene);
  const displayZBoundsMm = displayLayerHeightsMm.length > 0 ? patternZBoundsMm(printableScene) : null;
  const baseCopy = allowUncutBase
    ? baseMesh.copy()
    : cutPatternSurfacePocket(baseMesh, footprint, prepared, { pocketDepthMm: embedDepthMm });
  baseCopy.metadata.name = baseSlotName;
  applyFaceColor(baseCopy, baseColor);
  resultScene.addGeometry(baseCopy, baseSlotName, baseSlotName);

  const transform = patternToSurfaceTransform(printableScene, footprint, embedDepthMm);
  const slotNames = [baseSlotName];
  const previewColors = new Map<string, Rgb>([[baseSlotName, baseColor]]);
  for (const [name, mesh] of printableScene.geometry) {
    if (mesh.faceCount === 0) continue;
    const source = takePatternOwnership ? mesh : mesh.copy();
    const meshCopy = transformMesh(source, transform);
    meshCopy.metadata.name = String(name);
    resultScene.addGeometry(meshCopy, String(name), String(name));
    slotNames.push(String(name));
    previewColors.set(String(name), extractPreviewColor(meshCopy));
  }

  if (slotNames.length === 1) throw new ModelSurfaceError("Overlay pattern scene contains no printable color meshes.");
  if (displayLayerHeightsMm.length > 0) {
    resultScene.metadata[MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY] = displayLayerHeightsMm;
    resultScene.metadata[MODEL_SURFACE_DISPLAY_Z_BOUNDS_KEY] = displayZBoundsMm;
  }
  return new OverlaySceneResult(resultScene, slotNames, previewColors);
}

/** `transformed_scene = result.scene.copy() if _copy_scene else result.scene`. */
const sceneFor = (result: OverlaySceneResult, copyScene: boolean): Scene => (copyScene ? result.scene.copy() : result.scene);

/** Apply the selected model object transform to the assembled overlay scene. */
export function applyModelTransformToOverlayScene(
  result: OverlaySceneResult, modelTransform: Record<string, unknown> | null | undefined,
  { copyScene = true }: { copyScene?: boolean } = {},
): OverlaySceneResult {
  const rotationDeg = modelRotationDegrees(modelTransform);
  if (rotationDeg.every((value) => Math.abs(value) <= 1e-9)) return result;

  const bounds = result.scene.bounds;
  if (bounds === null || !bounds.every(Number.isFinite)) throw new ModelSurfaceError("Overlay scene has invalid bounds.");
  const anchor = [(bounds[0] + bounds[3]) / 2.0, (bounds[1] + bounds[4]) / 2.0, bounds[2]];
  const matrix = rotationMatrixAboutAnchor(rotationDeg, anchor);
  const transformed = sceneFor(result, copyScene);
  applyTransformToSceneGeometry(transformed, matrix);
  return new OverlaySceneResult(transformed, [...result.slotNames], new Map(result.previewColors));
}

/** Orient the assembled display face for printing; facing down turns the overlay to the bottom. */
export function orientOverlaySceneForPrint(
  result: OverlaySceneResult, faceOrientation: string, { copyScene = true }: { copyScene?: boolean } = {},
): OverlaySceneResult {
  const normalized = (faceOrientation || "down").toLowerCase();
  if (normalized === "up") return result;
  if (normalized !== "down") throw new ModelSurfaceError("Model-surface overlay requires a single display face.");

  const bounds = result.scene.bounds;
  if (bounds === null || !bounds.every(Number.isFinite)) throw new ModelSurfaceError("Overlay scene has invalid bounds.");
  const center = [(bounds[0] + bounds[3]) / 2.0, (bounds[1] + bounds[4]) / 2.0, (bounds[2] + bounds[5]) / 2.0];
  const rotation = rotationMatrix(Math.PI, [0.0, 1.0, 0.0], center);
  const transformed = sceneFor(result, copyScene);
  applyTransformToSceneGeometry(transformed, rotation);
  return new OverlaySceneResult(transformed, [...result.slotNames], new Map(result.previewColors));
}

/** Apply a transform to raw meshes consumed by the 3MF writer. */
export function applyTransformToSceneGeometry(scene: Scene, matrix: Matrix4): void {
  for (const [name, geometry] of scene.geometry) scene.geometry.set(name, transformMesh(geometry, matrix));
}

/** Cut a pocket only below the pattern's printable local XY footprint. */
export function cutPatternSurfacePocket(
  baseMesh: Trimesh, footprint: SurfaceFootprint, pattern: PreparedSurfacePattern,
  { pocketDepthMm }: { pocketDepthMm: number },
): Trimesh {
  const pocketPolygon = patternFootprintInSurfaceCoordinates(pattern, footprint);
  return cutSurfacePolygonPocket(baseMesh, footprint, pocketPolygon, pocketDepthMm);
}

/** Cut a shallow pocket into the selected model surface. */
export function cutSurfacePocket(
  baseMesh: Trimesh, footprint: SurfaceFootprint, { pocketDepthMm }: { pocketDepthMm: number },
): Trimesh {
  if (pocketDepthMm <= 0.0) throw new ModelSurfaceError("Pocket depth must be positive.");
  const polygon = new Polygon(footprint.outer as [number, number][], footprint.holes as [number, number][][]);
  return cutSurfacePolygonPocket(baseMesh, footprint, polygon, pocketDepthMm);
}

/** Errors of the Python side inside `try` blocks that become `model_surface_boolean_failed`. */
function asBooleanFailure(error: unknown): never {
  if (error instanceof ModelSurfaceError || isModelSurfaceFatalError(error)) throw error;
  if (!(error instanceof BuiltinError)) throw error;
  throw new ModelSurfaceError("model_surface_boolean_failed");
}

function cutSurfacePolygonPocket(
  baseMesh: Trimesh, footprint: SurfaceFootprint, polygonInput: Geometry, pocketDepthMm: number,
): Trimesh {
  if (pocketDepthMm <= 0.0) throw new ModelSurfaceError("Pocket depth must be positive.");
  const polygon = coercePolygonalGeometry(polygonInput, "Selected surface footprint is empty.");
  const epsilon = Math.min(0.02, Math.max(0.002, pocketDepthMm * 0.05));
  const prepared = prepareModelSurfaceMeshForBoolean(baseMesh, { takeOwnership: true });
  const created: Manifold[] = [];
  let resultMesh: Trimesh;
  try {
    const cutter = buildPolygonPrism(polygon, pocketDepthMm + epsilon * 2.0);
    created.push(cutter);
    const transform = footprintPrismToSurfaceTransform(footprint, -(pocketDepthMm + epsilon));
    const base = Manifold.fromMesh64(Float64Array.from(prepared.vertices), Uint32Array.from(prepared.faces));
    created.push(base);
    // Export only the final solid: exporting/reimporting the intermediate cutter loses native topology
    // at tiny holes and coincident vertices.
    const moved = cutter.transform(transform.slice(0, 12));
    created.push(moved);
    const result = base.subtract(moved);
    created.push(result);
    if (result.status() !== "NoError" || result.isEmpty()) throw new ModelSurfaceError("model_surface_boolean_failed");
    const data = result.toMesh64();
    const count = data.vertProperties.length / data.numProp;
    const vertices = new Float64Array(count * 3);
    for (let vertex = 0; vertex < count; vertex += 1) {
      for (let axis = 0; axis < 3; axis += 1) vertices[3 * vertex + axis] = data.vertProperties[vertex * data.numProp + axis]!;
    }
    resultMesh = new Trimesh(vertices, data.triVerts.slice());
  } catch (error) {
    asBooleanFailure(error);
  } finally {
    for (const solid of created) solid.delete();
  }
  Object.assign(resultMesh.metadata, structuredClone(baseMesh.metadata ?? {}));
  return resultMesh;
}

/** Keep the pocket prism in its native solid representation. */
function buildPolygonPrism(polygon: Geometry, heightMm: number): Manifold {
  if (!Number.isFinite(heightMm) || heightMm <= 0.0) throw new ModelSurfaceError("Pocket depth must be positive.");
  const contours: Float64Array[] = [];
  for (const component of iterPolygonComponents(polygon)) {
    for (const ring of [component.exterior, ...component.interiors]) {
      const coordinates = ring.coords;
      if (coordinates.length < 4) continue;
      const open = coordinates.slice(0, -1);
      if (open.length >= 3 && open.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))) {
        contours.push(Float64Array.from(open.flat()));
      }
    }
  }
  if (contours.length === 0) throw new ModelSurfaceError("Selected surface footprint is empty.");
  try {
    const solid = new CrossSection(contours, "EvenOdd").extrude(heightMm);
    if (solid.isEmpty() || solid.status() !== "NoError") {
      solid.delete();
      throw new ModelSurfaceError("model_surface_boolean_failed");
    }
    return solid;
  } catch (error) {
    return asBooleanFailure(error);
  }
}

function coercePreparedSurfacePattern(pattern: PreparedSurfacePattern | Scene): PreparedSurfacePattern {
  if (pattern instanceof PreparedSurfacePattern) {
    const printable = coercePolygonalGeometry(pattern.printableFootprint, "Overlay pattern printable footprint is empty.");
    return new PreparedSurfacePattern(pattern.scene, printable);
  }
  if (pattern instanceof Scene) {
    const [minX, minY, maxX, maxY] = patternXyBoundsMm(pattern);
    return new PreparedSurfacePattern(pattern, box(minX, minY, maxX, maxY));
  }
  throw new ModelSurfaceError("Overlay pattern scene is invalid.");
}

function patternFootprintInSurfaceCoordinates(pattern: PreparedSurfacePattern, footprint: SurfaceFootprint): Geometry {
  const [logicalMinX, logicalMinY, logicalMaxX, logicalMaxY] = patternXyBoundsMm(pattern.scene);
  const patternWidth = logicalMaxX - logicalMinX;
  const patternHeight = logicalMaxY - logicalMinY;
  const scaleX = footprint.bounds_width_mm / patternWidth;
  const scaleY = footprint.bounds_height_mm / patternHeight;
  const [minX, minY] = footprint.bounds_min;

  const printable = coercePolygonalGeometry(pattern.printableFootprint, "Overlay pattern printable footprint is empty.");
  const printableBounds = printable.bounds;
  if (
    printableBounds[0] < logicalMinX - 1e-9 || printableBounds[1] < logicalMinY - 1e-9 ||
    printableBounds[2] > logicalMaxX + 1e-9 || printableBounds[3] > logicalMaxY + 1e-9
  ) {
    throw new ModelSurfaceError("Overlay pattern printable footprint exceeds its logical XY bounds.");
  }
  const mapped = affineTransform(printable, [
    scaleX, 0.0, 0.0, scaleY, minX - scaleX * logicalMinX, minY - scaleY * logicalMinY,
  ]);
  const surfacePolygon = coercePolygonalGeometry(
    new Polygon(footprint.outer as [number, number][], footprint.holes as [number, number][][]),
    "Selected surface footprint is empty.",
  );
  let clipped: Geometry;
  try {
    clipped = mapped.intersection(surfacePolygon);
  } catch (error) {
    asBooleanFailure(error);
  }
  return coercePolygonalGeometry(clipped, "Overlay pattern does not overlap the selected surface.");
}

/** Shapely errors (GEOSException, ...) count as Python exceptions in `except Exception`. */
function isPythonError(error: unknown): boolean {
  return error instanceof BuiltinError || (error instanceof Error && error.constructor !== Error &&
    !(error instanceof TypeError) && !(error instanceof RangeError) && !(error instanceof ReferenceError));
}

function coercePolygonalGeometry(geometry: Geometry | null, emptyError: string): Geometry {
  if (geometry === null || geometry === undefined) throw new ModelSurfaceError(emptyError);
  let candidate = geometry;
  try {
    if (!candidate.isValid) candidate = candidate.buffer(0);
  } catch (error) {
    if (isModelSurfaceFatalError(error) || !isPythonError(error)) throw error;
    throw new ModelSurfaceError(emptyError);
  }
  const components = iterPolygonComponents(candidate);
  if (components.length === 0) throw new ModelSurfaceError(emptyError);
  let polygonal: Geometry;
  try {
    polygonal = components.length === 1 ? components[0]! : unionAll(components);
  } catch (error) {
    if (isModelSurfaceFatalError(error) || !isPythonError(error)) throw error;
    throw new ModelSurfaceError(emptyError);
  }
  if (polygonal.isEmpty || !Number.isFinite(polygonal.area) || polygonal.area <= 0.0) {
    throw new ModelSurfaceError(emptyError);
  }
  return polygonal;
}

function iterPolygonComponents(geometry: Geometry | null): Polygon[] {
  if (geometry === null || geometry.isEmpty) return [];
  if (geometry instanceof Polygon) return geometry.area > 0.0 ? [geometry] : [];
  if (geometry instanceof MultiPolygon || geometry instanceof GeometryCollection) {
    return geometry.geoms.flatMap((child) => iterPolygonComponents(child as Geometry));
  }
  return [];
}

function patternToSurfaceTransform(patternScene: Scene, footprint: SurfaceFootprint, pocketDepthMm: number): number[] {
  const [logicalMinX, logicalMinY, logicalMaxX, logicalMaxY] = patternXyBoundsMm(patternScene);
  const [logicalZMin] = patternZBoundsMm(patternScene);
  const patternWidth = logicalMaxX - logicalMinX;
  const patternHeight = logicalMaxY - logicalMinY;
  const { u_axis: u, v_axis: v, normal: n, origin: o } = footprint.frame;
  const [minX, minY] = footprint.bounds_min;
  const scaleX = footprint.bounds_width_mm / patternWidth;
  const scaleY = footprint.bounds_height_mm / patternHeight;
  const offsetU = minX - scaleX * logicalMinX;
  const offsetV = minY - scaleY * logicalMinY;
  const offsetN = pocketDepthMm + logicalZMin;
  const m = new Array<number>(16).fill(0);
  for (let row = 0; row < 3; row += 1) {
    m[4 * row] = u[row]! * scaleX;
    m[4 * row + 1] = v[row]! * scaleY;
    m[4 * row + 2] = n[row]!;
    m[4 * row + 3] = ((o[row]! + u[row]! * offsetU) + v[row]! * offsetV) - n[row]! * offsetN;
  }
  m[15] = 1;
  return m;
}

function modelRotationDegrees(modelTransform: Record<string, unknown> | null | undefined): [number, number, number] {
  if (!modelTransform || Object.keys(modelTransform).length === 0) return [0.0, 0.0, 0.0];
  const rotation = Object.hasOwn(modelTransform, "rotation_deg") ? modelTransform.rotation_deg : {};
  if (rotation === null || typeof rotation !== "object" || Array.isArray(rotation)) {
    throw new ModelSurfaceError("surface_model_transform.rotation_deg must be an object.");
  }
  const get = (axis: string): unknown => (Object.hasOwn(rotation, axis) ? (rotation as Record<string, unknown>)[axis] : 0.0);
  const toFloat = (value: unknown): number => {
    try {
      return pyFloatValue(value);
    } catch (error) {
      if (!(error instanceof ValueError || error instanceof PyTypeError)) throw error;
      throw new ModelSurfaceError("surface_model_transform rotation values must be numbers.");
    }
  };
  return [toFloat(get("x")), toFloat(get("y")), toFloat(get("z"))];
}

/** 4x4 row-major product a @ b. */
function multiply(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let row = 0; row < 4; row += 1) {
    for (let column = 0; column < 4; column += 1) {
      let total = 0;
      for (let k = 0; k < 4; k += 1) total += a[4 * row + k]! * b[4 * k + column]!;
      out[4 * row + column] = total;
    }
  }
  return out;
}

/** `transformations.euler_matrix(rx, ry, rz, axes="sxyz")`. */
function eulerMatrixSxyz(ai: number, aj: number, ak: number): number[] {
  const [si, sj, sk] = [Math.sin(ai), Math.sin(aj), Math.sin(ak)];
  const [ci, cj, ck] = [Math.cos(ai), Math.cos(aj), Math.cos(ak)];
  const [cc, cs, sc, ss] = [ci * ck, ci * sk, si * ck, si * sk];
  return [
    cj * ck, sj * sc - cs, sj * cc + ss, 0,
    cj * sk, sj * ss + cc, sj * cs - sc, 0,
    -sj, cj * si, cj * ci, 0,
    0, 0, 0, 1,
  ];
}

function rotationMatrixAboutAnchor(rotationDeg: readonly number[], anchor: readonly number[]): number[] {
  const [rx, ry, rz] = rotationDeg.map((value) => value * (Math.PI / 180));
  const rotation = eulerMatrixSxyz(rx!, ry!, rz!);
  const toOrigin = [1, 0, 0, -anchor[0]!, 0, 1, 0, -anchor[1]!, 0, 0, 1, -anchor[2]!, 0, 0, 0, 1];
  const fromOrigin = [1, 0, 0, anchor[0]!, 0, 1, 0, anchor[1]!, 0, 0, 1, anchor[2]!, 0, 0, 0, 1];
  return multiply(multiply(fromOrigin, rotation), toOrigin);
}

/** `transformations.rotation_matrix(angle, direction, point)`. */
function rotationMatrix(angle: number, direction: readonly number[], point: readonly number[]): number[] {
  const sina = Math.sin(angle);
  const cosa = Math.cos(angle);
  const length = Math.sqrt(direction[0]! ** 2 + direction[1]! ** 2 + direction[2]! ** 2);
  const d = direction.map((value) => value / length);
  const m = [cosa, 0, 0, 0, 0, cosa, 0, 0, 0, 0, cosa, 0, 0, 0, 0, 1];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) m[4 * row + column]! += d[row]! * d[column]! * (1.0 - cosa);
  }
  const s = d.map((value) => value * sina);
  const skew = [[0.0, -s[2]!, s[1]!], [s[2]!, 0.0, -s[0]!], [-s[1]!, s[0]!, 0.0]];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) m[4 * row + column]! += skew[row]![column]!;
  }
  for (let row = 0; row < 3; row += 1) {
    const rotated = m[4 * row]! * point[0]! + m[4 * row + 1]! * point[1]! + m[4 * row + 2]! * point[2]!;
    m[4 * row + 3] = point[row]! - rotated;
  }
  return m;
}

function patternDepthMm(patternScene: Scene): number {
  const [minZ, maxZ] = patternZBoundsMm(patternScene);
  return maxZ - minZ;
}

function availableSurfaceDepthMm(baseMesh: Trimesh, footprint: SurfaceFootprint): number {
  const vertices = baseMesh.vertices;
  let normal = [...footprint.frame.normal];
  const origin = footprint.frame.origin;
  const normalLength = Math.sqrt(normal[0]! ** 2 + normal[1]! ** 2 + normal[2]! ** 2);
  if (vertices.length === 0 || normalLength <= 1e-9) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
  normal = normal.map((value) => value / normalLength);
  const u = footprint.frame.u_axis;
  const v = footprint.frame.v_axis;
  let polygon: Geometry = new Polygon(footprint.outer as [number, number][], footprint.holes as [number, number][][]);
  if (!polygon.isValid) polygon = polygon.buffer(0);
  if (polygon.isEmpty) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);

  const [minX, minY, maxX, maxY] = polygon.bounds;
  const samplePoints: Point[] = [polygon.representativePoint()];
  if (polygon.contains(polygon.centroid)) samplePoints.push(polygon.centroid);
  const xs = linspace(minX, maxX, 6).slice(1, -1);
  const ys = linspace(minY, maxY, 6).slice(1, -1);
  for (const x of xs) {
    for (const y of ys) {
      const point = new Point(x, y);
      if (polygon.contains(point)) samplePoints.push(point);
    }
  }

  const triangles = new Float64Array(baseMesh.faces.length * 3);
  for (let corner = 0; corner < baseMesh.faces.length; corner += 1) {
    triangles.set(vertices.subarray(3 * baseMesh.faces[corner]!, 3 * baseMesh.faces[corner]! + 3), 3 * corner);
  }
  let surfaceFaceMask: Uint8Array | null = null;
  if (footprint.face_indices.length > 0) {
    const count = baseMesh.faceCount;
    if (footprint.face_indices.some((index) => typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count)) {
      throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
    }
    surfaceFaceMask = new Uint8Array(count);
    for (const index of footprint.face_indices) surfaceFaceMask[index] = 1;
  }
  const inward = normal.map((value) => -value);
  const depths: number[] = [];
  for (const point of samplePoints) {
    const surfacePoint = [0, 1, 2].map((axis) => (origin[axis]! + u[axis]! * point.x) + v[axis]! * point.y);
    const depth = surfaceRayDepthMm(triangles, surfacePoint, inward, surfaceFaceMask);
    if (depth === null) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
    depths.push(depth);
  }
  if (depths.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_THICKNESS_UNKNOWN);
  return depths.reduce((best, value) => (value < best ? value : best));
}

/** einsum("ij,ij->i") of one row of three: values 0 and 2 (fused), then value 1. */
const dot3 = (a: readonly number[], b: readonly number[]): number => fma(a[2]!, b[2]!, a[0]! * b[0]!) + a[1]! * b[1]!;
const cross3 = (a: readonly number[], b: readonly number[]): number[] =>
  [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];

/**
 * Pair the selected surface entry with its first exit. Signed distances allow the actual surface to lie
 * on either side of the fitted plane. Triangle winding distinguishes entering solid from leaving it,
 * including exits into cavities; an entry is never a back wall.
 */
function surfaceRayDepthMm(
  triangles: Float64Array, rayOrigin: readonly number[], rayDirection: readonly number[], surfaceFaceMask: Uint8Array | null,
): number | null {
  const count = triangles.length / 9;
  const entries: number[] = [];
  const hits: { distance: number; determinant: number }[] = [];
  for (let face = 0; face < count; face += 1) {
    const p0 = [triangles[9 * face]!, triangles[9 * face + 1]!, triangles[9 * face + 2]!];
    const p1 = [triangles[9 * face + 3]!, triangles[9 * face + 4]!, triangles[9 * face + 5]!];
    const p2 = [triangles[9 * face + 6]!, triangles[9 * face + 7]!, triangles[9 * face + 8]!];
    const edgeA = [p1[0]! - p0[0]!, p1[1]! - p0[1]!, p1[2]! - p0[2]!];
    const edgeB = [p2[0]! - p0[0]!, p2[1]! - p0[1]!, p2[2]! - p0[2]!];
    const crossDirectionEdgeB = cross3(rayDirection, edgeB);
    const determinant = dot3(edgeA, crossDirectionEdgeB);
    let valid = Math.abs(determinant) > 1e-10;
    const inverse = valid ? 1.0 / determinant : 0.0;
    const originDelta = [rayOrigin[0]! - p0[0]!, rayOrigin[1]! - p0[1]!, rayOrigin[2]! - p0[2]!];
    const barycentricU = inverse * dot3(originDelta, crossDirectionEdgeB);
    const originCrossEdgeA = cross3(originDelta, edgeA);
    const barycentricV = inverse * dot3(rayDirection, originCrossEdgeA);
    const distance = inverse * dot3(edgeB, originCrossEdgeA);
    valid = valid && barycentricU >= -1e-9 && barycentricV >= -1e-9 && barycentricU + barycentricV <= 1.0 + 1e-9 &&
      Number.isFinite(distance);
    if (!valid) continue;
    hits.push({ distance, determinant });
    if (determinant > 0.0 && (surfaceFaceMask === null || surfaceFaceMask[face])) entries.push(distance);
  }
  if (entries.length === 0) return null;
  // A legacy hand-built footprint without provenance uses the first exterior entry conservatively; a later
  // solid must never substitute for this wall.
  const entry = Math.min(...entries);
  const exits = hits.filter((hit) => hit.determinant < 0.0 && hit.distance >= entry - 1e-9).map((hit) => hit.distance);
  if (exits.length === 0) return null;
  const exitDistance = Math.min(...exits);
  // Exclude empty space above the true surface and material above an inset fitted plane. The overlay is
  // embedded starting at that fitted plane.
  const depth = exitDistance - Math.max(entry, 0.0);
  return exitDistance - entry > 1e-6 ? Math.max(0.0, depth) : 0.0;
}

const toFloats = (raw: unknown, error: string): number[] => {
  if (raw === null || typeof raw !== "object" || !(Symbol.iterator in raw)) throw new ModelSurfaceError(error);
  const values: number[] = [];
  for (const value of raw as Iterable<unknown>) {
    if (typeof value === "number") values.push(value);
    else if (typeof value === "boolean") values.push(Number(value));
    else throw new ModelSurfaceError(error);
  }
  return values;
};

function patternXyBoundsMm(patternScene: Scene): [number, number, number, number] {
  const certified = certifiedPatternDomain(patternScene);
  if (certified !== null) return [...certified.writerCanvasBoundsMm] as [number, number, number, number];

  const bounds = patternScene.bounds;
  if (bounds === null || !bounds.every(Number.isFinite)) throw new ModelSurfaceError("Overlay pattern scene has invalid bounds.");
  const [actualMinX, actualMinY, , actualMaxX, actualMaxY] = bounds;
  const raw = patternScene.metadata[MODEL_SURFACE_LOGICAL_XY_BOUNDS_KEY];
  let logical: number[];
  if (raw === undefined || raw === null) {
    logical = [actualMinX, actualMinY, actualMaxX, actualMaxY];
  } else {
    logical = toFloats(raw, "Overlay pattern logical XY bounds are invalid.");
    if (logical.length !== 4 || !logical.every(Number.isFinite)) {
      throw new ModelSurfaceError("Overlay pattern logical XY bounds are invalid.");
    }
  }
  const [minX, minY, maxX, maxY] = logical as [number, number, number, number];
  if (maxX <= minX || maxY <= minY) throw new ModelSurfaceError("Overlay pattern scene has invalid logical XY size.");
  if (actualMinX < minX - 1e-9 || actualMinY < minY - 1e-9 || actualMaxX > maxX + 1e-9 || actualMaxY > maxY + 1e-9) {
    throw new ModelSurfaceError("Overlay pattern geometry exceeds its logical XY bounds.");
  }
  return [minX, minY, maxX, maxY];
}

function patternZBoundsMm(patternScene: Scene): [number, number] {
  const certified = certifiedPatternDomain(patternScene);
  if (certified !== null) return [certified.writerZBoundsMm[0]!, certified.writerZBoundsMm[1]!];

  const bounds = patternScene.bounds;
  if (bounds === null || !bounds.every(Number.isFinite)) throw new ModelSurfaceError("Overlay pattern scene has invalid bounds.");
  const actualMinZ = bounds[2];
  const actualMaxZ = bounds[5];
  const raw = patternScene.metadata[MODEL_SURFACE_DISPLAY_Z_BOUNDS_KEY];
  let minZ: number;
  let maxZ: number;
  if (raw === undefined || raw === null) {
    [minZ, maxZ] = [actualMinZ, actualMaxZ];
  } else {
    const values = toFloats(raw, "Overlay pattern logical Z bounds are invalid.");
    if (values.length !== 2) throw new ModelSurfaceError("Overlay pattern logical Z bounds are invalid.");
    [minZ, maxZ] = values as [number, number];
    if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) {
      throw new ModelSurfaceError("Overlay pattern logical Z bounds are invalid.");
    }
    if (actualMinZ < minZ - 1e-9 || actualMaxZ > maxZ + 1e-9) {
      throw new ModelSurfaceError("Overlay pattern geometry exceeds its logical Z bounds.");
    }
  }
  if (maxZ <= minZ) throw new ModelSurfaceError("Overlay pattern scene has invalid Z depth.");
  return [minZ, maxZ];
}

function patternLayerHeightsMm(patternScene: Scene): number[] {
  const certified = certifiedPatternDomain(patternScene);
  if (certified !== null) return [...certified.layerHeightsMm];

  const raw = patternScene.metadata[MODEL_SURFACE_DISPLAY_LAYER_HEIGHTS_KEY];
  if (raw === undefined || raw === null) return [];
  const heights = toFloats(raw, "Overlay pattern layer heights are invalid.");
  if (heights.length === 0 || !heights.every(Number.isFinite)) {
    throw new ModelSurfaceError("Overlay pattern layer heights are invalid.");
  }
  if (heights.some((value) => value <= 0.0)) throw new ModelSurfaceError("Overlay pattern layer heights must be positive.");
  const [minZ, maxZ] = patternZBoundsMm(patternScene);
  // sum() of a tuple adds in order.
  const total = heights.reduce((sum, value) => sum + value, 0);
  if (Math.abs(total - (maxZ - minZ)) > 1e-9) {
    throw new ModelSurfaceError("Overlay pattern layer heights do not match its logical Z depth.");
  }
  return heights;
}

/** Return the producer-certified domain or preserve the legacy path. */
function certifiedPatternDomain(patternScene: Scene): LayeredCoordinateDomain | null {
  try {
    return readLayeredCoordinateDomain(patternScene, { requireCertified: true });
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new ModelSurfaceError("Overlay pattern coordinate-domain metadata is invalid.");
  }
}

function footprintPrismToSurfaceTransform(footprint: SurfaceFootprint, zOffsetMm: number): number[] {
  const { u_axis: u, v_axis: v, normal: n, origin: o } = footprint.frame;
  const m = new Array<number>(16).fill(0);
  for (let row = 0; row < 3; row += 1) {
    m[4 * row] = u[row]!;
    m[4 * row + 1] = v[row]!;
    m[4 * row + 2] = n[row]!;
    m[4 * row + 3] = o[row]! + n[row]! * zOffsetMm;
  }
  m[15] = 1;
  return m;
}

function applyFaceColor(mesh: Trimesh, rgb: Rgb): void {
  mesh.visual.faceColors = Uint8Array.of(rgb[0], rgb[1], rgb[2], 255);
}

function extractPreviewColor(mesh: Trimesh): Rgb {
  const rgba = mesh.visual.faceColors;
  if (rgba.length > 0) return [rgba[0]!, rgba[1]!, rgba[2]!];
  return [200, 200, 200];
}
