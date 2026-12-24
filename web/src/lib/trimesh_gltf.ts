// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The GLB export of trimesh 5.2.2 (trimesh/exchange/gltf/__init__.py: export_glb and the functions
// it calls; Scene.export for the empty-scene check), as the preview steps call it:
// `scene.export(path, file_type="glb", buffer_postprocessor=...)`.
//
// Only what those meshes use is ported: triangle meshes with face colours (written as averaged
// vertex colours, COLOR_0), a PBRMaterial (a base colour, a PNG base colour texture, a metallic and a
// roughness factor) or a SimpleMaterial with an image (the bed mesh), UV coordinates with vertex colours,
// vertex normals that the mesh was made with, identity node transforms, and mesh and scene metadata as
// `extras`. Not ported: other textures, JPEG re-use, units, cameras, paths, point clouds, Draco and WebP.

import { ValueError } from "../engine/errors.ts";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "./python_json.ts";
import { encodePng } from "./pillow_png.ts";
import { unitizeRows } from "./trimesh_ops.ts";
import { type PBRMaterial, type Scene, SimpleMaterial, TextureVisuals, type Trimesh } from "./trimesh.ts";

/**
 * trimesh's `buffer_items`: the binary blocks in order, each padded to four bytes. Keys only
 * identify the blocks; a postprocessor finds a block by its position, as in Python.
 */
export type GltfBufferItems = Map<string, Uint8Array>;

/** An accessor while the tree is built. */
export type GltfAccessor = Record<string, unknown>;

/**
 * The glTF header while it is built. `accessors` is still an ordered map (trimesh's IndexedDict)
 * when the buffer postprocessor sees it, and becomes a list afterwards.
 */
export interface GltfTree {
  [key: string]: unknown;
  accessors: Map<string, GltfAccessor> | GltfAccessor[];
}

/** `buffer_postprocessor(buffer_items, tree)`: changes the blocks or the tree in place. */
export type BufferPostprocessor = (bufferItems: GltfBufferItems, tree: GltfTree) => void;

export interface ExportGlbOptions {
  bufferPostprocessor?: BufferPostprocessor;
}

const GL_TRIANGLES = 4;
const MAGIC_GLTF = 0x46546c67;
const MAGIC_JSON = 0x4e4f534a;
const MAGIC_BIN = 0x004e4942;

/** `_byte_pad`: zeros up to a multiple of four bytes. */
function bytePad(data: Uint8Array): Uint8Array {
  if (data.length % 4 === 0) return data;
  const result = new Uint8Array(data.length + 4 - (data.length % 4));
  result.set(data);
  return result;
}

const asBytes = (data: ArrayBufferView): Uint8Array => new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

/** A content key; trimesh uses a fast hash of the bytes. Equal keys are checked byte by byte. */
function contentHash(data: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ data.length;
  for (let index = 0; index < data.length; index += 1) {
    a = Math.imul(a ^ data[index]!, 0x01000193);
    b = Math.imul(b + data[index]!, 0x5bd1e995) ^ (b >>> 15);
  }
  return `${data.length}:${(a >>> 0).toString(16)}:${(b >>> 0).toString(16)}`;
}

class GltfBuilder {
  readonly bufferItems: GltfBufferItems = new Map();
  /** The unpadded bytes of each block, to tell blocks with the same hash apart. */
  private readonly unpadded = new Map<string, Uint8Array>();
  readonly accessors = new Map<string, GltfAccessor>();

  /** `_buffer_append`: the index of the block with these bytes, adding it when it is new. */
  bufferAppend(data: Uint8Array): number {
    const key = this.bufferKey(data);
    return [...this.bufferItems.keys()].indexOf(key);
  }

  /** The key of a block with these bytes, adding it when it is new. */
  private bufferKey(data: Uint8Array): string {
    const hash = contentHash(data);
    for (let suffix = 0; ; suffix += 1) {
      const key = suffix === 0 ? hash : `${hash}#${suffix}`;
      const stored = this.unpadded.get(key);
      if (stored === undefined) {
        // The postprocessor may replace blocks, so keep our own copy of the original bytes.
        this.unpadded.set(key, data.slice());
        this.bufferItems.set(key, bytePad(data.slice()));
        return key;
      }
      if (sameBytes(stored, data)) return key;
    }
  }

