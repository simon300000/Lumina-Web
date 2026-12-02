// SPDX-License-Identifier: AGPL-3.0-only
// S01's run() against the saved steps of the raster cases in tests/fixtures/raster (unchanged): every value
// that upstream ec3df716's S01 changed. The recorder wrote dict keys as text, so Maps and int keys are
// compared as text keys. The LUT files are stored as luts/<name> (storage paths have two parts), so
// actual_lut_path is compared without its "common/" prefix.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { run } from "../../src/core/pipeline/s01_input_validation.ts";
import { openFileWriter } from "../../src/engine/storage.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const names = readdirSync(new URL("raster/", fixtures)).filter((f) => f.endsWith(".npz")).map((f) => f.slice(0, -4));

beforeAll(async () => {
  const dir = new URL("common/luts/", fixtures);
  for (const file of readdirSync(dir)) {
    const writer = await openFileWriter(`luts/${file}`);
    writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
    await writer.close();
  }
});

/** JSON-like values, as the recorder wrote them. */
function plain(value: any): any {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), plain(v)]));
  if (ArrayBuffer.isView(value)) return Array.from(value as any, (v: any) => Number(v));
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === "bigint") return Number(value);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

test.each(names)("%s", async (name) => {
  const { steps } = JSON.parse(readFileSync(new URL(`raster/${name}.json`, fixtures), "utf8")).generate;
  const changed = (step: string) => steps.find((s: any) => s.step === step).changed;
  const ctx: Record<string, any> = structuredClone(changed("input"));
  ctx.lut_path = String(ctx.lut_path).replace(/^common\//, "");
  const expected = structuredClone(changed("S01"));
  expected.actual_lut_path = String(expected.actual_lut_path).replace(/^common\//, "");
  if (name === "hifi_svg_shapes") {
    // A vector SVG would need the vector branch; this case is in high-fidelity mode, so S01 only marks it.
    expect(ctx.modeling_mode).not.toBe("vector");
  }
  const result = await run(ctx);
  const actual = Object.fromEntries(Object.keys(expected).map((key) => [key, plain(result[key])]));
  // export_materials.ts (threemf) names the dataclass field material_type as materialType.
  if (actual.resolved_coating_material) {
    const { materialType, ...rest } = actual.resolved_coating_material;
    actual.resolved_coating_material = { ...rest, material_type: materialType };
  }
  expect(actual).toEqual(expected);
});
