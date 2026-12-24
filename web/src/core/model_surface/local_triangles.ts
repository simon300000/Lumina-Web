// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/{footprint,assembly}.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import type { FaceArray, VertexArray } from "../../lib/trimesh.ts";
import { type Bounds, type Coordinate, Polygon } from "../../wasm/geos.ts";
import { rowsTimesVector } from "./mesh_data.ts";
import type { PlaneFrame } from "./types.ts";

/** A point in a surface frame: `u` and `v` in the plane, `w` along the normal. */
export type LocalPoint = readonly [u: number, v: number, w: number];

/** Triangles in the coordinates of a surface frame. */
export class LocalTriangles {
  readonly count: number;
  readonly determinants: Float64Array;
  /** Smallest and largest `u`, `v` and `w` of every triangle. */
  readonly min: Float64Array;
  readonly max: Float64Array;

  /** `corners` has nine values for each triangle: `u0, v0, w0, u1, ...`. */
  constructor(readonly corners: Float64Array) {
    this.count = corners.length / 9;
    this.determinants = new Float64Array(this.count);
    this.min = new Float64Array(3 * this.count);
    this.max = new Float64Array(3 * this.count);
    for (let index = 0; index < this.count; index += 1) {
      const at = 9 * index;
      this.determinants[index] = (corners[at + 3]! - corners[at]!) * (corners[at + 7]! - corners[at + 1]!) -
        (corners[at + 4]! - corners[at + 1]!) * (corners[at + 6]! - corners[at]!);
      for (let axis = 0; axis < 3; axis += 1) {
        const a = corners[at + axis]!;
        const b = corners[at + axis + 3]!;
        const c = corners[at + axis + 6]!;
        this.min[3 * index + axis] = Math.min(a, b, c);
        this.max[3 * index + axis] = Math.max(a, b, c);
      }
    }
  }

  static fromFaces(frame: PlaneFrame, vertices: VertexArray, faces: FaceArray): LocalTriangles {
    const relative = new Float64Array(faces.length * 3);
    faces.forEach((vertex, index) => {
      for (let axis = 0; axis < 3; axis += 1) relative[3 * index + axis] = vertices[3 * vertex + axis]! - frame.origin[axis]!;
    });
    const corners = new Float64Array(relative.length);
    [frame.u_axis, frame.v_axis, frame.normal].forEach((axis, column) => {
      rowsTimesVector(relative, axis).forEach((value, index) => {
        corners[3 * index + column] = value;
      });
    });
    return new LocalTriangles(corners);
  }

  /** Whether the projection has an area, so that it has a height at each point. */
  hasProjection(index: number): boolean {
    return Number.isFinite(this.determinants[index]!) && Math.abs(this.determinants[index]!) > 1e-12;
  }

  /** The triangles for which {@link hasProjection} is true. */
  projectable(): LocalTriangles {
    return new LocalTriangles(this.corners.filter((_, at) => this.hasProjection(Math.floor(at / 9))));
  }

  points(index: number): [LocalPoint, LocalPoint, LocalPoint] {
    const { corners: c } = this;
    const at = 9 * index;
    return [[c[at]!, c[at + 1]!, c[at + 2]!], [c[at + 3]!, c[at + 4]!, c[at + 5]!], [c[at + 6]!, c[at + 7]!, c[at + 8]!]];
  }

  polygon(index: number): Polygon {
    return polygonOf(this.points(index));
  }

  /** Weights of the second and third corner at a point of the plane. */
  barycentric(index: number, u: number, v: number): [alpha: number, beta: number] {
    const { corners: c } = this;
    const at = 9 * index;
    const inverse = 1.0 / this.determinants[index]!;
    const du = u - c[at]!;
    const dv = v - c[at + 1]!;
    return [
      (du * (c[at + 7]! - c[at + 1]!) - dv * (c[at + 6]! - c[at]!)) * inverse,
      ((c[at + 3]! - c[at]!) * dv - (c[at + 4]! - c[at + 1]!) * du) * inverse,
    ];
  }

  interpolate(index: number, alpha: number, beta: number): number {
    const at = 9 * index + 2;
    return (1.0 - alpha - beta) * this.corners[at]! + alpha * this.corners[at + 3]! + beta * this.corners[at + 6]!;
  }

  heightAt(index: number, u: number, v: number): number {
    return this.interpolate(index, ...this.barycentric(index, u, v));
  }

  /** Whether the projected bounding box is within `margin` of `bounds`. */
  isNear(index: number, [minU, minV, maxU, maxV]: Bounds, margin: number): boolean {
    return this.max[3 * index]! >= minU - margin && this.min[3 * index]! <= maxU + margin &&
      this.max[3 * index + 1]! >= minV - margin && this.min[3 * index + 1]! <= maxV + margin;
  }
}

/** The projection of a ring of points on the plane. */
export const polygonOf = (points: readonly LocalPoint[]): Polygon =>
  new Polygon(points.map(([u, v]): Coordinate => [u, v]));
