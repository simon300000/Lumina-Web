// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/export_materials.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Shared product palette lookup for scene and puzzle exports. */

import { KeyError, PyTypeError, ValueError } from "../engine/errors.ts";
import { isPyNumber, pyBool, pyIntNumber, pyStrip } from "../lib/py_builtins.ts";

/** Python's `\s` in a str pattern: the characters for which `str.isspace()` is true. */
const PY_SPACE_CLASS = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
// `re.match(r"Slot\s+(\d+)\b", name)`; Python's \d and \b are Unicode-aware, so "Slot 1白" has no
// word boundary after the digit.
const SLOT_NUMBER = new RegExp(`^Slot${PY_SPACE_CLASS}+(\\p{Nd}+)(?![\\p{L}\\p{N}_])`, "u");

export type RGB = [red: number, green: number, blue: number];

/**
 * Preview colours by material name or slot index. Python dictionaries keep `0` and
 * `"0"` apart, and the lookup below depends on it, so this must be a `Map`.
 */
export type PreviewColors = ReadonlyMap<string | number, unknown>;

/** Resolved source identity shared by auxiliary geometry and native metadata. */
export interface ExportMaterial {
  readonly name: string;
  readonly materialType: string | null;
  readonly rgb: Readonly<RGB>;
}

/** `cloisonne_wire_material_name`: allocate the same dedicated wire identity for a piece and its assembly. */
export function cloisonneWireMaterialName(slotNames: readonly string[]): string {
  if (!slotNames.includes("Wire")) return "Wire";
  let name = "Cloisonne Wire";
  for (let suffix = 2; slotNames.includes(name); suffix++) name = `Cloisonne Wire (${suffix})`;
  return name;
}

/**
 * Follow a uniform source material type; mixed or unknown types use PLA.
 *
 * `reference` and `previewColors` remain accepted for older callers.
 * Historical coating choices do not affect the automatic material policy.
 */
export function resolveCoatingMaterial(
  _reference: Readonly<Record<string, string>> | null | undefined,
  options: {
    slotNames: readonly string[];
    previewColors: PreviewColors;
    materialTypes: ReadonlyMap<string, string | null>;
  },
): ExportMaterial {
  const sourceTypes = new Set<string | null>();
  for (const name of options.slotNames) {
    const value: unknown = options.materialTypes.get(name);
    const explicitType = typeof value === "string" ? pyStrip(value).toUpperCase() : "";
    // Older archives may only record PLA/PETG in the material name.
    const label = explicitType || name.toUpperCase();
    const polymer = /(?<![A-Z0-9])(?:PLA|PETG)(?![A-Z0-9])/.exec(label);
    sourceTypes.add(polymer ? polymer[0] : explicitType || null);
  }
  const materialType = sourceTypes.size === 1 ? [...sourceTypes][0]! : null;
  return { name: "Coating", materialType: materialType || "PLA", rgb: [200, 200, 200] };
}

/** The entries of the pipeline context used by {@link configureCoatingMaterial}. */
export interface CoatingMaterialContext {
  /** Any value; Python tests its truth. */
  enable_coating?: unknown;
  coating_material?: Readonly<Record<string, string>> | null;
  slot_names?: readonly string[];
  preview_colors?: PreviewColors | null;
  material_types?: ReadonlyMap<string, string | null> | null;
  resolved_coating_material?: ExportMaterial;
}

/**
 * Bind automatic coating facts without adding an optical solver channel.
 * Returns the resolved material when coating is enabled.
 */
export function configureCoatingMaterial(ctx: CoatingMaterialContext): ExportMaterial | null {
  if (!pyBool(ctx.enable_coating)) return null;
  if (!("slot_names" in ctx)) throw new KeyError("slot_names");
  if (!("preview_colors" in ctx)) throw new KeyError("preview_colors");
  const material = resolveCoatingMaterial(ctx.coating_material, {
    slotNames: ctx.slot_names!,
    previewColors: ctx.preview_colors ?? new Map(),
    materialTypes: ctx.material_types ?? new Map(),
  });
  ctx.resolved_coating_material = material;
  ctx.material_types = new Map(ctx.material_types ?? []).set(material.name, material.materialType);
  // `{**None}` fails only here, after the other entries were set.
  if (ctx.preview_colors === null) throw new PyTypeError("'NoneType' object is not a mapping");
  ctx.preview_colors = new Map(ctx.preview_colors).set(material.name, [...material.rgb, 255]);
  return material;
}

function pythonTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (isPyNumber(value)) return typeof value === "bigint" || Number.isInteger(value) ? "int" : "float";
  return "dict";
}

/** Read the first three channels of a pipeline preview colour. */
export function coercePreviewRgb(value: unknown): RGB {
  let channels: ArrayLike<unknown>;
  if (Array.isArray(value)) channels = value;
  else if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    channels = value as Uint8Array;
  } else {
    throw new ValueError(`Unsupported preview color value: <class '${pythonTypeName(value)}'>`);
  }
  if (channels.length < 3) {
    throw new ValueError("Preview color value must have at least 3 channels.");
  }
  return [pyIntNumber(channels[0]), pyIntNumber(channels[1]), pyIntNumber(channels[2])];
}

export type PreviewColorSource = "by name" | "by slot" | "by index" | "fallback";

/**
 * Resolve a colour using material identity before legacy display labels.
 *
 * `paletteIndexIsAuthoritative`: the index comes from the complete source
 * palette, rather than enumeration of a sparse mesh list. In that case, any old
 * slot number in the display name is ignored.
 *
 * Returns the RGB and the resolution source used for existing diagnostics.
 */
export function resolvePreviewColorForSlot(
  slotName: string,
  slotIndex: number,
  previewColors: PreviewColors,
  options: { paletteIndexIsAuthoritative?: boolean } = {},
): [rgb: RGB, source: PreviewColorSource] {
  if (previewColors.has(slotName)) return [coercePreviewRgb(previewColors.get(slotName)), "by name"];
  const match = options.paletteIndexIsAuthoritative ? null : SLOT_NUMBER.exec(slotName);
  if (match) {
    // int() reads the decimal digits of every script.
    const slotKey = pyIntNumber(match[1]) - 1;
    for (const key of [slotKey, String(slotKey)]) {
      if (previewColors.has(key)) return [coercePreviewRgb(previewColors.get(key)), "by slot"];
    }
  }
  for (const key of [slotIndex, String(slotIndex)]) {
    if (previewColors.has(key)) return [coercePreviewRgb(previewColors.get(key)), "by index"];
  }
  return [[200, 200, 200], "fallback"];
}