  /**
   * `_data_append`: shares a block with equal bytes, and an accessor with the same description and
   * bytes. `rows` and `columns` describe the data for `count`, `min` and `max`.
   */
  dataAppend(
    blob: GltfAccessor,
    data: Uint8Array | Uint32Array | Float32Array,
    columns: number,
    float: boolean,
  ): number {
    const bytes = asBytes(data);
    const bufferKey = this.bufferKey(bytes);
    const keys = [...this.bufferItems.keys()];
    blob.bufferView = keys.indexOf(bufferKey);
    const key = `${JSON.stringify(Object.entries(blob))}|${bufferKey}`;
    if (this.accessors.has(key)) return [...this.accessors.keys()].indexOf(key);
    const rows = data.length / columns;
    blob.count = blob.type === "SCALAR" ? data.length : rows;
    const max: number[] = new Array(columns).fill(-Infinity);
    const min: number[] = new Array(columns).fill(Infinity);
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        // Math.max and Math.min pass on NaN, like ndarray.max and min.
        const value = data[row * columns + column]!;
        max[column] = Math.max(max[column]!, value);
        min[column] = Math.min(min[column]!, value);
      }
    }
    const wrap = (value: number): number | PyFloat => (float ? new PyFloat(value) : value);
    blob.max = max.map(wrap);
    blob.min = min.map(wrap);
    this.accessors.set(key, blob);
    return this.accessors.size - 1;
  }
}

/** `_jsonify`: a JSON round trip without keys that start with "_". Typed arrays become lists. */
function jsonify(metadata: Record<string, unknown>): Record<string, unknown> {
  const convert = (value: unknown): unknown => {
    if (value instanceof Float32Array || value instanceof Float64Array) {
      return Array.from(value, (item) => new PyFloat(item));
    }
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return Array.from(value as Uint8Array);
    if (Array.isArray(value)) return value.map(convert);
    if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, convert(item)]));
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convert(item)]));
    }
    return value;
  };
  const visible = Object.fromEntries(Object.entries(metadata).filter(([key]) => !key.startsWith("_")));
  return pyJsonLoads(pyJsonDumps(convert(visible))) as Record<string, unknown>;
}

/** `isinstance(value, dict)` for a value from `jsonify`. */
const isDict = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices: number;
  mode: number;
  material?: number;
  extensions?: Record<string, unknown>;
}

interface GltfMesh {
  name: string;
  extras: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  primitives: GltfPrimitive[];
}

/**
 * `_append_material` for the fields of PBRMaterial here, or a
 * SimpleMaterial (`to_pbr`). A texture is written as PNG (`_append_image`; the images here have no format).
 */
function appendMaterial(
  source: PBRMaterial | SimpleMaterial,
  tree: { materials: unknown[]; images: unknown[]; textures: unknown[] },
  builder: GltfBuilder,
  hashes: Map<string, number>,
): number {
  const material = source instanceof SimpleMaterial ? source.toPbr() : source;
  const hashed = source instanceof SimpleMaterial ? `simple:${material.key}` : material.key;
  const known = hashes.get(hashed);
  if (known !== undefined) return known;
  const result: Record<string, unknown> = { pbrMetallicRoughness: {} };
  const pbr = result.pbrMetallicRoughness as Record<string, unknown>;
  // The keys of pbrMetallicRoughness in trimesh's order.
  let texture: Record<string, number> | undefined;
  if (material.baseColorTexture !== null) {
    const bufferView = builder.bufferAppend(encodePng(material.baseColorTexture));
    tree.images.push({ bufferView, mimeType: "image/png" });
    texture = { index: tree.textures.length };
    tree.textures.push({ source: tree.images.length - 1 });
  }
  if (texture !== undefined) pbr.baseColorTexture = texture;
  if (material.baseColorFactor !== null) {
    pbr.baseColorFactor = Array.from(material.baseColorFactor, (value) => new PyFloat(value / 255));
  }
  if (material.roughnessFactor !== null) pbr.roughnessFactor = new PyFloat(material.roughnessFactor);
  if (material.metallicFactor !== null) pbr.metallicFactor = new PyFloat(material.metallicFactor);
  if (material.name !== null) result.name = material.name;
  if (material.doubleSided !== null) result.doubleSided = material.doubleSided;
  if (Object.keys(pbr).length === 0) delete result.pbrMetallicRoughness;
  tree.materials.push(result);
  hashes.set(hashed, tree.materials.length - 1);
  return tree.materials.length - 1;
}

