// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_mesh.py (fit_keychain_loop, _from_mesh, _mesh) and
// core/cloisonne_optics.py (_polygons) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Cuts the foot of a keychain loop to the finished model. Call initManifold() first. */

import { MultiPolygon, Polygon } from "../wasm/geos.ts";
import { CrossSection, Manifold } from "../wasm/manifold.ts";
import { type Scene, Trimesh } from "../lib/trimesh.ts";
import { CloisonneSolidError, KeychainPlacementError } from "./errors.ts";

/** Deletes WebAssembly solids and sections together. */
export class ManifoldScope {
  private readonly items: { delete(): void }[] = [];

  keep<T extends { delete(): void }>(item: T): T {
    this.items.push(item);
    return item;
  }

  delete(): void {
    for (const item of this.items.splice(0)) item.delete();
  }
}

export function withManifoldScope<T>(use: (scope: ManifoldScope) => T): T {
  const scope = new ManifoldScope();
  try {
    return use(scope);
  } finally {
    scope.delete();
  }
}

export function solidError(reason: string): CloisonneSolidError {
  return new CloisonneSolidError(
    `掐丝实体无法闭合（${reason}）。请简化细小轮廓或调整丝宽。 / ` +
      `The cloisonné solid could not be closed (${reason}). Simplify fine contours or adjust the wire width.`,
  );
}

/** `_from_mesh`. The caller deletes the solid. */
export function solidFromMesh({ vertices, faces }: Trimesh): Manifold {
  return Manifold.fromMesh64(Float64Array.from(vertices), Uint32Array.from(faces));
}

/** `_mesh`: the triangles of a closed solid, or CloisonneSolidError. */
export function meshFromSolid(solid: Manifold): Trimesh {
  const status = solid.status();
  if (status !== "NoError" || solid.isEmpty()) throw solidError(status !== "NoError" ? status : "empty");
  const { vertProperties, numProp, triVerts } = solid.toMesh64();
  if (numProp === 3) return new Trimesh(vertProperties, triVerts);
  const vertices = new Float64Array((vertProperties.length / numProp) * 3);
  for (let vertex = 0; vertex * 3 < vertices.length; vertex++) {
    vertices.set(vertProperties.subarray(vertex * numProp, vertex * numProp + 3), vertex * 3);
  }
  return new Trimesh(vertices, triVerts);
}

/** `_polygons`: a section as GEOS polygons. Call initGeos() first. */
export function sectionPolygons(section: CrossSection): Polygon | MultiPolygon {
  if (section.isEmpty()) return new Polygon();
  const pieces = section.decompose();
  try {
    return new MultiPolygon(pieces.map((piece) => {
      const [outer, ...holes] = piece.toPolygons();
      return new Polygon(outer, holes);
    }));
  } finally {
    for (const piece of pieces) piece.delete();
  }
}

/**
 * `fit_keychain_loop`: "Keychain_Loop" of the scene, with its foot cut to the actual wall, backing and optional
 * frame, so that the parts share faces and do not overlap. The scene is not changed. Throws KeychainPlacementError
 * when the model covers the hole or cuts the loop apart.
 */
export function fitKeychainLoop(scene: Scene): Trimesh {
  return withManifoldScope((scope) => fit(scene, scope));
}

function fit(scene: Scene, scope: ManifoldScope): Trimesh {
  const loop = scene.geometry.get("Keychain_Loop")!;
  const bounds = loop.bounds!;
  const [bottom, top] = [bounds[2], bounds[5]];
  const foot = scope.keep(scope.keep(solidFromMesh(loop)).slice((bottom + top) / 2));
  const contours = foot.toPolygons();
  if (contours.length !== 2) throw KeychainPlacementError.blocked();
  const bore = scope.keep(new CrossSection([contours[1]!], "EvenOdd"));

  const obstacles: Manifold[] = [];
  const levels = new Set([bottom, top]);
  for (const [name, mesh] of scene.geometry) {
    if (name === "Keychain_Loop" || mesh.bounds === null) continue;
    const other = mesh.bounds;
    if (![0, 1, 2].every((axis) => bounds[axis + 3]! > other[axis]! && other[axis + 3]! > bounds[axis]!)) continue;
    obstacles.push(scope.keep(solidFromMesh(mesh)));
    for (let at = 2; at < mesh.vertices.length; at += 3) {
      const z = mesh.vertices[at]!;
      if (bottom < z && z < top) levels.add(z);
    }
  }

  // A separate footprint for each Z interval seats the foot against the backing, frame and wire. The lower section
  // bounds crowns that slope inwards. Heights that almost coincide are merged before the extrusion: skipping thin
  // slabs would leave a gap through the whole attachment.
  const cuts = [bottom];
  for (const z of Float64Array.from(levels).sort()) {
    if (z - cuts.at(-1)! > 0.0001 && top - z > 0.0001) cuts.push(z);
  }
  cuts.push(top);

  let common = foot;
  const slabs: Manifold[] = [];
  for (let index = 0; index + 1 < cuts.length; index++) {
    const [lower, upper] = [cuts[index]!, cuts[index + 1]!];
    // The sections of a detailed model are large, so they do not wait for the end.
    withManifoldScope((local) => {
      const cut = lower + Math.min(0.00001, (upper - lower) / 2);
      const occupied = local.keep(CrossSection.batchBoolean(obstacles.map((part) => local.keep(part.slice(cut))), "Add"));
      if (local.keep(bore.intersect(occupied)).area() > 0.005) throw KeychainPlacementError.blocked();
      const section = local.keep(local.keep(foot.subtract(occupied)).simplify(0.00005));
      common = scope.keep(common.intersect(section));
      if (section.isEmpty()) throw KeychainPlacementError.blocked();
      slabs.push(scope.keep(local.keep(section.extrude(upper - lower)).translate([0, 0, lower])));
    });
  }
  if (common.toPolygons().length !== 2) throw KeychainPlacementError.blocked();

  const trimmed = scope.keep(scope.keep(Manifold.batchBoolean(slabs, "Add")).simplify(0.0001));
  if (trimmed.isEmpty() || trimmed.numComponents() !== 1) throw KeychainPlacementError.blocked();
  const result = meshFromSolid(trimmed);
  Object.assign(result.metadata, loop.metadata, { lumina_print_role: "fitted_keychain_loop" });
  result.visual.faceColors = loop.visual.faceColors.slice(0, 4);
  return result;
}
