// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/calibration.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The colour selections that LUTs use (get_top_1296_colors(), get_top_1296_colors_rybw(),
// select_extended_1444_colors()) and the board generators of POST /api/calibration/generate.
// merge_5color_extended() is not ported here (it belongs to the extractor routes). The colormath imports of
// calibration.py are never called there; lib/color_diff.ts ports colormath for the modules that use it.
//
// Generators return the output as `{ path, filename }`: `path` is a storage path (engine/storage.ts) and
// `filename` the name of upstream's file in MODELS_DIR, so downloads and kit ZIP members keep their names.
// They run in a compute task (api/workers/calibration_workers.ts).
//
// get_top_1296_colors() reads the bundled assets/smart_6color_stacks.npy. Upstream recomputes the selection only if
// that file cannot be read or is invalid. The site publishes the fixed file, and a file that cannot be loaded is a
// ResourceLoadError (HTTP 503), not an OSError, so that fallback cannot run here and is not ported.
import { getLogger } from "../api/structured_logging";
import { FileNotFoundError, OSError, PyTypeError, RuntimeError, ValueError } from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { newTempPath, readFile, readFileBytes, removeFile, writeFile } from "../engine/storage";
import { type NpyArray, loadNpy } from "../lib/npy";
import { Image } from "../lib/pillow_image";
import { formatFixed } from "../lib/py_builtins";
import { type JsonValue, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { Scene, Trimesh } from "../lib/trimesh";
import { ZipFileWriter } from "../lib/zip_file";
import { ColorSystem, type ColorSystemConfig } from "../config/color_system";
import { LUTMetadata, paletteEntry } from "../config/lut_metadata";
import { PrinterConfig } from "../config/printer_config";
import { DEFAULT_PRINTER_ID, DEFAULT_SLICER_ID } from "../config/printers";
import { Stats } from "../utils/stats";
import { publishFile } from "../utils/threemf_io";
import { type NdArray, buildLabeledSurfaceMesh } from "./layered_meshing";
import {
  EIGHT_COLOR_PAGE_CAPACITY, cellForRowIndex, localizePageLayout, resolveExtractionPageLayout, resolveLutLayout,
} from "./lut_card_layout";
import { setMeshExportPartRanges } from "./mesh_export_parts";
import { generateCalibrationFilename } from "./naming";
import { checkTaskCancelled } from "./task_cancellation";

const log = getLogger("core.calibration");

const SMART_6COLOR_STACKS = "assets/smart_6color_stacks.npy";

/** The 1296 selected 6-colour stacks, bottom to top. */
export async function getTop1296Colors(): Promise<number[][]> {
  const stacks = loadNpy(await readStaticData(SMART_6COLOR_STACKS));
  const [rows, columns] = stacks.shape;
  if (stacks.shape.length !== 2 || rows !== 1296 || columns !== PrinterConfig.COLOR_LAYERS) {
    throw new ValueError(`smart_6color_stacks.npy has shape (${stacks.shape.join(", ")}), expected (1296, 5)`);
  }
  if (!/^u?int\d+$/.test(stacks.dtype)) {
    throw new ValueError(`smart_6color_stacks.npy dtype must be integer, got ${stacks.dtype}`);
  }
  const values = Array.from(stacks.data as ArrayLike<number | bigint>, Number);
  if (values.some((value) => value < 0 || value >= 6)) {
    throw new ValueError("smart_6color_stacks.npy material indices must be in [0, 5]");
  }
  log.info("Loaded selected 6-color stacks", {
    event: "selected_6color_stacks_loaded", stack_count: rows, path: SMART_6COLOR_STACKS,
  });
  return Array.from({ length: rows! }, (_, row) => values.slice(row * columns!, (row + 1) * columns!));
}

/** The RYBW 6-colour system uses the same selection as CMYW. */
export async function getTop1296ColorsRybw(): Promise<number[][]> {
  log.info("Using unified CMYW Smart1296 recipes for RYBW", { event: "smart1296_rybw_unified_recipes_used" });
  return getTop1296Colors();
}

const EXTENDED_FILAMENTS: Record<number, { rgb: [number, number, number]; td: number }> = {
  0: { rgb: [255, 255, 255], td: 5.0 },
  1: { rgb: [220, 20, 60], td: 4.0 },
  2: { rgb: [255, 230, 0], td: 6.0 },
  3: { rgb: [0, 100, 240], td: 2.0 },
  4: { rgb: [20, 20, 20], td: 0.6 },
};

/**
 * The 1444 stacks of the 5-colour extended (6-layer) system: KWWWWW, then the candidates (R, Y or B on top of
 * each base stack) whose simulated colour is at least 8 away from all selected ones, then the rest in order.
 */
export function selectExtended1444Colors(base1024Stacks: readonly (readonly number[])[]): number[][] {
  log.info("Selecting 5-color extended colors", {
    event: "five_color_extended_selection_started", candidate_count: 3073, target_count: 1444,
  });
  const alphas = new Map<number, number>();
  for (const [id, { td }] of Object.entries(EXTENDED_FILAMENTS)) {
    const bd = td / 10.0;
    alphas.set(Number(id), bd > 0 ? Math.min(1.0, PrinterConfig.LAYER_HEIGHT / bd) : 1.0);
  }
  // Bottom-to-top alpha blending over a white backing, then `astype(np.uint8)` (truncation).
  const simulate = (stack: readonly number[]): number[] => {
    let current = [255, 255, 255];
    for (const id of [...stack].reverse()) {
      const rgb = EXTENDED_FILAMENTS[id]!.rgb;
      const a = alphas.get(id)!;
      current = current.map((value, i) => rgb[i]! * a + value * (1.0 - a));
    }
    return current.map((value) => Math.trunc(value) & 0xff);
  };

  const candidates: { stack: number[]; rgb: number[] }[] = [];
  for (const base of base1024Stacks) {
    for (const top of [1, 2, 3]) {
      const stack = [top, ...base];
      candidates.push({ stack, rgb: simulate(stack) });
    }
  }
  const special = [4, 0, 0, 0, 0, 0];
  candidates.push({ stack: special, rgb: simulate(special) });
  log.info("5-color extended candidates generated", {
    event: "five_color_extended_candidates_generated", candidate_count: candidates.length,
  });

  const target = 1444;
  const selected = [{ stack: special, rgb: simulate(special) }];
  const keys = new Set([special.join(",")]);
  log.info("Pre-selected KWWWWW special case", { event: "five_color_extended_special_case_selected", recipe: "KWWWWW" });
  log.info("Starting 5-color extended greedy selection", {
    event: "five_color_extended_greedy_selection_started", rgb_distance_threshold: 8,
  });
  for (const candidate of candidates) {
    if (selected.length >= target) break;
    const key = candidate.stack.join(",");
    if (keys.has(key)) continue;
    // norm(int RGB difference) < 8, which for integers is a squared distance below 64.
    const near = selected.some(({ rgb }) =>
      (rgb[0]! - candidate.rgb[0]!) ** 2 + (rgb[1]! - candidate.rgb[1]!) ** 2 + (rgb[2]! - candidate.rgb[2]!) ** 2 < 64);
    if (!near) {
      selected.push(candidate);
      keys.add(key);
    }
  }
  log.info("5-color extended greedy selection completed", {
    event: "five_color_extended_greedy_selection_done", selected_count: selected.length,
  });
  if (selected.length < target) {
    log.info("Filling remaining 5-color extended color slots", {
      event: "five_color_extended_remaining_slots_filled", remaining_count: target - selected.length,
    });
    for (const candidate of candidates) {
      if (selected.length >= target) break;
      const key = candidate.stack.join(",");
      if (keys.has(key)) continue;
      selected.push(candidate);
      keys.add(key);
    }
  }
  log.info("5-color extended selection completed", {
    event: "five_color_extended_selection_done", selected_count: selected.length,
  });
  return selected.slice(0, target).map(({ stack }) => stack);
}

// ===================================================================================== board generators

/** `CALIBRATION_HANDLED_ERRORS`: ValueError, TypeError, OSError, RuntimeError (Python's, not JavaScript's). */
const CALIBRATION_HANDLED_ERRORS = [ValueError, PyTypeError, OSError, RuntimeError] as const;

/** A generated file: its storage path and upstream's file name (`os.path.basename(output_path)`). */
export interface CalibrationOutput {
  path: string;
  filename: string;
}

/** `(output_path, preview_imgs, status)`. Upstream returns `None` paths and previews on its handled failures. */
export type CalibrationResult = [output: CalibrationOutput | null, previews: Image[] | null, status: string];

/** The device keyword arguments of the generators (`_export_device_kwargs`). */
export interface ExportDevice {
  printerId?: string;
  slicer?: string;
  nozzleSize?: string | number | null;
  deviceProfileId?: string | null;
  buildPlateId?: string | null;
}

/** The label volume `full_matrix` (Z, H, W). Upstream uses int64; every label here fits in a byte. */
export type VoxelMatrix = NdArray<Uint8Array>;

const CALIBRATION_SETTINGS: Readonly<Record<string, string>> = {
  layer_height: "0.08",
  initial_layer_height: "0.08",
  wall_loops: "1",
  top_shell_layers: "0",
  bottom_shell_layers: "1",
  bottom_surface_pattern: "monotonicline",
  elefant_foot_compensation: "0",
  sparse_infill_density: "100%",
  sparse_infill_pattern: "zig-zag",
};

const SMART_8COLOR_STACKS = "assets/smart_8color_stacks.npy";

/** `int(x)` of a finite float: truncation toward zero. */
const pyInt = (value: number): number => Math.trunc(value);

/** `np.full((layers, height, width), fill, dtype=int)`. */
function fullMatrix(layers: number, height: number, width: number, fill: number): VoxelMatrix {
  return { data: new Uint8Array(layers * height * width).fill(fill), shape: [layers, height, width], dtype: "int64" };
}

/** `full_matrix[z, py : py + size, px : px + size] = value`, clipped like a NumPy slice. */
function fillBlock(matrix: VoxelMatrix, z: number, py: number, px: number, size: number, value: number): void {
  const [, height, width] = matrix.shape as [number, number, number];
  const x1 = Math.min(px + size, width);
  for (let y = py; y < Math.min(py + size, height); y++) {
    const row = (z * height + y) * width;
    matrix.data.fill(value, row + px, Math.max(row + px, row + x1));
  }
}

/** `_resolve_backing_layers`: backing layers for a thickness, at least one. */
export function resolveBackingLayers(backingThicknessMm: number | null = null): number {
  const thickness = backingThicknessMm !== null ? backingThicknessMm : PrinterConfig.BACKING_MM;
  return Math.max(1, pyInt(thickness / PrinterConfig.LAYER_HEIGHT));
}

/** `_export_device_kwargs`, with the defaults of the generators. */
export function exportDeviceKwargs(
  printerId: string = DEFAULT_PRINTER_ID,
  slicer: string = DEFAULT_SLICER_ID,
  nozzleSize: string | number | null = null,
  deviceProfileId: string | null = null,
  buildPlateId: string | null = null,
): Required<ExportDevice> {
  return { printerId, slicer, nozzleSize, deviceProfileId, buildPlateId };
}

const deviceKwargs = (device: ExportDevice): Required<ExportDevice> => exportDeviceKwargs(
  device.printerId, device.slicer, device.nozzleSize ?? null, device.deviceProfileId ?? null,
  device.buildPlateId ?? null,
);

/** Preview colours in the order of the Python dict (integer keys ascend). */
const previewEntries = (previewColors: Readonly<Record<number, readonly number[]>>): [number, readonly number[]][] =>
  Object.entries(previewColors).map(([key, rgba]) => [Number(key), rgba]);

/**
 * `_generate_layer_previews`: the viewing surface (layer 0) as RGB, then each colour layer as RGBA with
 * transparent empty cells.
 */
export function generateLayerPreviews(
  matrix: VoxelMatrix, previewColors: Readonly<Record<number, readonly number[]>>, h: number, w: number,
  colorLayers = 5,
): Image[] {
  const entries = previewEntries(previewColors);
  const plane = h * w;
  const previews: Image[] = [];
  const base = new Uint8Array(plane * 3);
  for (const [materialId, rgba] of entries) {
    const [r, g, b] = [rgba[0]!, rgba[1]!, rgba[2]!];
    for (let cell = 0; cell < plane; cell++) {
      if (matrix.data[cell] === materialId) {
        base[cell * 3] = r;
        base[cell * 3 + 1] = g;
        base[cell * 3 + 2] = b;
      }
    }
  }
  previews.push(Image.fromArray({ data: base, width: w, height: h, channels: 3 }));
  for (let z = 0; z < colorLayers; z++) {
    const layer = new Uint8Array(plane * 4);
    for (const [materialId, rgba] of entries) {
      const [r, g, b] = [rgba[0]!, rgba[1]!, rgba[2]!];
      for (let cell = 0; cell < plane; cell++) {
        if (matrix.data[z * plane + cell] === materialId) {
          layer[cell * 4] = r;
          layer[cell * 4 + 1] = g;
          layer[cell * 4 + 2] = b;
          layer[cell * 4 + 3] = 255;
        }
      }
    }
    previews.push(Image.fromArray({ data: layer, width: w, height: h, channels: 4 }));
  }
  return previews;
}

/**
 * `_generate_voxel_mesh`: one closed surface for a material label, or null when the label is absent. Rows
 * are reversed first (row zero at low physical Y, as calibration boards always had), then the mesh is scaled
 * by the nozzle width and the layer height (`mesh.apply_scale`).
 */
export function generateVoxelMesh(
  voxelMatrix: NdArray, materialIndex: number, gridH: number, gridW: number,
): Trimesh | null {
  const { shape, data } = voxelMatrix;
  if (shape.length !== 3 || shape[1] !== pyInt(gridH) || shape[2] !== pyInt(gridW)) {
    throw new ValueError("Calibration voxel matrix dimensions are inconsistent");
  }
  const [depth, height, width] = shape as [number, number, number];
  const flipped = new (data.constructor as new (length: number) => typeof data)(data.length);
  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      const from = (z * height + (height - 1 - y)) * width;
      flipped.set(data.subarray(from, from + width) as never, (z * height + y) * width);
    }
  }
  const surface = buildLabeledSurfaceMesh(
    { data: flipped, shape, dtype: voxelMatrix.dtype },
    { materialId: materialIndex, heightPx: pyInt(gridH) },
  );
  if (surface === null) return null;
  // trimesh multiplies by diag(sx, sy, sz, 1); the zero terms do not change the products.
  const scale = [PrinterConfig.NOZZLE_WIDTH, PrinterConfig.NOZZLE_WIDTH, PrinterConfig.LAYER_HEIGHT];
  const vertices = surface.vertices;
  for (let i = 0; i < vertices.length; i++) vertices[i] = scale[i % 3]! * vertices[i]!;
  const mesh = new Trimesh(vertices, surface.faces, surface.metadata);
  if (surface.exportPartRanges.length > 0) {
    const ranges: Float64Array[] = [];
    for (let at = 0; at < surface.exportPartRanges.length; at += 4) {
      ranges.push(surface.exportPartRanges.subarray(at, at + 4));
    }
    setMeshExportPartRanges(mesh, ranges, { onlyWhenCombinedUnsafe: surface.exportPartsOnlyWhenUnsafe });
  }
  return mesh;
}

