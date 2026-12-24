// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/kit.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// SingleStageSpec (also read by the gradient card extraction) and generate_single_stage_kit with its helpers.
//
// Web differences of the kit generator (see generateSingleStageKit): the files are engine storage files
// (upstream: MODELS_DIR and a temporary work directory), the result also names the files and holds the preview
// as an image array, and a substrate_id that leaves the work directory ("..", absolute) is refused.
import { ensureMachineRegistrySource } from "../../api/machine_registry_source";
import type { PaletteEntry } from "../../config/lut_metadata";
import { ColorSystem } from "../../config/color_system";
import { DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID } from "../../config/printers";
import {
  AttributeError, IndexError, OSError, PyTypeError, UnicodeEncodeError, ValueError, ZeroDivisionError,
} from "../../engine/errors";
import { readStaticData } from "../../engine/static_data";
import { newTempPath, readFile, removeFile, writeFile } from "../../engine/storage";
import { type TaskContext, transferResult } from "../../engine/tasks";
import { ImageDraw } from "../../lib/pillow_draw";
import { Image } from "../../lib/pillow_image";
import { initImageCodec } from "../../lib/pillow_open";
import { formatFixed, pyBool, pyLower, pyStrip, pyTypeName } from "../../lib/py_builtins";
import { Scene, Trimesh } from "../../lib/trimesh";
import { applyTransform, keepUniqueFaces, mergeVertices } from "../../lib/trimesh_ops";
import type { ImageArray } from "../../lib/types";
import { ZipFileWriter } from "../../lib/zip_file";
import { exportSceneWithBambuMetadata } from "../../utils/bambu_3mf_writer";
import { exportStorageError, publishFile } from "../../utils/threemf_io";
import { STATIC_DATA } from "../../../static-data";
import { checkTaskCancelled } from "../task_cancellation";
import { PyFloat } from "../../lib/python_json";
import { type PyNumber, pyDiv, pyIndex, pyNumber, pyAdd, pyMul, pyRoundToInt } from "./py_numbers";
import { dumpJson, timestamp } from "./python_support";

/**
 * `SingleStageSpec`. The dataclass does not check types, and a kit manifest can set any JSON value, so the
 * fields keep the values they were given (ints as number or bigint, floats as number or PyFloat). Code that
 * calculates with them uses Python's rules (`py_numbers.ts`).
 */
export interface SingleStageSpec {
  grid_cols: unknown;
  grid_rows: unknown;
  block_mm: unknown;
  gap_mm: unknown;
  margin_mm: unknown;
  pixel_mm: unknown;
  layer_height_mm: unknown;
  base_mm: unknown;
  max_step_layers: unknown;
  step_layers: unknown;
  shrink_xy_mm: unknown;
}

/** The field names in dataclass order (`dataclasses.fields`). */
export const SINGLE_STAGE_SPEC_FIELDS = [
  "grid_cols", "grid_rows", "block_mm", "gap_mm", "margin_mm", "pixel_mm", "layer_height_mm", "base_mm",
  "max_step_layers", "step_layers", "shrink_xy_mm",
] as const;

const float = (value: number) => new PyFloat(value);

/** A new spec with the defaults of the dataclass. `step_layers` is a tuple, written as an array. */
export function singleStageSpec(values: Partial<SingleStageSpec> = {}): SingleStageSpec {
  return {
    grid_cols: 6,
    grid_rows: 3,
    block_mm: float(10),
    gap_mm: float(1),
    margin_mm: float(1),
    pixel_mm: float(1),
    layer_height_mm: 0.04,
    base_mm: float(1),
    max_step_layers: 25,
    step_layers: Object.freeze([...Array.from({ length: 17 }, (_, i) => i), 25]),
    shrink_xy_mm: 0.02,
    ...values,
  };
}

export const SINGLE_STAGE_SPEC: Readonly<SingleStageSpec> = Object.freeze(singleStageSpec());

/** `spec.board_width_mm`: a Python number (see py_numbers.ts). */
export function boardWidthMm(spec: SingleStageSpec) {
  return boardSize(spec.grid_cols, spec);
}

