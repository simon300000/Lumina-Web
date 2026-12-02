// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/loader.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// `trimesh.load_mesh(path, process=True, force="mesh")` for STL (binary and ASCII) and OBJ, as trimesh
// 5.2.2 (MIT, https://github.com/mikedh/trimesh) does it: each loaded mesh is processed (non-finite
// vertices removed, vertices merged at 8 digits, with UV and normals of OBJ files), and the scene is
// concatenated in node order. OBJ material libraries are not read: there is no file next to the upload.

import { BuiltinError, IndexError, ValueError } from "../../engine/errors.ts";
import { argsort } from "../../lib/np_sort.ts";
import { pyLower, pySplit, pyStrip } from "../../lib/py_builtins.ts";
import { pathName, pathStem } from "../../lib/python_path.ts";
import { Trimesh, uniqueName } from "../../lib/trimesh.ts";
import { checkWatertight, faceComponents } from "../../lib/trimesh_ops.ts";
import { type LoadedSurfaceMesh, type MeshSummary, ModelSurfaceError, isModelSurfaceFatalError } from "./types.ts";
import { MODEL_SURFACE_EMPTY_GEOMETRY } from "./validation.ts";

export const SUPPORTED_MODEL_EXTENSIONS = new Set([".stl", ".obj"]);

/** `Path(path).suffix`. */
export function pathSuffix(path: string): string {
  return pathName(path).slice(pathStem(path).length);
}

/**
 * Load an STL/OBJ model and return geometry with a quality summary. `data` is the file content, or null
 * when the file does not exist.
 */
export function loadModelSurfaceMesh(path: string, data: Uint8Array | null): LoadedSurfaceMesh {
  const suffix = pyLower(pathSuffix(path));
  if (!SUPPORTED_MODEL_EXTENSIONS.has(suffix)) {
    throw new ModelSurfaceError("Only STL and OBJ model files are supported.");
  }
  if (data === null) throw new ModelSurfaceError(`Model file does not exist: ${path}`);

  let mesh: Trimesh;
  try {
    mesh = loadMesh(data, suffix.slice(1), pathName(path));
  } catch (error) {
    if (isModelSurfaceFatalError(error)) throw error;
    // `except Exception`: parser failures of the Python side. Bugs of this port are not hidden.
    if (!(error instanceof BuiltinError)) throw error;
    throw new ModelSurfaceError(`Could not load model file: ${error.message}`);
  }
  if (mesh.vertices.length === 0 || mesh.faces.length === 0) {
    throw new ModelSurfaceError(MODEL_SURFACE_EMPTY_GEOMETRY);
  }

  const bounds = mesh.bounds!;
  const minimum = [bounds[0], bounds[1], bounds[2]] as const;
  const maximum = [bounds[3], bounds[4], bounds[5]] as const;
  const extents = [maximum[0] - minimum[0], maximum[1] - minimum[1], maximum[2] - minimum[2]] as const;
  if (![...minimum, ...maximum].every(Number.isFinite)) throw new ModelSurfaceError("Model bounds are invalid.");

  const { isWatertight, isWindingConsistent } = checkWatertight(mesh);
  const summary: MeshSummary = {
    vertex_count: mesh.vertexCount,
    face_count: mesh.faceCount,
    bounds_min_mm: minimum,
    bounds_max_mm: maximum,
    extents_mm: extents,
    is_watertight: isWatertight,
    is_winding_consistent: isWindingConsistent,
    body_count: countMeshBodies(mesh),
    unit_warning: inferUnitWarning(extents),
  };
  return { path, mesh, summary };
}

function countMeshBodies(mesh: Trimesh): number {
  return Math.max(1, faceComponents(mesh, 1).length);
}

function inferUnitWarning(extents: readonly number[]): string | null {
  const positive = extents.filter((value) => value > 0.0);
  if (positive.length === 0) return null;
  // np.max/np.min propagate NaN; extents are finite here.
  const longest = Math.max(...positive);
  const shortest = Math.min(...positive);
  if (longest <= 12.0 && shortest > 0.01) return "model_dimensions_look_like_inches";
  if (longest >= 1200.0) return "model_dimensions_look_too_large_for_mm";
  return null;
}

// ------------------------------------------------------------------------------------------------
// trimesh.load_mesh