/** `mesh.visual.face_colors = rgba; mesh.metadata["name"] = name; scene.add_geometry(...)` for each label. */
function addMaterialMeshes(
  scene: Scene, matrix: VoxelMatrix, materialIds: Iterable<number>, previewColors: Readonly<Record<number, number[]>>,
  slotNames: readonly string[], h: number, w: number, withNodeName = true,
): void {
  for (const materialId of materialIds) {
    checkTaskCancelled();
    const mesh = generateVoxelMesh(matrix, materialId, h, w);
    if (mesh) {
      mesh.visual.faceColors = previewColors[materialId]!;
      const name = slotNames[materialId]!;
      mesh.metadata.name = name;
      scene.addGeometry(mesh, name, withNodeName ? name : null);
    }
  }
}

/** `export_scene_with_bambu_metadata` with the calibration print settings and no cover image. */
async function exportBoard(
  scene: Scene, filename: string, slotNames: readonly string[], previewColors: Readonly<Record<number, number[]>>,
  colorMode: string, device: ExportDevice,
): Promise<CalibrationOutput> {
  // Imported when used: LUT modules import this file for the colour selections, and the 3MF writer is not
  // needed there (a static import also makes test mocks of the writer wait on themselves).
  const { exportSceneWithBambuMetadata } = await import("../utils/bambu_3mf_writer");
  const path = await exportSceneWithBambuMetadata({
    scene,
    outputPath: filename,
    slotNames,
    previewColors: new Map(previewEntries(previewColors)),
    materialTypes: new Map(slotNames.map((name) => [name, "PLA Basic"])),
    settings: { ...CALIBRATION_SETTINGS },
    colorMode,
    coverSource: null,
    ...deviceKwargs(device),
  });
  return { path, filename };
}

