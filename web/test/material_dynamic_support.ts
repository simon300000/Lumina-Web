// SPDX-License-Identifier: AGPL-3.0-only
// Shared helpers of material_dynamic_*.test.ts: the reference file, its materials and the JSON form of results.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MaterialParams } from "../src/core/material_color_solver";
import type {
  DynamicMaterialColorMatch, DynamicMaterialLayerOption, DynamicMaterialSolveResult,
} from "../src/core/material_dynamic_solver";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_dynamic/", import.meta.url));
export const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;

export const materials: MaterialParams[] = expected.materials.map((m: any) => ({
  name: m.name, directory_name: m.directory_name, E: Float64Array.from(m.E), k: Float64Array.from(m.k),
  C0_white: Float64Array.from(m.C0_white), estimated_rgb: Uint8Array.from(m.estimated_rgb),
  material_type: m.material_type,
}));
export const pick = (indices: number[]) => indices.map((i) => materials[i]!);

/** [Python type name, message] of the error, or null. */
export async function errorOf(call: () => unknown): Promise<[string, string] | null> {
  try {
    await call();
    return null;
  } catch (error) {
    const { name, message } = error as Error;
    return [name.replace(/^Py/, ""), message];
  }
}

function optionJson(o: DynamicMaterialLayerOption): unknown[] {
  return [o.max_effective_layer_count, o.actual_layer_count, [...o.matched_srgb], [...o.actual_recipe_bottom_to_top],
    [...o.print_recipe_bottom_to_top], o.delta_e00];
}

export function matchJson(m: DynamicMaterialColorMatch): unknown {
  return {
    target: [...m.target_srgb], selected: optionJson(m.selected), best_range: optionJson(m.best_range),
    fixed_max: m.fixed_max_delta_e00, sacrifice: m.delta_e00_sacrifice, options: m.layer_cap_options.map(optionJson),
  };
}

/**
 * Known difference: V8's sin, cos and exp (and the correctly rounded atan2 of lib/atan2.ts) differ from macOS libm in
 * the last bit for some inputs, so some ΔE00 values differ by 1–2 ulps. JSON paths of the leaves that differ.
 */
export function differingPaths(actual: unknown, wanted: unknown, path = ""): string[] {
  if (Array.isArray(actual) && Array.isArray(wanted) && actual.length === wanted.length) {
    return actual.flatMap((item, i) => differingPaths(item, wanted[i], `${path}[${i}]`));
  }
  if (actual !== null && wanted !== null && typeof actual === "object" && typeof wanted === "object"
    && !Array.isArray(actual) && !Array.isArray(wanted)) {
    const keys = new Set([...Object.keys(actual), ...Object.keys(wanted)]);
    return [...keys].flatMap((key) =>
      differingPaths((actual as Record<string, unknown>)[key], (wanted as Record<string, unknown>)[key], `${path}.${key}`));
  }
  return Object.is(actual, wanted) ? [] : [path];
}

/** A result in the form of result_json() with every ΔE00 value removed: the choices only (level E). */
export function choicesOnly(result: any): unknown {
  const option = (o: unknown[]) => o.slice(0, 5);
  return {
    ...result,
    matches: result.matches.map((m: any) => ({
      target: m.target, selected: option(m.selected), best_range: option(m.best_range),
      options: m.options.map(option),
    })),
  };
}

/** The form of result_json() in the generator. */
export function resultJson(r: DynamicMaterialSolveResult): unknown {
  return {
    engine: r.engine, before: r.candidate_count_before_dedup, after: r.candidate_count_after_dedup,
    layer_counts: [...r.layer_counts], matches: r.matches.map(matchJson),
  };
}