/** Keyword arguments for one Trimesh, as the loaders return them. */
interface MeshKwargs {
  vertices: Float64Array;
  /** Rows of `columns` vertex indices (triangulated by the constructor). */
  faces: Float64Array;
  columns: number;
  metadata: Record<string, unknown>;
  /** OBJ: `TextureVisuals(uv=...)`, rows of two. */
  uv?: Float64Array | null;
  /** OBJ: vertex normals, rows of three. */
  vertexNormals?: Float64Array | null;
}

/** A loaded scene: geometry in node order with its geometry and node names. */
interface LoadedScene {
  items: { geometryName: string; nodeName: string; mesh: Trimesh }[];
}

function loadMesh(data: Uint8Array, fileType: string, fileName: string): Trimesh {
  const scene: LoadedScene = { items: [] };
  if (fileType === "stl") {
    const loaded = loadStl(data);
    if ("geometry" in loaded) {
      for (const [name, kwargs] of loaded.geometry) addGeometry(scene, name, buildTrimesh(kwargs));
    } else {
      const mesh = buildTrimesh(loaded);
      addGeometry(scene, Object.hasOwn(mesh.metadata, "name") ? String(mesh.metadata.name) : fileName, mesh);
    }
  } else {
    for (const [name, kwargs] of loadObj(data, fileName)) {
      scene.items.push({ geometryName: name, nodeName: name, mesh: buildTrimesh(kwargs) });
    }
  }
  return sceneToMesh(scene);
}

/** `Scene.add_geometry(mesh, geom_name=name)` with a node name made unique among the nodes. */
function addGeometry(scene: LoadedScene, name: string, mesh: Trimesh): void {
  const geometryName = uniqueName(name, new Set(scene.items.map((item) => item.geometryName)));
  const nodeName = uniqueName(geometryName, new Set(scene.items.map((item) => item.nodeName)));
  scene.items.push({ geometryName, nodeName, mesh });
}

/** `Scene.to_mesh()`: dump (copies named by geometry and node) and `util.concatenate`. */
function sceneToMesh(scene: LoadedScene): Trimesh {
  const dumped = scene.items.map(({ geometryName, nodeName, mesh }) => {
    const metadata = structuredClone(mesh.metadata);
    metadata.name = geometryName;
    metadata.node = nodeName;
    return new Trimesh(mesh.vertices, mesh.faces, metadata);
  });
  if (dumped.length === 0) return new Trimesh(new Float64Array(0), new Uint32Array(0), {});
  if (dumped.length === 1) return dumped[0]!;
  let vertexCount = 0;
  let faceCount = 0;
  for (const mesh of dumped) {
    vertexCount += mesh.vertices.length;
    faceCount += mesh.faces.length;
  }
  const vertices = new Float64Array(vertexCount);
  const faces = new Uint32Array(faceCount);
  const metadata: Record<string, unknown> = {};
  let vertexOffset = 0;
  let faceOffset = 0;
  for (const mesh of dumped) {
    vertices.set(mesh.vertices, vertexOffset);
    for (let index = 0; index < mesh.faces.length; index += 1) {
      faces[faceOffset + index] = mesh.faces[index]! + vertexOffset / 3;
    }
    vertexOffset += mesh.vertices.length;
    faceOffset += mesh.faces.length;
    Object.assign(metadata, structuredClone(mesh.metadata));
  }
  return new Trimesh(vertices, faces, metadata);
}

/** NumPy fancy indexing of one index into `length` items: negative values count from the end. */
function wrapIndex(index: number, length: number): number {
  const wrapped = index < 0 ? index + length : index;
  if (!(wrapped >= 0 && wrapped < length)) {
    throw new IndexError(`index ${index} is out of bounds for axis 0 with size ${length}`);
  }
  return wrapped;
}

/** `geometry.triangulate_quads` of rows with `columns` indices: triangles, then quads, then fans. */
function triangulateFaces(faces: Float64Array, columns: number): Float64Array {
  if (columns === 3 || faces.length === 0) return faces;
  const rows = faces.length / columns;
  if (columns === 4) {
    const out = new Float64Array(rows * 6);
    for (let row = 0; row < rows; row += 1) {
      const q = 4 * row;
      out.set([faces[q]!, faces[q + 1]!, faces[q + 2]!], 3 * row);
      out.set([faces[q + 2]!, faces[q + 3]!, faces[q]!], 3 * (rows + row));
    }
    return out;
  }
  if (columns < 3) return new Float64Array(0);
  const out = new Float64Array(rows * (columns - 2) * 3);
  let cursor = 0;
  for (let row = 0; row < rows; row += 1) {
    const fan = faces.subarray(row * columns, (row + 1) * columns);
    for (let index = 1; index < columns - 1; index += 1) {
      out[cursor++] = fan[0]!;
      out[cursor++] = fan[index]!;
      out[cursor++] = fan[index + 1]!;
    }
  }
  return out;
}