/** Fill `stack[z]` into the colour layers of a block. */
function fillStack(
  matrix: VoxelMatrix, row: number, col: number, step: number, size: number, stack: readonly number[],
  layers: number,
): void {
  for (let z = 0; z < layers; z++) fillBlock(matrix, z, row * step, col * step, size, stack[z]!);
}

/** The five base-4 digits of `i`, most significant first. */
function base4Digits(i: number): number[] {
  const digits: number[] = [];
  let temp = i;
  for (let n = 0; n < 5; n++) {
    digits.push(temp % 4);
    temp = Math.floor(temp / 4);
  }
  return digits.reverse();
}

/** `generate_calibration_board`: the 1024-colour 4-colour board (CMYW or RYBW) as 3MF. */
export async function generateCalibrationBoard(
  colorMode: string, blockSizeMm: number, gapMm: number, backingColor: string,
  backingThicknessMm: number | null = null, device: ExportDevice = {},
): Promise<CalibrationResult> {
  const colorConf = ColorSystem.get(colorMode);
  const slotNames = colorConf.slots;
  const previewColors = colorConf.preview;
  const backingId = colorConf.map[backingColor] ?? 0;

  const layout = resolveLutLayout(colorMode, 1024);
  const page = layout.pages[0]!;
  const totalW = page.physical_cols;
  const totalH = page.physical_rows;
  const pixelsPerBlock = Math.max(1, pyInt(blockSizeMm / PrinterConfig.NOZZLE_WIDTH));
  const pixelsGap = Math.max(1, pyInt(gapMm / PrinterConfig.NOZZLE_WIDTH));
  const step = pixelsPerBlock + pixelsGap;
  const voxelW = totalW * step;
  const voxelH = totalH * step;
  const totalLayers = PrinterConfig.COLOR_LAYERS + resolveBackingLayers(backingThicknessMm);
  const matrix = fullMatrix(totalLayers, voxelH, voxelW, backingId);

  for (let i = 0; i < 1024; i++) {
    const cell = cellForRowIndex(layout, i);
    fillStack(matrix, cell.physical_row, cell.physical_col, step, pixelsPerBlock, base4Digits(i),
      PrinterConfig.COLOR_LAYERS);
  }
  const corners: [number, number, number][] = colorMode.includes("RYBW")
    ? [[0, 0, 0], [0, totalW - 1, 1], [totalH - 1, totalW - 1, 3], [totalH - 1, 0, 2]]
    : [[0, 0, 0], [0, totalW - 1, 1], [totalH - 1, totalW - 1, 2], [totalH - 1, 0, 3]];
  for (const [r, c, materialId] of corners) {
    for (let z = 0; z < PrinterConfig.COLOR_LAYERS; z++) {
      fillBlock(matrix, z, r * step, c * step, pixelsPerBlock, materialId);
    }
  }

  const scene = new Scene();
  addMaterialMeshes(scene, matrix, [0, 1, 2, 3], previewColors, slotNames, voxelH, voxelW);
  const output = await exportBoard(
    scene, generateCalibrationFilename(colorMode, "Standard"), slotNames, previewColors, colorMode, device,
  );
  const previews = generateLayerPreviews(matrix, previewColors, voxelH, voxelW);
  await Stats.increment("calibrations");
  return [output, previews, `[OK] 校准板已生成！已组合为一个对象 | 颜色: ${slotNames.join(", ")}`];
}

