// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/recipe_swatch.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Recipe Swatch 3MF Generator: one coloured swatch block per recipe, laid out in a grid with white grid lines
// connecting blocks (like a calibration card), and a legend image mapping grid positions to recipes.
//
// Differences from the server version:
// - The legend always uses ImageFont.load_default(). Upstream first tries `ImageFont.truetype("arial.ttf")` and
//   uses load_default() only when that fails; with Arial installed (common on macOS and Windows) the original
//   legend has another font. This only changes the legend PNG, not the 3MF.
// - The 3MF is a storage path (MODELS_DIR does not exist here); the file name upstream would give it is returned
//   as a fourth value, for the download.
import { getLogger } from "../api/structured_logging";
import { IndexError, OSError, PyTypeError, RuntimeError, ValueError } from "../engine/errors";
import { PrinterConfig } from "../config/printer_config";
import { ImageDraw } from "../lib/pillow_draw";
import { Image } from "../lib/pillow_image";
import { pyInt, pyRepr } from "../lib/py_builtins";
import { PyFloat } from "../lib/python_json";
import { Scene, Trimesh } from "../lib/trimesh";
import { applyTransform, concatenate } from "../lib/trimesh_ops";
import { exportSceneWithBambuMetadata } from "../utils/bambu_3mf_writer";
import { initImageCodec } from "../wasm/imagecodec";

const log = getLogger("core.recipe_swatch");

export const GRID_MATERIAL_NAME = "White";
export const GRID_MATERIAL_HEX = "#FFFFFF";

/** Single recipe to render as a swatch block. */
export interface RecipeSwatchItem {
  /** 5- or 6-element color index sequence. */
  selected_indices: number[];
  /** Blended result hex color. */
  result_hex: string;
  /** Name of each base color by index. */
  base_color_names: string[];
  /** Hex of each base color by index. */
  base_color_hexes: string[];
  /** Explicit material types by base color index (null where the source has none). */
  material_types?: (string | null)[] | null;
}

export type RGB = [number, number, number];

/** Python `list[index]`, also with negative indices. */
function pyAt<T>(list: readonly T[], index: number): T {
  const position = index < 0 ? index + list.length : index;
  if (position < 0 || position >= list.length) throw new IndexError("list index out of range");
  return list[position]!;
}