/**
 * Exact-equality first-occurrence grouping of integer rows (`unique_rows(..., keep_order=True)`):
 * returns the first row index of each group in order, and the group of every row.
 */
function uniqueRowsOrdered(rows: BigInt64Array[], count: number): { first: number[]; inverse: Int32Array } {
  const seen = new Map<string, number>();
  const first: number[] = [];
  const inverse = new Int32Array(count);
  for (let row = 0; row < count; row += 1) {
    const key = rows.map((column) => column[row]!.toString()).join(",");
    let group = seen.get(key);
    if (group === undefined) {
      group = first.length;
      seen.set(key, group);
      first.push(row);
    }
    inverse[row] = group;
  }
  return { first, inverse };
}

/** `np.round(values * scale).astype(np.int64)` for one column: round half to even. */
function roundedColumn(values: Float64Array, width: number, column: number, scale: number): BigInt64Array {
  const count = values.length / width;
  const out = new BigInt64Array(count);
  for (let row = 0; row < count; row += 1) {
    const value = values[row * width + column]! * scale;
    const floor = Math.floor(value);
    const fraction = value - floor;
    let rounded = fraction > 0.5 || (fraction === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
    if (!Number.isFinite(rounded)) rounded = 0;
    // astype(int64) of values beyond the range is undefined in NumPy; this saturates.
    out[row] = BigInt.asIntN(64, BigInt(Math.trunc(Math.max(-9.2e18, Math.min(9.2e18, rounded)))));
  }
  return out;
}

/** `Trimesh(**kwargs)` with `process=True`. */
function buildTrimesh(kwargs: MeshKwargs): Trimesh {
  let vertices = kwargs.vertices;
  let faces = triangulateFaces(kwargs.faces, kwargs.columns);
  let uv = kwargs.uv ?? null;
  let normals = kwargs.vertexNormals ?? null;
  if (normals !== null && normals.length !== vertices.length) normals = null;
  const vertexCount = vertices.length / 3;
  const metadata: Record<string, unknown> = { ...kwargs.metadata };
  if (vertices.length === 0 && faces.length === 0) {
    return new Trimesh(vertices, new Uint32Array(0), metadata);
  }

  // remove_infinite_values
  const finite = new Uint8Array(vertexCount);
  let allFinite = true;
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    finite[vertex] = Number(Number.isFinite(vertices[3 * vertex]!) && Number.isFinite(vertices[3 * vertex + 1]!) &&
      Number.isFinite(vertices[3 * vertex + 2]!));
    if (!finite[vertex]) allFinite = false;
  }
  if (!allFinite) {
    const kept: number[] = [];
    for (let face = 0; face < faces.length / 3; face += 1) {
      const corners = [0, 1, 2].map((corner) => wrapIndex(faces[3 * face + corner]!, vertexCount));
      if (corners.every((vertex) => finite[vertex])) kept.push(...corners);
    }
    const inverse = new Int32Array(vertexCount);
    const mask: number[] = [];
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      if (!finite[vertex]) continue;
      inverse[vertex] = mask.length;
      mask.push(vertex);
    }
    faces = Float64Array.from(kept, (vertex) => inverse[vertex]!);
    ({ vertices, uv, normals } = takeVertices(vertices, uv, normals, mask));
  }

  // merge_vertices(merge_tex=False, merge_norm=False), digits 8 / 4 / 2.
  const count = vertices.length / 3;
  if (count > 0) {
    const referenced = new Uint8Array(count);
    if (faces.length > 0) for (const vertex of faces) referenced[wrapIndex(vertex, count)] = 1;
    else referenced.fill(1);
    const columns: BigInt64Array[] = [0, 1, 2].map((axis) => roundedColumn(vertices, 3, axis, 10 ** 8));
    if (uv !== null && uv.length / 2 === count) {
      columns.push(roundedColumn(uv, 2, 0, 10 ** 4), roundedColumn(uv, 2, 1, 10 ** 4));
    }
    if (normals !== null) for (let axis = 0; axis < 3; axis += 1) columns.push(roundedColumn(normals, 3, axis, 10 ** 2));
    const referencedRows: number[] = [];
    referenced.forEach((isReferenced, vertex) => {
      if (isReferenced) referencedRows.push(vertex);
    });
    const picked = columns.map((column) => BigInt64Array.from(referencedRows, (vertex) => column[vertex]!));
    const { first, inverse } = uniqueRowsOrdered(picked, referencedRows.length);
    const fullInverse = new Int32Array(count);
    referencedRows.forEach((vertex, row) => {
      fullInverse[vertex] = inverse[row]!;
    });
    const mask = first.map((row) => referencedRows[row]!);
    const allKept = mask.length === count && mask.every((vertex, index) => vertex === index);
    if (!allKept || faces.some((vertex) => vertex < 0)) {
      faces = faces.map((vertex) => fullInverse[wrapIndex(vertex, count)]!);
      ({ vertices } = takeVertices(vertices, uv, normals, mask));
    }
  }
  metadata.processed = true;
  return new Trimesh(vertices, Uint32Array.from(faces), metadata);
}