export interface SmartBoardOptions extends ExportDevice {
  /** ColorSystem override (default: SIX_COLOR, CMYW). */
  colorConf?: ColorSystemConfig | null;
  /** Material IDs of the TL/TR/BR/BL corner markers (default CMYW: 0, 1, 2, 4). */
  cornerColors?: readonly [number, number, number, number] | null;
  backingThicknessMm?: number | null;
}

/** `generate_smart_board`: the Smart 1296 (6-colour) board with a 38x38 border layout. */
export async function generateSmartBoard(
  blockSizeMm = 5.0, gapMm = 0.8, options: SmartBoardOptions = {},
): Promise<CalibrationResult> {
  const { colorConf: requestedConf = null, cornerColors = null, backingThicknessMm = null, ...device } = options;
  log.info("Generating Smart 1296 calibration board", { event: "smart1296_board_generation_started", grid: "38x38" });
  const bottomToTop = await getTop1296Colors();

  const layout = resolveLutLayout(requestedConf ? (requestedConf.name ?? "6-Color") : "6-Color", 1296);
  const totalDim = layout.pages[0]!.physical_rows;
  const blockW = blockSizeMm;
  const gap = gapMm;
  const margin = 5.0;
  const boardW = margin * 2 + totalDim * blockW + (totalDim - 1) * gap;
  log.info("Smart 1296 calibration board size resolved", {
    event: "smart1296_board_size_resolved", board_width_mm: boardW, board_height_mm: boardW,
    grid: `${totalDim}x${totalDim}`,
  });

  const colorConf = requestedConf ?? ColorSystem.SIX_COLOR;
  const previewColors = colorConf.preview;
  const slotNames = colorConf.slots;
  const pixelsPerBlock = Math.max(1, pyInt(blockW / PrinterConfig.NOZZLE_WIDTH));
  const pixelsGap = Math.max(1, pyInt(gap / PrinterConfig.NOZZLE_WIDTH));
  const step = pixelsPerBlock + pixelsGap;
  const voxelW = totalDim * step;
  const voxelH = totalDim * step;
  const colorLayers = 5;
  const totalLayers = colorLayers + resolveBackingLayers(backingThicknessMm);
  const matrix = fullMatrix(totalLayers, voxelH, voxelW, 0);
  log.info("Smart 1296 voxel matrix initialized", {
    event: "smart1296_voxel_matrix_initialized", layer_count: totalLayers, height_px: voxelH, width_px: voxelW,
  });

  // Bottom-to-top stacks become top-to-bottom (stack[0] is the viewing surface), as in the 4-colour mode.
  const stacks = bottomToTop.map((stack) => [...stack].reverse());
  stacks.forEach((stack, index) => {
    const cell = cellForRowIndex(layout, index);
    fillStack(matrix, cell.physical_row, cell.physical_col, step, pixelsPerBlock, stack, colorLayers);
  });

  const [tl, tr, br, bl] = cornerColors ?? [0, 1, 2, 4];
  const corners: [number, number, number][] = [
    [0, 0, tl], [0, totalDim - 1, tr], [totalDim - 1, totalDim - 1, br], [totalDim - 1, 0, bl],
  ];
  // Markers only on the viewing surface (Z=0, the first printed layer face down).
  for (const [r, c, materialId] of corners) fillBlock(matrix, 0, r * step, c * step, pixelsPerBlock, materialId);

  const scene = new Scene();
  addMaterialMeshes(scene, matrix, [0, 1, 2, 3, 4, 5], previewColors, slotNames, voxelH, voxelW);
  const colorModeLabel = colorConf.name ?? "6-Color";
  const output = await exportBoard(
    scene, generateCalibrationFilename(colorModeLabel, "Smart1296"), slotNames, previewColors, colorModeLabel, device,
  );
  const previews = generateLayerPreviews(matrix, previewColors, voxelH, voxelW);
  await Stats.increment("calibrations");
  log.info("Smart 1296 board generated", { event: "smart1296_board_generated", output_path: output.filename });
  return [
    output, previews,
    `✅ Smart 1296 (38x38 边框版) 生成完毕 | 尺寸：${formatFixed(boardW, 1)}mm | 颜色：${slotNames.join(", ")}`,
  ];
}

/** `generate_smart_board_rybw`: the same 1296 recipes with RYBW slot names and corner markers. */
export async function generateSmartBoardRybw(
  blockSizeMm = 5.0, gapMm = 0.8, backingThicknessMm: number | null = null, device: ExportDevice = {},
): Promise<CalibrationResult> {
  log.info("Generating RYBW Smart1296 board with RYBW slot names and corner markers", {
    event: "smart1296_rybw_board_generation_started",
  });
  // RYBW corners: TL=White(0), TR=Red(1), BR=Blue(3), BL=Yellow(2)
  return generateSmartBoard(blockSizeMm, gapMm, {
    colorConf: ColorSystem.SIX_COLOR_RYBW, cornerColors: [0, 1, 3, 2], backingThicknessMm, ...deviceKwargs(device),
  });
}

