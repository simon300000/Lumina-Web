// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_details/service.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// LUT details aggregation: catalog, coverage statistics, plot points and the Lab hull. Floats are plain numbers.
// `get_lut_details_service` is async here because the alias table is static data.
import { getCapabilities, getSchemaVersion, getSupportedModes, type SupportedMode } from "../../config/lut_metadata";
import { KeyError } from "../../engine/errors";
import { roundDecimals } from "../../lib/np_round";
import { pyRound } from "../../lib/py_builtins";
import { LUTManager } from "../../utils/lut_manager";
import { resolveRelativePath } from "../native_reference";
import { AliasResolver } from "./aliases";
import { LutCatalogIndexer, type LutDetailsCatalog, type ResolvedLutIdentity } from "./catalog";
import { DEFAULT_ALIAS_PATH } from "./identity";
import { LutParser, type ParsedLut } from "./parser";

export interface AxisRange {
  min: number;
  max: number;
}

export interface LutCoverageStats {
  entry_count: number;
  plotted_point_count: number;
  l_range: AxisRange;
  a_range: AxisRange;
  b_range: AxisRange;
  r_range: AxisRange;
  g_range: AxisRange;
  b_rgb_range: AxisRange;
}

export interface LutPlotPoint {
  x: number;
  y: number;
  hex_color: string;
  rgb: [number, number, number];
  label: string;
}

export interface LutPlotPoint3D {
  l: number;
  a: number;
  b: number;
  hex_color: string;
  rgb: [number, number, number];
  label: string;
}

export interface LutDetails {
  name: string;
  path: string;
  manufacturer: string;
  manufacturer_source: string;
  material_type: string;
  material_source: string;
  color_mode: unknown;
  color_count: number;
  source_kind: string;
  schema_version: string;
  capabilities: string[];
  supported_modes: SupportedMode[];
  raw_metadata: ParsedLut["raw_metadata"];
  palette: { color: string; material: string; hex_color: unknown; color_name: unknown }[];
  coverage_stats: LutCoverageStats;
  lab_points: LutPlotPoint[];
  lab_points_3d: LutPlotPoint3D[];
  lab_hull: [number, number][];
  rgb_points: LutPlotPoint[];
  max_color_layers: number | bigint;
  layer_height_mm: number;
  line_width_mm: number;
  base_layers: number | bigint;
  base_channel_idx: number | bigint;
  layer_order: string;
}

const hex2 = (value: number) => value.toString(16).toUpperCase().padStart(2, "0");
const round6 = (value: number) => pyRound(value, 6);

export class LutDetailService {
  private readonly presetDir: string;
  private readonly aliasResolver: AliasResolver;
  private readonly parser: LutParser;
  private readonly indexer: LutCatalogIndexer;

  constructor({ presetDir, aliasResolver, parser, indexer }: {
    presetDir: string;
    aliasResolver: AliasResolver;
    parser: LutParser;
    indexer: LutCatalogIndexer;
  }) {
    this.presetDir = presetDir;
    this.aliasResolver = aliasResolver;
    this.parser = parser;
    this.indexer = indexer;
  }

  getCatalog(): Promise<LutDetailsCatalog> {
    return this.indexer.buildCatalog();
  }

  /** Details of one catalog display name. Raises KeyError when there is no such LUT. */
  async getLutDetails(lutName: string): Promise<LutDetails> {
    const path = await this.indexer.findPathByName(lutName);
    if (path === null) throw new KeyError(lutName);
    return this.getLutDetailsFromPath(lutName, path);
  }

  /** Details for a validated source path, using the same parser. */
  async getLutDetailsFromPath(lutName: string, path: string): Promise<LutDetails> {
    const parsed = await this.parser.parse({ name: lutName, path });
    const identity = this.indexer.resolveIdentity(path, parsed);
    return this.buildDetails(parsed, identity);
  }

