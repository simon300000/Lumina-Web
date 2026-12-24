// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_modes.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Canonical ColorMode value object and registry.
 *
 * Not ported: `ColorMode.legacy_dict` (it reads `config.ColorSystem`, which no ported module uses) and the
 * environment variable of `lut_2468_should_be_merged`, which a browser cannot set (so it is always false).
 */
import { ValueError } from "../engine/errors";
import { pyBool, pyLower, pyStr, pyStrip } from "../lib/py_builtins";

function normalizeLookupName(name: string): string {
  return [...pyLower(String(name))].filter((char) => /[\p{L}\p{N}]/u.test(char)).join("");
}

/** The face-up five-color stack belongs to LUTs, including legacy mode aliases. */
export function isFiveColorExtendedMode(colorMode: unknown, materialSource: unknown = "lut"): boolean {
  if (materialSource === "material_archive") return false;
  const name = pyBool(colorMode) ? pyStr(colorMode) : "";
  if (name.includes("5-Color Extended")) return true;
  return ColorMode.fromName(name)?.display_names[0] === "5-Color Extended";
}

interface ColorModeInit {
  name: string;
  display_names: readonly string[];
  n_materials: number;
  n_layers: number;
  priority: number;
  expected_lut_size: number | null;
  legacy_color_system_attr: string | null;
  size_range?: readonly [number, number] | null;
  requires_layer_count?: number | null;
  requires_max_material_at_most?: number | null;
  _detection_priority?: number;
}

export class ColorMode {
  readonly name: string;
  readonly display_names: readonly string[];
  readonly n_materials: number;
  readonly n_layers: number;
  readonly priority: number;
  readonly expected_lut_size: number | null;
  readonly legacy_color_system_attr: string | null;
  readonly size_range: readonly [number, number] | null;
  readonly requires_layer_count: number | null;
  readonly requires_max_material_at_most: number | null;
  readonly _detection_priority: number;

  constructor(init: ColorModeInit) {
    this.name = init.name;
    this.display_names = init.display_names;
    this.n_materials = init.n_materials;
    this.n_layers = init.n_layers;
    this.priority = init.priority;
    this.expected_lut_size = init.expected_lut_size;
    this.legacy_color_system_attr = init.legacy_color_system_attr;
    this.size_range = init.size_range ?? null;
    this.requires_layer_count = init.requires_layer_count ?? null;
    this.requires_max_material_at_most = init.requires_max_material_at_most ?? null;
    this._detection_priority = init._detection_priority ?? 0;
    if (this.display_names.length === 0) {
      throw new ValueError(`ColorMode '${this.name}': display_names must be non-empty`);
    }
    if (this.n_materials <= 0) throw new ValueError(`ColorMode '${this.name}': n_materials must be positive`);
    if (this.n_layers <= 0) throw new ValueError(`ColorMode '${this.name}': n_layers must be positive`);
  }

  get canonical_display_name(): string {
    return this.display_names[0];
  }

  get max_material_id(): number {
    return this.n_materials - 1;
  }

  /** Look up by display name / alias. Returns null for unknown input. */
  static fromName(name: string | null): ColorMode | null {
    if (name === null) return null;
    const lookupName = pyStrip(String(name));
    const exact = NAME_INDEX.get(lookupName);
    if (exact !== undefined) return exact;
    const normalizedName = normalizeLookupName(lookupName);
    for (const [alias, mode] of NAME_INDEX) {
      if (normalizeLookupName(alias) === normalizedName) return mode;
    }
    if (normalizedName === "rybwgk") return NAME_INDEX.get("6-Color (RYBWGK 1296)") ?? null;
    if (normalizedName === "cmywgk") return NAME_INDEX.get("6-Color (CMYWGK 1296)") ?? null;
    if (normalizedName === "merged") return NAME_INDEX.get("Merged") ?? null;
    if (normalizedName.includes("6color")) {
      if (normalizedName.includes("rybw")) return NAME_INDEX.get("6-Color (RYBWGK 1296)") ?? null;
      if (normalizedName.includes("cmyw")) return NAME_INDEX.get("6-Color (CMYWGK 1296)") ?? null;
      return NAME_INDEX.get("6-Color") ?? null;
    }
    if (normalizedName.includes("4color")) {
      if (normalizedName.includes("cmyw")) return NAME_INDEX.get("4-Color (CMYW)") ?? null;
      return NAME_INDEX.get("4-Color") ?? null;
    }
    if (normalizedName.includes("8color")) return NAME_INDEX.get("8-Color Max") ?? null;
    if (normalizedName.includes("5color") && normalizedName.includes("extended")) {
      return NAME_INDEX.get("5-Color Extended") ?? null;
    }
    for (const mode of iterModes()) {
      for (const alias of mode.display_names) {
        if (alias && lookupName.includes(alias)) return mode;
      }
    }
    return null;
  }