/** `_load_selected_8color_stacks`: the 2738 selected 8-colour stacks, each row reversed (top to bottom). */
export async function loadSelected8colorStacks(): Promise<number[][]> {
  const array = loadNpy(await readStaticData(SMART_8COLOR_STACKS));
  log.info("Loaded selected 8-color stacks", {
    event: "selected_8color_stacks_loaded", stack_count: array.shape[0] ?? 0, path: SMART_8COLOR_STACKS,
  });
  if (array.shape.length !== 2) throw new ValueError(`smart_8color_stacks.npy has shape (${array.shape.join(", ")})`);
  const [rows, columns] = array.shape as [number, number];
  const values = Array.from(array.data as ArrayLike<number | bigint>, Number);
  const stacks = Array.from({ length: rows }, (_, row) => values.slice(row * columns, (row + 1) * columns).reverse());
  const surfaceBlack = stacks.filter((stack) => stack[0] === 5).length;
  log.info("Computed 8-color surface black ratio", {
    event: "selected_8color_surface_black_ratio_computed", surface_black_count: surfaceBlack, stack_count: rows,
    surface_black_ratio_percent: Math.round((surfaceBlack / rows) * 100 * 1000) / 1000,
  });
  return stacks;
}

/** `_build_exhaustive_8color_stacks`: `itertools.product(range(8), repeat=5)`. */
export function buildExhaustive8colorStacks(): number[][] {
  const stacks: number[][] = [];
  for (let i = 0; i < 8 ** 5; i++) {
    const stack: number[] = [];
    for (let position = 4, value = i; position >= 0; position--, value = Math.floor(value / 8)) {
      stack[position] = value % 8;
    }
    stacks.push(stack);
  }
  return stacks;
}

/** `_build_8color_preview_rgb`: the rounded mean (half to even) of the preview colours of each stack. */
export function build8colorPreviewRgb(
  stacks: readonly (readonly number[])[], previewColors: Readonly<Record<number, readonly number[]>>,
): Uint8Array {
  const rgb = new Uint8Array(stacks.length * 3);
  stacks.forEach((stack, row) => {
    for (let channel = 0; channel < 3; channel++) {
      let sum = 0;
      for (const id of stack) sum += previewColors[id]![channel]!;
      const mean = sum / stack.length;
      const floor = Math.floor(mean);
      const rounded = mean - floor === 0.5 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(mean);
      rgb[row * 3 + channel] = rounded & 0xff;
    }
  });
  return rgb;
}

/** `_save_8color_recipe_json`: the keyed LUT JSON of a page with its page and grid fields. */
async function save8colorRecipeJson(
  outName: string, stacks: readonly (readonly number[])[], colorMode: string, slotNames: readonly string[],
  previewColors: Readonly<Record<number, readonly number[]>>, pageIndex: number, totalPages: number,
  exportVariant: string, backingThicknessMm: number | null,
): Promise<CalibrationOutput> {
  const { LUTManager } = await import("../utils/lut_manager");
  const filename = `${outName.replace(/\.[^.]*$/, "")}.json`;
  const hex2 = (value: number) => value.toString(16).toUpperCase().padStart(2, "0");
  const palette = slotNames.map((name, index) => {
    const rgba = previewColors[index];
    const hexColor = rgba === undefined ? null : `#${hex2(rgba[0]!)}${hex2(rgba[1]!)}${hex2(rgba[2]!)}`;
    return paletteEntry({ color: name, material: "PLA Basic", hex_color: hexColor, color_name: name });
  });
  const metadata = new LUTMetadata({
    palette,
    manufacturer: "Lumina Studio",
    type: `Calibration ${exportVariant} Page ${pageIndex + 1}/${totalPages}`,
    color_mode: colorMode,
    max_color_layers: PrinterConfig.COLOR_LAYERS,
    layer_height_mm: PrinterConfig.LAYER_HEIGHT,
    line_width_mm: PrinterConfig.NOZZLE_WIDTH,
    base_layers: resolveBackingLayers(backingThicknessMm),
    base_channel_idx: 0,
    layer_order: "Top2Bottom",
  });
  const width = stacks[0]?.length ?? 0;
  const rgb: NpyArray = { dtype: "uint8", shape: [stacks.length, 3], data: build8colorPreviewRgb(stacks, previewColors) };
  const stackArray: NpyArray = {
    dtype: "int32", shape: [stacks.length, width], data: Int32Array.from(stacks.flat()),
  };
  const firstPath = await LUTManager.saveKeyedJson(filename, rgb, stackArray, metadata);
  let payload: Map<string, JsonValue>;
  try {
    payload = pyJsonLoads(new TextDecoder().decode(await readFileBytes(firstPath)), {
      objectPairsHook: (pairs) => new Map(pairs) as unknown as JsonValue,
    }) as unknown as Map<string, JsonValue>;
  } finally {
    await removeFile(firstPath);
  }
  payload.set("page_index", pageIndex + 1);
  payload.set("total_pages", totalPages);
  payload.set("export_variant", exportVariant);
  const pageLayout = resolveExtractionPageLayout("8-Color Max", null, {
    page: `Page ${pageIndex + 1}`, eightColorFullExport: exportVariant === "full",
  });
  payload.set("data_grid", new Map<string, JsonValue>([
    ["rows", pageLayout.data_rows],
    ["cols", pageLayout.data_cols],
    ["padding", pageLayout.padding],
    ["physical_rows", pageLayout.physical_rows],
    ["physical_cols", pageLayout.physical_cols],
  ]) as unknown as JsonValue);
  const entries = (payload.get("entries") ?? []) as unknown as Map<string, JsonValue>[];
  entries.forEach((entry, index) => {
    const dataRow = Math.floor(index / pageLayout.data_cols);
    const dataCol = index % pageLayout.data_cols;
    entry.set("page_recipe_index", index);
    entry.set("data_row", dataRow);
    entry.set("data_col", dataCol);
    entry.set("physical_row", dataRow + pageLayout.padding);
    entry.set("physical_col", dataCol + pageLayout.padding);
  });
  const path = await writeFile(pyJsonDumps(payload, { ensureAscii: false, indent: 4 }), ".json");
  return { path, filename };
}