function takeVertices(
  vertices: Float64Array, uv: Float64Array | null, normals: Float64Array | null, mask: readonly number[],
): { vertices: Float64Array; uv: Float64Array | null; normals: Float64Array | null } {
  const take = (values: Float64Array, width: number): Float64Array => {
    const out = new Float64Array(mask.length * width);
    mask.forEach((vertex, index) => out.set(values.subarray(vertex * width, (vertex + 1) * width), index * width));
    return out;
  };
  return {
    vertices: take(vertices, 3),
    uv: uv === null ? null : uv.length / 2 === vertices.length / 3 ? take(uv, 2) : uv,
    normals: normals === null ? null : take(normals, 3),
  };
}

// ------------------------------------------------------------------------------------------------
// Text helpers

/**
 * `util.decode_text`: UTF-8, else a guessed encoding. charset_normalizer is not ported; Windows-1252 is
 * used instead (only names and headers can differ, never numbers).
 */
function decodeText(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}

const FLOAT_PREFIX = /^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)/i;
const INT_PREFIX = /^[+-]?\d+/;

/**
 * `np.fromstring(text, sep=" ", dtype=...)`: numbers separated by white space. Parsing stops at the first
 * text that is not a number; a number directly followed by other text is kept, then parsing stops.
 */
function fromString(text: string, integers: boolean): number[] {
  const values: number[] = [];
  for (const token of text.split(/[ \t\n\r\v\f]+/)) {
    if (token === "") continue;
    const match = (integers ? INT_PREFIX : FLOAT_PREFIX).exec(token);
    if (!match) break;
    const body = match[0];
    const special = /^([+-]?)(inf|infinity|nan)$/i.exec(body);
    values.push(special
      ? (special[2]!.toLowerCase() === "nan" ? NaN : special[1] === "-" ? -Infinity : Infinity)
      : Number(body));
    if (body.length !== token.length) break;
  }
  return values;
}

/** Python `line[: line.find("\n")]`: without a newline, the last character is dropped. */
const beforeNewline = (line: string): string => line.slice(0, line.indexOf("\n") === -1 ? -1 : line.indexOf("\n"));

// ------------------------------------------------------------------------------------------------
// STL

type StlResult = MeshKwargs | { geometry: [string, MeshKwargs][] };

function loadStl(data: Uint8Array): StlResult {
  const binary = loadStlBinary(data);
  return binary ?? loadStlAscii(data);
}

/** `load_stl_binary`, or null for a HeaderError. */
function loadStlBinary(data: Uint8Array): StlResult | null {
  if (data.length < 84) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const faceCount = view.getUint32(80, true);
  if (data.length - 84 !== faceCount * 50) return null;
  const metadata: Record<string, unknown> = { header: pyStrip(decodeText(data.subarray(0, 80))) };
  if (faceCount === 0) return { geometry: [] };
  const vertices = new Float64Array(faceCount * 9);
  for (let face = 0; face < faceCount; face += 1) {
    for (let index = 0; index < 9; index += 1) {
      vertices[face * 9 + index] = view.getFloat32(84 + face * 50 + 12 + index * 4, true);
    }
  }
  const faces = Float64Array.from({ length: faceCount * 3 }, (_, index) => index);
  return { vertices, faces, columns: 3, metadata };
}