  private buildDetails(parsed: ParsedLut, identity: ResolvedLutIdentity): LutDetails {
    const { rgb, lab, metadata } = parsed;
    const rgbRows = rgb.length / 3;
    const labRows = lab.length / 3;
    const palette = metadata.palette.map((entry) => ({
      color: entry.color, material: entry.material, hex_color: entry.hex_color, color_name: entry.color_name,
    }));
    const coverageStats = LutDetailService.buildCoverageStats(rgb, lab);
    const color = (index: number): [number, number, number] => [rgb[index * 3]!, rgb[index * 3 + 1]!, rgb[index * 3 + 2]!];
    const hexColor = (index: number) => `#${color(index).map(hex2).join("")}`;
    const pairs = Math.min(rgbRows, labRows);
    const labPoints: LutPlotPoint[] = [];
    const labPoints3d: LutPlotPoint3D[] = [];
    for (let index = 0; index < pairs; index += 1) {
      labPoints.push({
        x: round6(lab[index * 3 + 1]!), y: round6(lab[index * 3 + 2]!), hex_color: hexColor(index), rgb: color(index),
        label: `${index + 1}`,
      });
    }
    for (let index = 0; index < pairs; index += 1) {
      labPoints3d.push({
        l: round6(lab[index * 3]!), a: round6(lab[index * 3 + 1]!), b: round6(lab[index * 3 + 2]!),
        hex_color: hexColor(index), rgb: color(index), label: `${index + 1}`,
      });
    }
    const projected = LutDetailService.projectRgbPoints(rgb);
    const rgbPoints: LutPlotPoint[] = [];
    for (let index = 0; index < rgbRows; index += 1) {
      rgbPoints.push({
        x: round6(projected[index * 2]!), y: round6(projected[index * 2 + 1]!), hex_color: hexColor(index),
        rgb: color(index), label: `${index + 1}`,
      });
    }
    return {
      name: parsed.name,
      path: parsed.path,
      manufacturer: identity.manufacturer,
      manufacturer_source: identity.manufacturer_source,
      material_type: identity.material_type,
      material_source: identity.material_source,
      color_mode: parsed.color_mode,
      color_count: parsed.color_count,
      source_kind: parsed.source_kind,
      schema_version: getSchemaVersion(metadata),
      capabilities: getCapabilities(metadata),
      supported_modes: getSupportedModes(metadata),
      raw_metadata: parsed.raw_metadata,
      palette,
      coverage_stats: coverageStats,
      lab_points: labPoints,
      lab_points_3d: labPoints3d,
      lab_hull: LutDetailService.computeLabHull(lab),
      rgb_points: rgbPoints,
      max_color_layers: metadata.max_color_layers,
      layer_height_mm: metadata.layer_height_mm,
      line_width_mm: metadata.line_width_mm,
      base_layers: metadata.base_layers,
      base_channel_idx: metadata.base_channel_idx,
      layer_order: metadata.layer_order,
    };
  }

  private static buildCoverageStats(rgb: Uint8Array, lab: Float32Array): LutCoverageStats {
    const rgbRows = rgb.length / 3;
    const labRows = lab.length / 3;
    return {
      entry_count: Math.max(rgbRows, labRows),
      plotted_point_count: rgb.length && lab.length ? Math.min(rgbRows, labRows) : Math.max(rgbRows, labRows),
      l_range: axisRange(lab, 0),
      a_range: axisRange(lab, 1),
      b_range: axisRange(lab, 2),
      r_range: axisRange(rgb, 0),
      g_range: axisRange(rgb, 1),
      b_rgb_range: axisRange(rgb, 2),
    };
  }

  /** float32 projection of RGB onto a plane: x = (r - b) * 0.8660254, y = g - (r + b) / 2, on 0–1 values. */
  static projectRgbPoints(rgb: Uint8Array): Float32Array {
    const rows = rgb.length / 3;
    const result = new Float32Array(rows * 2);
    const cos30 = Math.fround(0.8660254);
    for (let index = 0; index < rows; index += 1) {
      const r = Math.fround(rgb[index * 3]! / 255);
      const g = Math.fround(rgb[index * 3 + 1]! / 255);
      const b = Math.fround(rgb[index * 3 + 2]! / 255);
      result[index * 2] = Math.fround(Math.fround(r - b) * cos30);
      result[index * 2 + 1] = Math.fround(g - Math.fround(r + b) * 0.5);
    }
    return result;
  }

