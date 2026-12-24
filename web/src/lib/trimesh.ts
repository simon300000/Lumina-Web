// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

import { AttributeError, PyTypeError, ValueError } from "../engine/errors.ts";
import { pyInt, pyRoundInt } from "./py_builtins.ts";
import type { Image } from "./pillow_image.ts";
import { PyFloat } from "./python_json.ts";

/** Row-major Nx3 vertices. trimesh uses float64; spilled meshes may use float32. */
export type VertexArray = Float64Array | Float32Array;
/** Row-major Mx3 vertex indices. */
export type FaceArray = Int32Array | Uint32Array;

/** `[minX, minY, minZ, maxX, maxY, maxZ]`, i.e. the flattened 2x3 trimesh `bounds`. */
export type Bounds = readonly [number, number, number, number, number, number];

/** `trimesh.visual.color.DEFAULT_COLOR`. */
export const DEFAULT_COLOR: readonly number[] = [102, 102, 102, 255];

/** A colour or colours for `faceColors`: RGB or RGBA, as one colour or one row per face. */
export type ColorInput = ArrayLike<number | PyFloat> | readonly (ArrayLike<number | PyFloat>)[];

/**
 * `trimesh.visual.color.to_rgba` for uint8 output. Float input (a Float32Array, a Float64Array, a PyFloat
 * or a fractional number) is in 0..1; integers wrap like NumPy's astype(uint8). Returns rows of four.
 */
function toRgba(values: ColorInput): Uint8Array {
  const rows = Array.isArray(values) && values.length > 0 && typeof values[0] === "object" &&
    !(values[0] instanceof PyFloat)
    ? (values as readonly ArrayLike<number | PyFloat>[]) : [values as ArrayLike<number | PyFloat>];
  const width = rows[0]!.length;
  if ((width !== 3 && width !== 4) || rows.some((row) => row.length !== width)) {
    throw new ValueError("Colors not of appropriate shape!");
  }
  const items = rows.flatMap((row) => Array.from(row));
  const isFloat = rows.some((row) => row instanceof Float32Array || row instanceof Float64Array) ||
    items.some((item) => item instanceof PyFloat || !Number.isInteger(item));
  const result = new Uint8Array(rows.length * 4).fill(255);
  rows.forEach((row, index) => {
    for (let channel = 0; channel < width; channel += 1) {
      const value = Number(row[channel]!.valueOf());
      result[index * 4 + channel] = isFloat
        // Not finite → 0, then clip(value * 255, 0, 255).round(), which rounds half to even.
        ? pyRoundInt(Math.min(255, Math.max(0, (Number.isFinite(value) ? value : 0) * 255)))
        : ((value % 256) + 256) % 256;
    }
  });
  return result;
}

/**
 * `trimesh.visual.ColorVisuals`, only with face colours. {@link TextureVisuals} extends it, so that
 * `mesh.visual.faceColors` type-checks for the many callers that only use colours.
 */
export class ColorVisuals {
  private colors: Uint8Array | null = null;
  // A private field, so that JSON and structured copies do not follow the cycle back to the mesh.
  readonly #mesh: Trimesh;

  constructor(mesh: Trimesh) {
    this.#mesh = mesh;
  }

  /** "face" after colours were set, otherwise null; "texture" for a {@link TextureVisuals}. */
  get kind(): "face" | "texture" | null {
    return this.colors === null ? null : "face";
  }

