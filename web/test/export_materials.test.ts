// SPDX-License-Identifier: AGPL-3.0-only
// core/export_materials against the references of tools/oracle/gen_export_materials.py: Unicode slot
// numbers, NumPy colours, and every shape of the pipeline context of configure_coating_material,
// the wire names, and the process settings that an export writes into a template.
// The error type and text must be the same.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { templateExportProcessSettings } from "../src/core/custom_3mf_templates.ts";
import {
  type CoatingMaterialContext,
  type ExportMaterial,
  cloisonneWireMaterialName,
  coercePreviewRgb,
  configureCoatingMaterial,
  resolvePreviewColorForSlot,
} from "../src/core/export_materials.ts";
import { writeFile } from "../src/engine/storage";
import { loadFatcat } from "../src/wasm/fatcat.ts";

const data = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/export_materials/cases.json", import.meta.url), "utf8")) as any;
const MISSING: string = data.missing;

const ARRAYS: Record<string, (values: number[]) => unknown> = {
  uint8: (values) => Uint8Array.from(values),
  bool: (values) => Uint8Array.from(values),
  float32: (values) => Float32Array.from(values),
  float64: (values) => Float64Array.from(values),
  int64: (values) => BigInt64Array.from(values.map(BigInt)),
};

/** A colour of the references: `{np, values}` is a NumPy array. */
function build(value: any): unknown {
  if (value === null || typeof value !== "object" || !("np" in value)) return value;
  const number = (item: number | string | boolean): number =>
    item === "inf" ? Infinity : item === "-inf" ? -Infinity : Number(item);
  return ARRAYS[value.np]!(value.values.map(number));
}

function outcome(run: () => unknown): unknown {
  try {
    return { output: run() };
  } catch (error) {
    const name = (error as Error).name;
    return { error: { type: name, message: (error as Error).message } };
  }
}

const mapping = (pairs: [unknown, unknown][]): Map<any, unknown> => new Map(pairs);

describe("export_materials references", () => {
  test.each(data.preview as any[])("preview colour of $name (authoritative: $authoritative)", (item) => {
    expect(outcome(() => resolvePreviewColorForSlot(item.name, item.index, mapping(item.colors), {
      paletteIndexIsAuthoritative: item.authoritative,
    }))).toEqual(item.expected);
  });

  test.each(data.coerce as any[])("coerce $value", (item) => {
    const result = outcome(() => coercePreviewRgb(build(item.value))) as any;
    // Python's ints have no limit; 1e300 is exact as a number here.
    if (item.expected.output) item.expected.output = item.expected.output.map(Number);
    expect(result).toEqual(item.expected);
  });

  test.each((data.contexts as any[]).map((item, index) => [index, item] as const))("context %i", (_index, item) => {
    const ctx: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item.ctx as Record<string, unknown>)) {
      if (value === MISSING) continue;
      ctx[key] = (key === "preview_colors" || key === "material_types") && value !== null
        ? mapping(value as [unknown, unknown][]) : value;
    }
    const result = outcome(() => configureCoatingMaterial(ctx as CoatingMaterialContext)) as any;
    if (result.output) {
      const material = result.output as ExportMaterial;
      result.resolved = ctx.resolved_coating_material === material;
      result.output = [material.name, material.materialType, [...material.rgb]];
    }
    expect(result, JSON.stringify(item.ctx)).toEqual(item.expected);
    const after = Object.fromEntries(Object.entries(ctx)
      .filter(([key]) => key !== "resolved_coating_material")
      .map(([key, value]) => [key, value instanceof Map ? [...value] : value]));
    expect(after, JSON.stringify(item.ctx)).toEqual(item.after);
  });
});

test.each(data.wires as any[])("wire name beside $names", ({ names, expected }) => {
  expect(outcome(() => cloisonneWireMaterialName(names))).toEqual(expected);
});

describe("process settings for templates", () => {
  const paths = new Map<string, string>();
  beforeAll(async () => {
    await loadFatcat();
    for (const [name, svg] of Object.entries<string>(data.svgs)) {
      paths.set(name, await writeFile(new TextEncoder().encode(svg), ".svg"));
    }
  });

  test(`are the same (${data.process.length})`, async () => {
    expect(data.process.length).toBe(144);
    for (const { params, image, slicer, backing_height_mm: backingHeightMm, expected } of data.process) {
      let actual: unknown;
      try {
        const output = await templateExportProcessSettings(
          { ...params, image_path: paths.get(image) }, { slicer, backingHeightMm },
        );
        actual = { output: JSON.parse(JSON.stringify(output, (_, value) => value?.valueOf?.() ?? value)) };
      } catch (error) {
        actual = outcome(() => { throw error; });
      }
      expect({ params, image, slicer, backingHeightMm, actual }).toEqual({ params, image, slicer, backingHeightMm, actual: expected });
    }
  });
});
