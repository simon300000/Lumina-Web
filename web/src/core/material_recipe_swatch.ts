// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_recipe_swatch.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Material-Archive Recipe Swatch 3MF Generator: one coloured swatch block per material-archive recipe, laid out in
// a grid with white grid lines, and a legend image mapping grid positions to recipe details. Mirrors
// core/recipe_swatch but works with material names and variable layer counts instead of fixed 5-layer recipes.
//
// Differences from the server version (the same as core/recipe_swatch.ts):
// - The legend always uses ImageFont.load_default(). Upstream first tries `ImageFont.truetype("arial.ttf")` and
//   uses load_default() only when that fails; with Arial installed (common on macOS and Windows) the original
//   legend has another font. This only changes the legend PNG, not the 3MF.
// - The 3MF is a storage path (MODELS_DIR does not exist here); the file name upstream would give it is returned
//   as a fourth value, for the download.
import { getLogger } from "../api/structured_logging";
import { IndexError, OSError, PyTypeError, RuntimeError, ValueError, ZeroDivisionError } from "../engine/errors";
import { PrinterConfig } from "../config/printer_config";
import { ImageDraw } from "../lib/pillow_draw";
import { Image } from "../lib/pillow_image";
import { pyRepr } from "../lib/py_builtins";
import { PyFloat } from "../lib/python_json";
import { Scene } from "../lib/trimesh";
import { applyTransform, concatenate } from "../lib/trimesh_ops";
import { exportSceneWithBambuMetadata } from "../utils/bambu_3mf_writer";
import { initImageCodec } from "../wasm/imagecodec";
import {
  GRID_MATERIAL_HEX, GRID_MATERIAL_NAME, type MaterialMeshes, type RGB, addWhiteGrid, buildBoxMesh,
  fillEmptyCellsWhite, hexToRgb, oneDecimal, timestamp,
} from "./recipe_swatch";

const log = getLogger("core.material_recipe_swatch");

/** Single material-archive recipe to render as a swatch block. */
export interface MaterialRecipeSwatchItem {
  /** Material directory names in stacking order. */
  directory_names: string[];
  /** User-facing names matching `directory_names` (index 0 is the substrate side). */
  material_names: string[];
  /** Hex colors matching `directory_names`. */
  material_hexes: string[];
  /** Predicted blended hex color. */
  result_hex: string;
  /** Per-layer thickness (mm); default 0.08. */
  layer_height_mm?: number;
  /** Substrate identifier; default "white". */
  substrate?: string;
  /** Explicit archive material types matching each layer (null where missing). */
  material_types?: (string | null)[] | null;
}

const layerHeightOf = (recipe: MaterialRecipeSwatchItem): number => recipe.layer_height_mm ?? 0.08;

// ---------------------------------------------------------------------------
// Legend image
// ---------------------------------------------------------------------------

/** Generate a legend image mapping grid positions to material recipes. Needs `initImageCodec()`. */
function generateLegendImage(recipes: readonly MaterialRecipeSwatchItem[], cols: number, rows: number): Image {
  const cellW = 220;
  const cellH = 110;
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

    const layerNames = [...recipe.material_names].reverse().map((name) => [...name].slice(0, 6).join(""));
    const recipeText = layerNames.length <= 6
      ? layerNames.join(" > ")
      : `${layerNames.slice(0, 5).join(" > ")} +${layerNames.length - 5}`;
    draw.text(tx, ty, recipeText, [120, 120, 120]);

    const dotY = y0 + cellH - 16;
    const dotR = 5;
    // Dots in visible→substrate order, as the in-app list (`material_hexes` is substrate-first).
    const orderedHexes = [...recipe.material_hexes].reverse();
    const maxDots = Math.min(orderedHexes.length, 10);
    for (let li = 0; li < maxDots; li += 1) {
      let dotColor: RGB;
      try {
        dotColor = hexToRgb(orderedHexes[li]!);
      } catch (error) {
        if (!(error instanceof ValueError || error instanceof IndexError)) throw error;
        dotColor = [128, 128, 128];
      }
      const dx = tx + li * (dotR * 2 + 4);
      draw.ellipse([dx, dotY, dx + dotR * 2, dotY + dotR * 2], { fill: dotColor, outline: [180, 180, 180] });
    }
  });
  return img;
}

