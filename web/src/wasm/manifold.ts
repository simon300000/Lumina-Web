// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The manifold3d 3.5.5 calls of upstream core/model_surface (Manifold 3.5.5, built from source
 * with double precision: native/wasm/manifold). Names follow the Python binding:
 *
 *   m3d.Manifold(m3d.Mesh64(v, f))          Manifold.fromMesh64(v, f)
 *   Manifold(mesh=Mesh(v32, f32))           Manifold.fromMesh(v32, f32)    (trimesh boolean)
 *   m3d.CrossSection(rings, EvenOdd)        new CrossSection(rings, "EvenOdd")
 *   section.extrude(h)                      section.extrude(h)
 *   a - b, a + b                            a.subtract(b), a.add(b)
 *   solid.transform(T[:3, :])               solid.transform(T)    (12 values, 3 rows of 4)
 *   status(), is_empty()                    status() (Error enum name), isEmpty()
 *   to_mesh64(), to_mesh()                  toMesh64(), toMesh()
 *   volume(), genus(), len(decompose())     volume(), genus(), numComponents()
 *
 * Vertices are interleaved x, y, z (3 properties per vertex); faces are 3 indices each. Every
 * Manifold holds WebAssembly memory until delete() is called. A failed allocation raises
 * MemoryError.
 */

import { MemoryError, PyTypeError, RuntimeError } from "../engine/errors.ts";
import { type EmscriptenModule, loadWasm } from "./loader.ts";

/** manifold3d.Error */
export const ERROR_NAMES = [
  "NoError",
  "NonFiniteVertex",
  "NotManifold",
  "VertexOutOfBounds",
  "PropertiesWrongLength",
  "MissingPositionProperties",
  "MergeVectorsDifferentLengths",
  "MergeIndexOutOfBounds",
  "TransformWrongLength",
  "RunIndexWrongLength",
  "FaceIDWrongLength",
  "InvalidConstruction",
  "ResultTooLarge",
  "InvalidTangents",
  "Cancelled",
] as const;
export type ManifoldErrorName = (typeof ERROR_NAMES)[number];

/** manifold3d.FillRule */
export const FILL_RULES = ["EvenOdd", "NonZero", "Positive", "Negative"] as const;
export type FillRule = (typeof FILL_RULES)[number];

/** Result of to_mesh64() / to_mesh(): vert_properties (numProp per vertex) and tri_verts. */
export interface Mesh<T extends Float64Array | Float32Array> {
  vertProperties: T;
  numProp: number;
  triVerts: Uint32Array;
}

type Fn = (...args: number[]) => number;

interface ManifoldModule extends EmscriptenModule {
  HEAPU32: Uint32Array;
  HEAPF32: Float32Array;
  HEAPF64: Float64Array;
  UTF8ToString(pointer: number): string;
  [name: `_lm_${string}`]: Fn;
}

let instance: ManifoldModule | undefined;

/** Loads the module. Later calls reuse it. */
export async function initManifold(): Promise<void> {
  instance ??= await loadWasm<ManifoldModule>("manifold");
}

function manifold(): ManifoldModule {
  if (!instance) throw new Error("Manifold is not loaded: await initManifold() first");
  return instance;
}

/** Raises the error the last binding call reported. */
function check(m: ManifoldModule): void {
  const error = m._lm_error();
  if (error === 1) throw new MemoryError("Could not allocate memory");
  if (error !== 0) throw new RuntimeError(m.UTF8ToString(m._lm_error_message()));
}

function malloc(m: ManifoldModule, bytes: number): number {
  const pointer = m._malloc(bytes) >>> 0;
  if (pointer === 0) throw new MemoryError("Could not allocate memory");
  return pointer;
}

function wrap(m: ManifoldModule, pointer: number): Manifold {
  check(m);
  return new Manifold(pointer >>> 0);
}

function fromMesh(
  vertices: Float64Array | Float32Array,
  faces: Uint32Array,
  create: "_lm_from_mesh64" | "_lm_from_mesh32",
): Manifold {
  if (vertices.length % 3 !== 0) throw new PyTypeError("vert_properties must have shape (N, 3)");
  if (faces.length % 3 !== 0) throw new PyTypeError("tri_verts must have shape (M, 3)");
  const m = manifold();
  const width = vertices.BYTES_PER_ELEMENT;
  const block = malloc(m, vertices.length * width + faces.length * 4 + 8);
  try {
    const facesAt = block + Math.ceil((vertices.length * width) / 8) * 8;
    (width === 8 ? m.HEAPF64 : m.HEAPF32).set(vertices, block / width);
    m.HEAPU32.set(faces, facesAt / 4);
    return wrap(m, m[create](block, vertices.length / 3, facesAt, faces.length / 3));
  } finally {
    m._free(block);
  }
}

export class Manifold {
  /** @internal Use the static constructors. */
  constructor(private pointer: number) {}