/** `spec.board_height_mm` */
export function boardHeightMm(spec: SingleStageSpec) {
  return boardSize(spec.grid_rows, spec);
}

function boardSize(count: unknown, spec: SingleStageSpec) {
  // count * block_mm + (count - 1) * gap_mm + 2 * margin_mm
  const n = pyNumber(count);
  return pyAdd(pyAdd(pyMul(n, pyNumber(spec.block_mm)), pyMul(pyAdd(n, pyNumber(-1)), pyNumber(spec.gap_mm))),
    pyMul(pyNumber(2), pyNumber(spec.margin_mm)));
}

/** `dataclasses.asdict(spec)`: the values as they are; the tuple becomes a list in JSON. */
export function specAsDict(spec: SingleStageSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of SINGLE_STAGE_SPEC_FIELDS) {
    const value = spec[name];
    out[name] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The kit generator.

type RGB = [number, number, number];

const SANITIZE_RE = /[^a-z0-9]+/gu;
const HEX_RE = /^#?([0-9a-fA-F]{6})$/;
const SUBSTRATE_PRESETS = new Map<string, RGB>([
  ["white", [255, 255, 255]],
  ["black", [24, 24, 24]],
]);

/** `SingleStageKitResult`. Web: storage paths, plus the file names (upstream: the names of the paths). */
export interface SingleStageKitResult {
  zip_path: string;
  /** The download name, `Lumina_SingleStage_Kit_<timestamp>.zip`. */
  zip_filename: string;
  manifest_path: string;
  /** The download name, `Lumina_SingleStage_Manifest_<timestamp>.json`. */
  manifest_filename: string;
  /** The RGB preview (upstream: a PIL image), as an image array that can cross Workers. */
  preview_image: ImageArray<Uint8Array>;
  jobs: Record<string, string>[];
  message: string;
}

/** A text argument: Python calls str methods on it, so other values fail with AttributeError. */
function asStr(value: unknown, method = "strip"): string {
  if (typeof value === "string") return value;
  throw new AttributeError(`'${pyTypeName(value)}' object has no attribute '${method}'`);
}

/** `_sanitize_token` */
export function sanitizeToken(value: string): string {
  const normalized = pyStrip(pyLower(pyStrip(asStr(value))).replace(SANITIZE_RE, "-"), "-");
  return normalized || "item";
}

/** `_parse_hex_rgb` */
export function parseHexRgb(value: unknown): RGB | null {
  if (!pyBool(value)) return null;
  const match = HEX_RE.exec(pyStrip(asStr(value)));
  if (!match) return null;
  const hex = match[1]!;
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as RGB;
}

/** `_build_preview_lookup` */
function buildPreviewLookup(): Map<string, RGB> {
  const lookup = new Map<string, RGB>();
  for (const config of [
    ColorSystem.CMYW, ColorSystem.RYBW, ColorSystem.SIX_COLOR, ColorSystem.SIX_COLOR_RYBW, ColorSystem.EIGHT_COLOR,
    ColorSystem.BW, ColorSystem.FIVE_COLOR_EXTENDED,
  ]) {
    const slots = config.slots ?? [];
    const preview = config.preview ?? {};
    slots.forEach((slot, index) => {
      const rgba = preview[index];
      if (rgba && rgba.length > 0) lookup.set(sanitizeToken(String(slot)), [rgba[0]!, rgba[1]!, rgba[2]!]);
    });
  }
  lookup.set("deep-blue", [10, 41, 137]);
  return lookup;
}

/** `_PREVIEW_LOOKUP` */
export const PREVIEW_LOOKUP: ReadonlyMap<string, RGB> = buildPreviewLookup();

/** `_resolve_rgb` */
export function resolveRgb(entry: PaletteEntry): RGB {
  const rgb = parseHexRgb(entry.hex_color);
  if (rgb !== null) return rgb;
  for (const candidate of [entry.color_name, entry.color]) {
    if (pyBool(candidate)) {
      const found = PREVIEW_LOOKUP.get(sanitizeToken(asStr(candidate)));
      if (found !== undefined) return [...found];
    }
  }
  return [180, 180, 180];
}

/** `_resolve_substrate_rgb` */
export function resolveSubstrateRgb(
  substrateId: string, substrateDisplayName: string, palette: Iterable<PaletteEntry>,
): RGB {
  for (const candidate of [substrateId, substrateDisplayName]) {
    const preset = SUBSTRATE_PRESETS.get(sanitizeToken(candidate));
    if (preset !== undefined) return [...preset];
  }
  for (const entry of palette) {
    for (const candidate of [entry.color_name, entry.color]) {
      if (!pyBool(candidate)) continue;
      if (sanitizeToken(asStr(candidate)) === sanitizeToken(substrateDisplayName)) return resolveRgb(entry);
    }
  }
  return [235, 235, 235];
}

/** `_format_hex_rgb` */
export function formatHexRgb(rgb: readonly number[]): string {
  return `#${rgb.map((channel) => Math.trunc(channel).toString(16).toUpperCase().padStart(2, "0")).join("")}`;
}

/** Whether a palette entry names the substrate (`candidate and _sanitize_token(candidate) in substrate_tokens`). */
function namesSubstrate(entry: PaletteEntry, tokens: ReadonlySet<string>): boolean {
  return [entry.color_name, entry.color].some((candidate) => pyBool(candidate) && tokens.has(sanitizeToken(asStr(candidate))));
}

/** `_build_shared_stage_entry` */
export function buildSharedStageEntry(
  palette: readonly PaletteEntry[], substrateId: string, substrateDisplayName: string, materialDefault: string,
): PaletteEntry {
  const tokens = new Set([sanitizeToken(substrateId), sanitizeToken(substrateDisplayName)]);
  let reference = palette[0];
  if (reference === undefined) throw new IndexError("list index out of range");
  for (const entry of palette) {
    const candidates = [entry.color_name, entry.color];
    if (candidates.some((candidate) => pyBool(candidate) && !tokens.has(sanitizeToken(asStr(candidate))))) {
      reference = entry;
      break;
    }
  }
  const referenceRgb = resolveRgb(reference);
  const material = pyBool(reference.material) ? reference.material : materialDefault;
  const referenceMaterial = pyStrip(asStr(material)) || materialDefault;
  return { color: "Sample", material: referenceMaterial, hex_color: formatHexRgb(referenceRgb), color_name: "Sample" };
}

/** A (layers, height, width) int16 array, C order. */
export interface StageMatrix {
  data: Int16Array;
  layers: number;
  height: number;
  width: number;
}

/** Python's slice bounds `[start:stop]` on an axis of `length`. */
function sliceBounds(start: number, stop: number, length: number): [number, number] {
  const clamp = (value: number) => (value < 0 ? Math.max(0, value + length) : Math.min(value, length));
  return [clamp(start), clamp(stop)];
}

/** A slice index: an int (bool counts), otherwise TypeError. */
function sliceIndex(value: PyNumber): number {
  if (value.float) throw new PyTypeError("slice indices must be integers or None or have an __index__ method");
  return value.value;
}

/** `a // b` and `a % b` of Python ints. */
function floorDivMod(a: number, b: number): [number, number] {
  if (b === 0) throw new ZeroDivisionError("integer division or modulo by zero");
  const quotient = Math.floor(a / b);
  return [quotient, a - quotient * b];
}

/** `int(round(a / b))` of two spec values. */
const roundedRatio = (a: unknown, b: unknown): number => pyRoundToInt(pyDiv(pyNumber(a), pyNumber(b)));

/** `_build_stage_matrix` */
export function buildStageMatrix(spec: SingleStageSpec): StageMatrix {
  const blockPx = roundedRatio(spec.block_mm, spec.pixel_mm);
  const gapPx = roundedRatio(spec.gap_mm, spec.pixel_mm);
  const marginPx = roundedRatio(spec.margin_mm, spec.pixel_mm);
  const int = (value: number): PyNumber => ({ value, float: false });
  const extent = (count: unknown): PyNumber => {
    const n = pyNumber(count);
    return pyAdd(pyAdd(pyMul(n, int(blockPx)), pyMul(pyAdd(n, int(-1)), int(gapPx))), int(2 * marginPx));
  };
  const width = extent(spec.grid_cols);
  const height = extent(spec.grid_rows);
  const baseLayers = roundedRatio(spec.base_mm, spec.layer_height_mm);
  const totalLayers = pyAdd(int(baseLayers), pyNumber(spec.max_step_layers));

  // np.zeros((total_layers, height, width), dtype=np.int16)
  const shape = [totalLayers, height, width].map((value) => pyIndex(value.float ? new PyFloat(value.value) : value.value));
  if (shape.some((value) => value < 0)) throw new ValueError("negative dimensions are not allowed");
  const [layers, rows, columns] = shape as [number, number, number];
  const data = new Int16Array(layers * rows * columns);

  const gridCols = pyNumber(spec.grid_cols);
  if (gridCols.float) throw new PyTypeError("slice indices must be integers or None or have an __index__ method");
  const steps = spec.step_layers;
  if (!Array.isArray(steps)) throw new PyTypeError(`'${pyTypeName(steps)}' object is not iterable`);
  steps.forEach((value: unknown, index: number) => {
    const [row, col] = floorDivMod(index, gridCols.value);
    const x0 = marginPx + col * (blockPx + gapPx);
    const y0 = marginPx + row * (blockPx + gapPx);
    const x1 = x0 + blockPx;
    const y1 = y0 + blockPx;
    const stepLayers = pyNumber(value);
    if (stepLayers.value <= 0) return;
    const [z0, z1] = sliceBounds(0, sliceIndex(stepLayers), layers);
    const [ys, ye] = sliceBounds(y0, y1, rows);
    const [xs, xe] = sliceBounds(x0, x1, columns);
    for (let z = z0; z < z1; z++) {
      for (let y = ys; y < ye; y++) data.fill(1, (z * rows + y) * columns + xs, (z * rows + y) * columns + xe);
    }
  });
  return { data, layers, height: rows, width: columns };
}

const BOX_FACES = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];