function loadStlAscii(data: Uint8Array): StlResult {
  const rawMixed = pyStrip(decodeText(data));
  const rawLower = pyLower(rawMixed);
  const kwargs = new Map<string, MeshKwargs>();
  let position = 0;
  for (let iteration = 0; iteration < rawMixed.length; iteration += 1) {
    const solidStart = rawLower.indexOf("solid", position);
    const solidEnd = rawLower.indexOf("endsolid", position);
    position = solidEnd + "endsolid".length;
    if (solidEnd < 0 || solidStart < 0) break;
    if (solidStart > solidEnd) throw new ValueError("`endsolid` precedes `solid`!");
    const solid = rawLower.slice(solidStart, solidEnd);
    const vertexText = solid.split("vertex");
    const vertices = fromString(vertexText.slice(1).map(beforeNewline).join(" "), false);
    if (vertices.length < 3) continue;
    if (vertices.length % 3 !== 0) throw new ValueError("incorrect number of vertices");
    const newline = solid.indexOf("\n");
    const nameEnd = solidStart + newline;
    const rawName = nameEnd >= solidStart ? rawMixed.slice(solidStart, nameEnd) : "";
    const name = uniqueName(pyStrip(Array.from(rawName).slice(6).join("")), kwargs);
    kwargs.set(name, {
      vertices: Float64Array.from(vertices),
      faces: Float64Array.from({ length: vertices.length / 3 }, (_, index) => index),
      columns: 3,
      metadata: { name },
    });
  }
  if (kwargs.size === 1) return kwargs.values().next().value!;
  return { geometry: [...kwargs] };
}

// ------------------------------------------------------------------------------------------------
// OBJ

/** `load_obj` with `group_material=True` and no materials: the meshes in geometry order. */
function loadObj(data: Uint8Array, fileName: string): [string, MeshKwargs][] {
  let text = decodeText(data);
  text = `\n${pyStrip(text).replaceAll("\r\n", "\n")}\n`;
  text = text.replaceAll("\\\n", "");

  const { v, vn, vt } = parseVertices(text);
  let faceTuples = preprocessFaces(text);
  faceTuples = groupBy(faceTuples);
  if (faceTuples.length === 0 || v === null) return [];

  const geometry = new Map<string, MeshKwargs>();
  const vertexCount = v.length / 3;
  while (faceTuples.length > 0) {
    const [, currentObject, chunk] = faceTuples.pop()!;
    const faceLines = chunk.split(/^f/m).slice(1).map((part) => pyStrip(part.split("\n", 1)[0]!));
    const columns = pySplit(faceLines[0]!.replaceAll("/", " ")).length;
    const flat = faceLines.every((line) => pySplit(line.replaceAll("/", " ")).length === columns);
    let faces: Float64Array;
    let facesTex: Float64Array | null;
    let facesNorm: Float64Array | null;
    let width: number;
    if (flat) {
      const array = fromString(faceLines.join(" ").replaceAll("/", " "), true).map((value) => (value > 0 ? value - 1 : value));
      ({ faces, facesTex, facesNorm, width } = parseFacesVectorized(array, columns, faceLines[0]!));
    } else {
      ({ faces, facesTex, facesNorm } = parseFacesFallback(faceLines));
      width = 3;
    }

    const name = uniqueName(currentObject ?? fileName, geometry);
    let vertices: Float64Array;
    let newFaces: Float64Array;
    let uv: Float64Array | null = null;
    let maskVn: number[] | null = null;
    if (facesTex !== null) {
      let maskV: number[];
      let maskVt: number[];
      if (facesNorm !== null && facesNorm.length / width === faces.length / width) {
        [newFaces, maskV, maskVt, maskVn] = unmergeFaces(faces, width, [facesTex, facesNorm]) as
          [Float64Array, number[], number[], number[]];
      } else {
        [newFaces, maskV, maskVt] = unmergeFaces(faces, width, [facesTex]) as [Float64Array, number[], number[]];
      }
      if (vt !== null) {
        try {
          uv = Float64Array.from(maskVt.flatMap((index) => {
            const row = wrapIndex(index, vt.length / 2);
            return [vt[2 * row]!, vt[2 * row + 1]!];
          }));
        } catch (error) {
          if (!(error instanceof IndexError)) throw error;
          uv = null;
        }
      }
      vertices = takeRows(v, 3, maskV);
    } else if (vn !== null && facesNorm !== null && facesNorm.length === faces.length) {
      let maskV: number[];
      [newFaces, maskV, maskVn] = unmergeFaces(faces, width, [facesNorm]) as [Float64Array, number[], number[]];
      vertices = takeRows(v, 3, maskV);
    } else {
      const mask = new Uint8Array(vertexCount);
      for (const vertex of faces) mask[wrapIndex(vertex, vertexCount)] = 1;
      const inverse = new Int32Array(vertexCount);
      const kept: number[] = [];
      mask.forEach((isUsed, vertex) => {
        if (!isUsed) return;
        inverse[vertex] = kept.length;
        kept.push(vertex);
      });
      newFaces = faces.map((vertex) => inverse[wrapIndex(vertex, vertexCount)]!);
      vertices = takeRows(v, 3, kept);
    }
    let vertexNormals: Float64Array | null = null;
    if (maskVn !== null && vn !== null) {
      try {
        const normals = takeRows(vn, 3, maskVn);
        if (normals.length === vertices.length) vertexNormals = normals;
      } catch (error) {
        if (!(error instanceof IndexError)) throw error;
      }
    }
    // TextureVisuals(uv=uv) only when the UV rows match the vertices.
    const textured = uv !== null && uv.length / 2 === vertices.length / 3 ? uv : null;
    geometry.set(name, { vertices, faces: newFaces, columns: width, metadata: {}, uv: textured, vertexNormals });
  }
  return [...geometry];
}