/** `_generate_8color_board_artifacts`: one 8-colour page as 3MF, its recipe JSON and its previews. */
async function generate8colorBoardArtifacts(
  stacks: readonly (readonly number[])[], pageIndex: number, totalPages: number, blockSizeMm: number, gapMm: number,
  backingThicknessMm: number | null, exportVariant: string, device: ExportDevice,
): Promise<{ output: CalibrationOutput; json: CalibrationOutput; previews: Image[] }> {
  const pageLayout = resolveExtractionPageLayout("8-Color Max", null, {
    page: `Page ${pageIndex + 1}`, eightColorFullExport: exportVariant === "full",
  });
  const pxBlk = Math.max(1, pyInt(blockSizeMm / PrinterConfig.NOZZLE_WIDTH));
  const pxGap = Math.max(1, pyInt(gapMm / PrinterConfig.NOZZLE_WIDTH));
  const step = pxBlk + pxGap;
  const vW = pageLayout.physical_cols * step;
  const matrix = fullMatrix(5 + resolveBackingLayers(backingThicknessMm), vW, vW, 0);
  stacks.forEach((stack, i) => {
    const r = Math.floor(i / pageLayout.data_cols) + pageLayout.padding;
    const c = (i % pageLayout.data_cols) + pageLayout.padding;
    fillStack(matrix, r, c, step, pxBlk, stack, stack.length);
  });
  const pageMark = pageIndex % 2 === 0 ? 1 : 2;
  const corners: [number, number, number][] = [
    [0, 0, 0],
    [0, pageLayout.physical_cols - 1, pageMark],
    [pageLayout.physical_rows - 1, pageLayout.physical_cols - 1, 5],
    [pageLayout.physical_rows - 1, 0, 4],
  ];
  for (const [r, c, materialId] of corners) {
    for (let z = 0; z < 5; z++) fillBlock(matrix, z, r * step, c * step, pxBlk, materialId);
  }
  const conf = ColorSystem.EIGHT_COLOR;
  const scene = new Scene();
  addMaterialMeshes(scene, matrix, [0, 1, 2, 3, 4, 5, 6, 7], conf.preview, conf.slots, vW, vW, false);
  const outName = `${pageIndex + 1}号.3mf`;
  const output = await exportBoard(scene, outName, conf.slots, conf.preview, "8-Color", device);
  const previews = generateLayerPreviews(matrix, conf.preview, vW, vW);
  const json = await save8colorRecipeJson(
    outName, stacks, "8-Color Max", Object.keys(conf.map), conf.preview, pageIndex, totalPages, exportVariant,
    backingThicknessMm,
  );
  return { output, json, previews };
}

/** `zipfile.ZipFile(path, "w")` with `zf.write(file, basename)` for each file (stored, not compressed). */
async function writeKitZip(filename: string, members: readonly CalibrationOutput[]): Promise<CalibrationOutput> {
  const path = await publishFile(newTempPath(".zip"), async (file) => {
    const zip = new ZipFileWriter((chunk) => file.write(chunk));
    for (const member of members) {
      const data = await readFile(member.path);
      if (data === null) throw new FileNotFoundError(2, "No such file or directory", member.path);
      await zip.add(member.filename, data, "store");
    }
    zip.finish();
  });
  return { path, filename };
}

/** `generate_8color_full_batch_zip`: all 32768 8-colour recipes as a multi-page ZIP with recipe JSON. */
export async function generate8colorFullBatchZip(
  blockSizeMm = 5.0, gapMm = 0.8, backingThicknessMm: number | null = null, device: ExportDevice = {},
): Promise<CalibrationResult> {
  const allStacks = buildExhaustive8colorStacks();
  const totalPages = Math.ceil(allStacks.length / EIGHT_COLOR_PAGE_CAPACITY);
  const artifacts: CalibrationOutput[][] = [];
  let preview: Image[] | null = null;
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
    checkTaskCancelled();
    const start = pageIndex * EIGHT_COLOR_PAGE_CAPACITY;
    const page = await generate8colorBoardArtifacts(
      allStacks.slice(start, start + EIGHT_COLOR_PAGE_CAPACITY), pageIndex, totalPages, blockSizeMm, gapMm,
      backingThicknessMm, "full", device,
    );
    artifacts.push([page.output, page.json]);
    if (preview === null) preview = page.previews;
  }
  const zip = await writeKitZip(generateCalibrationFilename("8-Color", "FullKit", ".zip"), artifacts.flat());
  return [zip, preview, `[OK] 8-Color Full Kit (${totalPages} Pages + JSON) Generated!`];
}

/** `generate_8color_board`: one page (0 or 1) of the selected 8-colour recipes; the JSON is written beside it. */
export async function generate8colorBoard(
  pageIndex = 0, blockSizeMm = 5.0, gapMm = 0.8, backingThicknessMm: number | null = null,
  device: ExportDevice = {},
): Promise<CalibrationResult & { json?: CalibrationOutput }> {
  let allStacks: number[][];
  try {
    allStacks = await loadSelected8colorStacks();
  } catch (e) {
    if (!CALIBRATION_HANDLED_ERRORS.some((type) => e instanceof type)) throw e;
    log.info("Failed to load 8-color stack data", {
      event: "selected_8color_stack_load_failed", error_type: (e as Error).name, error_message: (e as Error).message,
    });
    return [null, null, "[ERROR] Data not found. Run analyze_colors.py first."];
  }
  const start = pageIndex * EIGHT_COLOR_PAGE_CAPACITY;
  const page = await generate8colorBoardArtifacts(
    allStacks.slice(start, start + EIGHT_COLOR_PAGE_CAPACITY), pageIndex, 2, blockSizeMm, gapMm,
    backingThicknessMm, "selected", device,
  );
  // Upstream finds the JSON by the 3MF path (`splitext(f)[0] + ".json"`); here it is returned alongside.
  return Object.assign([page.output, page.previews, "OK"] as CalibrationResult, { json: page.json });
}

