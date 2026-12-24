// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The manifold3d 3.5.5 calls of upstream core/ (Manifold 3.5.5, built from source with double
 * precision: native/wasm/manifold). Names follow the Python binding:
 *
 *   m3d.Manifold()                          Manifold.empty()
 *   m3d.Manifold(m3d.Mesh64(v, f))          Manifold.fromMesh64(v, f)
 *   Manifold(mesh=Mesh(v32, f32))           Manifold.fromMesh(v32, f32)    (trimesh boolean)
 *   a - b, a + b, a ^ b                     a.subtract(b), a.add(b), a.intersect(b)
 *   Manifold.batch_boolean(l, OpType.Add)   Manifold.batchBoolean(l, "Add")
 *   Manifold.compose(l)                     Manifold.batchBoolean(l, "Add")    (the same in 3.5.5)
 *   solid.transform(T[:3, :])               solid.transform(T)    (12 values, 3 rows of 4)
 *   translate(v), scale(v), simplify(tol)   translate(v), scale(v), simplify(tol)
 *   slice(z)                                slice(z)
 *   status(), is_empty()                    status() (Error enum name), isEmpty()
 *   to_mesh64(), to_mesh()                  toMesh64(), toMesh()
 *   volume(), genus(), len(decompose())     volume(), genus(), numComponents()
 *
 *   m3d.CrossSection(rings, EvenOdd)        new CrossSection(rings, "EvenOdd")
 *   a - b, a ^ b                            a.subtract(b), a.intersect(b)
 *   CrossSection.batch_boolean(l, Add)      CrossSection.batchBoolean(l, "Add")
 *   CrossSection.compose(l)                 CrossSection.compose(l)
 *   offset(d, JoinType.Miter)               offset(d, "Miter")
 *   simplify(eps), extrude(h)               simplify(eps), extrude(h)
 *   area(), is_empty()                      area(), isEmpty()
 *   to_polygons(), decompose()              toPolygons(), decompose()
 *
 * remove_degenerates() is only in manifold3d 4; with 3.x upstream returns the solid itself.
 *
 * Vertices are interleaved x, y, z (3 properties per vertex); faces are 3 indices each; contours
 * are interleaved x, y. Every Manifold and CrossSection holds WebAssembly memory until delete()
 * is called, also those returned by slice(), decompose() and every operation. A failed allocation
 * raises MemoryError.
 *
 * Manifold does not check every allocation: without memory, it writes to address 0, which can end in a trap, in an
 * endless loop or in a wrong result. So a module that is refused more memory stops at once. The call raises
 * MemoryError, the objects of the module can only be deleted, and the next initManifold() loads a new module.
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
let loading: Promise<ManifoldModule> | undefined;

/**
 * The memory that a module may use. Emscripten refuses a block that would end above 4 GiB without asking its
 * JavaScript, so this limit leaves room: only one block of more than 512 MiB can still go unnoticed.
 */
const MAX_MEMORY_BYTES = 3.5 * 1024 ** 3;

const CLEANUP = new Set(["_free", "_lm_delete", "_lm_section_delete"]);

/** Loads the module. Later calls reuse it, unless it has stopped. */
export async function initManifold(): Promise<void> {
  loading ??= loadModule();
  const current = loading;
  try {
    instance = await current;
  } catch (error) {
    if (loading === current) loading = undefined;
    throw error;
  }
}