  /** m3d.Manifold(m3d.Mesh64(vertices, faces)); faces are uint64 in Python. */
  static fromMesh64(vertices: Float64Array, faces: Uint32Array): Manifold {
    return fromMesh(vertices, faces, "_lm_from_mesh64");
  }

  /** Manifold(mesh=Mesh(vert_properties=float32, tri_verts=uint32)) */
  static fromMesh(vertices: Float32Array, faces: Uint32Array): Manifold {
    return fromMesh(vertices, faces, "_lm_from_mesh32");
  }

  private handle(): number {
    if (this.pointer === 0) throw new Error("Manifold was deleted");
    return this.pointer;
  }

  /** Frees the WebAssembly memory. The object cannot be used afterwards. */
  delete(): void {
    if (this.pointer !== 0) manifold()._lm_delete(this.pointer);
    this.pointer = 0;
  }

  /** self + other (union) */
  add(other: Manifold): Manifold {
    const m = manifold();
    return wrap(m, m._lm_add(this.handle(), other.handle()));
  }

  /** self - other (difference) */
  subtract(other: Manifold): Manifold {
    const m = manifold();
    return wrap(m, m._lm_subtract(this.handle(), other.handle()));
  }

  /** transform(m): `matrix` is a 3x4 matrix in row order, as numpy transform[:3, :]. */
  transform(matrix: ArrayLike<number>): Manifold {
    if (matrix.length !== 12) throw new PyTypeError("transform expects a 3x4 matrix");
    const m = manifold();
    const block = malloc(m, 12 * 8);
    try {
      m.HEAPF64.set(Array.from(matrix), block / 8);
      return wrap(m, m._lm_transform(this.handle(), block));
    } finally {
      m._free(block);
    }
  }

  /** status(), as the name of the manifold3d.Error value. */
  status(): ManifoldErrorName {
    const m = manifold();
    const value = m._lm_status(this.handle());
    check(m);
    return ERROR_NAMES[value]!;
  }

  isEmpty(): boolean {
    const m = manifold();
    const value = m._lm_is_empty(this.handle());
    check(m);
    return value === 1;
  }

  volume(): number {
    const m = manifold();
    const value = m._lm_volume(this.handle());
    check(m);
    return value;
  }

  genus(): number {
    const m = manifold();
    const value = m._lm_genus(this.handle());
    check(m);
    return value;
  }

  /** len(decompose()) */
  numComponents(): number {
    const m = manifold();
    const value = m._lm_num_components(this.handle());
    check(m);
    return value;
  }

  /** to_mesh64() */
  toMesh64(): Mesh<Float64Array> {
    return this.mesh("_lm_to_mesh64", (m, at, length) => m.HEAPF64.slice(at / 8, at / 8 + length));
  }

  /** to_mesh() */
  toMesh(): Mesh<Float32Array> {
    return this.mesh("_lm_to_mesh32", (m, at, length) => m.HEAPF32.slice(at / 4, at / 4 + length));
  }

  private mesh<T extends Float64Array | Float32Array>(
    name: "_lm_to_mesh64" | "_lm_to_mesh32",
    read: (m: ManifoldModule, at: number, length: number) => T,
  ): Mesh<T> {
    const m = manifold();
    const info = malloc(m, 5 * 4);
    try {
      m[name](this.handle(), info);
      check(m);
      const [props, tris, numProp, numVert, numTri] = m.HEAPU32.slice(info / 4, info / 4 + 5);
      try {
        return {
          vertProperties: read(m, props!, numProp! * numVert!),
          numProp: numProp!,
          triVerts: m.HEAPU32.slice(tris! / 4, tris! / 4 + 3 * numTri!),
        };
      } finally {
        m._free(props!);
        m._free(tris!);
      }
    } finally {
      m._free(info);
    }
  }
}

/** m3d.CrossSection(contours, fillrule). Each contour is interleaved x, y (float64). */
export class CrossSection {
  private readonly contours: Float64Array[];

  constructor(
    contours: readonly ArrayLike<number>[],
    private readonly fillRule: FillRule = "Positive",
  ) {
    this.contours = contours.map((contour) => {
      if (contour.length % 2 !== 0) throw new PyTypeError("contours must have shape (K, 2)");
      return Float64Array.from(contour);
    });
  }

  /** extrude(height), with n_divisions=0, twist_degrees=0 and scale_top=(1, 1). */
  extrude(height: number): Manifold {
    const m = manifold();
    let points = 0;
    for (const contour of this.contours) points += contour.length;
    const block = malloc(m, points * 8 + this.contours.length * 4 + 4);
    try {
      const ends = block + points * 8;
      let offset = 0;
      this.contours.forEach((contour, ring) => {
        m.HEAPF64.set(contour, block / 8 + offset);
        offset += contour.length;
        m.HEAPU32[ends / 4 + ring] = offset / 2;
      });
      const rule = FILL_RULES.indexOf(this.fillRule);
      return wrap(m, m._lm_extrude(block, ends, this.contours.length, rule, height));
    } finally {
      m._free(block);
    }
  }
}