  /** RGBA for each face, as rows of four. Without colours, the default colour for every face. */
  get faceColors(): Uint8Array {
    if (this.colors !== null) return this.colors;
    const result = new Uint8Array(this.#mesh.faceCount * 4);
    for (let index = 0; index < result.length; index += 4) result.set(DEFAULT_COLOR, index);
    return result;
  }

  /** One colour for the whole mesh, or one per face. `null` removes the colours. */
  set faceColors(values: ColorInput | null) {
    if (values === null) {
      this.colors = null;
      return;
    }
    let colors = toRgba(values);
    if (colors.length === 4 && !(Array.isArray(values) && typeof values[0] === "object" &&
      !(values[0] instanceof PyFloat))) {
      const tiled = new Uint8Array(this.#mesh.faceCount * 4);
      for (let index = 0; index < tiled.length; index += 4) tiled.set(colors, index);
      colors = tiled;
    }
    this.colors = colors;
  }

  /**
   * RGBA for each vertex. Face colours become the mean colour of the faces that use the vertex,
   * truncated to integers; a vertex no face uses is [0, 0, 0, 0] (`face_to_vertex_color`). A face that
   * uses a vertex twice counts twice.
   */
  get vertexColors(): Uint8Array {
    const mesh = this.#mesh;
    const count = mesh.vertexCount;
    if (this.colors === null) {
      const result = new Uint8Array(count * 4);
      for (let index = 0; index < result.length; index += 4) result.set(DEFAULT_COLOR, index);
      return result;
    }
    const colors = this.colors;
    const faces = mesh.faces;
    const sums = new Float64Array(count * 4);
    const degree = new Float64Array(count);
    for (let face = 0; face < faces.length / 3; face += 1) {
      for (let corner = 0; corner < 3; corner += 1) {
        const vertex = faces[face * 3 + corner]!;
        degree[vertex]! += 1;
        for (let channel = 0; channel < 4; channel += 1) sums[vertex * 4 + channel]! += colors[face * 4 + channel]!;
      }
    }
    const result = new Uint8Array(count * 4);
    for (let vertex = 0; vertex < count; vertex += 1) {
      const divisor = degree[vertex]! > 0 ? degree[vertex]! : 1;
      for (let channel = 0; channel < 4; channel += 1) {
        result[vertex * 4 + channel] = Math.trunc(sums[vertex * 4 + channel]! / divisor);
      }
    }
    return result;
  }

  /**
   * A copy for `mesh`, which has the same faces, like the visual of `mesh.copy()`. Use it as
   * `copy.visual = mesh.visual.copy(copy)`; unlike {@link copyFrom}, it also copies a material.
   */
  copy(mesh: Trimesh): ColorVisuals {
    const result = new ColorVisuals(mesh);
    result.colors = this.colors === null ? null : this.colors.slice();
    return result;
  }

  /** Takes a copy of the face colours of another mesh with the same faces. */
  copyFrom(other: ColorVisuals): void {
    if (other instanceof TextureVisuals) throw new PyTypeError("copyFrom cannot copy a material; use copy()");
    this.colors = other.colors === null ? null : other.colors.slice();
  }

  /**
   * The most common colour. A tie gives the colour that sorts first by alpha, blue, green and red,
   * because trimesh compares packed rows.
   */
  get mainColor(): Uint8Array {
    if (this.colors === null) return Uint8Array.from(DEFAULT_COLOR);
    const counts = new Map<number, number>();
    const colors = this.colors;
    for (let index = 0; index < colors.length; index += 4) {
      const key = ((colors[index + 3]! * 256 + colors[index + 2]!) * 256 + colors[index + 1]!) * 256 + colors[index]!;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let best = -1;
    let bestCount = 0;
    for (const [key, count] of counts) {
      if (count > bestCount || (count === bestCount && key < best)) [best, bestCount] = [key, count];
    }
    return Uint8Array.of(best % 256, Math.floor(best / 256) % 256, Math.floor(best / 65536) % 256,
      Math.floor(best / 16777216));
  }
}

/** A number for each image object, for material keys (trimesh hashes the image bytes). */
const imageIds = new WeakMap<Image, number>();
let imageCount = 0;
const imageId = (image: Image | null): number | null => {
  if (image === null) return null;
  if (!imageIds.has(image)) imageIds.set(image, (imageCount += 1));
  return imageIds.get(image)!;
};

/**
 * `trimesh.visual.material.PBRMaterial` with the fields the preview steps set: a name, a base colour,
 * a metallic and a roughness factor, and a base colour texture.
 * `doubleSided` is false by default, as in trimesh.
 */
export class PBRMaterial {
  readonly name: string | null;
  /** RGBA, from `to_rgba`. */
  readonly baseColorFactor: Uint8Array | null;
  readonly doubleSided: boolean | null;
  readonly metallicFactor: number | null;
  readonly roughnessFactor: number | null;
  readonly baseColorTexture: Image | null;

  constructor(options: {
    name?: string | null; baseColorFactor?: ColorInput | null; doubleSided?: boolean | null;
    metallicFactor?: number | null; roughnessFactor?: number | null; baseColorTexture?: Image | null;
  } = {}) {
    this.name = options.name ?? null;
    this.baseColorFactor = options.baseColorFactor == null ? null : toRgba(options.baseColorFactor).slice(0, 4);
    this.doubleSided = options.doubleSided === undefined ? false : options.doubleSided;
    this.metallicFactor = options.metallicFactor ?? null;
    this.roughnessFactor = options.roughnessFactor ?? null;
    this.baseColorTexture = options.baseColorTexture ?? null;
  }

  /**
   * Equal for materials that `hash(material)` treats as the same. Textures compare by object, not by
   * their bytes as in trimesh.
   */
  get key(): string {
    return JSON.stringify([
      this.baseColorFactor && Array.from(this.baseColorFactor), this.doubleSided, this.name,
      this.metallicFactor, this.roughnessFactor, imageId(this.baseColorTexture),
    ]);
  }
}

/**
 * `trimesh.visual.material.SimpleMaterial(image=...)` with the default colours and glossiness, as
 * the bed mesh of the preview uses it.
 */
export class SimpleMaterial {
  readonly image: Image | null;
  /** RGBA; `to_rgba(None)` is the default colour. */
  readonly diffuse: Uint8Array;
  readonly glossiness = 1.0;

  constructor(options: { image?: Image | null; diffuse?: ColorInput | null } = {}) {
    this.image = options.image ?? null;
    this.diffuse = options.diffuse == null ? Uint8Array.from(DEFAULT_COLOR) : toRgba(options.diffuse).slice(0, 4);
  }

  /** `to_pbr`: the specular exponent becomes a roughness. The PBRMaterial has no name. */
  toPbr(): PBRMaterial {
    return new PBRMaterial({
      roughnessFactor: (2 / (this.glossiness + 2)) ** (1.0 / 4.0),
      baseColorTexture: this.image,
      baseColorFactor: this.diffuse,
    });
  }
}

const noColors = (name: string): never => {
  throw new AttributeError(`'TextureVisuals' object has no attribute '${name}'`);
};

/**
 * `trimesh.visual.TextureVisuals` with a material and optional UV coordinates (rows of two, one per
 * vertex), as set by `mesh.visual = TextureVisuals(material=PBRMaterial(...))` or
 * `TextureVisuals(uv=uv, material=SimpleMaterial(image=img))`. It has no face or vertex colours; the GLB
 * export writes `attributeColors`.
 */
export class TextureVisuals extends ColorVisuals {
  readonly material: PBRMaterial | SimpleMaterial;
  readonly uv: Float64Array | null;
  /** `vertex_attributes["color"]`: RGBA for each vertex, which multiplies the material. */
  readonly attributeColors: Uint8Array | null;

  constructor(
    material: PBRMaterial | SimpleMaterial, uv: Float64Array | null = null, attributeColors: Uint8Array | null = null,
  ) {
    // Not bound to a mesh: nothing here needs one.
    super(null as unknown as Trimesh);
    this.material = material;
    this.uv = uv;
    this.attributeColors = attributeColors;
  }

  override get kind(): "texture" {
    return "texture";
  }

  override get faceColors(): Uint8Array {
    return noColors("face_colors");
  }

  override set faceColors(_values: ColorInput | null) {
    noColors("face_colors");
  }

  override get vertexColors(): Uint8Array {
    return noColors("vertex_colors");
  }

  /** `material.main_color`: the base colour of a PBRMaterial, the diffuse colour of a SimpleMaterial. */
  override get mainColor(): Uint8Array {
    const { material } = this;
    if (material instanceof SimpleMaterial) return material.diffuse.slice();
    return material.baseColorFactor?.slice() ?? Uint8Array.from(DEFAULT_COLOR);
  }

  override copy(_mesh: Trimesh): TextureVisuals {
    return new TextureVisuals(this.material, this.uv?.slice() ?? null, this.attributeColors?.slice() ?? null);
  }

  override copyFrom(_other: ColorVisuals): void {
    throw new PyTypeError("a TextureVisuals has no colours to replace");
  }
}

/** The part of `trimesh.Trimesh` shared by the mesh pipeline (no processing, no merging). */
export class Trimesh {
  readonly vertices: VertexArray;
  readonly faces: FaceArray;
  readonly metadata: Record<string, unknown>;
  /**
   * `mesh.visual`: face colours, or a material (`mesh.visual = new TextureVisuals(material)`). Copies
   * use `copy.visual = mesh.visual.copy(copy)`.
   */
  visual: ColorVisuals = new ColorVisuals(this);
  /** `Trimesh(vertex_normals=...)`: rows of three for the GLB export. As in trimesh, copies do not have them. */
  vertexNormals: Float64Array | null = null;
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

  /**
   * `mesh.copy()`: a deep copy of the metadata and a copy of the visual. Export part ranges are not
   * copied, as in Python. The arrays of a shared mesh are immutable here, so unlike trimesh they are
   * not duplicated.
   */
  copy(): Trimesh {
    const result = new Trimesh(this.vertices, this.faces, copyMetadataValue(this.metadata) as Record<string, unknown>);
    result.visual = this.visual.copy(result);
    return result;
  }
}

/** `copy.deepcopy` for metadata: containers are copied, other objects (such as PyFloat) are kept. */
function copyMetadataValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyMetadataValue);
  if (ArrayBuffer.isView(value)) return structuredClone(value);
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, copyMetadataValue(item)]));
  if (value instanceof Set) return new Set([...value].map(copyMetadataValue));
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyMetadataValue(item)]));
  }
  return value;
}