/**
 * `_generate_voxel_mesh`: one box per run of `materialIndex` in each row of each layer, then
 * `Trimesh(vertices, faces)` (which merges vertices), `merge_vertices()` and `update_faces(unique_faces())`.
 * Null without voxels of that material.
 */
export function generateVoxelMesh(
  voxel: StageMatrix, materialIndex: number, scaleX: number, scaleY: number, scaleZ: number, shrinkXy: number,
): Trimesh | null {
  const vertices: number[] = [];
  const faces: number[] = [];
  const { data, layers, height, width } = voxel;
  for (let z = 0; z < layers; z++) {
    checkTaskCancelled();
    const zBottom = z * scaleZ;
    const zTop = (z + 1) * scaleZ;
    const layer = data.subarray(z * height * width, (z + 1) * height * width);
    if (!layer.some((value) => value === materialIndex)) continue;
    for (let y = 0; y < height; y++) {
      const row = layer.subarray(y * width, (y + 1) * width);
      let start = -1;
      for (let x = 0; x <= width; x++) {
        const inside = x < width && row[x] === materialIndex;
        if (inside && start < 0) start = x;
        if (inside || start < 0) continue;
        const end = x;
        const runStart = start;
        start = -1;
        const x0 = runStart * scaleX + shrinkXy;
        const x1 = end * scaleX - shrinkXy;
        const y0 = y * scaleY + shrinkXy;
        const y1 = (y + 1) * scaleY - shrinkXy;
        if (x1 <= x0 || y1 <= y0) continue;
        const base = vertices.length / 3;
        vertices.push(
          x0, y0, zBottom, x1, y0, zBottom, x1, y1, zBottom, x0, y1, zBottom,
          x0, y0, zTop, x1, y0, zTop, x1, y1, zTop, x0, y1, zTop,
        );
        for (const index of BOX_FACES) faces.push(base + index);
      }
    }
  }
  if (vertices.length === 0) return null;
  // Trimesh(...) processes the mesh: it sets metadata["processed"] and merges vertices. The vertices here are
  // finite, so remove_infinite_values changes nothing; the explicit merge_vertices() repeats a finished merge.
  const mesh = mergeVertices(new Trimesh(Float64Array.from(vertices), Int32Array.from(faces), { processed: true }));
  return keepUniqueFaces(mesh);
}