// ---------------------------------------------------------------------------
// 3MF generation
// ---------------------------------------------------------------------------

/**
 * Stack per-recipe variable-length color layers in grid cells. `material_names[0]` is the substrate side; by
 * default the last (viewer-facing) layer is placed at z = 0, which is the visible face after the X-mirror flip.
 * `reverse` inverts that mapping.
 */
function addMaterialColorLayers(
  meshes: MaterialMeshes, recipes: readonly MaterialRecipeSwatchItem[], cols: number, blockSizeMm: number,
  gapMm: number, reverse = false,
): void {
  recipes.forEach((recipe, recipeIdx) => {
    const c = recipeIdx % cols;
    const r = Math.floor(recipeIdx / cols);
    const cellX = gapMm + c * (blockSizeMm + gapMm);
    const cellY = gapMm + r * (blockSizeMm + gapMm);
    const layerH = layerHeightOf(recipe);
    const numLayers = recipe.material_names.length;
    recipe.material_names.forEach((matName, layerI) => {
      const invI = reverse ? layerI : numLayers - 1 - layerI;
      const zBot = invI * layerH;
      const zTop = zBot + layerH;
      meshes.get(matName)!.push(buildBoxMesh(cellX, cellY, zBot, cellX + blockSizeMm, cellY + blockSizeMm, zTop));
    });
  });
}

export interface MaterialRecipeSwatchOptions {
  blockSizeMm?: number;
  gapMm?: number;
  /** Columns per row; 0 = auto. */
  cols?: number;
  /** "Single-sided" / "Double-sided" (or the Chinese label). */
  structureMode?: string;
  printerId?: string;
  slicer?: string;
  nozzleSize?: string;
  deviceProfileId?: string | null;
  buildPlateId?: string | null;
  /** "up" prints a single-sided swatch with the colours on top. */
  faceOrientation?: "down" | "up" | null;
}

/**
 * Generate a 3MF with colored swatch blocks for material-archive recipes. Each recipe can have a variable number
 * of layers, identified by material name.
 *
 * Returns (storage path, legend image, status message, download file name).
 */