/** `generate_8color_batch_zip`: both selected pages and their recipe JSON in one ZIP. */
export async function generate8colorBatchZip(
  blockSizeMm = 5.0, gapMm = 0.8, backingThicknessMm: number | null = null, device: ExportDevice = {},
): Promise<CalibrationResult> {
  const first = await generate8colorBoard(0, blockSizeMm, gapMm, backingThicknessMm, device);
  const second = await generate8colorBoard(1, blockSizeMm, gapMm, backingThicknessMm, device);
  const [f1, prev] = first;
  const [f2] = second;
  if (!f1 || !f2) return [null, null, "[ERROR] Generation failed"];
  const members = [f1, f2];
  // `if os.path.exists(j1)`
  for (const json of [first.json, second.json]) {
    if (json && (await readFile(json.path)) !== null) members.push(json);
  }
  const zip = await writeKitZip(generateCalibrationFilename("8-Color", "Kit", ".zip"), members);
  return [zip, prev, "[OK] 8-Color Kit (Page 1 & 2 + JSON) Generated!"];
}

/** `generate_bw_calibration_board`: the 32-colour black and white board with an 8x8 border layout. */
export async function generateBwCalibrationBoard(
  blockSizeMm = 5.0, gapMm = 0.8, backingColor = "White", backingThicknessMm: number | null = null,
  device: ExportDevice = {},
): Promise<CalibrationResult> {
  log.info("Generating Black & White calibration board", {
    event: "bw_calibration_board_generation_started", grid: "8x8",
  });
  const colorConf = ColorSystem.BW;
  const previewColors = colorConf.preview;
  const slotNames = colorConf.slots;
  void (colorConf.map[backingColor] ?? 0); // backing_id: computed upstream, but the board is filled with White.

  const layout = resolveLutLayout("BW", 32);
  const totalDim = layout.pages[0]!.physical_rows;
  const blockW = blockSizeMm;
  const gap = gapMm;
  const margin = 5.0;
  const boardW = margin * 2 + totalDim * blockW + (totalDim - 1) * gap;
  log.info("Black & White calibration board size resolved", {
    event: "bw_calibration_board_size_resolved", board_width_mm: boardW, board_height_mm: boardW,
    grid: `${totalDim}x${totalDim}`,
  });
  const pixelsPerBlock = Math.max(1, pyInt(blockW / PrinterConfig.NOZZLE_WIDTH));
  const pixelsGap = Math.max(1, pyInt(gap / PrinterConfig.NOZZLE_WIDTH));
  const step = pixelsPerBlock + pixelsGap;
  const voxelW = totalDim * step;
  const voxelH = totalDim * step;
  const colorLayers = 5;
  const totalLayers = colorLayers + resolveBackingLayers(backingThicknessMm);
  const matrix = fullMatrix(totalLayers, voxelH, voxelW, 0);
  log.info("Black & White voxel matrix initialized", {
    event: "bw_voxel_matrix_initialized", layer_count: totalLayers, height_px: voxelH, width_px: voxelW,
  });
  log.info("Generating Black & White calibration combinations", {
    event: "bw_combinations_started", combination_count: 32,
  });
  for (let index = 0; index < 32; index++) {
    const stack: number[] = [];
    for (let n = 0, temp = index; n < 5; n++, temp = Math.floor(temp / 2)) stack.push(temp % 2);
    stack.reverse(); // [top...bottom]
    const cell = cellForRowIndex(layout, index);
    fillStack(matrix, cell.physical_row, cell.physical_col, step, pixelsPerBlock, stack, colorLayers);
  }
  const corners: [number, number, number][] = [
    [0, 0, 0], [0, totalDim - 1, 1], [totalDim - 1, totalDim - 1, 1], [totalDim - 1, 0, 1],
  ];
  for (const [r, c, materialId] of corners) {
    for (let z = 0; z < colorLayers; z++) fillBlock(matrix, z, r * step, c * step, pixelsPerBlock, materialId);
  }

  const scene = new Scene();
  addMaterialMeshes(scene, matrix, [0, 1], previewColors, slotNames, voxelH, voxelW);
  const output = await exportBoard(
    scene, generateCalibrationFilename("BW", "Standard"), slotNames, previewColors, "BW", device,
  );
  const previews = generateLayerPreviews(matrix, previewColors, voxelH, voxelW);
  await Stats.increment("calibrations");
  log.info("Black & White calibration board generated", {
    event: "bw_calibration_board_generated", output_path: output.filename,
  });
  return [
    output, previews,
    `✅ BW (8x8 边框版) 生成完毕 | 尺寸：${formatFixed(boardW, 1)}mm | 颜色：${slotNames.join(", ")}`,
  ];
}

/** The local colours of generate_5color_extended_board (W, R, Y, B, K). */
const FIVE_COLOR_PREVIEW: Readonly<Record<number, number[]>> = {
  0: [255, 255, 255, 255],
  1: [220, 20, 60, 255],
  2: [255, 230, 0, 255],
  3: [0, 100, 240, 255],
  4: [20, 20, 20, 255],
};
const FIVE_COLOR_SLOTS = ["White", "Red", "Yellow", "Blue", "Black"];

/** `generate_5color_extended_board`: page 0 holds the 1024 base colours, any other page the 1444 extended ones. */
export async function generate5colorExtendedBoard(
  blockSizeMm = 5.0, gapMm = 0.8, pageIndex = 0, backingThicknessMm: number | null = null,
  device: ExportDevice = {},
): Promise<CalibrationResult> {
  log.info("Generating 5-color extended calibration board page", {
    event: "five_color_extended_board_page_generation_started", page_index: pageIndex, page_number: pageIndex + 1,
  });
  return pageIndex === 0
    ? generate5colorBasePage(blockSizeMm, gapMm, FIVE_COLOR_PREVIEW, FIVE_COLOR_SLOTS, backingThicknessMm, device)
    : generate5colorExtendedPage(blockSizeMm, gapMm, FIVE_COLOR_PREVIEW, FIVE_COLOR_SLOTS, backingThicknessMm, device);
}