/** `_apply_face_down_x_mirror`: `apply_transform` keeps the face colours of each mesh. */
export function applyFaceDownXMirror(scene: Scene, modelWidthMm: number): void {
  const mirror = [-1, 0, 0, modelWidthMm, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const [name, mesh] of [...scene.geometry]) {
    const result = applyTransform(mesh, mirror);
    if (result === mesh) continue;
    result.visual.copyFrom(mesh.visual);
    scene.geometry.set(name, result);
  }
}

/** `_build_stage_scene`: the scene of the shared board and its first-layer preview (RGB). */
export function buildStageScene(
  entry: PaletteEntry, _substrateId: string, substrateDisplayName: string, substrateRgb: RGB, spec: SingleStageSpec,
): { scene: Scene; preview: ImageArray<Uint8Array> } {
  const voxel = buildStageMatrix(spec);
  const scene = new Scene();
  const baseName = `Base - ${substrateDisplayName}`;
  const stepName = `Step - ${pyBool(entry.color_name) ? String(entry.color_name) : entry.color}`;
  const previewColors = new Map<string, number[]>([
    [baseName, [...substrateRgb, 255]],
    [stepName, [...resolveRgb(entry), 255]],
  ]);
  const scale = (value: unknown) => pyNumber(value).value;
  [baseName, stepName].forEach((name, materialIndex) => {
    const mesh = generateVoxelMesh(
      voxel, materialIndex, scale(spec.pixel_mm), scale(spec.pixel_mm), scale(spec.layer_height_mm),
      scale(spec.shrink_xy_mm),
    );
    if (mesh === null) return;
    mesh.visual.faceColors = previewColors.get(name)!;
    mesh.metadata.name = name;
    if (materialIndex === 1) mesh.metadata.bambu_material_name = entry.material || name;
    scene.addGeometry(mesh, name, name);
  });
  applyFaceDownXMirror(scene, boardWidthMm(spec).value);

  const { layers, height, width, data } = voxel;
  const preview = new Uint8Array(height * width * 3);
  for (let i = 0; i < preview.length; i += 3) preview.set(substrateRgb, i);
  if (layers === 0) throw new IndexError("index 0 is out of bounds for axis 0 with size 0");
  const stepRgb = resolveRgb(entry);
  for (let i = 0; i < height * width; i++) if (data[i] === 1) preview.set(stepRgb, i * 3);
  return { scene, preview: { data: preview, height, width, channels: 3 } };
}