export async function generateMaterialRecipeSwatch(
  recipes: readonly MaterialRecipeSwatchItem[], options: MaterialRecipeSwatchOptions = {},
): Promise<[string | null, Image | null, string, string | null]> {
  const {
    blockSizeMm = 15.0, gapMm = 2.0, structureMode = "Single-sided", printerId = "bambu-h2d",
    slicer = "BambuStudio", nozzleSize = "0.4", deviceProfileId = null, buildPlateId = null,
    faceOrientation = null,
  } = options;
  let cols = options.cols ?? 0;
  if (recipes.length === 0) return [null, null, "No recipes provided", null];

  // Use the max layer count across all recipes to determine color height.
  const maxLayers = Math.max(...recipes.map((r) => r.material_names.length));
  const layerH = layerHeightOf(recipes[0]!);
  const backingMm = PrinterConfig.BACKING_MM;
  if (layerH === 0) throw new ZeroDivisionError("float division by zero");
  const backingLayers = Math.trunc(backingMm / layerH);
  const colorH = maxLayers * layerH;
  const backingH = backingLayers * layerH;

  const isDouble = structureMode.includes("Double") || structureMode.includes("双面");

  // --- Material palette ---
  const materialMap = new Map<string, RGB>([[GRID_MATERIAL_NAME, hexToRgb(GRID_MATERIAL_HEX)]]);
  const materialTypes = new Map<string, string | null>([[GRID_MATERIAL_NAME, "PLA Basic"]]);
  for (const recipe of recipes) {
    recipe.material_names.forEach((matName, i) => {
      const types = recipe.material_types ?? null;
      materialTypes.set(matName, types !== null && i < types.length ? types[i]! : null);
      if (!materialMap.has(matName)) {
        const hexC = i < recipe.material_hexes.length ? recipe.material_hexes[i]! : "#808080";
        materialMap.set(matName, hexToRgb(hexC));
      }
    });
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
    `Generating ${n} material swatches in ${rows}x${cols} grid, block=${pyRepr(new PyFloat(blockSizeMm))}mm, `
    + `gap=${pyRepr(new PyFloat(gapMm))}mm, mode=${modeLabel}, board=${oneDecimal(boardW)}x${oneDecimal(boardH)}mm`,
  );

  // --- Build meshes ---
  const meshes: MaterialMeshes = new Map(slotNames.map((name) => [name, []]));
  if (isDouble) {
    const zTotal = 2 * colorH + backingH;
    addWhiteGrid(meshes, rows, cols, blockSizeMm, gapMm, boardW, boardH, 0, zTotal, colorH, colorH + backingH);
    fillEmptyCellsWhite(meshes, n, totalCells, cols, blockSizeMm, gapMm, 0, colorH);
    fillEmptyCellsWhite(meshes, n, totalCells, cols, blockSizeMm, gapMm, colorH + backingH, zTotal);
    addMaterialColorLayers(meshes, recipes, cols, blockSizeMm, gapMm, false);
    // Top side mirrors the bottom: index 0 nearest the central backing, the last layer at the outermost z.
    recipes.forEach((recipe, recipeIdx) => {
      const c = recipeIdx % cols;
      const r = Math.floor(recipeIdx / cols);
      const cellX = gapMm + c * (blockSizeMm + gapMm);
      const cellY = gapMm + r * (blockSizeMm + gapMm);
      const lh = layerHeightOf(recipe);
      recipe.material_names.forEach((matName, layerI) => {
        const zBot = colorH + backingH + layerI * lh;
        const zTop = zBot + lh;
        meshes.get(matName)!.push(buildBoxMesh(cellX, cellY, zBot, cellX + blockSizeMm, cellY + blockSizeMm, zTop));
      });
    });
  } else {
    const zTotal = colorH + backingH;
    addWhiteGrid(meshes, rows, cols, blockSizeMm, gapMm, boardW, boardH, 0, zTotal, colorH, zTotal);
    fillEmptyCellsWhite(meshes, n, totalCells, cols, blockSizeMm, gapMm, 0, colorH);
    addMaterialColorLayers(meshes, recipes, cols, blockSizeMm, gapMm, false);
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

  const faceUp = !isDouble && faceOrientation === "up";
  if (!isDouble) {
    const mirror = faceUp
      ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, colorH + backingH, 0, 0, 0, 1]
      : [-1, 0, 0, boardW, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (const [geomName, mesh] of scene.geometry) {
      const mirrored = applyTransform(mesh, mirror);
      mirrored.visual = mesh.visual.copy(mirrored);
      scene.geometry.set(geomName, mirrored);
    }
  }

  // --- Export 3MF ---
  const outputFilename = `MaterialRecipeSwatch_${n}x_${timestamp()}.3mf`;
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
        top_shell_layers: faceUp ? "1" : "0",
        ...(faceUp ? { top_surface_pattern: "monotonicline" } : {}),
        bottom_shell_layers: "1",
        bottom_surface_pattern: "monotonicline",
        elefant_foot_compensation: "0",
        sparse_infill_density: "100%",
        sparse_infill_pattern: "zig-zag",
      },
      colorMode: "Merged",
      faceOrientation: isDouble ? "double" : faceUp ? "up" : "down",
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

  await initImageCodec();
  const legendImg = generateLegendImage(recipes, cols, rows);

  log.info(`Exported material recipe swatch: ${outputFilename}`);
  return [outputPath, legendImg, `Generated ${n} material recipe swatch(es)`, outputFilename];
}
