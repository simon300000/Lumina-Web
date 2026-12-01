// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Row-major Nx3 vertices. trimesh uses float64; spilled meshes may use float32. */
export type VertexArray = Float64Array | Float32Array;
/** Row-major Mx3 vertex indices. */
export type FaceArray = Int32Array | Uint32Array;

/** `[minX, minY, minZ, maxX, maxY, maxZ]`, i.e. the flattened 2x3 trimesh `bounds`. */
export type Bounds = readonly [number, number, number, number, number, number];

/** The part of `trimesh.Trimesh` shared by the mesh pipeline (no processing, no merging). */
export class Trimesh {
  readonly vertices: VertexArray;
  readonly faces: FaceArray;
  readonly metadata: Record<string, unknown>;
  private cachedBounds: Bounds | null | undefined;

  constructor(vertices: VertexArray, faces: FaceArray, metadata: Record<string, unknown> = {}) {
    if (vertices.length % 3 !== 0 || faces.length % 3 !== 0) {
      throw new Error("mesh arrays must be Nx3");
    }
    this.vertices = vertices;
    this.faces = faces;
    this.metadata = metadata;
  }

  get vertexCount(): number {
    return this.vertices.length / 3;
  }

  get faceCount(): number {
    return this.faces.length / 3;
  }

  /**
   * Axis-aligned bounds of the vertices referenced by faces, or null when empty.
   * Cached: treat the arrays as immutable once the mesh is shared.
   */
  get bounds(): Bounds | null {
    if (this.cachedBounds !== undefined) return this.cachedBounds;
    const { vertices, faces } = this;
    if (faces.length === 0 || vertices.length === 0) return (this.cachedBounds = null);
    const minimum = [Infinity, Infinity, Infinity];
    const maximum = [-Infinity, -Infinity, -Infinity];
    for (let index = 0; index < faces.length; index += 1) {
      const offset = faces[index]! * 3;
      for (let axis = 0; axis < 3; axis += 1) {
        // Math.min/max propagate NaN like ndarray.min/max.
        const value = vertices[offset + axis]!;
        minimum[axis] = Math.min(minimum[axis]!, value);
        maximum[axis] = Math.max(maximum[axis]!, value);
      }
    }
    return (this.cachedBounds = [...minimum, ...maximum] as unknown as Bounds);
  }
}

/** Named meshes with identity transforms, like the export use of `trimesh.Scene`. */
export class Scene {
  readonly geometry = new Map<string, Trimesh>();

  addGeometry(mesh: Trimesh, name: string): void {
    this.geometry.set(name, mesh);
  }

  /**
   * Axis-aligned bounds of all vertices, or null without vertices. Unlike the bounds of a mesh, this
   * includes vertices that no face uses. trimesh multiplies by the identity matrix first, so NaN or
   * infinity in one coordinate makes the other two coordinates of that vertex NaN.
   */
  get bounds(): Bounds | null {
    let result: [number, number, number, number, number, number] | null = null;
    for (const { vertices } of this.geometry.values()) {
      if (vertices.length === 0) continue;
      result ??= [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let index = 0; index < vertices.length; index += 3) {
        // 0, or NaN if any coordinate of the vertex is not finite.
        const x0 = 0 * vertices[index]!;
        const y0 = 0 * vertices[index + 1]!;
        const z0 = 0 * vertices[index + 2]!;
        const x = vertices[index]! + y0 + z0;
        const y = x0 + vertices[index + 1]! + z0;
        const z = x0 + y0 + vertices[index + 2]!;
        // Math.min and Math.max pass on NaN, like NumPy.
        result[0] = Math.min(result[0], x);
        result[1] = Math.min(result[1], y);
        result[2] = Math.min(result[2], z);
        result[3] = Math.max(result[3], x);
        result[4] = Math.max(result[4], y);
        result[5] = Math.max(result[5], z);
      }
    }
    return result;
  }
}