/** `_compose_preview_grid`: labelled tiles, two per row by default. */
export async function composePreviewGrid(
  items: readonly (readonly [label: string, image: Image])[],
  { tilePadding = 20, labelHeight = 28, columns = 2 }: { tilePadding?: number; labelHeight?: number; columns?: number } = {},
): Promise<Image> {
  if (items.length === 0) return Image.new("RGB", 320, 180, [245, 245, 245]);
  await initImageCodec();
  const tileW = Math.max(...items.map(([, image]) => image.width));
  const tileH = Math.max(...items.map(([, image]) => image.height)) + labelHeight;
  const rows = floorDivMod(items.length + columns - 1, columns)[0];
  const canvas = Image.new(
    "RGB", columns * tileW + (columns + 1) * tilePadding, rows * tileH + (rows + 1) * tilePadding, [248, 248, 248],
  );
  const draw = new ImageDraw(canvas);
  items.forEach(([label, image], index) => {
    const [row, col] = floorDivMod(index, columns);
    const x = tilePadding + col * tileW + col * tilePadding;
    const y = tilePadding + row * tileH + row * tilePadding;
    canvas.paste(image, x, y);
    draw.rectangle([x, y + image.height, x + tileW, y + image.height + labelHeight], { fill: [235, 235, 235] });
    draw.text(x + 8, y + image.height + 6, label, [40, 40, 40]);
  });
  return canvas;
}