function takeRows(values: Float64Array, width: number, rows: readonly number[]): Float64Array {
  const count = values.length / width;
  const out = new Float64Array(rows.length * width);
  rows.forEach((row, index) => {
    const source = wrapIndex(row, count);
    out.set(values.subarray(source * width, (source + 1) * width), index * width);
  });
  return out;
}

/** `_parse_vertices`: v (first three columns), vn and vt (first two columns); colours are not needed. */
function parseVertices(text: string): { v: Float64Array | null; vn: Float64Array | null; vt: Float64Array | null } {
  const keys = ["v", "vt", "vn"] as const;
  const starts = new Map(keys.map((key) => [key, text.indexOf(`\n${key} `)]));
  if (![...starts.values()].some((start) => start >= 0)) return { v: null, vn: null, vt: null };
  const present = keys.filter((key) => starts.get(key)! >= 0);
  const ends = present.map((key) => {
    // text.find("\n", text.rfind(f"\n{k} ") + 2 + len(k))
    const last = text.lastIndexOf(`\n${key} `);
    return text.indexOf("\n", last + 2 + key.length);
  });
  const start = Math.min(...present.map((key) => starts.get(key)!));
  const endCandidates = ends.filter((end) => end >= 0);
  // max() of an empty sequence raises in Python.
  if (endCandidates.length === 0) throw new ValueError("max() arg is an empty sequence");
  const end = Math.max(...endCandidates);
  const chunk = text.slice(start, end).replaceAll("+e", "e").replaceAll("-e", "e");

  const result: Record<string, Float64Array | null> = { v: null, vt: null, vn: null };
  const widths: Record<string, number> = {};
  for (const key of present) {
    const value = chunk.split(`\n${key} `).slice(1).map((item) => item.split("\n", 1)[0]!);
    const perRow = pySplit(value[0]!).length;
    const array = fromString(value.join(" "), false);
    if (array.length === value.length * perRow) {
      result[key] = Float64Array.from(array);
      widths[key] = perRow;
    } else {
      const lines: string[][] = [];
      for (const item of value) for (const line of item.split(/\r\n|\n|\r|\v|\f|\x1c|\x1d|\x1e|\x85|\u2028|\u2029/)) lines.push(pySplit(line));
      const count = Math.min(...lines.map((line) => line.length));
      const rows = lines.map((line) => line.slice(0, count).map((token) => {
        const parsed = fromString(token, false);
        if (parsed.length !== 1 || FLOAT_PREFIX.exec(token)![0].length !== token.length) {
          throw new ValueError(`could not convert string to float: '${token}'`);
        }
        return parsed[0]!;
      }));
      result[key] = Float64Array.from(rows.flat());
      widths[key] = count;
    }
  }
  const columnsOf = (key: string, keep: number): Float64Array | null => {
    const values = result[key];
    if (values === null || values === undefined) return null;
    const width = widths[key]!;
    if (width === keep) return values;
    if (width < keep) throw new IndexError(`index ${width} is out of bounds for axis 1 with size ${width}`);
    const rows = values.length / width;
    const out = new Float64Array(rows * keep);
    for (let row = 0; row < rows; row += 1) out.set(values.subarray(row * width, row * width + keep), row * keep);
    return out;
  };
  // v keeps three columns (colours are columns 3..5); vt keeps two; vn is kept as it is.
  const v = result.v === null ? null : widths.v! >= 3 ? columnsOf("v", 3) : result.v!;
  if (v !== null && widths.v! < 3) throw new ValueError("vertices must have three columns");
  const vn = result.vn === null ? null : widths.vn === 3 ? result.vn! : null;
  return { v, vn, vt: result.vt === null ? null : columnsOf("vt", 2) };
}