  /** Exact-size lookup; returns null if the size is not canonical. */
  static fromLutSize(size: number): ColorMode | null {
    return SIZE_INDEX.get(Math.trunc(size)) ?? null;
  }

  /** Detect by (size, layers, max_material). */
  static fromLutSizeAndLayers(size: number, layers: number | null = null, maxMaterial: number | null = null): ColorMode | null {
    for (const mode of MODES_BY_DETECTION_PRIORITY) {
      const range = mode.size_range;
      if (range === null) continue;
      const [lo, hi] = range;
      if (!(lo <= size && size < hi)) continue;
      if (mode.requires_layer_count !== null && layers !== null && layers !== mode.requires_layer_count) continue;
      if (mode.requires_max_material_at_most !== null) {
        if (maxMaterial !== null && maxMaterial > mode.requires_max_material_at_most) continue;
      }
      return mode;
    }
    return null;
  }
}

const REGISTRY: readonly ColorMode[] = [
  new ColorMode({
    name: "bw",
    display_names: ["BW (Black & White)", "BW"],
    n_materials: 2,
    n_layers: 5,
    priority: 0,
    expected_lut_size: 32,
    legacy_color_system_attr: "BW",
    size_range: [30, 36],
    _detection_priority: 10,
  }),
  new ColorMode({
    name: "4-color-rybw",
    display_names: ["4-Color", "4-Color (RYBW)", "RYBW"],
    n_materials: 4,
    n_layers: 5,
    priority: 1,
    expected_lut_size: 1024,
    legacy_color_system_attr: "RYBW",
    size_range: [900, 1200],
    _detection_priority: 20,
  }),
  new ColorMode({
    name: "4-color-cmyw",
    display_names: ["4-Color (CMYW)", "CMYW"],
    n_materials: 4,
    n_layers: 5,
    priority: 1,
    expected_lut_size: null,
    legacy_color_system_attr: "CMYW",
    _detection_priority: 15,
  }),
  new ColorMode({
    name: "6-color-cmyw-1296",
    display_names: ["6-Color (CMYWGK 1296)", "6-Color"],
    n_materials: 6,
    n_layers: 5,
    priority: 2,
    expected_lut_size: 1296,
    legacy_color_system_attr: "SIX_COLOR",
    size_range: [1200, 1400],
    _detection_priority: 30,
  }),
  new ColorMode({
    name: "6-color-rybw-1296",
    display_names: ["6-Color (RYBWGK 1296)", "6-Color (RYBW)"],
    n_materials: 6,
    n_layers: 5,
    priority: 2,
    expected_lut_size: null,
    legacy_color_system_attr: "SIX_COLOR_RYBW",
    _detection_priority: 25,
  }),
  new ColorMode({
    name: "5-color-extended",
    display_names: ["5-Color Extended", "5-Color (Extended)"],
    n_materials: 5,
    n_layers: 6,
    priority: 1,
    expected_lut_size: 2468,
    legacy_color_system_attr: "FIVE_COLOR_EXTENDED",
    size_range: [2400, 2600],
    requires_layer_count: 6,
    requires_max_material_at_most: 4,
    _detection_priority: 50,
  }),
  new ColorMode({
    name: "8-color-max",
    display_names: ["8-Color Max", "8-Color"],
    n_materials: 8,
    n_layers: 5,
    priority: 3,
    expected_lut_size: 2738,
    legacy_color_system_attr: "EIGHT_COLOR",
    size_range: [2600, 2801],
    _detection_priority: 40,
  }),
  new ColorMode({
    name: "merged",
    display_names: ["Merged"],
    n_materials: 8,
    n_layers: 5,
    priority: -1,
    expected_lut_size: null,
    legacy_color_system_attr: "EIGHT_COLOR",
    _detection_priority: 0,
  }),
];

const NAME_INDEX = new Map<string, ColorMode>();
for (const mode of REGISTRY) {
  for (const alias of mode.display_names) if (!NAME_INDEX.has(alias)) NAME_INDEX.set(alias, mode);
}
const SIZE_INDEX = new Map<number, ColorMode>();
for (const mode of REGISTRY) {
  if (mode.expected_lut_size !== null && !SIZE_INDEX.has(mode.expected_lut_size)) {
    SIZE_INDEX.set(mode.expected_lut_size, mode);
  }
}
// Array.prototype.sort is stable, like Python's sorted().
const MODES_BY_DETECTION_PRIORITY: readonly ColorMode[] = [...REGISTRY].sort(
  (a, b) => -a._detection_priority - -b._detection_priority,
);

/** Iterate every registered ColorMode in registry order. */
export function iterModes(): IterableIterator<ColorMode> {
  return REGISTRY[Symbol.iterator]();
}

/** `LUMINA_LUT_2468_MODE` cannot be set in a browser, so 2468-size LUTs are never redirected to Merged. */
export function lut2468ShouldBeMerged(): boolean {
  return false;
}