/** ColorChecker reference files: `ColorCheckerjson.json` and, if present, `desc.txt`. */
export type ColorcheckerBundle = [json: Uint8Array | null, desc: Uint8Array | null];

/** Whether the site publishes `path` (relative to upstream) as a `/data/` file (web/static-data.ts). */
function isPublishedData(path: string): boolean {
  return STATIC_DATA.some(({ from, to, extensions }) => {
    if (to === `/data/${path}` && from === path) return true;
    if (to !== `/data/${from}` || !path.startsWith(`${from}/`)) return false;
    return extensions === undefined || extensions.some((extension) => path.endsWith(extension));
  });
}

/**
 * `_resolve_colorchecker_bundle`: the first of `reference/ChromaPrint3D/modeling/data/ColorChecker` and
 * `assets/ColorChecker` (relative to upstream) that has `ColorCheckerjson.json`. Upstream ships neither folder
 * (reference/ is a local clone of ChromaPrint3D, assets/ColorChecker does not exist), so the site publishes neither
 * and the result is `[null, null]`, as in a plain upstream checkout.
 */
export async function resolveColorcheckerBundle(): Promise<ColorcheckerBundle> {
  for (const root of ["reference/ChromaPrint3D/modeling/data/ColorChecker", "assets/ColorChecker"]) {
    if (!isPublishedData(`${root}/ColorCheckerjson.json`)) continue;
    const json = await readStaticData(`${root}/ColorCheckerjson.json`);
    const desc = isPublishedData(`${root}/desc.txt`) ? await readStaticData(`${root}/desc.txt`) : null;
    return [json, desc];
  }
  return [null, null];
}

/** `str.encode("utf-8")` with Python's error for lone surrogates (positions count characters). */
function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const characters = [...text];
  const surrogate = (char: string) => char.length === 1 && char.charCodeAt(0) >= 0xd800 && char.charCodeAt(0) < 0xe000;
  const start = characters.findIndex(surrogate);
  if (start >= 0) {
    let end = start + 1;
    while (end < characters.length && surrogate(characters[end]!)) end++;
    throw new UnicodeEncodeError("utf-8", text, start, end, "surrogates not allowed");
  }
  return new TextEncoder().encode(text);
}

/** Longest file name component (macOS: 255 characters). */
const NAME_MAX = 255;

/**
 * The work directory of upstream (`tempfile.mkdtemp`) as a list of files: relative POSIX path → content.
 * `pathlib` joins and normalizes the parts (empty parts and "." disappear). Creating the folders checks what
 * `mkdir` checks; a path that leaves the work directory ("..", absolute) is refused (upstream writes there).
 */
class WorkDirectory {
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();

  /** `_write_text(work_dir / part / ..., text)`; returns the relative path. */
  writeText(parts: readonly string[], text: string): string {
    const joined = parts.join("/");
    if (joined.includes("\0")) throw new ValueError("mkdir: embedded null character in path");
    // `a / "/b"` starts again at "/b".
    if (parts.some((part) => part.startsWith("/"))) {
      throw new ValueError(`Single-stage kit path leaves the work directory: ${joined}`);
    }
    const components = joined.split("/").filter((part) => part !== "" && part !== ".");
    if (components.includes("..")) throw new ValueError(`Single-stage kit path leaves the work directory: ${joined}`);
    let prefix = "";
    for (const component of components) {
      prefix = prefix ? `${prefix}/${component}` : component;
      if ([...component].length > NAME_MAX) throw new OSError(63, "File name too long", prefix);
    }
    const path = components.join("/");
    this.files.set(path, encodeUtf8(text));
    return path;
  }
}

/** `generate_single_stage_kit` arguments (snake_case, as in Python). */
export interface GenerateSingleStageKitOptions {
  palette: readonly PaletteEntry[];
  substrate_id?: string;
  substrate_display_name?: string;
  material_default?: string;
  spec?: SingleStageSpec;
  /** A float; replaces `spec.layer_height_mm` when set. */
  layer_height_mm?: number | null;
  printer_id?: string;
  slicer?: string;
  nozzle_size?: string | number | null;
  device_profile_id?: string | null;
  build_plate_id?: string | null;
}