/**
 * `trimesh.util.unique_name` without `counts`: `start`, or `start_N` with the first free N. A start that
 * ends in `_<integer>` counts on from that integer.
 */
export function uniqueName(start: string | null, contains: { has(name: string): boolean }): string {
  if (start !== null && start.length > 0 && !contains.has(start)) return start;
  let increment = 0n;
  let prefix = "geometry";
  if (start !== null && start.length > 0) {
    prefix = start;
    const split = start.lastIndexOf("_");
    if (split >= 0) {
      try {
        increment = pyInt(start.slice(split + 1));
        prefix = start.slice(0, split);
      } catch (error) {
        // `except BaseException: pass`, for the errors of int().
        if (!(error instanceof ValueError || error instanceof PyTypeError)) throw error;
      }
    }
  }
  for (let index = increment + 1n; ; index += 1n) {
    const check = `${prefix}_${index}`;
    if (!contains.has(check)) return check;
  }
}

/**
 * Named meshes with identity transforms, like the export use of `trimesh.Scene`. `geometry` keeps the
 * order in which meshes were added; `nodes` maps each node name to its geometry name.
 */
export class Scene {
  readonly geometry = new Map<string, Trimesh>();
  readonly nodes = new Map<string, string>();
  /**
   * `scene.metadata`, such as `layered_coordinate_domain`. The GLB export writes it to `scenes[0].extras`
   * (keys that start with "_" are left out; `gltf_extensions` becomes the file's `extensions`).
   */
  readonly metadata: Record<string, unknown> = {};

