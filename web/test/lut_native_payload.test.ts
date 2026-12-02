// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_native_payload.py (the original core/native_reference.py, OpenCV 5.1.0.95).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - Channel keys, colour modes, supported modes, the three payload checks, recipe runtime payloads and model
//   package runtime payloads: the same JSON text (order of keys, 1 / 1.0, float32 values widened to float64),
//   or the same Python error class and message.
// - detect_opencv_lab_encoding(): the same choice for every array, also where both encodings are possible and
//   the two mean squared errors decide.
// - opencv_lab_to_rgb_uint8() and standard_lab_to_rgb_uint8(): every uint8 value is the same, with the same shape.
//   Intermediate float values are not compared; only these results are.
import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import {
  buildChannelKey, buildModelPackageRuntimePayload, buildRecipeRuntimePayload, deriveColorModeFromPaletteEntries,
  detectOpencvLabEncoding, looksLikeReferenceColordb, looksLikeReferenceRecipeSet, looksLikeReferenceStageModel,
  normalizeChannelKey, opencvLabToRgbUint8, splitChannelKey, standardLabToRgbUint8, supportedModeDict,
} from "../src/core/native_reference";
import { lutJsonLoads } from "../src/core/lut_payload";
import { loadNpz } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import { type OpenCV, loadOpenCV } from "../src/wasm/opencv";

type Outcome = { json: string } | { error: [type: string, message: string] };

const fixtures = new URL("../../tests/fixtures/lut/", import.meta.url);
const data = JSON.parse(readFileSync(new URL("native_payload.json", fixtures), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("native_lab.npz", fixtures))));

function attempt(run: () => unknown): Outcome {
  try {
    return { json: pyJsonDumps(run(), { ensureAscii: false }) };
  } catch (error) {
    // JavaScript errors such as TypeError have no Python name, so they never match a reference error.
    const { name, message, constructor } = error as Error;
    return { error: [constructor === TypeError ? "JavaScript TypeError" : name.replace(/^Py/, ""), message] };
  }
}

/** A model package as msgpack.unpackb() returns it: dicts are Maps, {"$bytes": hex} is bytes. */
function decodePackage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodePackage);
  if (value instanceof Map) {
    if (value.size === 1 && value.has("$bytes")) {
      const hex = value.get("$bytes") as string;
      return Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
    }
    return new Map([...value].map(([key, item]) => [key, decodePackage(item)]));
  }
  return value;
}

let cv: OpenCV;
beforeAll(async () => {
  cv = await loadOpenCV();
});

it("has every reference case", () => {
  expect([data.keys.length, data.modes.length, data.supported.length, data.payloads.length, data.recipe_sets.length,
    data.packages.length, Object.keys(data.labs.cases).length]).toEqual([10, 44, 12, 20, 30, 28, 141]);
  expect(data.cv2).toBe("5.1.0");
});

it("handles channel keys", () => {
  for (const [key, split, normalized] of data.keys) {
    expect([splitChannelKey(key), normalizeChannelKey(key)]).toEqual([split, normalized]);
  }
  for (const [color, material, key] of data.built) expect(buildChannelKey(color, material)).toBe(key);
});

it.each(data.modes as [string, string, Outcome][])("colour mode of %s (fallback %s)", (text, fallback, wanted) => {
  expect(attempt(() => deriveColorModeFromPaletteEntries(lutJsonLoads(text), fallback))).toEqual(wanted);
});

it("builds supported modes", () => {
  const args = [[5, 0.08], [10, 0.125], [0, NaN], [-1, 1]] as const;
  const orders = [null, "", "Bottom2Top"];
  const actual = args.flatMap(([layers, height]) =>
    orders.map((order) => attempt(() => supportedModeDict(layers, height, order))));
  expect(actual).toEqual(data.supported);
});

it.each(data.payloads as [string, boolean, boolean, boolean][])("payload checks of %s", (text, ...wanted) => {
  const payload = lutJsonLoads(text);
  expect([looksLikeReferenceColordb(payload), looksLikeReferenceStageModel(payload), looksLikeReferenceRecipeSet(payload)])
    .toEqual(wanted);
});

it.each(data.recipe_sets as [string, Outcome][])("recipe runtime payload of %s", (text, wanted) => {
  expect(attempt(() => buildRecipeRuntimePayload(lutJsonLoads(text)))).toEqual(wanted);
});

it.each(data.packages as [string, Outcome][])("model package runtime payload of %s", (text, wanted) => {
  expect(attempt(() => buildModelPackageRuntimePayload("p", decodePackage(lutJsonLoads(text))))).toEqual(wanted);
});

it.each(Object.entries(data.labs.cases as Record<string, { encoding: Outcome }>))("OpenCV Lab %s", (name, wanted) => {
  const lab = npz.get(`lab_${name}`);
  expect(attempt(() => detectOpencvLabEncoding(cv, lab.data as Float32Array | Float64Array))).toEqual(wanted.encoding);
  for (const [key, convert] of [
    ["opencv_lab_to_rgb_uint8", opencvLabToRgbUint8], ["standard_lab_to_rgb_uint8", standardLabToRgbUint8],
  ] as const) {
    const expected = npz.get(`${key}_${name}`);
    const actual = convert(cv, lab.data as Float32Array | Float64Array);
    expect([actual.constructor.name, actual.length / 3, [...actual]], key)
      .toEqual(["Uint8Array", expected.shape[0], [...(expected.data as Uint8Array)]]);
    expect(expected.dtype).toBe("uint8");
  }
});