/** Replaceable for reproducible tests. */
export interface SingleStageKitDependencies {
  /** `datetime.now()` (local time). */
  now?: () => Date;
  /** `uuid.uuid4` of the 3MF writer. */
  uuid4?: () => string;
  resolveColorcheckerBundle?: () => Promise<ColorcheckerBundle>;
}

const README_LINES = [
  "Lumina Single-Stage Kit",
  "",
  "1. Print the shared 3MF board with the single material sample you want to characterize.",
  "2. Photograph each printed board with a ColorChecker in frame.",
  "3. Label each image with LabelMe.",
  "4. Required polygons: ColorChecker, stage.",
  "5. Place captures under dataset_template/{substrate_id}/Sample/ and zip using {substrate_id}/{color_name}/ structure.",
];

/**
 * `generate_single_stage_kit`: one shared 3MF board (base in the substrate colour, steps in the first palette
 * colour that is not the substrate), packed into a kit ZIP with a manifest, a README, a dataset template folder
 * and the ColorChecker reference files if the site has them. Returns storage paths; the caller registers and
 * eventually removes the ZIP and the manifest. Errors are those of the original (ValueError, OSError, errors of
 * the 3MF writer, ...), with two Web differences: a substrate_id with ".." or a leading "/" is a ValueError (upstream
 * writes outside its work directory), and texts name relative paths and "browser storage" instead of a volume.
 */