type FaceTuple = [material: string | null, object: string | null, chunk: string];

/** `_preprocess_faces(text)` without splitting objects or groups. */
function preprocessFaces(text: string): FaceTuple[] {
  const starters = ["\nusemtl ", "\no ", "\nf ", "\ng ", "\ns "];
  let fStart = text.length;
  for (const starter of starters) {
    const search = text.slice(0, fStart).indexOf(starter);
    if (search >= 0 && search < fStart) fStart = search;
  }
  const lastFace = text.lastIndexOf("\nf ");
  const fEnd = text.indexOf("\n", lastFace + 3);
  const fChunk = fEnd >= 0 ? text.slice(fStart, fEnd) : text.slice(fStart);

  const splits = new Set<number>([0, fChunk.length]);
  for (let index = fChunk.indexOf("usemtl "); index >= 0; index = fChunk.indexOf("usemtl ", index + 1)) splits.add(index);
  const sorted = [...splits].sort((a, b) => a - b);

  let currentObject: string | null = null;
  let currentMaterial: string | null = null;
  const tuples: FaceTuple[] = [];
  for (let index = 0; index + 1 < sorted.length; index += 1) {
    let chunk = `${pyStrip(fChunk.slice(sorted[index], sorted[index + 1]))}\n`;
    const split = (): [string, string] => {
      const at = chunk.indexOf("\n");
      return [chunk.slice(0, at), chunk.slice(at + 1)];
    };
    if (chunk.startsWith("o ")) {
      let head: string;
      [head, chunk] = split();
      currentObject = pyStrip(head.slice(2));
    } else if (chunk.startsWith("usemtl")) {
      let head: string;
      [head, chunk] = split();
      currentMaterial = pyStrip(head.slice(6));
    } else if (chunk.startsWith("g ")) {
      [, chunk] = split();
    }
    if (chunk.startsWith("f ") || chunk.includes("\nf")) tuples.push([currentMaterial, currentObject, chunk]);
  }
  return tuples;
}

/** `_group_by(face_tuples, use_mtl=True, use_obj=False, use_group=False)`. */
function groupBy(tuples: FaceTuple[]): FaceTuple[] {
  const grouped = new Map<string, { material: string | null; object: string | null; chunks: string[] }>();
  for (const [material, object, chunk] of tuples) {
    const key = material === null ? "\u0000none" : `m${material}`;
    const entry = grouped.get(key) ?? { material: null, object: null, chunks: [] };
    entry.material = material;
    entry.object = object;
    entry.chunks.push(chunk);
    grouped.set(key, entry);
  }
  return [...grouped.values()].map((entry) => [entry.material, entry.object, entry.chunks.join("\n")]);
}

interface ParsedFaces {
  faces: Float64Array;
  facesTex: Float64Array | null;
  facesNorm: Float64Array | null;
}

