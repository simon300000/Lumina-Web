// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/print_layers.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Physical layer heights shared by conversion, preview, and 3MF export. */

import { formatNativeNozzleSize } from "../config/printers.ts";
import { PyTypeError, ValueError } from "../engine/errors.ts";
import {
  formatGeneral,
  isClose,
  pyBool,
  pyFloatValue,
  pyIntNumber,
  pyRound,
  pyRoundInt,
  pyStr,
} from "../lib/py_builtins.ts";
import {
  normalizeBackingInfillDensityPercent,
  resolveEffectiveBackingInfillDensityPercent,
} from "./backing_infill.ts";
import { isFiveColorExtendedMode } from "./color_modes.ts";

export const FRIDGE_MAGNET_SHELL_THICKNESS_MM = 0.4;

const LAYER_HEIGHT_GRID_MM = 0.02;
export const MAX_LAYER_HEIGHT_NOZZLE_RATIO = 0.7;
export const MIN_BACKING_THICKNESS_MM = 0.2;
export const MIN_COATING_HEIGHT_MM = 0.04;
export const MAX_COATING_HEIGHT_MM = 0.2;
export const COATING_HEIGHT_STEP_MM = 0.02;

/** `PrinterConfig.LAYER_HEIGHT`. */
export const DEFAULT_LAYER_HEIGHT = 0.08;

