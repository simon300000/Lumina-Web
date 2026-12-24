// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/vector_glb_preview.py (_optimize_v2_glb_buffers and its
// helpers) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The buffer postprocessor of the vector GLB exporters: smaller indices and positions, sorted so that the file
 * compresses better. The GLB writer shares equal blocks between meshes, so every step first collects who uses a
 * block and leaves alone what it cannot change for all users at once.
 */

import { rint } from "../../lib/np_round.ts";
import { PyFloat, pyJsonDumps, toNumber } from "../../lib/python_json.ts";
import type { GltfAccessor, GltfBufferItems, GltfTree } from "../../lib/trimesh_gltf.ts";
import { PREVIEW_CANVAS_BOUNDS_NODE_NAME } from "./s11_glb_preview.ts";

const GLTF_UINT8 = 5121;
const GLTF_UINT16 = 5123;
const GLTF_UINT32 = 5125;
const GLTF_FLOAT = 5126;
const GLTF_UINT16_MAX_INDEX = 65535;
const GLTF_QUANTIZATION_EXTENSION = "KHR_mesh_quantization";
const COMPONENT_SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof PyFloat);

/** `int(value)` of an accessor field; null for anything but a finite number. */
function fieldInt(value: unknown): number | null {
  if (!(value instanceof PyFloat) && typeof value !== "number") return null;
  const number = toNumber(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

/** `_ordered_key_at`. */
function orderedKeyAt<K>(mapping: ReadonlyMap<K, unknown>, index: unknown): K | null {
  const at = fieldInt(index);
  return at !== null && at >= 0 && at < mapping.size ? [...mapping.keys()][at]! : null;
}

const view = (raw: Uint8Array): DataView => new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

function padded(bytes: Uint8Array): Uint8Array {
  if (bytes.length % 4 === 0) return bytes;
  const out = new Uint8Array(bytes.length + 4 - (bytes.length % 4));
  out.set(bytes);
  return out;
}

function meshesOf(tree: GltfTree): unknown[] {
  return Array.isArray(tree.meshes) ? tree.meshes : [];
}

function primitivesOf(mesh: unknown): unknown[] {
  return isObject(mesh) && Array.isArray(mesh.primitives) ? mesh.primitives : [];
}

type Accessors = Map<string, GltfAccessor>;

function accessorAt(accessors: Accessors, index: unknown): GltfAccessor | null {
  const key = orderedKeyAt(accessors, index);
  const accessor = key === null ? null : accessors.get(key);
  return isObject(accessor) ? accessor : null;
}

type Primitive = Record<string, unknown>;

const isSet = (value: unknown): boolean => value !== undefined && value !== null;
const isSparse = (accessor: GltfAccessor): boolean => isSet(accessor.sparse);
const attributesOf = (primitive: Primitive): Record<string, unknown> =>
  isObject(primitive.attributes) ? primitive.attributes : {};
const isTriangles = (primitive: Primitive): boolean => (fieldInt(primitive.mode || 4) ?? 4) === 4;

/** Every primitive with the index of its mesh. */
function* primitives(tree: GltfTree): Generator<[Primitive, number]> {
  for (const [meshIndex, mesh] of meshesOf(tree).entries()) {
    for (const primitive of primitivesOf(mesh)) if (isObject(primitive)) yield [primitive, meshIndex];
  }
}

/** The accessor numbers of the attributes and morph targets of a primitive. */
function vertexReferences(primitive: Primitive): unknown[] {
  const targets = Array.isArray(primitive.targets) ? primitive.targets.filter(isObject) : [];
  return [attributesOf(primitive), ...targets].flatMap((attributes) => Object.values(attributes));
}

const allReferences = (primitive: Primitive): unknown[] =>
  [...(isSet(primitive.indices) ? [primitive.indices] : []), ...vertexReferences(primitive)];

/** `_buffer_view_has_byte_stride`. */
function hasByteStride(tree: GltfTree, bufferView: number): boolean {
  const { bufferViews } = tree;
  const item: unknown = Array.isArray(bufferViews) ? bufferViews[bufferView]
    : bufferViews instanceof Map ? [...bufferViews.values()][bufferView] : undefined;
  return isObject(item) && Boolean(item.byteStride);
}

/** `_accessor_buffer_key`. */
function accessorBufferKey(bufferItems: GltfBufferItems, accessor: unknown): string | null {
  return isObject(accessor) && "bufferView" in accessor ? orderedKeyAt(bufferItems, accessor.bufferView) : null;
}

/** The part of a buffer that an accessor reads. */
interface View {
  key: string;
  offset: number;
  count: number;
  componentType: number;
  components: number;
}
const byteLength = (item: View): number => item.count * item.components * COMPONENT_SIZES[item.componentType]!;
const viewId = (item: View): string =>
  JSON.stringify([item.key, item.offset, item.count, item.componentType, item.components]);

/** The view of an accessor, or null when it is empty, sparse, strided or malformed. */
function accessorView(bufferItems: GltfBufferItems, tree: GltfTree, accessor: GltfAccessor | null): View | null {
  if (accessor === null || isSparse(accessor)) return null;
  const count = fieldInt(accessor.count || 0);
  const bufferView = fieldInt(accessor.bufferView);
  const offset = fieldInt(accessor.byteOffset || 0);
  const componentType = accessor.componentType as number;
  const components = TYPE_COMPONENTS[accessor.type as string] ?? 0;
  const key = accessorBufferKey(bufferItems, accessor);
  if (count === null || bufferView === null || offset === null || key === null) return null;
  if (count <= 0 || offset < 0 || components === 0 || COMPONENT_SIZES[componentType] === undefined) return null;
  if (hasByteStride(tree, bufferView)) return null;
  return { key, offset, count, componentType, components };
}

const isIndexAccessor = (accessor: GltfAccessor | null): accessor is GltfAccessor =>
  accessor !== null && accessor.type === "SCALAR"
  && [GLTF_UINT8, GLTF_UINT16, GLTF_UINT32].includes(accessor.componentType as number);

/** `_byte_ranges_overlap`, for the distinct ranges of the views of one buffer. */
function overlap(views: Iterable<View>): boolean {
  const ranges = new Map<string, [number, number]>();
  for (const item of views) {
    const range: [number, number] = [item.offset, item.offset + byteLength(item)];
    ranges.set(range.join(), range);
  }
  let previousEnd = -Infinity;
  for (const [start, end] of [...ranges.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (start < previousEnd) return true;
    previousEnd = Math.max(previousEnd, end);
  }
  return false;
}

/** Add to a map of maps: buffer -> views by their identity. */
function addView(target: Map<string, Map<string, View>>, bufferKey: string, item: View): void {
  let views = target.get(bufferKey);
  if (views === undefined) target.set(bufferKey, (views = new Map()));
  views.set(viewId(item), item);
}

/** The unsigned integers of a view, or null when it goes past the end of its buffer. */
function readIntegers(bufferItems: GltfBufferItems, item: View): number[] | null {
  const raw = bufferItems.get(item.key);
  if (!(raw instanceof Uint8Array) || item.offset + byteLength(item) > raw.length) return null;
  const source = view(raw);
  const size = COMPONENT_SIZES[item.componentType]!;
  return Array.from({ length: item.count * item.components }, (_, i) => {
    const at = item.offset + i * size;
    return size === 1 ? source.getUint8(at) : size === 2 ? source.getUint16(at, true) : source.getUint32(at, true);
  });
}

/** Replace a view by its rows in another order. */
function reorderRows(bufferItems: GltfBufferItems, item: View, order: ArrayLike<number>, rowBytes: number): void {
  const raw = bufferItems.get(item.key)!;
  const updated = raw.slice();
  for (let index = 0; index < order.length; index += 1) {
    const from = item.offset + order[index]! * rowBytes;
    updated.set(raw.subarray(from, from + rowBytes), item.offset + index * rowBytes);
  }
  bufferItems.set(item.key, updated);
}

/** `_downcast_v2_index_buffers_to_uint16`. */
function downcastIndexBuffersToUint16(bufferItems: GltfBufferItems, tree: GltfTree): void {
  const { accessors } = tree;
  if (!(accessors instanceof Map)) return;
  const sharing = new Map<string, Set<string>>();
  for (const [accessorKey, accessor] of accessors) {
    const key = accessorBufferKey(bufferItems, accessor);
    if (key === null) continue;
    let keys = sharing.get(key);
    if (keys === undefined) sharing.set(key, (keys = new Set()));
    keys.add(accessorKey);
  }
  const indexAccessors = new Set<string>();
  const unsafe = new Set<string>();
  for (const [primitive] of primitives(tree)) {
    const indicesKey = orderedKeyAt(accessors, primitive.indices);
    if (indicesKey !== null) indexAccessors.add(indicesKey);
    for (const reference of vertexReferences(primitive)) {
      const key = accessorBufferKey(bufferItems, accessorAt(accessors, reference));
      if (key !== null) unsafe.add(key);
    }
  }
  const isPlainUint32 = (accessor: GltfAccessor): boolean =>
    accessor.componentType === GLTF_UINT32 && accessor.type === "SCALAR" && !isSparse(accessor);

  const converted = new Map<number, [number[], number[]]>();
  for (const [primitive] of primitives(tree)) {
    const accessor = accessorAt(accessors, primitive.indices);
    if (accessor === null || !isPlainUint32(accessor)) continue;
    const minIndex = fieldInt(Array.isArray(accessor.min) ? accessor.min[0] : 0);
    const maxIndex = fieldInt(Array.isArray(accessor.max) ? accessor.max[0] : 0);
    const bufferView = fieldInt(accessor.bufferView);
    if (minIndex === null || maxIndex === null || bufferView === null) continue;
    const item = accessorView(bufferItems, tree, accessor);
    if (item === null || item.offset !== 0) continue;
    const done = converted.get(bufferView);
    if (done !== undefined) {
      accessor.componentType = GLTF_UINT16;
      [accessor.min, accessor.max] = done;
      continue;
    }
    if (minIndex < 0 || maxIndex > GLTF_UINT16_MAX_INDEX || unsafe.has(item.key)) continue;
    const isShared = [...sharing.get(item.key)!].some((key) => {
      const other = accessors.get(key)!;
      return !indexAccessors.has(key) || !isPlainUint32(other)
        || (fieldInt(other.byteOffset || 0) ?? 0) !== 0 || (fieldInt(other.count || 0) ?? 0) !== item.count;
    });
    if (isShared) continue;
    const data = readIntegers(bufferItems, item);
    if (data === null) continue;
    // Upstream takes the minimum with initial=0.
    const [min, max] = [0, data.reduce((a, b) => Math.max(a, b), 0)];
    if (max > GLTF_UINT16_MAX_INDEX) continue;
    const out = new Uint8Array(item.count * 2);
    const target = view(out);
    data.forEach((value, i) => target.setUint16(i * 2, value, true));
    bufferItems.set(item.key, padded(out));
    accessor.componentType = GLTF_UINT16;
    accessor.min = [min];
    accessor.max = [max];
    converted.set(bufferView, [[min], [max]]);
  }
}

/** `_quantize_v2_position_buffers_to_uint16`: positions as normalized uint16, with the bounds on the nodes. */
function quantizePositionBuffersToUint16(bufferItems: GltfBufferItems, tree: GltfTree): void {
  const { accessors } = tree;
  if (!(accessors instanceof Map)) return;
  const nodes = Array.isArray(tree.nodes) ? tree.nodes : [];
  // Only a block with exactly one accessor and one user can be rewritten: its bounds go to the nodes of one mesh.
  const count = (counts: Map<string, number>, key: string | null): void => {
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  const accessorCounts = new Map<string, number>();
  const referenceCounts = new Map<string, number>();
  for (const accessor of accessors.values()) count(accessorCounts, accessorBufferKey(bufferItems, accessor));
  for (const [primitive] of primitives(tree)) {
    for (const reference of allReferences(primitive)) {
      count(referenceCounts, accessorBufferKey(bufferItems, accessorAt(accessors, reference)));
    }
  }

  let convertedAny = false;
  meshesOf(tree).forEach((mesh, meshIndex) => {
    if (!isObject(mesh)) return;
    // The zero-depth canvas anchor stays float for readers that ignore normalized accessors.
    if (mesh.name === PREVIEW_CANVAS_BOUNDS_NODE_NAME) return;
    const meshPrimitives = primitivesOf(mesh);
    if (meshPrimitives.length !== 1 || !isObject(meshPrimitives[0])) return;
    const accessor = accessorAt(accessors, attributesOf(meshPrimitives[0]).POSITION);
    if (accessor === null || accessor.componentType !== GLTF_FLOAT || accessor.type !== "VEC3") return;
    const item = accessorView(bufferItems, tree, accessor);
    if (item === null || accessorCounts.get(item.key) !== 1 || referenceCounts.get(item.key) !== 1) return;
    const meshNodes = nodes.filter((node): node is Record<string, unknown> => isObject(node) && node.mesh === meshIndex);
    if (meshNodes.length === 0 || meshNodes.some((node) => ["matrix", "translation", "rotation", "scale"].some((key) => key in node))) return;
    const quantized = quantizedPositionBuffer(bufferItems, accessor);
    if (quantized === null) return;
    const { bufferKey, bytes, min, max, translation, scale } = quantized;
    bufferItems.set(bufferKey, bytes);
    accessor.componentType = GLTF_UINT16;
    accessor.normalized = true;
    accessor.byteOffset = 0;
    accessor.min = min;
    accessor.max = max;
    for (const node of meshNodes) {
      node.translation = translation.map((value) => new PyFloat(value));
      node.scale = scale.map((value) => new PyFloat(value));
    }
    convertedAny = true;
  });
  if (convertedAny) {
    const used = new Set<string>(Array.isArray(tree.extensionsUsed) ? tree.extensionsUsed as string[] : []);
    used.add(GLTF_QUANTIZATION_EXTENSION);
    tree.extensionsUsed = [...used].sort();
  }
}

/** `_quantized_position_buffer`. */
function quantizedPositionBuffer(bufferItems: GltfBufferItems, accessor: GltfAccessor): {
  bufferKey: string; bytes: Uint8Array; min: number[]; max: number[]; translation: number[]; scale: number[];
} | null {
  const count = fieldInt(accessor.count);
  const bufferView = fieldInt(accessor.bufferView);
  const byteOffset = fieldInt(accessor.byteOffset || 0);
  if (count === null || bufferView === null || byteOffset === null) return null;
  if (count <= 0 || byteOffset !== 0) return null;
  const bufferKey = orderedKeyAt(bufferItems, bufferView);
  if (bufferKey === null) return null;
  const raw = bufferItems.get(bufferKey);
  if (raw === undefined || raw.length < count * 12) return null;
  const source = view(raw);
  const positions = new Float64Array(count * 3);
  for (let i = 0; i < count * 3; i += 1) positions[i] = source.getFloat32(i * 4, true);
  if (!positions.every(Number.isFinite)) return null;
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 1) {
    mins[i % 3] = Math.min(mins[i % 3]!, positions[i]!);
    maxs[i % 3] = Math.max(maxs[i % 3]!, positions[i]!);
  }
  const scale = maxs.map((value, axis) => value - mins[axis]!);
  const safe = scale.map((value) => (value > 0 ? value : 1.0));
  const quantized = new Uint16Array(count * 3);
  for (let i = 0; i < positions.length; i += 1) {
    const axis = i % 3;
    if (!(scale[axis]! > 0)) continue;
    const normalized = Math.min(1.0, Math.max(0.0, (positions[i]! - mins[axis]!) / safe[axis]!));
    quantized[i] = rint(normalized * GLTF_UINT16_MAX_INDEX);
  }
  const qMin = [65535, 65535, 65535];
  const qMax = [0, 0, 0];
  quantized.forEach((value, i) => {
    qMin[i % 3] = Math.min(qMin[i % 3]!, value);
    qMax[i % 3] = Math.max(qMax[i % 3]!, value);
  });
  const bytes = new Uint8Array(count * 6);
  const target = view(bytes);
  quantized.forEach((value, i) => target.setUint16(i * 2, value, true));
  return { bufferKey, bytes: padded(bytes), min: qMin, max: qMax, translation: mins, scale };
}

/** One triangle list whose vertices can be sorted by its quantized positions. */
interface SortCandidate {
  indexAccessor: GltfAccessor;
  position: View;
  index: View;
  attributes: View[];
}

/** The views of a primitive for the position sort, or null when one of them is missing or unusable. */
function sortCandidate(bufferItems: GltfBufferItems, tree: GltfTree, accessors: Accessors, primitive: Primitive): SortCandidate | null {
  const attributes = attributesOf(primitive);
  if (!isTriangles(primitive) || (Array.isArray(primitive.targets) && primitive.targets.length > 0)) return null;
  const positionAccessor = accessorAt(accessors, attributes.POSITION);
  if (
    positionAccessor === null || positionAccessor.componentType !== GLTF_UINT16
    || positionAccessor.normalized !== true || positionAccessor.type !== "VEC3"
  ) return null;
  const indexAccessor = accessorAt(accessors, primitive.indices);
  if (!isIndexAccessor(indexAccessor)) return null;
  const position = accessorView(bufferItems, tree, positionAccessor);
  const index = accessorView(bufferItems, tree, indexAccessor);
  if (position === null || index === null) return null;
  if (position.count - 1 >= 2 ** (8 * COMPONENT_SIZES[index.componentType]!)) return null;
  const others: View[] = [];
  for (const [name, reference] of Object.entries(attributes)) {
    if (name === "POSITION") continue;
    const item = accessorView(bufferItems, tree, accessorAt(accessors, reference));
    if (item === null || item.count !== position.count) return null;
    const raw = bufferItems.get(item.key);
    if (raw === undefined || item.offset + byteLength(item) > raw.length) return null;
    others.push(item);
  }
  return { indexAccessor, position, index, attributes: others };
}

/** `_sort_quantized_position_buffers_for_gzip`: quantized vertices sorted by X, Y, Z, with the indices remapped. */
function sortQuantizedPositionBuffersForGzip(bufferItems: GltfBufferItems, tree: GltfTree): void {
  const { accessors } = tree;
  if (!(accessors instanceof Map)) return;
  const unsafe = new Set<string>();
  const usedAccessors = new Set<string>();
  const positionViews = new Map<string, Map<string, View>>();
  const indexViews = new Map<string, Map<string, View>>();
  const attributeViews = new Map<string, Map<string, View>>();
  // The position views that the index and attribute blocks belong to.
  const indexOwners = new Map<string, Map<string, View>>();
  const attributeOwners = new Map<string, Map<string, View>>();
  const groups = new Map<string, SortCandidate[]>();

  for (const [primitive] of primitives(tree)) {
    const references = allReferences(primitive);
    for (const reference of references) {
      const accessorKey = orderedKeyAt(accessors, reference);
      if (accessorKey !== null) usedAccessors.add(accessorKey);
    }
    const candidate = sortCandidate(bufferItems, tree, accessors, primitive);
    if (candidate === null) {
      for (const reference of references) {
        const key = accessorBufferKey(bufferItems, accessorAt(accessors, reference));
        if (key !== null) unsafe.add(key);
      }
      continue;
    }
    const { position, index, attributes } = candidate;
    addView(positionViews, position.key, position);
    addView(indexViews, index.key, index);
    addView(indexOwners, index.key, position);
    for (const item of attributes) {
      addView(attributeViews, item.key, item);
      addView(attributeOwners, item.key, position);
    }
    const id = viewId(position);
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [candidate]);
    else group.push(candidate);
  }
  for (const [accessorKey, accessor] of accessors) {
    const key = usedAccessors.has(accessorKey) ? null : accessorBufferKey(bufferItems, accessor);
    if (key !== null) unsafe.add(key);
  }
  for (const [key, views] of [...indexViews, ...attributeViews]) if (overlap(views.values())) unsafe.add(key);

  for (const candidates of groups.values()) {
    const { position } = candidates[0]!;
    if (
      unsafe.has(position.key) || positionViews.get(position.key)!.size !== 1
      || indexOwners.has(position.key) || attributeOwners.has(position.key)
    ) continue;
    const positions = readIntegers(bufferItems, position);
    if (positions === null) continue;

    // Everything is checked before the first change.
    const indices = new Map<string, number[]>();
    const attributes = new Map<string, View>();
    const isUsable = candidates.every(({ index, attributes: others }) => {
      if (
        unsafe.has(index.key) || positionViews.has(index.key) || attributeOwners.has(index.key)
        || indexOwners.get(index.key)!.size !== 1
      ) return false;
      if (!indices.has(viewId(index))) {
        const values = readIntegers(bufferItems, index);
        if (values === null || values.some((value) => value >= position.count)) return false;
        indices.set(viewId(index), values);
      }
      return others.every((item) => {
        attributes.set(viewId(item), item);
        return !unsafe.has(item.key) && !positionViews.has(item.key) && !indexOwners.has(item.key)
          && attributeOwners.get(item.key)!.size === 1;
      });
    });
    if (!isUsable) continue;

    // np.lexsort((z, y, x)) is stable.
    const order = Int32Array.from({ length: position.count }, (_, i) => i).sort((a, b) =>
      positions[a * 3]! - positions[b * 3]! || positions[a * 3 + 1]! - positions[b * 3 + 1]!
      || positions[a * 3 + 2]! - positions[b * 3 + 2]! || a - b);
    if (order.every((row, index) => row === index)) continue;
    const remap = new Int32Array(position.count);
    order.forEach((row, index) => { remap[row] = index; });

    for (const item of [position, ...attributes.values()]) {
      reorderRows(bufferItems, item, order, item.components * COMPONENT_SIZES[item.componentType]!);
    }
    const written = new Set<string>();
    for (const { index, indexAccessor } of candidates) {
      const values = indices.get(viewId(index))!.map((value) => remap[value]!);
      if (!written.has(viewId(index))) {
        written.add(viewId(index));
        const updated = bufferItems.get(index.key)!.slice();
        const target = view(updated);
        const size = COMPONENT_SIZES[index.componentType]!;
        values.forEach((value, i) => {
          const at = index.offset + i * size;
          if (size === 1) target.setUint8(at, value);
          else if (size === 2) target.setUint16(at, value, true);
          else target.setUint32(at, value, true);
        });
        bufferItems.set(index.key, updated);
      }
      indexAccessor.min = [0];
      indexAccessor.max = [values.reduce((a, b) => Math.max(a, b), 0)];
    }
  }
}

/** `_sort_v2_triangle_index_buffers_for_gzip`: the triangles of each index block by their first two indices. */
function sortTriangleIndexBuffersForGzip(bufferItems: GltfBufferItems, tree: GltfTree): void {
  const { accessors } = tree;
  if (!(accessors instanceof Map)) return;
  const unsafe = new Set<string>();
  const usedAccessors = new Set<string>();
  const indexViews = new Map<string, Map<string, View>>();
  for (const [primitive] of primitives(tree)) {
    for (const reference of vertexReferences(primitive)) {
      const accessorKey = orderedKeyAt(accessors, reference);
      if (accessorKey === null) continue;
      usedAccessors.add(accessorKey);
      const key = accessorBufferKey(bufferItems, accessors.get(accessorKey));
      if (key !== null) unsafe.add(key);
    }
    const indicesKey = orderedKeyAt(accessors, primitive.indices);
    if (indicesKey === null) continue;
    usedAccessors.add(indicesKey);
    const accessor = accessorAt(accessors, primitive.indices);
    const key = accessorBufferKey(bufferItems, accessor);
    if (key === null) continue;
    const item = isTriangles(primitive) && isIndexAccessor(accessor) ? accessorView(bufferItems, tree, accessor) : null;
    if (item === null || item.count % 3 !== 0) unsafe.add(key);
    else addView(indexViews, key, item);
  }
  for (const [accessorKey, accessor] of accessors) {
    const key = usedAccessors.has(accessorKey) ? null : accessorBufferKey(bufferItems, accessor);
    if (key !== null) unsafe.add(key);
  }
  for (const [key, views] of indexViews) {
    if (unsafe.has(key) || overlap(views.values())) continue;
    for (const item of views.values()) {
      const indices = readIntegers(bufferItems, item);
      if (indices === null || item.count <= 3) continue;
      // np.lexsort is stable.
      const order = Array.from({ length: item.count / 3 }, (_, row) => row).sort((a, b) =>
        indices[a * 3]! - indices[b * 3]! || indices[a * 3 + 1]! - indices[b * 3 + 1]! || a - b);
      reorderRows(bufferItems, item, order, 3 * COMPONENT_SIZES[item.componentType]!);
    }
  }
}

/** `_deduplicate_v2_materials`: materials that differ only by name become one. */
function deduplicateMaterials(tree: GltfTree): void {
  const materials = tree.materials;
  if (!Array.isArray(materials) || materials.length < 2) return;
  const seen = new Map<string, number>();
  const oldToNew = new Map<number, number>();
  const deduplicated: unknown[] = [];
  materials.forEach((material, index) => {
    const key = isObject(material)
      ? pyJsonDumps(Object.fromEntries(Object.entries(material).filter(([name]) => name !== "name")),
        { sortKeys: true, separators: [",", ":"] })
      : null;
    if (key === null || !seen.has(key)) {
      oldToNew.set(index, deduplicated.length);
      if (key !== null) seen.set(key, deduplicated.length);
      deduplicated.push(material);
      return;
    }
    oldToNew.set(index, seen.get(key)!);
  });
  if (deduplicated.length === materials.length) return;
  for (const mesh of meshesOf(tree)) {
    for (const primitive of primitivesOf(mesh)) {
      if (!isObject(primitive) || !("material" in primitive)) continue;
      const old = fieldInt(primitive.material);
      if (old !== null && oldToNew.has(old)) primitive.material = oldToNew.get(old);
    }
  }
  tree.materials = deduplicated;
}

/** `_optimize_v2_glb_buffers`: the buffer postprocessor of the analytic export. */
export function optimizeV2GlbBuffers(bufferItems: GltfBufferItems, tree: GltfTree): void {
  downcastIndexBuffersToUint16(bufferItems, tree);
  quantizePositionBuffersToUint16(bufferItems, tree);
  sortQuantizedPositionBuffersForGzip(bufferItems, tree);
  sortTriangleIndexBuffersForGzip(bufferItems, tree);
  deduplicateMaterials(tree);
}
