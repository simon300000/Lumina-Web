// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_metadata.py (the original config.py, CPython 3.12).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - Results are compared as the exact text of json.dumps(..., ensure_ascii=False). This checks the order of all
//   keys (also integer-like keys such as "2" and "1", which set the channel numbers of recipes), int and float
//   (1 and 1.0), integers above 2^53, -0.0, NaN and infinities.
// - Errors: the same Python error class and the same message.
// - ColorSystem.get() returns the same data for every mode.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ColorSystem } from "../src/config/color_system";
import {
  LUTMetadata, type SupportedMode, getCapabilities, getSchemaVersion, getSourceKind, getSupportedModes,
  isPredictiveLut,
} from "../src/config/lut_metadata";
import { lutJsonLoads } from "../src/core/lut_payload";
import { pyFloat, pyJsonDumps } from "../src/lib/python_json";

type Outcome = { json: string } | { error: [type: string, message: string] };

interface Case {
  input: string;
  raw: Record<string, Outcome>;
  to_dict: Outcome;
  palette?: Outcome;
  fields?: Outcome;
  meta?: Record<string, Outcome>;
  methods?: Record<string, Outcome>;
}

const fixture = JSON.parse(readFileSync(new URL("../../tests/fixtures/lut/metadata.json", import.meta.url), "utf8")) as {
  cases: Case[];
  defaults: Outcome;
  color_systems: [mode: string | null, json: string][];
  color_names: [name: unknown, valid: boolean][];
};

function attempt(run: () => unknown): Outcome {
  try {
    return { json: pyJsonDumps(run(), { ensureAscii: false }) };
  } catch (error) {
    // JavaScript errors such as TypeError have no Python name, so they never match a reference error.
    const { name, message, constructor } = error as Error;
    return { error: [constructor === TypeError ? "JavaScript TypeError" : name.replace(/^Py/, ""), message] };
  }
}

/** The modes are typed objects. Their layer height is a Python float. */
const modes = (values: SupportedMode[]) =>
  values.map((mode) => ({ ...mode, layer_height_mm: pyFloat(mode.layer_height_mm) }));

const HELPERS: Record<string, (value: unknown) => unknown> = {
  get_schema_version: getSchemaVersion,
  get_capabilities: getCapabilities,
  is_predictive_lut: isPredictiveLut,
  get_source_kind: getSourceKind,
  get_supported_modes: (value) => modes(getSupportedModes(value)),
};

const METHODS: Record<string, (meta: LUTMetadata) => unknown> = {
  get_schema_version: (meta) => meta.getSchemaVersion(),
  get_capabilities: (meta) => meta.getCapabilities(),
  supports_predictive_match: (meta) => meta.supportsPredictiveMatch(),
  supports_dynamic_layer_height: (meta) => meta.supportsDynamicLayerHeight(),
  supports_dynamic_layer_count: (meta) => meta.supportsDynamicLayerCount(),
  supports_custom_recipe: (meta) => meta.supportsCustomRecipe(),
  get_source_kind: (meta) => meta.getSourceKind(),
  get_supported_modes: (meta) => modes(meta.getSupportedModes()),
};

const each = <T>(table: Record<string, (value: T) => unknown>, value: T) =>
  Object.fromEntries(Object.entries(table).map(([name, run]) => [name, attempt(() => run(value))]));

it("has every reference case", () => {
  expect([fixture.cases.length, fixture.color_systems.length, fixture.color_names.length]).toEqual([58, 28, 9]);
});

it.each(fixture.cases.map((item) => [item.input.slice(0, 100), item] as const))("metadata %s", (_name, item) => {
  const data = lutJsonLoads(item.input);
  expect(each(HELPERS, data as unknown)).toEqual(item.raw);
  expect(attempt(() => LUTMetadata.fromDict(data).toDict())).toEqual(item.to_dict);
  if ("error" in item.to_dict) return;
  const meta = LUTMetadata.fromDict(data);
  expect(attempt(() => meta.palette.map((entry) => [entry.color, entry.material, entry.hex_color, entry.color_name])))
    .toEqual(item.palette);
  expect(attempt(() => [
    meta.manufacturer, meta.type, meta.color_mode, meta.max_color_layers, pyFloat(meta.layer_height_mm),
    pyFloat(meta.line_width_mm), meta.base_layers, meta.base_channel_idx, meta.layer_order, meta.schema_version,
    meta.capabilities, meta.extensions,
  ])).toEqual(item.fields);
  expect(each(HELPERS, meta as unknown)).toEqual(item.meta);
  expect(each(METHODS, meta)).toEqual(item.methods);
});

it("has the same defaults", () => {
  expect(attempt(() => new LUTMetadata().toDict())).toEqual(fixture.defaults);
});

it.each(fixture.color_systems)("ColorSystem.get(%j)", (mode, json) => {
  expect(pyJsonDumps(ColorSystem.get(mode), { ensureAscii: false })).toBe(json);
});

it.each(fixture.color_names)("validate_color_name(%j)", (name, valid) => {
  expect(LUTMetadata.validateColorName(name)).toBe(valid);
});