function appendMesh(
  mesh: Trimesh,
  name: string,
  tree: { meshes: GltfMesh[]; materials: unknown[]; images: unknown[]; textures: unknown[] },
  builder: GltfBuilder,
  materialHashes: Map<string, number>,
): void {
  if (mesh.faces.length === 0 || mesh.vertices.length === 0) return;
  const faces = mesh.faces instanceof Uint32Array ? mesh.faces : Uint32Array.from(mesh.faces);
  const accFace = builder.dataAppend({ componentType: 5125, type: "SCALAR" }, faces, 1, false);
  const vertices = mesh.vertices instanceof Float32Array ? mesh.vertices : Float32Array.from(mesh.vertices);
  const accVertex = builder.dataAppend({ componentType: 5126, type: "VEC3", byteOffset: 0 }, vertices, 3, true);
  const primitive: GltfPrimitive = { attributes: { POSITION: accVertex }, indices: accFace, mode: GL_TRIANGLES };
  const current: GltfMesh = { name, extras: {}, primitives: [primitive] };
  try {
    current.extras = jsonify(mesh.metadata);
    const extensions = current.extras.gltf_extensions;
    delete current.extras.gltf_extensions;
    if (isDict(extensions)) current.extensions = extensions;
  } catch {
    // trimesh drops metadata that is not JSON.
  }
  const visual = mesh.visual;
  const colors = visual instanceof TextureVisuals ? visual.attributeColors
    : visual.kind === "face" ? visual.vertexColors : null;
  // trimesh leaves out colours for another number of vertices.
  if (colors !== null && colors.length / 4 === mesh.vertexCount) {
    primitive.attributes.COLOR_0 = builder.dataAppend(
      { componentType: 5121, normalized: true, type: "VEC4", byteOffset: 0 }, colors, 4, false);
  }
  if (visual instanceof TextureVisuals) {
    const material = appendMaterial(visual.material, tree, builder, materialHashes);
    const { uv } = visual;
    if (uv !== null && uv.length === mesh.vertices.length / 3 * 2) {
      // Y reversed for glTF.
      const flipped = new Float32Array(uv.length);
      for (let index = 0; index < uv.length; index += 2) {
        flipped[index] = uv[index]!;
        flipped[index + 1] = 1.0 - uv[index + 1]!;
      }
      primitive.attributes.TEXCOORD_0 = builder.dataAppend(
        { componentType: 5126, type: "VEC2", byteOffset: 0 }, flipped, 2, true);
    }
    primitive.material = material;
  }
  if (mesh.vertexNormals !== null) {
    primitive.attributes.NORMAL = builder.dataAppend(
      { componentType: 5126, count: mesh.vertexCount, type: "VEC3", byteOffset: 0 },
      Float32Array.from(unitizeRows(mesh.vertexNormals)), 3, true);
  }
  tree.meshes.push(current);
}