/** A module whose functions no longer run after one of them ran out of memory or has thrown an exception. */
async function loadModule(): Promise<ManifoldModule> {
  let failure: Error | null = null;
  const module = await loadWasm<ManifoldModule>("manifold", {
    fresh: true,
    // The module imports two functions: one gives it more memory, or returns false, and the other one, without
    // parameters, ends it.
    changeImport: (call) => (...args) => {
      const isRefused = args.length > 0 && args[0]! >>> 0 > MAX_MEMORY_BYTES;
      const result = isRefused ? false : call(...args);
      if (result !== false) return result;
      throw failure = new MemoryError("Could not allocate memory");
    },
  });
  // Views such as HEAPU8 are read from `module`, which replaces them when the memory grows.
  const guarded = Object.create(module) as ManifoldModule;
  const guard = (name: string, call: Fn): Fn => (...args) => {
    if (failure !== null) {
      if (CLEANUP.has(name)) return 0;
      throw failure;
    }
    let result = 0;
    try {
      result = call(...args);
    } catch (error) {
      failure ??= new (module.HEAPU8.byteLength > MAX_MEMORY_BYTES / 2 ? MemoryError : RuntimeError)(
        `Manifold stopped: ${(error as Error).message}`, { cause: error },
      );
    }
    // The C++ code can catch the exception of a refused allocation.
    if (failure === null) return result;
    // The memory of the module stays in the count of wasmMemoryBytes(), so its Worker ends after the task.
    if (instance === guarded) instance = loading = undefined;
    throw failure;
  };
  for (const [name, value] of Object.entries(module)) {
    if (name.startsWith("_") && typeof value === "function") Object.assign(guarded, { [name]: guard(name, value as Fn) });
  }
  return guarded;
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
  return new Manifold(m, pointer >>> 0);
}