  /** Convex hull (monotone chain) of the rounded, unique (a, b) points of float32 Lab (N, 3). */
  static computeLabHull(lab: Float32Array): [number, number][] {
    if (lab.length === 0) return [];
    const ab = new Float64Array((lab.length / 3) * 2);
    for (let index = 0; index < lab.length / 3; index += 1) {
      ab[index * 2] = lab[index * 3 + 1]!;
      ab[index * 2 + 1] = lab[index * 3 + 2]!;
    }
    const rounded = roundDecimals(ab, 6);
    // np.unique(axis=0): rows sorted by (a, b), equal rows (-0 == 0) kept once. sorted() then keeps this order.
    const rows: [number, number][] = [];
    for (let index = 0; index < rounded.length; index += 2) rows.push([rounded[index]!, rounded[index + 1]!]);
    rows.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const sortedPoints = rows.filter((row, index) =>
      index === 0 || row[0] !== rows[index - 1]![0] || row[1] !== rows[index - 1]![1]);
    if (sortedPoints.length < 3) return [];

    const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
      (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

    const lower: [number, number][] = [];
    for (const point of sortedPoints) {
      while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, point) <= 0) lower.pop();
      lower.push(point);
    }
    const upper: [number, number][] = [];
    for (const point of [...sortedPoints].reverse()) {
      while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, point) <= 0) upper.pop();
      upper.push(point);
    }
    const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
    return hull.map(([a, b]) => [round6(a), round6(b)]);
  }
}

/** Min and max of one column of (N, 3) values, rounded to 6 digits; NaN if the column has NaN, like np.min. */
function axisRange(values: Uint8Array | Float32Array, column: number): AxisRange {
  if (values.length === 0) return { min: 0.0, max: 0.0 };
  let min = Infinity;
  let max = -Infinity;
  for (let index = column; index < values.length; index += 3) {
    const value = values[index]!;
    if (Number.isNaN(value)) return { min: NaN, max: NaN };
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min: round6(min), max: round6(max) };
}

const SERVICE_CACHE_SIZE = 4;
const serviceCache = new Map<string, Promise<LutDetailService>>();

/**
 * A cached LUT details service, like upstream's lru_cache(maxsize=4) keyed by the arguments. `presetDir` is a
 * library folder and `aliasConfigPath` a static data path.
 */
export function getLutDetailsService(
  { presetDir = null, aliasConfigPath = null }: { presetDir?: string | null; aliasConfigPath?: string | null } = {},
): Promise<LutDetailService> {
  const key = JSON.stringify([presetDir, aliasConfigPath]);
  const cached = serviceCache.get(key);
  if (cached !== undefined) {
    serviceCache.delete(key);
    serviceCache.set(key, cached);
    return cached;
  }
  const service = createLutDetailsService(presetDir, aliasConfigPath);
  serviceCache.set(key, service);
  // lru_cache does not keep a call that raised.
  service.catch(() => {
    if (serviceCache.get(key) === service) serviceCache.delete(key);
  });
  if (serviceCache.size > SERVICE_CACHE_SIZE) serviceCache.delete(serviceCache.keys().next().value!);
  return service;
}

/** `get_lut_details_service.cache_clear()`. */
export function clearLutDetailsServiceCache(): void {
  serviceCache.clear();
}

async function createLutDetailsService(presetDir: string | null, aliasConfigPath: string | null): Promise<LutDetailService> {
  const raw = presetDir || LUTManager.LUT_PRESET_DIR;
  const resolvedPresetDir = resolveRelativePath(raw) ?? raw;
  const aliasResolver = await AliasResolver.fromFile(aliasConfigPath || DEFAULT_ALIAS_PATH);
  const parser = new LutParser();
  let additionalRoots: [string, string][] = [];
  if (presetDir === null) {
    additionalRoots = [["Custom", LUTManager.customLutDir()], ["Cloud", LUTManager.cloudLutDir()]];
  }
  const indexer = new LutCatalogIndexer({ presetDir: resolvedPresetDir, aliasResolver, parser, additionalRoots });
  return new LutDetailService({ presetDir: resolvedPresetDir, aliasResolver, parser, indexer });
}