/** `_generate_5color_base_page`: page 1, the 1024 5-layer RYBW stacks. */
async function generate5colorBasePage(
  blockSizeMm: number, gapMm: number, previewColors: Readonly<Record<number, number[]>>, slotNames: readonly string[],
  backingThicknessMm: number | null, device: ExportDevice,
): Promise<CalibrationResult> {
  log.info("Generating 5-color extended base page", {
    event: "five_color_extended_base_page_generation_started", color_count: 1024, layer_count: 5,
  });
  const pageLayout = resolveExtractionPageLayout("5-Color Extended", 2468, { page: "Page 1" });
  const layout = localizePageLayout(pageLayout, 1024);
  const totalDim = pageLayout.physical_rows;
  const margin = 5.0;
  const boardW = margin * 2 + totalDim * blockSizeMm + (totalDim - 1) * gapMm;
  const pixelsPerBlock = Math.max(1, pyInt(blockSizeMm / PrinterConfig.NOZZLE_WIDTH));
  const pixelsGap = Math.max(1, pyInt(gapMm / PrinterConfig.NOZZLE_WIDTH));
  const step = pixelsPerBlock + pixelsGap;
  const voxelW = totalDim * step;
  const voxelH = totalDim * step;
  const colorLayers = 5;
  const matrix = fullMatrix(colorLayers + resolveBackingLayers(backingThicknessMm), voxelH, voxelW, 0);
  for (let i = 0; i < 1024; i++) {
    const stack = base4Digits(i); // values below 4, so all are filled
    const cell = cellForRowIndex(layout, i);
    fillStack(matrix, cell.physical_row, cell.physical_col, step, pixelsPerBlock, stack, colorLayers);
  }
  // TL=White, TR=Red (page 1 ID), BR=Blue, BL=Yellow
  const corners: [number, number, number][] = [
    [0, 0, 0], [0, totalDim - 1, 1], [totalDim - 1, totalDim - 1, 3], [totalDim - 1, 0, 2],
  ];
  for (const [r, c, materialId] of corners) {
    for (let z = 0; z < colorLayers; z++) fillBlock(matrix, z, r * step, c * step, pixelsPerBlock, materialId);
  }
  const scene = new Scene();
  addMaterialMeshes(
    scene, matrix, previewEntries(previewColors).map(([id]) => id).filter((id) => id < 4), previewColors, slotNames,
    voxelH, voxelW,
  );
  const output = await exportBoard(
    scene, generateCalibrationFilename("5-Color Extended", "Page1"), slotNames.slice(0, 4), previewColors,
    "5-Color Extended", device,
  );
  const previews = generateLayerPreviews(matrix, previewColors, voxelH, voxelW);
  await Stats.increment("calibrations");
  return [output, previews, `✅ 5-Color Extended Page 1 (1024 colors) 生成完毕 | 尺寸：${formatFixed(boardW, 1)}mm`];
}

/** `_generate_5color_extended_page`: page 2, the 1444 6-layer stacks. */
async function generate5colorExtendedPage(
  blockSizeMm: number, gapMm: number, previewColors: Readonly<Record<number, number[]>>, slotNames: readonly string[],
  backingThicknessMm: number | null, device: ExportDevice,
): Promise<CalibrationResult> {
  log.info("Generating 5-color extended page", {
    event: "five_color_extended_page_generation_started", color_count: 1444, layer_count: 6,
  });
  const baseStacks = Array.from({ length: 1024 }, (_, i) => base4Digits(i));
  const extendedStacks = selectExtended1444Colors(baseStacks);
  const pageLayout = resolveExtractionPageLayout("5-Color Extended", 2468, { page: "Page 2" });
  const localLayout = localizePageLayout(pageLayout, 1444);
  const totalDim = pageLayout.physical_rows;
  const margin = 5.0;
  const boardW = margin * 2 + totalDim * blockSizeMm + (totalDim - 1) * gapMm;
  const pixelsPerBlock = Math.max(1, pyInt(blockSizeMm / PrinterConfig.NOZZLE_WIDTH));
  const pixelsGap = Math.max(1, pyInt(gapMm / PrinterConfig.NOZZLE_WIDTH));
  const step = pixelsPerBlock + pixelsGap;
  const voxelW = totalDim * step;
  const voxelH = totalDim * step;
  const colorLayers = 6;
  const matrix = fullMatrix(colorLayers + resolveBackingLayers(backingThicknessMm), voxelH, voxelW, 0);
  for (let index = 0; index < 1444; index++) {
    const stack = extendedStacks[index]!;
    const cell = cellForRowIndex(localLayout, index);
    for (let z = 0; z < colorLayers; z++) {
      const materialId = stack[z]!;
      if (materialId < 5) {
        fillBlock(matrix, z, cell.physical_row * step, cell.physical_col * step, pixelsPerBlock, materialId);
      }
    }
  }
  // TL=Blue, TR=Red (page 2 ID), BR=Black, BL=Yellow, only on the viewing surface.
  const corners: [number, number, number][] = [
    [0, 0, 3], [0, totalDim - 1, 1], [totalDim - 1, totalDim - 1, 4], [totalDim - 1, 0, 2],
  ];
  for (const [r, c, materialId] of corners) fillBlock(matrix, 0, r * step, c * step, pixelsPerBlock, materialId);
  const scene = new Scene();
  addMaterialMeshes(
    scene, matrix, previewEntries(previewColors).map(([id]) => id), previewColors, slotNames, voxelH, voxelW,
  );
  const output = await exportBoard(
    scene, generateCalibrationFilename("5-Color Extended", "Page2"), slotNames, previewColors, "5-Color Extended",
    device,
  );
  const previews = generateLayerPreviews(matrix, previewColors, voxelH, voxelW, colorLayers);
  await Stats.increment("calibrations");
  return [output, previews, `✅ 5-Color Extended Page 2 (1444 colors) 生成完毕 | 尺寸：${formatFixed(boardW, 1)}mm`];
}

/** `generate_5color_extended_batch_zip`: both pages in a ZIP; page 1 is generated once more for the preview. */
export async function generate5colorExtendedBatchZip(
  blockSizeMm = 5.0, gapMm = 0.8, backingThicknessMm: number | null = null, device: ExportDevice = {},
): Promise<CalibrationResult> {
  const [f1] = await generate5colorExtendedBoard(blockSizeMm, gapMm, 0, backingThicknessMm, device);
  const [f2] = await generate5colorExtendedBoard(blockSizeMm, gapMm, 1, backingThicknessMm, device);
  if (!f1 || !f2) return [null, null, "❌ Generation failed"];
  const zip = await writeKitZip(generateCalibrationFilename("5-Color Extended", "Kit", ".zip"), [f1, f2]);
  // Show Page 1 as preview
  const [, prev] = await generate5colorExtendedBoard(blockSizeMm, gapMm, 0, backingThicknessMm, device);
  return [zip, prev, "✅ 5-Color Extended Kit (Page 1 & 2) Generated!"];
}