/** `_create_gltf_structure`: the tree and binary blocks, before the buffer views. */
function createGltfStructure(scene: Scene, options: ExportGlbOptions): [GltfTree, GltfBufferItems] {
  const builder = new GltfBuilder();
  const meshes: GltfMesh[] = [];
  const materials: unknown[] = [];
  const images: unknown[] = [];
  const textures: unknown[] = [];
  const tree: GltfTree = {
    scene: 0,
    scenes: [{}],
    asset: { version: "2.0", generator: "https://github.com/mikedh/trimesh" },
    accessors: builder.accessors,
    meshes,
    images,
    textures,
    materials,
  };
  if (Object.keys(scene.metadata).length > 0) {
    try {
      const extras = jsonify(scene.metadata);
      (tree.scenes as Record<string, unknown>[])[0]!.extras = extras;
      const extensions = extras.gltf_extensions;
      delete extras.gltf_extensions;
      if (isDict(extensions)) tree.extensions = extensions;
    } catch {
      // trimesh leaves out scene metadata that is not JSON.
    }
  }
  const materialHashes = new Map<string, number>();
  const meshIndex = new Map<string, number>();
  for (const [name, geometry] of scene.geometry) {
    const before = meshes.length;
    appendMesh(geometry, name, { meshes, materials, images, textures }, builder, materialHashes);
    if (meshes.length !== before) meshIndex.set(name, meshes.length - 1);
  }

  // `scene.graph.to_gltf`: the base frame "world" is left out when it has children.
  const nodes: Record<string, unknown>[] = scene.nodes.size > 0 ? [] : [{ name: "world" }];
  for (const [node, geometryName] of scene.nodes) {
    const info: Record<string, unknown> = { name: node };
    const index = meshIndex.get(geometryName);
    if (index !== undefined) info.mesh = index;
    nodes.push(info);
  }
  // Every node is a child of "world"; without nodes, "world" itself is the root.
  (tree.scenes as Record<string, unknown>[])[0]!.nodes = nodes.map((_node, index) => index);
  tree.nodes = nodes;

  const used = new Set<string>(Object.keys((tree.extensions as Record<string, unknown> | undefined) ?? {}));
  for (const mesh of meshes) {
    for (const key of Object.keys(mesh.extensions ?? {})) used.add(key);
    for (const primitive of mesh.primitives) for (const key of Object.keys(primitive.extensions ?? {})) used.add(key);
  }
  if (used.size > 0) tree.extensionsUsed = [...used];

  options.bufferPostprocessor?.(builder.bufferItems, tree);

  tree.accessors = [...(tree.accessors as Map<string, GltfAccessor>).values()];
  for (const key of ["textures", "materials", "images", "accessors", "meshes"]) {
    if ((tree[key] as unknown[]).length === 0) delete tree[key];
  }
  return [tree, builder.bufferItems];
}

/** `trimesh.exchange.gltf.export_glb(scene, buffer_postprocessor=...)`: the bytes of a GLB file. */
export function exportGlb(scene: Scene, options: ExportGlbOptions = {}): Uint8Array {
  const [tree, bufferItems] = createGltfStructure(scene, options);
  const views: Record<string, number>[] = [];
  let position = 0;
  for (const item of bufferItems.values()) {
    if (position % 4 !== 0 || item.length % 4 !== 0) throw new Error("AssertionError: buffer items must be padded");
    views.push({ buffer: 0, byteOffset: position, byteLength: item.length });
    position += item.length;
  }
  if (position > 0) {
    tree.buffers = [{ byteLength: position }];
    tree.bufferViews = views;
  }
  let content = pyJsonDumps(tree, { separators: [",", ":"] });
  // Spaces so that the binary chunk starts at a multiple of four bytes. The text is ASCII.
  content += " ".repeat(4 - ((content.length + 20) % 4));
  const result = new Uint8Array(20 + content.length + 8 + position);
  const view = new DataView(result.buffer);
  view.setUint32(0, MAGIC_GLTF, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, content.length + position + 28, true);
  view.setUint32(12, content.length, true);
  view.setUint32(16, MAGIC_JSON, true);
  for (let index = 0; index < content.length; index += 1) result[20 + index] = content.charCodeAt(index);
  view.setUint32(20 + content.length, position, true);
  view.setUint32(24 + content.length, MAGIC_BIN, true);
  let offset = 28 + content.length;
  for (const item of bufferItems.values()) {
    result.set(item, offset);
    offset += item.length;
  }
  return result;
}

/** `scene.export(file_type="glb", ...)`: like {@link exportGlb}, but a scene without geometry fails. */
export function exportSceneGlb(scene: Scene, options: ExportGlbOptions = {}): Uint8Array {
  if (scene.geometry.size === 0) throw new ValueError("Can't export empty scenes!");
  return exportGlb(scene, options);
}
