// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/lut.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
import { JSONDecodeError, ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";
import { pyStrip } from "../../lib/py_builtins";
import { type JsonValue, pyJsonLoads } from "../../lib/python_json";

const LUT_NAMES_ERROR = "lut_names must be a list of strings, JSON array string, or comma-separated string";

function normalizeLutNames(input: unknown): string[] {
  let value = input;
  if (value === null) return [];
  if (typeof value === "string") {
    const stripped = pyStrip(value);
    if (stripped === "") return [];
    if (stripped.startsWith("[") && stripped.endsWith("]")) {
      let parsed: JsonValue;
      try {
        parsed = pyJsonLoads(stripped);
      } catch (error) {
        if (error instanceof JSONDecodeError) throw new ValueError(LUT_NAMES_ERROR);
        throw error;
      }
      if (!Array.isArray(parsed)) throw new ValueError(LUT_NAMES_ERROR);
      value = parsed;
    } else {
      return stripped.split(",").map((item) => pyStrip(item)).filter((item) => item !== "");
    }
  }
  if (Array.isArray(value)) {
    const normalized: string[] = [];
    for (const item of value as unknown[]) {
      if (typeof item !== "string") throw new ValueError("lut_names entries must be strings");
      const strippedItem = pyStrip(item);
      if (strippedItem !== "") normalized.push(strippedItem);
    }
    return normalized;
  }
  throw new ValueError(LUT_NAMES_ERROR);
}

const LutSourceSelectionFields = t.model("LutSourceSelection", {
  source_kind: t.literal("legacy_single", "legacy_multi", "native_bundle").default("legacy_single"),
  lut_name: t.str().nullable().default(null),
  lut_names: t.list(t.str()).before(normalizeLutNames).default(() => []),
  material_type: t.str().nullable().default(null),
  vendor: t.str().nullable().default(null),
  db_names: t.list(t.str()).default(() => []),
});

/**
 * `LutSourceSelection.validate_source_selection`. `extend()` does not copy model validators, so a model that
 * extends LutSourceSelection must add it again with `.after(validateSourceSelection)`.
 */
export function validateSourceSelection<T extends t.Infer<typeof LutSourceSelectionFields>>(value: T): T {
  if (value.source_kind === "legacy_single") {
    if (!value.lut_name) throw new ValueError("legacy_single requires lut_name");
    return value;
  }
  if (value.source_kind === "legacy_multi") {
    const normalized: string[] = [];
    for (const name of [...(value.lut_name ? [value.lut_name] : []), ...value.lut_names]) {
      const cleanName = pyStrip(name);
      if (cleanName !== "" && !normalized.includes(cleanName)) normalized.push(cleanName);
    }
    if (normalized.length === 0) throw new ValueError("legacy_multi requires lut_names or lut_name");
    value.lut_names = normalized;
    value.lut_name = normalized[0]!;
    t.markFieldsSet(value as t.Infer<typeof LutSourceSelectionFields>, "lut_names", "lut_name");
    return value;
  }
  if (!value.material_type || !value.vendor) throw new ValueError("native_bundle requires material_type and vendor");
  if (value.db_names.length === 0) throw new ValueError("native_bundle requires at least one db_names entry");
  return value;
}

/** Shared by the LUT, preview and generate requests. */
export const LutSourceSelection = LutSourceSelectionFields.after(validateSourceSelection);
export type LutSourceSelection = t.Infer<typeof LutSourceSelection>;
