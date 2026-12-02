// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for preview_color_utils.ts, written and committed before the file existed.
//
// Level E: material IDs and names, RGBA values, the source and the attempts of each resolution, the fields
// of the warning, normalized labels, slot names, preview colours and material types, with the order of
// their keys. Python dicts are compared as Maps, so int and str keys stay apart.
// Not covered: plain objects as preview mappings. For them, keys that look like numbers count as int keys,
// as in ColorSystem and in build_palette_preview_colors. A Python dict with only str keys therefore needs a
// Map, or its source would be "preview_int" instead of "preview_str" (the colour is the same).
// Reference data: tools/oracle/gen_rasterpipe_preview_colors.py, generated once. It must not be changed to
// make a test pass.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { ColorSystem } from "../../src/config/color_system.ts";
import { LUTMetadata, paletteEntry } from "../../src/config/lut_metadata.ts";
import * as pcu from "../../src/core/pipeline/preview_color_utils.ts";

const url = new URL("../../../tests/fixtures/rasterpipe/preview_colors/cases.json", import.meta.url);
const reference = JSON.parse(readFileSync(url, "utf8"));

/** {"dict": pairs} becomes a Map, and {"float": "nan"} a number. */
function decode(value: any): any {
  if (Array.isArray(value)) return value.map(decode);
  if (value === null || typeof value !== "object") return value;
  if ("dict" in value) return new Map(value.dict.map(([k, v]: [any, any]) => [k, decode(v)]));
  if ("float" in value) return Number(value.float);
  return value;
}

const CONFS: Record<string, any> = {
  six: ColorSystem.get("6-Color (RYBWGK 1296)"),
  cmyw: ColorSystem.CMYW,
  bw: ColorSystem.get("BW"),
  bare: { preview: { 0: [1, 2, 3, 4] } },
  none: null,
};
const previews = Object.fromEntries(Object.entries(reference.previews).map(([k, v]) => [k, decode(v)]));

test.each(reference.resolve.map((c: any, i: number) => [i, c]) as [number, any][])("resolve %i", (_, c) => {
  const resolution = pcu.resolveMaterialPreview({
    materialId: c.material_id,
    slotNames: "slot_names" in c ? c.slot_names : reference.slots,
    previewColors: previews[c.preview],
    colorConf: CONFS[c.color_conf],
  });
  const { material_id, material_name, rgba, source, attempts } = resolution;
  expect([material_id, material_name, rgba, source, attempts, resolution.isResolved]).toEqual(decode(c.result));
  if (c.warning) {
    const warning = pcu.buildMaterialPreviewWarningExtra(resolution, {
      slotNames: reference.slots, previewColors: previews[c.preview], colorConf: CONFS[c.color_conf],
      materialSource: "material_archive",
    });
    expect(warning).toEqual(Object.fromEntries(decode(c.warning)));
  }
});

test.each(reference.normalized as [string, string][])("normalize %j", (label, normalized) => {
  expect(pcu.normalizeColorLabel(label)).toBe(normalized);
});

test("canonical colours", () => {
  expect(pcu.getCanonicalColorLookup()).toEqual(decode(reference.canonical));
  expect([...pcu.getCanonicalColorLookup().keys()]).toEqual([...decode(reference.canonical).keys()]);
});

const entries = (rows: [string, string, unknown, unknown][]) =>
  rows.map(([color, material, hex_color, color_name]) => paletteEntry({ color, material, hex_color, color_name }));

test.each(reference.built.map((c: any) => [`${c.palette}, ${c.color_conf}`, c]) as [string, any][])(
  "palette colours: %s",
  (_, c) => {
    const [slotNames, colors] = pcu.buildPalettePreviewColors(entries(c.entries), CONFS[c.color_conf]);
    expect([slotNames, colors]).toEqual(decode(c.result));
  },
);

test.each(reference.materials.map((c: any) => [c.name, c]) as [string, any][])("material types: %s", (_, c) => {
  const metadata = new LUTMetadata({ palette: entries(c.palette), extensions: decode(c.extensions) });
  const types = pcu.buildLutMaterialTypes(metadata, c.slot_names);
  expect(types).toEqual(decode(c.result));
  expect([...types.keys()]).toEqual([...decode(c.result).keys()]);
});

// Read from the upstream code (getattr(metadata, ..., None) or {}): None has no palette and no source kind.
test("material types without metadata", () => {
  for (const metadata of [null, undefined]) {
    expect(pcu.buildLutMaterialTypes(metadata, ["White", "Red"]))
      .toEqual(new Map([["White", "PLA Basic"], ["Red", "PLA Basic"]]));
  }
});