/** `_parse_faces_vectorized`. Returns rows of `width` = the number of vertices per face line. */
function parseFacesVectorized(array: number[], columns: number, sampleLine: string): ParsedFaces & { width: number } {
  if (array.length % columns !== 0) {
    throw new ValueError(`cannot reshape array of size ${array.length} into shape (${columns})`);
  }
  const rows = array.length / columns;
  const groupCount = pySplit(pyStrip(sampleLine)).length;
  const perRef = Math.trunc(columns / groupCount);
  const pick = (offset: number): Float64Array => {
    const out = new Float64Array(rows * groupCount);
    for (let row = 0; row < rows; row += 1) {
      for (let group = 0; group < groupCount; group += 1) {
        const column = group * perRef + offset;
        if (column >= columns) throw new IndexError(`index ${column} is out of bounds for axis 1 with size ${columns}`);
        out[row * groupCount + group] = array[row * columns + column]!;
      }
    }
    return out;
  };
  const faces = pick(0);
  let facesTex: Float64Array | null = null;
  let facesNorm: Float64Array | null = null;
  if (columns === groupCount * 2) {
    const count = pySplit(sampleLine).map((item) => pyStrip(item, "/")).join("").split("/").length - 1;
    if (count === columns) facesNorm = pick(1);
    else if (count === Math.trunc(columns / 2)) facesTex = pick(1);
  } else if (columns === groupCount * 3) {
    facesTex = pick(1);
    facesNorm = pick(2);
  }
  return { faces, facesTex, facesNorm, width: groupCount };
}

/** `_parse_faces_fallback`: triangles, quads as two triangles, larger polygons as fans. */
function parseFacesFallback(lines: string[]): ParsedFaces {
  const v: number[] = [];
  const vt: number[] = [];
  const vn: number[] = [];
  const toInt = (text: string): number => {
    const value = pyStrip(text);
    if (!/^[+-]?\d+$/.test(value.replaceAll("_", ""))) {
      throw new ValueError(`invalid literal for int() with base 10: '${text}'`);
    }
    return Number(value.replaceAll("_", ""));
  };
  for (const line of lines) {
    let split = pySplit(pyStrip(line).split("\n")[0]!);
    if (split.length === 3) {
      // pass
    } else if (split.length === 4) {
      split = [split[0]!, split[1]!, split[2]!, split[2]!, split[3]!, split[0]!];
    } else if (split.length > 4) {
      const collect: string[] = [];
      for (let index = 0; index < split.length - 2; index += 1) collect.push(split[0]!, split[index + 1]!, split[index + 2]!);
      split = collect;
    } else {
      continue;
    }
    for (const item of split) {
      const parts = item.split("/");
      v.push(toInt(parts[0]!));
      // `int(split[1])` errors (missing or empty) are skipped.
      if (parts.length > 1 && /^\s*[+-]?\d+\s*$/.test(parts[1]!)) vt.push(Number(parts[1]));
      if (parts.length > 2 && /^\s*[+-]?\d+\s*$/.test(parts[2]!)) vn.push(Number(parts[2]));
    }
  }
  if (v.length % 3 !== 0) throw new ValueError(`cannot reshape array of size ${v.length} into shape (3)`);
  const shift = (values: number[]): Float64Array => Float64Array.from(values, (value) => (value > 0 ? value - 1 : value));
  return {
    faces: shift(v),
    facesTex: vt.length === v.length ? shift(vt) : null,
    facesNorm: vn.length === v.length ? shift(vn) : null,
  };
}

/**
 * `visual.texture.unmerge_faces(faces, *args)`: one vertex per unique combination of indices. The
 * combinations are ordered as `np.unique` orders `hashable_rows` (by the last index first), then stably
 * by the vertex index.
 */
function unmergeFaces(faces: Float64Array, width: number, args: readonly Float64Array[]): (Float64Array | number[])[] {
  const columns = [faces, ...args];
  const count = faces.length;
  const rows = Array.from({ length: count }, (_, index) => index);
  const compare = (a: number, b: number): number => {
    for (let column = columns.length - 1; column >= 0; column -= 1) {
      const difference = columns[column]![a]! - columns[column]![b]!;
      if (difference !== 0) return difference;
    }
    return 0;
  };
  // np.unique: the sorted unique rows and the group of each row.
  rows.sort((a, b) => compare(a, b) || a - b);
  const groupOf = new Int32Array(count);
  const pairs: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (index === 0 || compare(rows[index - 1]!, rows[index]!) !== 0) pairs.push(rows[index]!);
    groupOf[rows[index]!] = pairs.length - 1;
  }
  // pairs[:, 0].argsort() (NumPy's introsort).
  const order = Array.from(argsort(Float64Array.from(pairs, (row) => faces[row]!)));
  const remap = new Int32Array(order.length);
  order.forEach((group, index) => {
    remap[group] = index;
  });
  const newFaces = Float64Array.from(groupOf, (group) => remap[group]!);
  const result: (Float64Array | number[])[] = [newFaces];
  for (const column of columns) result.push(order.map((group) => column[pairs[group]!]!));
  void width;
  return result;
}