export async function generateSingleStageKit(
  options: GenerateSingleStageKitOptions,
  dependencies: SingleStageKitDependencies = {},
): Promise<SingleStageKitResult> {
  const {
    palette, substrate_id: substrateId = "white", substrate_display_name: substrateDisplayName = "White",
    material_default: materialDefault = "PLA Basic", layer_height_mm: layerHeightMm = null,
    printer_id: printerId = DEFAULT_PRINTER_ID, slicer = DEFAULT_SLICER_ID, nozzle_size: nozzleSize = null,
    device_profile_id: deviceProfileId = null, build_plate_id: buildPlateId = null,
  } = options;
  let spec: SingleStageSpec = options.spec ?? SINGLE_STAGE_SPEC;
  if (palette.length === 0) throw new ValueError("Single-stage kit requires at least one palette entry.");
  if (layerHeightMm !== null) spec = { ...spec, layer_height_mm: new PyFloat(layerHeightMm) };

  const work = new WorkDirectory();
  let modelPath: string | null = null;
  const outputs: string[] = [];
  try {
    const substrateRgb = resolveSubstrateRgb(substrateId, substrateDisplayName, palette);
    const sharedEntry = buildSharedStageEntry(palette, substrateId, substrateDisplayName, materialDefault);
    const stamp = timestamp((dependencies.now ?? (() => new Date()))(), false);
    const modelFilename = `single_stage_${sanitizeToken(substrateId)}_${stamp}.3mf`;

    const { scene, preview } = buildStageScene(sharedEntry, substrateId, substrateDisplayName, substrateRgb, spec);
    const tokens = new Set([sanitizeToken(substrateId), sanitizeToken(substrateDisplayName)]);
    const substrateEntry = palette.find((entry) => namesSubstrate(entry, tokens));
    const substrateMaterial = (substrateEntry ? substrateEntry.material : null) || materialDefault;
    // No source image: the cover is the silent placeholder.
    const layerHeight = formatFixed(pyNumber(spec.layer_height_mm).value, 2);
    modelPath = await exportSceneWithBambuMetadata({
      scene,
      outputPath: modelFilename,
      slotNames: [...scene.geometry.keys()],
      previewColors: new Map([...scene.geometry].map(([name, mesh]) => [name, [...mesh.visual.faceColors.subarray(0, 4)]])),
      settings: {
        layer_height: layerHeight,
        initial_layer_height: layerHeight,
        wall_loops: "1",
        top_shell_layers: "0",
        bottom_shell_layers: "1",
        bottom_surface_pattern: "monotonicline",
        elefant_foot_compensation: "0",
        sparse_infill_density: "100%",
        sparse_infill_pattern: "zig-zag",
      },
      colorMode: "BW (Black & White)",
      printerId,
      slicer,
      nozzleSize,
      deviceProfileId,
      buildPlateId,
      coverSource: null,
      materialTypes: new Map([
        [`Base - ${substrateDisplayName}`, substrateMaterial],
        [sharedEntry.material, sharedEntry.material],
      ]),
      uuid4: dependencies.uuid4,
    });
    // Upstream fails when the writer moves the finished file to its name in the work directory.
    if ([...modelFilename].length > NAME_MAX) {
      throw exportStorageError(modelFilename, "replace", new OSError(63, "File name too long", modelFilename));
    }

    const manifest = {
      schema_version: "1.0",
      workflow: "single-stage-kit",
      substrate_id: substrateId,
      substrate_display_name: substrateDisplayName,
      material_default: materialDefault,
      dataset_layout: "{substrate_id}/{color_name}/",
      spec: specAsDict(spec),
      labelme: {
        required_labels: ["ColorChecker", "stage"],
        dataset_layout: "{substrate_id}/{color_name}/",
        color_source: "folder_name",
      },
      shared_model_filename: modelFilename,
      jobs: [],
    };
    const manifestBytes = encodeUtf8(dumpJson(manifest));
    const manifestPath = await writeFile(manifestBytes, ".json");
    outputs.push(manifestPath);

    const readme = work.writeText(["README_single_stage.txt"], README_LINES.join("\n"));
    const templateLabel = sharedEntry.color_name || sharedEntry.color || "Sample";
    const placeholder = work.writeText(
      ["dataset_template", substrateId, String(templateLabel), "PUT_PHOTOS_AND_LABELME_JSON_HERE.txt"],
      "Place images and matching LabelMe JSON files in this folder.\n",
    );

    const [refJson, refDesc] = await (dependencies.resolveColorcheckerBundle ?? resolveColorcheckerBundle)();

    const model = await readFile(modelPath);
    if (model === null) throw new OSError(`Could not read ${modelFilename}`);
    const zipPath = await publishFile(newTempPath(".zip"), async (file) => {
      const archive = new ZipFileWriter((chunk) => file.write(chunk));
      await archive.add(modelFilename, model);
      await archive.add("manifest.json", new Blob([manifestBytes]));
      await archive.add("README_single_stage.txt", new Blob([work.files.get(readme)!]));
      // template_root.rglob("*"): the placeholder is the only file below dataset_template/<substrate_id>.
      await archive.add(placeholder.replaceAll("\\", "/"), new Blob([work.files.get(placeholder)!]));
      if (refJson !== null) await archive.add("colorchecker/ColorCheckerjson.json", new Blob([refJson as Uint8Array<ArrayBuffer>]));
      if (refDesc !== null) await archive.add("colorchecker/desc.txt", new Blob([refDesc as Uint8Array<ArrayBuffer>]));
      archive.finish();
    });
    outputs.push(zipPath);

    return {
      zip_path: zipPath,
      zip_filename: `Lumina_SingleStage_Kit_${stamp}.zip`,
      manifest_path: manifestPath,
      manifest_filename: `Lumina_SingleStage_Manifest_${stamp}.json`,
      preview_image: preview,
      jobs: [],
      message: "Single-stage shared 3MF packaged into kit zip.",
    };
  } catch (error) {
    // Upstream leaves the manifest (and a partial ZIP) in MODELS_DIR; nothing refers to them.
    for (const path of outputs) await removeFile(path);
    throw error;
  } finally {
    // shutil.rmtree(work_dir)
    if (modelPath !== null) await removeFile(modelPath);
  }
}

/**
 * Compute task `single_stage.kit` (engine/tasks.ts): `generateSingleStageKit` with the default spec, after the
 * machine registry of the site is loaded. The preview pixels are transferred.
 */
export async function singleStageKitTask(
  payload: Omit<GenerateSingleStageKitOptions, "spec">,
  _context: TaskContext,
): Promise<SingleStageKitResult> {
  await ensureMachineRegistrySource();
  const result = await generateSingleStageKit(payload);
  return transferResult(result);
}