/** Python's `float(value)`, or null where it raises TypeError or ValueError. */
function toFloat(value: unknown): number | null {
  try {
    return pyFloatValue(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
}

/** Quantize the backing on the active print grid, with ties to even. */
export function backingLayers(thicknessMm: number, pitch: number): number {
  // round() of a Python float
  if (Number.isNaN(thicknessMm / pitch)) throw new ValueError("cannot convert float NaN to integer");
  const floorLayers =
    thicknessMm >= MIN_BACKING_THICKNESS_MM - 1e-9 ? Math.ceil(MIN_BACKING_THICKNESS_MM / pitch - 1e-9) : 1;
  return Math.max(floorLayers, pyRoundInt(thicknessMm / pitch));
}

/** Resolve physical backing thickness in mm on the active print grid. */
export function backingThicknessMm(thicknessMm: number, pitch: number): number {
  if (thicknessMm <= 0) return 0.0;
  return pyRound(backingLayers(thicknessMm, pitch) * pitch, 8);
}

/**
 * Round heights up, allowing one ULP at the heightmap's source precision. A Float32Array is divided and
 * stepped in float32, as NumPy does; everything else is float64. Multiplying by 1 - 2^-53 (or 1 - 2^-24)
 * gives `np.nextafter(ratio, 0)` for every normal number.
 */
export function reliefLayerCounts(heightsMm: Float32Array | Float64Array | readonly number[], pitch: number): Int32Array {
  const result = new Int32Array(heightsMm.length);
  if (heightsMm instanceof Float32Array) {
    const divisor = Math.fround(pitch);
    for (let index = 0; index < result.length; index += 1) {
      result[index] = Math.ceil(Math.fround(Math.fround(heightsMm[index]! / divisor) * (1 - 2 ** -24)));
    }
  } else {
    for (let index = 0; index < result.length; index += 1) {
      result[index] = Math.ceil((heightsMm[index]! / pitch) * (1 - 2 ** -53));
    }
  }
  return result;
}

/** Return a safe coarse height that ends exactly at the backing boundary. */
export function compatibleBackingLayerHeightMm(options: {
  baseHeightMm: number;
  nozzleMm: number;
  fineLayerHeightMm: number;
  fixedFirstLayerHeightMm?: number;
  /** Z planes inside the backing (magnet cavities) that must fall on a layer boundary. */
  backingPlanesMm?: readonly number[];
  minLayerHeightMm?: number | null;
  maxLayerHeightMm?: number | null;
}): number | null {
  const baseHeight = options.baseHeightMm;
  const nozzle = options.nozzleMm;
  const fineLayerHeight = options.fineLayerHeightMm;
  const fixedFirstLayerHeight = options.fixedFirstLayerHeightMm ?? 0.0;
  if (![baseHeight, nozzle, fineLayerHeight, fixedFirstLayerHeight].every(Number.isFinite)) return null;
  if (
    baseHeight <= 0 || nozzle <= 0 || fineLayerHeight < 0 || fixedFirstLayerHeight < 0 ||
    fixedFirstLayerHeight >= baseHeight
  ) {
    return null;
  }

  const baseTicks = pyRoundInt(baseHeight / LAYER_HEIGHT_GRID_MM);
  const fixedFirstLayerTicks = pyRoundInt(fixedFirstLayerHeight / LAYER_HEIGHT_GRID_MM);
  if (baseTicks <= 0) return null;
  if (Math.abs(baseHeight - baseTicks * LAYER_HEIGHT_GRID_MM) > 1e-9) return null;
  if (Math.abs(fixedFirstLayerHeight - fixedFirstLayerTicks * LAYER_HEIGHT_GRID_MM) > 1e-9) return null;

  const adjustableTicks = baseTicks - fixedFirstLayerTicks;
  const minimumAdjustableLayers = fixedFirstLayerTicks ? 1 : 2;

  let lowerBound = fineLayerHeight;
  if (options.minLayerHeightMm != null) {
    const minimum = options.minLayerHeightMm;
    if (!Number.isFinite(minimum) || minimum <= 0) return null;
    lowerBound = Math.max(lowerBound, minimum - 1e-9);
  }
  let upperBound = nozzle * MAX_LAYER_HEIGHT_NOZZLE_RATIO;
  if (options.maxLayerHeightMm != null) {
    const maximum = options.maxLayerHeightMm;
    if (!Number.isFinite(maximum) || maximum <= 0) return null;
    upperBound = Math.min(upperBound, maximum);
  }
  if (upperBound <= fineLayerHeight) return null;

  const planes = (options.backingPlanesMm ?? []).filter((z) => 0 < z && z < baseHeight);
  const nominalTicks = (nozzle * 0.5) / LAYER_HEIGHT_GRID_MM;
  let selectedTicks: number | null = null;
  let selectedDistance = Infinity;
  const last = Math.floor(adjustableTicks / minimumAdjustableLayers);
  for (let ticks = 1; ticks <= last; ticks += 1) {
    if (adjustableTicks % ticks) continue;
    const candidate = ticks * LAYER_HEIGHT_GRID_MM;
    if (candidate <= fineLayerHeight + 1e-9) continue;
    if (candidate < lowerBound - 1e-9 || candidate > upperBound + 1e-9) continue;
    const missesPlane = planes.some((z) => {
      const height = z - fixedFirstLayerHeight;
      return z < fixedFirstLayerHeight - 1e-8 || !isClose(height, pyRoundInt(height / candidate) * candidate, 1e-8);
    });
    if (missesPlane) continue;
    // Equal distances keep the smaller number of ticks.
    const distance = Math.abs(ticks - nominalTicks);
    if (selectedTicks === null || distance < selectedDistance) {
      selectedTicks = ticks;
      selectedDistance = distance;
    }
  }
  return selectedTicks === null ? null : selectedTicks * LAYER_HEIGHT_GRID_MM;
}

export type PrintFace = "down" | "up" | "double";

export interface PrintStructure {
  readonly mode: string;
  readonly face: PrintFace;
}

/** Resolve physical structure before choosing meshes and backing protection depth. */
export function resolvePrintStructure(
  structureMode: unknown,
  colorMode: unknown,
  materialSource: unknown,
  options: {
    faceOrientation?: unknown;
    relief?: boolean;
    cloisonne?: boolean;
    fridgeMagnet?: boolean;
  } = {},
): PrintStructure {
  let mode = pyBool(structureMode) ? pyStr(structureMode) : "Single-sided";
  if (options.fridgeMagnet) mode = "Single-sided";
  if (options.cloisonne || isFiveColorExtendedMode(colorMode, materialSource)) return { mode: "单面", face: "up" };
  if (options.relief) return { mode, face: "up" };
  if (mode.includes("双面") || mode.includes("Double")) return { mode, face: "double" };
  return { mode, face: options.faceOrientation === "up" ? "up" : "down" };
}

export interface LayerHeightContext {
  layer_height_mm?: unknown;
  material_source?: unknown;
  material_layer_height_mm?: unknown;
}

/** Prefer the effective recipe layer height, including older archive contexts. */
export function resolveLayerHeightMm(ctx: LayerHeightContext): number {
  const values = [ctx.layer_height_mm];
  if (ctx.material_source === "material_archive") values.push(ctx.material_layer_height_mm);
  for (const raw of values) {
    const height = toFloat(raw);
    if (height !== null && Number.isFinite(height) && height > 0) return height;
  }
  return DEFAULT_LAYER_HEIGHT;
}

/** Line width of vector exports for a nozzle, as the slicer setting text. */
export function resolveVectorLineWidthMm(nozzleSize: unknown): string {
  const nozzleMm = toFloat(formatNativeNozzleSize(nozzleSize) || "0.4") ?? 0.4;
  return nozzleMm <= 0.25 ? "0.22" : "0.42";
}

/** Resolve the uniform slicer layer height for a surface display stack. */
export function resolveSurfaceDisplayLayerHeightMm(
  converterParams: object,
  options: { actualLayerHeightsMm?: unknown } = {},
): number {
  const params = converterParams as Record<string, unknown>;
  const rawSchedule = options.actualLayerHeightsMm ?? params.display_layer_heights_mm;
  if (rawSchedule !== null && rawSchedule !== undefined) {
    let schedule = isIterable(rawSchedule) ? [...rawSchedule].map(toFloat) : [null];
    if (schedule.includes(null)) throw new ValueError("Model-surface display layer heights are invalid.");
    if (schedule.length === 0 || schedule.some((value) => !Number.isFinite(value) || value! <= 0.0)) {
      throw new ValueError("Model-surface display layer heights must be positive and finite.");
    }
    if (pyBool(params.enable_coating) && schedule.length > 1) {
      const coatingHeightMm = resolveCoatingHeightMm(params.coating_height_mm);
      if (Math.abs(schedule.at(-1)! - coatingHeightMm) <= 1e-9) schedule = schedule.slice(0, -1);
    }
    const first = schedule[0]!;
    if (schedule.some((value) => Math.abs(value! - first) > 1e-9)) {
      throw new ValueError(
        "Model-surface non-uniform display layer heights require slicer range metadata support.",
      );
    }
    return first;
  }

  let rawHeight = params.layer_height_mm;
  if (params.material_source === "material_archive") rawHeight = params.material_layer_height_mm ?? rawHeight;
  const heightMm = toFloat(rawHeight ?? DEFAULT_LAYER_HEIGHT);
  if (heightMm === null) throw new ValueError("Model-surface display layer height must be a number.");
  if (!Number.isFinite(heightMm) || heightMm <= 0.0) {
    throw new ValueError("Model-surface display layer height must be positive and finite.");
  }
  return heightMm;
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof (value as Iterable<unknown>)[Symbol.iterator] === "function";
}

/** Snap the physical film to the 0.02 mm grid, independent of the recipe. */
export function resolveCoatingHeightMm(value: unknown): number {
  let height = toFloat(value) ?? DEFAULT_LAYER_HEIGHT;
  if (!Number.isFinite(height) || height <= 0) height = DEFAULT_LAYER_HEIGHT;
  const clamped = Math.min(MAX_COATING_HEIGHT_MM, Math.max(MIN_COATING_HEIGHT_MM, height));
  const ticks = Math.floor(clamped / COATING_HEIGHT_STEP_MM + 0.5);
  return pyRound(ticks * COATING_HEIGHT_STEP_MM, 10);
}

/** Round the protective shell and cavity up to whole physical layers. */
export function magnetLayerCounts(thicknessMm: number, layerHeightMm: number): [shell: number, cavity: number] {
  const shell = Math.max(1, Math.ceil(FRIDGE_MAGNET_SHELL_THICKNESS_MM / layerHeightMm - 1e-9));
  const cavity = Math.max(1, Math.ceil(thicknessMm / layerHeightMm - 1e-9));
  return [shell, cavity];
}

export interface FridgeMagnetDepth {
  readonly thickness_mm?: unknown;
}

/** `float(value or 0)` */
function floatOrZero(value: unknown): number {
  return pyBool(value) ? pyFloatValue(value) : 0.0;
}

/** Return the minimum backing thickness required after layer quantization. */
export function minimumMagnetBackingMm(
  fridgeMagnets: readonly FridgeMagnetDepth[] | null | undefined,
  options: { layerHeightMm?: number } = {},
): number {
  const layerHeightMm = options.layerHeightMm ?? DEFAULT_LAYER_HEIGHT;
  let requiredLayers = 0;
  for (const magnet of fridgeMagnets ?? []) {
    const thicknessMm = floatOrZero(magnet.thickness_mm);
    if (thicknessMm <= 0) continue;
    const [shellLayers, cavityLayers] = magnetLayerCounts(thicknessMm, layerHeightMm);
    requiredLayers = Math.max(requiredLayers, shellLayers + cavityLayers);
  }
  return pyRound(requiredLayers * layerHeightMm, 10);
}

export interface BackingProcess {
  readonly requestedDensity: number;
  readonly density: number;
  readonly layerModifier: boolean;
}

export function resolveBackingProcess(
  density: unknown,
  baseHeightMm: number,
  face: string,
  options: { relief: boolean; layerModifier: boolean },
): BackingProcess {
  const requestedDensity = normalizeBackingInfillDensityPercent(density);
  if (options.relief && requestedDensity < 100) {
    throw new ValueError("Sparse backing infill is not supported for variable-height relief exports.");
  }
  return {
    requestedDensity,
    density: resolveEffectiveBackingInfillDensityPercent(requestedDensity, { baseHeightMm, face }),
    layerModifier: options.layerModifier && !options.relief,
  };
}

/** Context keys that describe the meshes to the 3MF writers. */
export interface MeshMetadata {
  bambu_base_height_mm: number;
  bambu_color_height_mm: number;
  bambu_face_orientation: PrintFace;
  enable_base_layer_height_modifier: boolean;
}

export class ExportPlan {
  readonly layerHeightMm!: number;
  readonly initialLayerHeightMm!: number;
  readonly flatFaceUp!: boolean;
  readonly structure!: PrintStructure;
  readonly fiveColor!: boolean;
  readonly spacerThicknessMm!: number;
  readonly baseHeightMm!: number;
  readonly colorHeightMm!: number;
  readonly coatingHeightMm!: number;
  readonly relief!: boolean;
  readonly surface!: boolean;
  readonly splitBacking!: boolean;
  readonly backing!: BackingProcess;
  readonly backingPlanesMm!: readonly number[];

  constructor(fields: Omit<ExportPlan, "mirrorSingleSided" | "opticalLayers" | "layerSettings" | "meshMetadata">) {
    Object.assign(this, fields);
  }

  get mirrorSingleSided(): boolean {
    const { face, mode } = this.structure;
    return face === "down" && (mode.includes("Single") || mode.includes("单面"));
  }

  /** The exported planar optical layers for one viewing face. */
  get opticalLayers(): number {
    return Math.max(1, pyRoundInt(this.colorHeightMm / this.layerHeightMm));
  }

  layerSettings(options: { vectorLineWidth?: string | null } = {}): Record<string, string> {
    const settings: Record<string, string> = { layer_height: formatGeneral(this.layerHeightMm) };
    const vectorLineWidth = options.vectorLineWidth ?? null;
    if (!this.surface) {
      settings.initial_layer_height = formatGeneral(this.initialLayerHeightMm);
      if (vectorLineWidth !== null) {
        settings.line_width = vectorLineWidth;
        settings.initial_layer_line_width = vectorLineWidth;
      }
    } else if (this.coatingHeightMm > 0.0) {
      settings.initial_layer_height = formatGeneral(this.initialLayerHeightMm);
    }
    const { face } = this.structure;
    if (!this.relief && !this.surface && (face === "down" || face === "double" || this.flatFaceUp)) {
      const layers = String(this.opticalLayers);
      settings.infill_direction = "0";
      settings.internal_solid_infill_pattern = "monotonic";
      settings.bottom_shell_thickness = "0";
      settings.top_shell_thickness = "0";
      if (face !== "up") settings.bottom_shell_layers = layers;
      if (face !== "down") {
        settings.top_shell_layers = layers;
        settings.top_surface_pattern = "monotonicline";
      }
    }
    return settings;
  }

  meshMetadata(): MeshMetadata {
    return {
      bambu_base_height_mm: this.baseHeightMm,
      bambu_color_height_mm: this.colorHeightMm,
      bambu_face_orientation: this.structure.face,
      enable_base_layer_height_modifier: this.backing.layerModifier,
    };
  }
}

/**
 * Project request facts or measured mesh heights onto the same slicer settings. `source` is a request or
 * a conversion context, with the original snake_case keys. A key whose value is `undefined` is absent.
 */
export function resolveExportPlan(source: object): ExportPlan {
  const params = source as Record<string, unknown>;
  const flag = (key: string): boolean => pyBool(params[key]);
  const surface = flag("surface_overlay_enabled") || flag("surface_model_file_id");
  const layer = surface ? resolveSurfaceDisplayLayerHeightMm(params) : resolveLayerHeightMm(params);
  const materialSource = params.lut_name === "__material_archive__" ? "material_archive" : params.material_source;
  const fiveColor = isFiveColorExtendedMode(params.color_mode, materialSource);
  const cloisonne = flag("enable_cloisonne");
  const relief = flag("enable_relief") && !(surface || fiveColor || cloisonne);
  let structure = resolvePrintStructure(params.structure_mode, params.color_mode, materialSource, {
    relief,
    cloisonne,
    faceOrientation: surface ? null : params.face_orientation,
    fridgeMagnet: flag("enable_fridge_magnet"),
  });
  const measuredFace = params.bambu_face_orientation;
  if (measuredFace === "down" || measuredFace === "up" || measuredFace === "double") {
    structure = { mode: structure.mode, face: measuredFace };
  }
  const { face } = structure;
  const coating = flag("enable_coating") ? resolveCoatingHeightMm(params.coating_height_mm) : 0.0;
  const magnets = flag("enable_fridge_magnet") ? ((params.fridge_magnets ?? []) as readonly FridgeMagnetDepth[]) : [];
  let thickness = floatOrZero(params.spacer_thick);
  if (magnets.length > 0) thickness = Math.max(thickness, minimumMagnetBackingMm(magnets, { layerHeightMm: layer }));
  let base = 0.0;
  if (params.bambu_base_height_mm != null) base = pyFloatValue(params.bambu_base_height_mm);
  else if (params.spacer_thick !== undefined) base = pyRound(backingLayers(thickness, layer) * layer, 8);
  const color =
    params.bambu_color_height_mm != null
      ? pyFloatValue(params.bambu_color_height_mm)
      : Math.max(0, pyBool(params.color_layers) ? pyIntNumber(params.color_layers) : 0) * layer + coating;
  const splitBacking = params.backing_output === "separate_project" && !surface;
  const layerModifier =
    !(surface || relief || splitBacking) &&
    (params.enable_base_layer_height_modifier === undefined || flag("enable_base_layer_height_modifier"));
  const flatFaceUp = face === "up" && !(surface || fiveColor || cloisonne || relief);
  let initialLayer = surface && coating > 0.0 ? coating : layer;
  const planes = new Set<number>();
  // Cavity floor and roof are measured from the bed-side edge of the backing.
  for (const magnet of magnets) {
    const depth = floatOrZero(magnet.thickness_mm);
    if (depth <= 0) continue;
    const [shell, cavity] = magnetLayerCounts(depth, layer);
    for (const count of [shell, shell + cavity]) {
      const z = face === "up" ? count * layer : base - count * layer;
      if (0 < z && z < base) planes.add(pyRound(z, 9));
    }
  }
  const backingPlanesMm = [...planes].sort((a, b) => a - b);
  if (flatFaceUp && layerModifier) {
    initialLayer =
      compatibleBackingLayerHeightMm({
        baseHeightMm: base,
        nozzleMm: pyFloatValue(formatNativeNozzleSize(params.nozzle_size) || "0.4"),
        fineLayerHeightMm: layer,
        backingPlanesMm,
      }) || layer;
  }
  const density = params.backing_infill_density_percent;
  return new ExportPlan({
    initialLayerHeightMm: initialLayer,
    flatFaceUp,
    backingPlanesMm,
    layerHeightMm: layer,
    structure,
    fiveColor,
    spacerThicknessMm: thickness,
    baseHeightMm: base,
    colorHeightMm: color,
    coatingHeightMm: coating,
    relief,
    surface,
    splitBacking,
    backing: resolveBackingProcess(surface || density === undefined ? 100 : density, base, face, {
      relief,
      layerModifier,
    }),
  });
}
