// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/model_surface/loader.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// STL files are read like `trimesh.load_mesh(path, process=False, force="mesh")` of trimesh 5.2.2 (MIT,
// https://github.com/mikedh/trimesh): the vertices of one solid are not merged. trimesh drops the option for a
// file with several solids, so those are processed and then concatenated in order. OBJ files have upstream's own parser. Both keep the triangle order of the file, so face numbers
// are the ones that the page gets from the Three.js loaders.
// The cleanup needs `await initManifold()` first.

import { BuiltinError, ValueError } from "../../engine/errors.ts";
import { pyFloatFromString, pyIntNumber, pyLower, pySplit, pyStrip } from "../../lib/py_builtins.ts";
import { pathName, pathStem } from "../../lib/python_path.ts";
import { Trimesh, uniqueName } from "../../lib/trimesh.ts";
import { concatenate, faceComponents, mergeVertices, updateFaces } from "../../lib/trimesh_ops.ts";
import { cleanModelSurfaceMeshWithMap, isCleanupModified } from "./cleanup.ts";
import { meshWatertight } from "./mesh_data.ts";
import {
  type LoadedSurfaceMesh, MODEL_SURFACE_SELECTION_TOO_COMPLEX, type MeshSummary, ModelSurfaceError,
  isModelSurfaceFatalError,
} from "./types.ts";
import { MODEL_SURFACE_EMPTY_GEOMETRY } from "./validation.ts";

export const SUPPORTED_MODEL_EXTENSIONS = new Set([".stl", ".obj"]);
const MAX_MODEL_SURFACE_VERTICES = 2_000_000;
const MAX_MODEL_SURFACE_FACES = 2_000_000;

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

  let raw: Trimesh;
  try {
    raw = suffix === ".obj" ? loadObjPreservingFaceOrder(data) : loadStlMesh(data, pathName(path));
  } catch (error) {
    if (error instanceof ModelSurfaceError || isModelSurfaceFatalError(error)) throw error;
    // `except Exception`: parser failures of the Python side. Bugs of this port are not hidden.
    if (!(error instanceof BuiltinError)) throw error;
    throw new ModelSurfaceError(`Could not load model file: ${error.message}`);
  }
  checkSize(raw);
  const [mesh, report, faceMap] = cleanModelSurfaceMeshWithMap(raw);
  checkSize(mesh);

  const bounds = mesh.bounds!;
  const minimum = [bounds[0], bounds[1], bounds[2]] as const;
  const maximum = [bounds[3], bounds[4], bounds[5]] as const;
  const extents = [maximum[0] - minimum[0], maximum[1] - minimum[1], maximum[2] - minimum[2]] as const;
  if (![...minimum, ...maximum].every(Number.isFinite)) throw new ModelSurfaceError("Model bounds are invalid.");

  const { isWatertight, isWindingConsistent } = meshWatertight(mesh);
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
    cleanup: isCleanupModified(report) ? report : null,
  };
  const cleanedToOriginal = new Int32Array(mesh.faceCount);
  faceMap.forEach((cleaned, original) => {
    if (cleaned >= 0) cleanedToOriginal[cleaned] = original;
  });
  return {
    path, mesh, summary, originalToCleanedFaceMap: faceMap, cleanedToOriginalFaceMap: cleanedToOriginal,
  };
}

function checkSize(mesh: Trimesh): void {
  if (mesh.vertices.length === 0 || mesh.faces.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_EMPTY_GEOMETRY);
  if (mesh.vertexCount > MAX_MODEL_SURFACE_VERTICES || mesh.faceCount > MAX_MODEL_SURFACE_FACES) {
    throw new ModelSurfaceError(MODEL_SURFACE_SELECTION_TOO_COMPLEX);
  }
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
// OBJ

/** `str.splitlines()` boundaries. */
const LINE_BREAKS = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const PLAIN_TEXT = /^[\t\x20-\x7e]*$/;
const PLAIN_FLOAT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const PLAIN_INT = /^[+-]?\d+$/;

/** Python's `float(text)` and `int(text)`, with a short way for the usual numbers. */
const parseFloatText = (text: string): number => (PLAIN_FLOAT.test(text) ? Number(text) : pyFloatFromString(text));
const parseIntText = (text: string): number => (PLAIN_INT.test(text) ? Number(text) : pyIntNumber(text));

function decodeObjText(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    // latin-1. The browser's decoder of that name is Windows-1252.
    const parts: string[] = [];
    for (let start = 0; start < data.length; start += 32768) {
      parts.push(String.fromCharCode(...data.subarray(start, start + 32768)));
    }
    return parts.join("");
  }
}