/** Convert '#RRGGBB' to (R, G, B). */
export function hexToRgb(hexColor: string): RGB {
  const h = [...hexColor.replace(/^#+/, "")];
  const part = (start: number) => Number(pyInt(h.slice(start, start + 2).join(""), 16));
  return [part(0), part(2), part(4)];
}

const BOX_FACES = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];

/** Create an axis-aligned box trimesh. */
export function buildBoxMesh(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Trimesh {
  const vertices = Float64Array.of(
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
    x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
  );
  return new Trimesh(vertices, Int32Array.from(BOX_FACES));
}

// ---------------------------------------------------------------------------
// Preview / Legend Image
// ---------------------------------------------------------------------------

/** Generate a color-legend image mapping grid positions to recipes. Needs `initImageCodec()`. */
function generateLegendImage(recipes: readonly RecipeSwatchItem[], cols: number, rows: number): Image {
  const cellW = 200;
  const cellH = 100;
  const pad = 12;
  const imgW = cols * cellW + (cols + 1) * pad;
  const imgH = rows * cellH + (rows + 1) * pad;

  const img = Image.new("RGB", imgW, imgH, [245, 245, 245]);
  const draw = new ImageDraw(img);

  recipes.forEach((recipe, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    const x0 = pad + c * (cellW + pad);
    const y0 = pad + r * (cellH + pad);

    draw.roundedRectangle([x0, y0, x0 + cellW, y0 + cellH], 6, { fill: [255, 255, 255], outline: [200, 200, 200] });

    const swatchSize = 40;
    const sx = x0 + 8;
    const sy = y0 + Math.floor((cellH - swatchSize) / 2);
    draw.roundedRectangle([sx, sy, sx + swatchSize, sy + swatchSize], 4, {
      fill: hexToRgb(recipe.result_hex), outline: [180, 180, 180],
    });

    const tx = sx + swatchSize + 10;
    let ty = y0 + 8;
    draw.text(tx, ty, `[${r + 1},${c + 1}]`, [100, 100, 100]);
    ty += 20;
    draw.text(tx, ty, recipe.result_hex, [60, 60, 60]);
    ty += 16;

    const layerNames = recipe.selected_indices.map((si) =>
      si < recipe.base_color_names.length ? [...pyAt(recipe.base_color_names, si)].slice(0, 4).join("") : "?");
    draw.text(tx, ty, layerNames.join(" > "), [120, 120, 120]);

    const dotY = y0 + cellH - 16;
    const dotR = 5;
    recipe.selected_indices.forEach((si, li) => {
      const dotColor = si < recipe.base_color_hexes.length ? hexToRgb(pyAt(recipe.base_color_hexes, si)) : [128, 128, 128];
      const dx = tx + li * (dotR * 2 + 4);
      draw.ellipse([dx, dotY, dx + dotR * 2, dotY + dotR * 2], { fill: dotColor, outline: [180, 180, 180] });
    });
  });
  return img;
}

// ---------------------------------------------------------------------------
// 3MF Generation
// ---------------------------------------------------------------------------

export type MaterialMeshes = Map<string, Trimesh[]>;

/** Add white grid frame: base plate + grid walls between cells. */
export function addWhiteGrid(
  meshes: MaterialMeshes, rows: number, cols: number, blockSizeMm: number, gapMm: number, boardW: number,
  boardH: number, zBase: number, zTop: number, backingZ0: number, backingZ1: number,
): void {
  const white = meshes.get(GRID_MATERIAL_NAME)!;
  white.push(buildBoxMesh(0, 0, backingZ0, boardW, boardH, backingZ1));
  for (let r = 0; r < rows + 1; r += 1) {
    const barY = r * (blockSizeMm + gapMm);
    white.push(buildBoxMesh(0, barY, zBase, boardW, barY + gapMm, zTop));
  }
  for (let c = 0; c < cols + 1; c += 1) {
    const barX = c * (blockSizeMm + gapMm);
    white.push(buildBoxMesh(barX, 0, zBase, barX + gapMm, boardH, zTop));
  }
}

/** Fill unused grid cells with white blocks so nothing floats. */
export function fillEmptyCellsWhite(
  meshes: MaterialMeshes, nRecipes: number, totalCells: number, cols: number, blockSizeMm: number, gapMm: number,
  z0: number, z1: number,
): void {
  for (let cellIdx = nRecipes; cellIdx < totalCells; cellIdx += 1) {
    const c = cellIdx % cols;
    const r = Math.floor(cellIdx / cols);
    const cx = gapMm + c * (blockSizeMm + gapMm);
    const cy = gapMm + r * (blockSizeMm + gapMm);
    meshes.get(GRID_MATERIAL_NAME)!.push(buildBoxMesh(cx, cy, z0, cx + blockSizeMm, cy + blockSizeMm, z1));
  }
}

/** Stack color layers per recipe in grid cells; `reverse` inverts the layer order (double-sided top). */
function addColorLayers(
  meshes: MaterialMeshes, recipes: readonly RecipeSwatchItem[], cols: number, blockSizeMm: number, gapMm: number,
  layerH: number, zStart: number, numLayers: number, reverse = false,
): void {
  recipes.forEach((recipe, recipeIdx) => {
    const c = recipeIdx % cols;
    const r = Math.floor(recipeIdx / cols);
    const cellX = gapMm + c * (blockSizeMm + gapMm);
    const cellY = gapMm + r * (blockSizeMm + gapMm);
    recipe.selected_indices.forEach((colorIdx, layerI) => {
      if (colorIdx >= recipe.base_color_names.length) return;
      const colorName = pyAt(recipe.base_color_names, colorIdx);
      const invI = reverse ? numLayers - 1 - layerI : layerI;
      const zBot = zStart + invI * layerH;
      const zTop = zBot + layerH;
      meshes.get(colorName)!.push(buildBoxMesh(cellX, cellY, zBot, cellX + blockSizeMm, cellY + blockSizeMm, zTop));
    });
  });
}

export interface RecipeSwatchOptions {
  blockSizeMm?: number;
  gapMm?: number;
  /** Columns per row; 0 = auto (ceil(sqrt(n))). */
  cols?: number;
  /** "Single-sided" / "Double-sided" (or the Chinese labels). */
  structureMode?: string;
  printerId?: string;
  slicer?: string;
  nozzleSize?: string;
  deviceProfileId?: string | null;
  buildPlateId?: string | null;
}

/** `time.strftime("%Y%m%d_%H%M%S")` in local time. */
export function timestamp(now = new Date()): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}_`
    + `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** Python `f"{value:.1f}"` for the log text. */
export const oneDecimal = (value: number) => value.toFixed(1);

/**
 * Generate a 3MF file with colored swatch blocks for recipe verification.
 *
 * - Single-sided: color layers at the bottom (Z = 0), white backing on top; an X-mirror makes the image right when
 *   the card is flipped.
 * - Double-sided: color layers on both sides of a central white backing.
 *
 * Returns (storage path, legend image, status message, download file name).
 */
export async function generateRecipeSwatch(
  recipes: readonly RecipeSwatchItem[], options: RecipeSwatchOptions = {},
): Promise<[string | null, Image | null, string, string | null]> {
  const {
    blockSizeMm = 15.0, gapMm = 2.0, structureMode = "Single-sided", printerId = "bambu-h2d",
    slicer = "BambuStudio", nozzleSize = "0.4", deviceProfileId = null, buildPlateId = null,
  } = options;
  let cols = options.cols ?? 0;
  if (recipes.length === 0) return [null, null, "No recipes provided", null];

  const layerH = PrinterConfig.LAYER_HEIGHT;
  const colorLayers = Math.max(PrinterConfig.COLOR_LAYERS, Math.max(...recipes.map((r) => r.selected_indices.length)));
  const backingMm = PrinterConfig.BACKING_MM;
  const backingLayers = Math.trunc(backingMm / layerH);
  const colorH = colorLayers * layerH;
  const backingH = backingLayers * layerH;

  const isDouble = structureMode.includes("双面") || structureMode.includes("Double");

  // --- Material palette ---
  const materialMap = new Map<string, RGB>([[GRID_MATERIAL_NAME, hexToRgb(GRID_MATERIAL_HEX)]]);
  const materialTypes = new Map<string, string | null>([[GRID_MATERIAL_NAME, "PLA Basic"]]);
  for (const recipe of recipes) {
    for (const idx of recipe.selected_indices) {
      if (idx < recipe.base_color_names.length) {
        const name = pyAt(recipe.base_color_names, idx);
        const types = recipe.material_types ?? null;
        materialTypes.set(name, types !== null && idx < types.length ? pyAt(types, idx) : null);
        const hexC = idx < recipe.base_color_hexes.length ? pyAt(recipe.base_color_hexes, idx) : "#808080";
        if (!materialMap.has(name)) materialMap.set(name, hexToRgb(hexC));
      }
    }
  }

  const slotNames = [...materialMap.keys()];
  const previewColors = new Map(slotNames.map((name, i) => [i, [...materialMap.get(name)!, 255]]));
  const slotIndexOf = new Map(slotNames.map((name, i) => [name, i]));

  // --- Grid layout ---
  const n = recipes.length;
  cols = cols <= 0 ? Math.min(n, Math.max(1, Math.ceil(Math.sqrt(n)))) : Math.min(cols, n);
  const rows = Math.ceil(n / cols);
  const totalCells = rows * cols;

  const boardW = gapMm + cols * (blockSizeMm + gapMm);
  const boardH = gapMm + rows * (blockSizeMm + gapMm);

  const modeLabel = isDouble ? "double-sided" : "single-sided";
  log.info(
    `Generating ${n} swatches in ${rows}x${cols} grid, block=${pyRepr(new PyFloat(blockSizeMm))}mm, `
    + `gap=${pyRepr(new PyFloat(gapMm))}mm, mode=${modeLabel}, board=${oneDecimal(boardW)}x${oneDecimal(boardH)}mm`,
  );

  // --- Build meshes ---
  const meshes: MaterialMeshes = new Map(slotNames.map((name) => [name, []]));
  if (isDouble) {
    const zTotal = 2 * colorH + backingH;
    addWhiteGrid(meshes, rows, cols, blockSizeMm, gapMm, boardW, boardH, 0, zTotal, colorH, colorH + backingH);
    fillEmptyCellsWhite(meshes, n, totalCells, cols, blockSizeMm, gapMm, 0, colorH);
    fillEmptyCellsWhite(meshes, n, totalCells, cols, blockSizeMm, gapMm, colorH + backingH, zTotal);
    addColorLayers(meshes, recipes, cols, blockSizeMm, gapMm, layerH, 0, colorLayers, false);
    addColorLayers(meshes, recipes, cols, blockSizeMm, gapMm, layerH, colorH + backingH, colorLayers, true);
  } else {
    const zTotal = colorH + backingH;
    addWhiteGrid(meshes, rows, cols, blockSizeMm, gapMm, boardW, boardH, 0, zTotal, colorH, zTotal);
    fillEmptyCellsWhite(meshes, n, totalCells, cols, blockSizeMm, gapMm, 0, colorH);
    addColorLayers(meshes, recipes, cols, blockSizeMm, gapMm, layerH, 0, colorLayers, false);
  }

  // --- Assemble scene ---
  const scene = new Scene();
  const validSlotNames: string[] = [];
  for (const matName of slotNames) {
    const boxes = meshes.get(matName)!;
    if (boxes.length === 0) continue;
    const merged = concatenate(boxes);
    merged.visual.faceColors = previewColors.get(slotIndexOf.get(matName)!)!;
    merged.metadata.name = matName;
    scene.addGeometry(merged, matName, matName);
    validSlotNames.push(matName);
  }
  if (validSlotNames.length === 0) return [null, null, "No valid meshes generated", null];

  // Single-sided: X-mirror so the viewing face (bottom) appears correct when the card is flipped.
  if (!isDouble) {
    const mirror = [-1, 0, 0, boardW, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (const [geomName, mesh] of scene.geometry) {
      const mirrored = applyTransform(mesh, mirror);
      mirrored.visual = mesh.visual.copy(mirrored);
      scene.geometry.set(geomName, mirrored);
    }
  }

  // --- Export 3MF ---
  const outputFilename = `RecipeSwatch_${n}x_${timestamp()}.3mf`;
  let outputPath: string;
  try {
    // No source image: the cover is the silent placeholder.
    outputPath = await exportSceneWithBambuMetadata({
      scene,
      outputPath: outputFilename,
      slotNames: validSlotNames,
      materialTypes: new Map(validSlotNames.map((name) => [name, materialTypes.get(name)!])),
      previewColors,
      settings: {
        layer_height: pyRepr(new PyFloat(layerH)),
        initial_layer_height: pyRepr(new PyFloat(layerH)),
        wall_loops: "1",
        top_shell_layers: "0",
        bottom_shell_layers: "1",
        bottom_surface_pattern: "monotonicline",
        elefant_foot_compensation: "0",
        sparse_infill_density: "100%",
        sparse_infill_pattern: "zig-zag",
      },
      colorMode: "Merged",
      printerId,
      slicer,
      nozzleSize,
      deviceProfileId,
      buildPlateId,
      coverSource: null,
    });
  } catch (error) {
    if (!(error instanceof ValueError || error instanceof PyTypeError || error instanceof RuntimeError
      || error instanceof OSError)) {
      throw error;
    }
    log.error(`Export failed: ${error.message}`, { error });
    return [null, null, `3MF export failed: ${error.message}`, null];
  }

  // --- Generate legend image ---
  await initImageCodec();
  const legendImg = generateLegendImage(recipes, cols, rows);

  log.info(`Exported: ${outputFilename}`);
  return [outputPath, legendImg, `Generated ${n} recipe swatch(es)`, outputFilename];
}