/** Calls `use` with the address of a uint32 array of handles. */
function withHandles(m: ManifoldModule, handles: readonly number[], use: (at: number) => number): number {
  const block = malloc(m, handles.length * 4 + 4);
  try {
    m.HEAPU32.set(handles, block / 4);
    return use(block);
  } finally {
    m._free(block);
  }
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
  constructor(private readonly module: ManifoldModule, private pointer: number) {}

  /** m3d.Manifold(m3d.Mesh64(vertices, faces)); faces are uint64 in Python. */
  static fromMesh64(vertices: Float64Array, faces: Uint32Array): Manifold {
    return fromMesh(vertices, faces, "_lm_from_mesh64");
  }

  /** Manifold(mesh=Mesh(vert_properties=float32, tri_verts=uint32)) */
  static fromMesh(vertices: Float32Array, faces: Uint32Array): Manifold {
    return fromMesh(vertices, faces, "_lm_from_mesh32");
  }

  /** m3d.Manifold() */
  static empty(): Manifold {
    const m = manifold();
    return wrap(m, m._lm_new());
  }

  /** Manifold.batch_boolean(solids, OpType.Add); upstream uses no other operation. */
  static batchBoolean(solids: readonly Manifold[], _op: "Add"): Manifold {
    const m = manifold();
    const handles = solids.map((solid) => solid.handle(m));
    return wrap(m, withHandles(m, handles, (at) => m._lm_batch_add(at, handles.length)));
  }

  private handle(m: ManifoldModule): number {
    if (this.pointer === 0) throw new Error("Manifold was deleted");
    if (this.module !== m) throw new Error("Manifold belongs to a module that has stopped");
    return this.pointer;
  }

  /** Frees the WebAssembly memory. The object cannot be used afterwards. */
  delete(): void {
    if (this.pointer !== 0) this.module._lm_delete(this.pointer);
    this.pointer = 0;
  }

  /** self + other (union) */
  add(other: Manifold): Manifold {
    const m = this.module;
    return wrap(m, m._lm_add(this.handle(m), other.handle(m)));
  }

  /** self - other (difference) */
  subtract(other: Manifold): Manifold {
    const m = this.module;
    return wrap(m, m._lm_subtract(this.handle(m), other.handle(m)));
  }

  /** self ^ other (intersection) */
  intersect(other: Manifold): Manifold {
    const m = this.module;
    return wrap(m, m._lm_intersect(this.handle(m), other.handle(m)));
  }

  translate([x, y, z]: readonly [number, number, number]): Manifold {
    const m = this.module;
    return wrap(m, m._lm_translate(this.handle(m), x, y, z));
  }

  scale([x, y, z]: readonly [number, number, number]): Manifold {
    const m = this.module;
    return wrap(m, m._lm_scale(this.handle(m), x, y, z));
  }

  simplify(tolerance = 0): Manifold {
    const m = this.module;
    return wrap(m, m._lm_simplify(this.handle(m), tolerance));
  }

  /** slice(height): the section at this height. */
  slice(height: number): CrossSection {
    const m = this.module;
    return CrossSection.wrap(m, m._lm_slice(this.handle(m), height));
  }

  /** transform(m): `matrix` is a 3x4 matrix in row order, as numpy transform[:3, :]. */
  transform(matrix: ArrayLike<number>): Manifold {
    if (matrix.length !== 12) throw new PyTypeError("transform expects a 3x4 matrix");
    const m = this.module;
    const block = malloc(m, 12 * 8);
    try {
      m.HEAPF64.set(Array.from(matrix), block / 8);
      return wrap(m, m._lm_transform(this.handle(m), block));
    } finally {
      m._free(block);
    }
  }

  /** status(), as the name of the manifold3d.Error value. */
  status(): ManifoldErrorName {
    const m = this.module;
    const value = m._lm_status(this.handle(m));
    check(m);
    return ERROR_NAMES[value]!;
  }

  isEmpty(): boolean {
    const m = this.module;
    const value = m._lm_is_empty(this.handle(m));
    check(m);
    return value === 1;
  }

  volume(): number {
    const m = this.module;
    const value = m._lm_volume(this.handle(m));
    check(m);
    return value;
  }

  genus(): number {
    const m = this.module;
    const value = m._lm_genus(this.handle(m));
    check(m);
    return value;
  }

  /** len(decompose()) */
  numComponents(): number {
    const m = this.module;
    const value = m._lm_num_components(this.handle(m));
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
    const m = this.module;
    const info = malloc(m, 5 * 4);
    try {
      m[name](this.handle(m), info);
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

/** Writes the contours to WebAssembly memory and creates the section. */
function newSection(m: ManifoldModule, contours: readonly ArrayLike<number>[], fillRule: FillRule): number {
  let values = 0;
  for (const contour of contours) {
    if (contour.length % 2 !== 0) throw new PyTypeError("contours must have shape (K, 2)");
    values += contour.length;
  }
  const block = malloc(m, values * 8 + contours.length * 4 + 4);
  try {
    const ends = block + values * 8;
    let offset = 0;
    contours.forEach((contour, ring) => {
      m.HEAPF64.set(contour, block / 8 + offset);
      offset += contour.length;
      m.HEAPU32[ends / 4 + ring] = offset / 2;
    });
    const pointer = m._lm_section_new(block, ends, contours.length, FILL_RULES.indexOf(fillRule));
    check(m);
    return pointer >>> 0;
  } finally {
    m._free(block);
  }
}

/** m3d.CrossSection: a 2D region. Coordinates are float64. */
export class CrossSection {
  private readonly module: ManifoldModule;
  private pointer: number;

  /** m3d.CrossSection(contours, fillrule). Each contour is interleaved x, y. */
  constructor(contours: readonly ArrayLike<number>[], fillRule: FillRule = "Positive") {
    this.module = manifold();
    this.pointer = newSection(this.module, contours, fillRule);
  }

  /** @internal The section that the last binding call returned. */
  static wrap(m: ManifoldModule, pointer: number): CrossSection {
    check(m);
    const section = Object.create(CrossSection.prototype) as CrossSection;
    return Object.assign(section, { module: m, pointer: pointer >>> 0 });
  }

  /** CrossSection.batch_boolean(sections, OpType.Add); upstream uses no other operation. */
  static batchBoolean(sections: readonly CrossSection[], _op: "Add"): CrossSection {
    const m = manifold();
    const handles = sections.map((section) => section.handle(m));
    return CrossSection.wrap(m, withHandles(m, handles, (at) => m._lm_section_batch_add(at, handles.length)));
  }

  /** CrossSection.compose(sections) */
  static compose(sections: readonly CrossSection[]): CrossSection {
    const m = manifold();
    const handles = sections.map((section) => section.handle(m));
    return CrossSection.wrap(m, withHandles(m, handles, (at) => m._lm_section_compose(at, handles.length)));
  }

  private handle(m: ManifoldModule): number {
    if (this.pointer === 0) throw new Error("CrossSection was deleted");
    if (this.module !== m) throw new Error("CrossSection belongs to a module that has stopped");
    return this.pointer;
  }

  /** Frees the WebAssembly memory. The object cannot be used afterwards. */
  delete(): void {
    if (this.pointer !== 0) this.module._lm_section_delete(this.pointer);
    this.pointer = 0;
  }

  /** self - other (difference) */
  subtract(other: CrossSection): CrossSection {
    const m = this.module;
    return CrossSection.wrap(m, m._lm_section_subtract(this.handle(m), other.handle(m)));
  }

  /** self ^ other (intersection) */
  intersect(other: CrossSection): CrossSection {
    const m = this.module;
    return CrossSection.wrap(m, m._lm_section_intersect(this.handle(m), other.handle(m)));
  }

  /** offset(delta, JoinType.Miter), with miter_limit=2; upstream uses no other join type. */
  offset(delta: number, _joinType: "Miter"): CrossSection {
    const m = this.module;
    return CrossSection.wrap(m, m._lm_section_offset_miter(this.handle(m), delta));
  }

  simplify(epsilon = 1e-6): CrossSection {
    const m = this.module;
    return CrossSection.wrap(m, m._lm_section_simplify(this.handle(m), epsilon));
  }

  /** extrude(height), with n_divisions=0, twist_degrees=0 and scale_top=(1, 1). */
  extrude(height: number): Manifold {
    const m = this.module;
    return wrap(m, m._lm_section_extrude(this.handle(m), height));
  }

  area(): number {
    const m = this.module;
    const value = m._lm_section_area(this.handle(m));
    check(m);
    return value;
  }

  isEmpty(): boolean {
    const m = this.module;
    const value = m._lm_section_is_empty(this.handle(m));
    check(m);
    return value === 1;
  }

  /** decompose(): each piece is one outline followed by its holes. Delete every piece. */
  decompose(): CrossSection[] {
    const m = this.module;
    const info = malloc(m, 2 * 4);
    try {
      m._lm_section_decompose(this.handle(m), info);
      check(m);
      const [array, count] = m.HEAPU32.slice(info / 4, info / 4 + 2);
      const pieces = Array.from(m.HEAPU32.slice(array! / 4, array! / 4 + count!), (at) => CrossSection.wrap(m, at));
      m._free(array!);
      return pieces;
    } finally {
      m._free(info);
    }
  }

  /** to_polygons(): the rings, interleaved x, y. Holes are clockwise. */
  toPolygons(): Float64Array[] {
    const m = this.module;
    const info = malloc(m, 4 * 4);
    try {
      m._lm_section_to_polygons(this.handle(m), info);
      check(m);
      const [points, ends, , count] = m.HEAPU32.slice(info / 4, info / 4 + 4);
      const rings: Float64Array[] = [];
      let start = 0;
      for (const end of m.HEAPU32.subarray(ends! / 4, ends! / 4 + count!)) {
        rings.push(m.HEAPF64.slice(points! / 8 + 2 * start, points! / 8 + 2 * end));
        start = end;
      }
      m._free(points!);
      m._free(ends!);
      return rings;
    } finally {
      m._free(info);
    }
  }
}

/** CrossSection(contours, fillrule).extrude(height) without keeping the section. */
export function extrudeContours(contours: readonly ArrayLike<number>[], fillRule: FillRule, height: number): Manifold {
  const section = new CrossSection(contours, fillRule);
  try {
    return section.extrude(height);
  } finally {
    section.delete();
  }
}