  /**
   * `scene.copy()`: copies of the meshes under the same names, the same nodes, and a shallow copy of the
   * metadata (`dict.copy()`, so nested values are shared).
   */
  copy(): Scene {
    const result = new Scene();
    for (const [name, mesh] of this.geometry) result.geometry.set(name, mesh.copy());
    for (const [node, name] of this.nodes) result.nodes.set(node, name);
    Object.assign(result.metadata, this.metadata);
    return result;
  }

  /**
   * `scene.add_geometry(mesh, node_name, geom_name)` without transforms. The geometry name is `geomName`,
   * else `metadata.name`, else `geometry_<count>`; it and the node name are made unique as in trimesh.
   * Returns the node name.
   */
  addGeometry(mesh: Trimesh, geomName: string | null = null, nodeName: string | null = null): string {
    let name: string;
    if (geomName !== null) name = geomName;
    else if (Object.prototype.hasOwnProperty.call(mesh.metadata, "name")) name = String(mesh.metadata.name);
    else name = `geometry_${this.geometry.size}`;
    name = uniqueName(name, this.geometry);
    this.geometry.set(name, mesh);
    // The graph also holds its base frame "world" once a node was added.
    const node = nodeName ?? uniqueName(name, {
      has: (key) => this.nodes.has(key) || (key === "world" && this.nodes.size > 0),
    });
    this.nodes.set(node, name);
    return node;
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