/** Reads `v` and `f` lines with fan triangulation, in the order of the file. */
function loadObjPreservingFaceOrder(data: Uint8Array): Trimesh {
  let text = decodeObjText(data).replace(/^\ufeff+/, "");
  if (text.includes("\\\n") || text.includes("\\\r\n")) text = text.replace(/\\\r?\n/g, " ");

  const vertices: number[] = [];
  const faces: number[] = [];
  for (const rawLine of text.split(LINE_BREAKS)) {
    const isPlain = PLAIN_TEXT.test(rawLine);
    const strip = (value: string): string => (isPlain ? value.trim() : pyStrip(value));
    let line = strip(rawLine);
    const comment = line.indexOf("#");
    if (comment >= 0) line = strip(line.slice(0, comment));
    if (line.length < 2 || (line[1] !== " " && line[1] !== "\t")) continue;
    const tag = line[0];
    if (tag !== "v" && tag !== "f") continue;
    const parts = isPlain ? line.split(/[ \t]+/) : pySplit(line);
    if (parts.length < 4) continue;
    if (tag === "v") {
      vertices.push(parseFloatText(parts[1]!), parseFloatText(parts[2]!), parseFloatText(parts[3]!));
      if (vertices.length > 3 * MAX_MODEL_SURFACE_VERTICES) throw new ModelSurfaceError(MODEL_SURFACE_SELECTION_TOO_COMPLEX);
      continue;
    }
    const vertexCount = vertices.length / 3;
    const polygon: number[] = [];
    for (let index = 1; index < parts.length; index += 1) {
      const token = parts[index]!;
      const slash = token.indexOf("/");
      const value = parseIntText(slash < 0 ? token : token.slice(0, slash));
      if (value === 0) throw new ModelSurfaceError("Invalid OBJ face vertex index 0.");
      const vertex = value > 0 ? value - 1 : vertexCount + value;
      if (vertex < 0 || vertex >= vertexCount) throw new ModelSurfaceError("OBJ face vertex index is out of range.");
      polygon.push(vertex);
    }
    for (let index = 1; index < polygon.length - 1; index += 1) {
      faces.push(polygon[0]!, polygon[index]!, polygon[index + 1]!);
    }
    if (faces.length > 3 * MAX_MODEL_SURFACE_FACES) throw new ModelSurfaceError(MODEL_SURFACE_SELECTION_TOO_COMPLEX);
  }
  if (vertices.length === 0 || faces.length === 0) throw new ModelSurfaceError(MODEL_SURFACE_EMPTY_GEOMETRY);
  return new Trimesh(Float64Array.from(vertices), Uint32Array.from(faces), {});
}

// ------------------------------------------------------------------------------------------------
// STL

/** One solid: every three vertices are a triangle. */
interface StlMesh {
  vertices: Float64Array;
  metadata: Record<string, unknown>;
}

/** A loaded scene: geometry in node order with its geometry and node names. */
interface LoadedScene {
  items: { geometryName: string; nodeName: string; mesh: Trimesh }[];
}

function buildTrimesh({ vertices, metadata }: StlMesh): Trimesh {
  return new Trimesh(vertices, Uint32Array.from({ length: vertices.length / 3 }, (_, index) => index), metadata);
}

/** `Trimesh.process()`: drop faces with infinite or NaN corners and merge vertices at 8 digits. */
function processMesh(mesh: Trimesh): Trimesh {
  const { vertices, faces } = mesh;
  const isFinite = (face: number): boolean => [0, 1, 2].every((corner) => {
    const vertex = 3 * faces[3 * face + corner]!;
    return Number.isFinite(vertices[vertex]!) && Number.isFinite(vertices[vertex + 1]!) && Number.isFinite(vertices[vertex + 2]!);
  });
  const merged = mergeVertices(updateFaces(mesh, isFinite));
  merged.metadata.processed = true;
  return merged;
}

function loadStlMesh(data: Uint8Array, fileName: string): Trimesh {
  const scene: LoadedScene = { items: [] };
  const loaded = loadStl(data);
  if ("geometry" in loaded) {
    for (const [name, solid] of loaded.geometry) addGeometry(scene, name, processMesh(buildTrimesh(solid)));
  } else {
    const mesh = buildTrimesh(loaded);
    addGeometry(scene, Object.hasOwn(mesh.metadata, "name") ? String(mesh.metadata.name) : fileName, mesh);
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
  return concatenate(dumped);
}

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

/**
 * `np.fromstring(text, sep=" ", dtype=np.float64)`: numbers separated by white space. Parsing stops at the first
 * text that is not a number; a number directly followed by other text is kept, then parsing stops.
 */
function fromString(text: string): number[] {
  const values: number[] = [];
  for (const token of text.split(/[ \t\n\r\v\f]+/)) {
    if (token === "") continue;
    const match = FLOAT_PREFIX.exec(token);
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

type StlResult = StlMesh | { geometry: [string, StlMesh][] };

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
  return { vertices, metadata };
}

function loadStlAscii(data: Uint8Array): StlResult {
  const rawMixed = pyStrip(decodeText(data));
  const rawLower = pyLower(rawMixed);
  const kwargs = new Map<string, StlMesh>();
  let position = 0;
  for (let iteration = 0; iteration < rawMixed.length; iteration += 1) {
    const solidStart = rawLower.indexOf("solid", position);
    const solidEnd = rawLower.indexOf("endsolid", position);
    position = solidEnd + "endsolid".length;
    if (solidEnd < 0 || solidStart < 0) break;
    if (solidStart > solidEnd) throw new ValueError("`endsolid` precedes `solid`!");
    const solid = rawLower.slice(solidStart, solidEnd);
    const vertexText = solid.split("vertex");
    const vertices = fromString(vertexText.slice(1).map(beforeNewline).join(" "));
    if (vertices.length < 3) continue;
    if (vertices.length % 3 !== 0) throw new ValueError("incorrect number of vertices");
    if (vertices.length % 9 !== 0) {
      throw new ValueError(`cannot reshape array of size ${vertices.length / 3} into shape (3)`);
    }
    const newline = solid.indexOf("\n");
    const nameEnd = solidStart + newline;
    const rawName = nameEnd >= solidStart ? rawMixed.slice(solidStart, nameEnd) : "";
    const name = uniqueName(pyStrip(Array.from(rawName).slice(6).join("")), kwargs);
    kwargs.set(name, {
      vertices: Float64Array.from(vertices), metadata: { name },
    });
  }
  if (kwargs.size === 1) return kwargs.values().next().value!;
  return { geometry: [...kwargs] };
}
