// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lumina_3mf_metadata.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Optional material list in a planar 3MF. Only the writing half: nothing in Lumina-Web reads the list. */

import { ValueError } from "../engine/errors.ts";
import { pyJsonDumps } from "../lib/python_json.ts";

export const LUMINA_MATERIALS_PART_PATH = "Metadata/lumina_materials.json";
export const LUMINA_MATERIALS_MAX_BYTES = 256 * 1024;
export const LUMINA_MATERIALS_SCHEMA = "lumina.3mf.materials";
export const LUMINA_MATERIALS_SCHEMA_VERSION = 2;

/** The fields of `MaterialParams` that the list uses. */
export interface ListedMaterial {
  readonly name: string;
  readonly material_id?: string | null;
  readonly revision_id?: string | null;
  readonly content_hash?: string | null;
}

const hexByte = (value: number): string => value.toString(16).toUpperCase().padStart(2, "0");

/** Follow the writer's final palette order and copy only selected materials. */
export function buildLuminaMaterialsV2Bytes(
  materials: Iterable<ListedMaterial>,
  palette: readonly (readonly [name: string, rgb: readonly [number, number, number]])[],
  settings: Readonly<Record<string, any>>,
): Uint8Array<ArrayBuffer> {
  const byName = new Map<string, ListedMaterial>();
  for (const material of materials) if (!byName.has(material.name)) byName.set(material.name, material);
  const slots: Record<string, any>[] = [];
  palette.forEach(([name, rgb], index) => {
    const material = byName.get(name);
    if (material === undefined) return;
    const native: Record<string, string> = { filament_colour: `#${rgb.map(hexByte).join("")}` };
    for (const key of ["filament_colour", "filament_type", "filament_settings_id", "filament_ids"]) {
      const value: unknown = Array.isArray(settings[key]) ? settings[key][index] : undefined;
      if (typeof value === "string" && value) native[key] = value;
    }
    const slot: Record<string, any> = { slot_1based: index + 1, label: name, role: "selected", native };
    const ref: Record<string, string> = {};
    for (const key of ["material_id", "revision_id", "content_hash"] as const) if (material[key]) ref[key] = material[key];
    // A v2 physical reference requires both IDs and a digest. Local spools
    // may have only a name or a material ID, so record those facts directly.
    if (Object.keys(ref).length === 3) {
      slot["role"] = "physical";
      slot["ref"] = ref;
    } else {
      Object.assign(slot, ref);
    }
    slots.push(slot);
  });
  if (slots.length === 0) throw new ValueError("No selected materials matched the project palette");
  const document = {
    schema: LUMINA_MATERIALS_SCHEMA,
    schema_version: LUMINA_MATERIALS_SCHEMA_VERSION,
    mode: "planar_single_plate",
    slot_count: palette.length,
    slots,
  };
  const payload = new TextEncoder().encode(
    pyJsonDumps(document, { ensureAscii: false, allowNan: false, separators: [",", ":"] }),
  );
  if (payload.length > LUMINA_MATERIALS_MAX_BYTES) throw new ValueError("Material list exceeds 256 KiB");
  return payload;
}
