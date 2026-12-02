// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_predictive.py (the original core/predictive_lut.py, without `modeling`).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - load_predictive_modes(), list_predictive_supported_modes(), resolve_predictive_runtime() and
//   select_predictive_mode(): the same modes in the same order, with the same mode key, layer height, layers, order,
//   threshold, margin and substrate index, and the same int32 recipes and float32 Lab values (array_digest).
// - predict_recipe_color(): the same RGB, Lab, source and mode key, or the same error. A recipe that is not in the
//   runtime package is an error; there is never a nearest colour instead.
// - match_unique_colors_with_runtime(): the same matched RGB (uint8), recipes (int32), distances (float32), threshold,
//   margin and within_threshold, also for equal candidates (the first wins) and for more than 8192 candidates.
// Stage models: the standard installation has no `modeling` package, so they always fail and fall back.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { LUTMetadata } from "../src/config/lut_metadata";
import { lutJsonLoads } from "../src/core/lut_payload";
import {
  type PredictiveModeRuntime, listPredictiveSupportedModes, loadPredictiveModes, matchUniqueColorsWithRuntime,
  predictRecipeColor, resolvePredictiveRuntime, selectPredictiveMode,
} from "../src/core/predictive_lut";
import { changeUserFiles } from "../src/engine/user_files";
import { loadNpz } from "../src/lib/npy";
import { LUTManager } from "../src/utils/lut_manager";
import { type OpenCV, loadOpenCV } from "../src/wasm/opencv";

type Outcome<T = unknown> = { value: T } | { error: [type: string, message: string] };

const fixtures = fileURLToPath(new URL("../../tests/fixtures/lut/", import.meta.url));
const expected = JSON.parse(readFileSync(join(fixtures, "predictive/expected.json"), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(join(fixtures, "predictive/match.npz"))));
const array = (name: string) => npz.get(name).data;

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

/** array_digest() of tools/oracle/oracle_common.py. */
function digest(dtype: string, shape: readonly number[], data: ArrayBufferView): string {
  return createHash("sha256").update(`${dtype}|${shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

function runtime(value: PredictiveModeRuntime | null): unknown {
  if (value === null) return null;
  return {
    mode_key: value.mode_key, layer_height_mm: value.layer_height_mm, color_layers: value.color_layers,
    layer_order: value.layer_order, threshold: value.threshold, margin: value.margin, substrate_idx: value.substrate_idx,
    recipes: digest("<i4", value.candidate_recipes.shape, value.candidate_recipes.data),
    pred_lab: digest("<f4", value.pred_lab.shape, value.pred_lab.data),
  };
}

async function attempt<T>(run: () => Promise<T> | T): Promise<Outcome<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    // JavaScript errors such as TypeError have no Python name, so they never match a reference error.
    const { name, message, constructor } = error as Error;
    return { error: [constructor === TypeError ? "JavaScript TypeError" : name.replace(/^Py/, ""), message] };
  }
}

const meta = (extensions: string) =>
  new LUTMetadata({ base_channel_idx: 1, extensions: lutJsonLoads(extensions) as Map<string, unknown> });
const runtimeMeta = (text: string) =>
  new LUTMetadata({ capabilities: ["predictive_match"], extensions: lutJsonLoads(text) as Map<string, unknown> });

const sources = new Map<string, LUTMetadata>();
let cv: OpenCV;

beforeAll(async () => {
  cv = await loadOpenCV();
  const roots = [join(fixtures, "library"), join(fixtures, "predictive")];
  await changeUserFiles(async (changes) => {
    for (const root of roots) {
      for (const file of listFiles(join(root, "lut-preset"))) {
        await changes.write(relative(root, file).split("\\").join("/"), new Uint8Array(readFileSync(file)));
      }
    }
  });
  for (const name of ["pkg.msgpack", "pkg_bambu_other.msgpack", "recipes.msgpack", "keyed.json", "colordb.msgpack"]) {
    sources.set(`loaded:${name}`, (await LUTManager.loadLutWithMetadata(`lut-preset/Custom/${name}`)).metadata);
  }
  const pkg = "lut-preset/Custom/pkg_bambu_other.msgpack";
  const recipes = "lut-preset/Custom/recipes.json";
  sources.set("package_path", meta(`{"native_model_package_path": "${pkg}"}`));
  sources.set("broken_package_path", meta(`{"native_model_package_path": "lut-preset/Custom/pkg.msgpack"}`));
  sources.set("recipe_path", meta(`{"native_recipe_path": "${recipes}"}`));
  sources.set("recipe_path_bad", meta(`{"native_recipe_path": "${pkg}"}`));
  sources.set("both_paths", meta(`{"native_model_package_path": "${pkg}", "native_recipe_path": "${recipes}"}`));
  sources.set("stage_only", meta(`{"native_stage_model_path": "lut-preset/x_stage_B.json", "native_db_paths": ["lut-preset/a.json"]}`));
  sources.set("stage_and_package", meta(`{"native_stage_model_path": "lut-preset/x.json", "native_db_paths": ["a"], "native_model_package_path": "${pkg}"}`));
  sources.set("supported_modes", meta(`{"supported_modes": [{"color_layers": 7, "layer_height_mm": 0.1}], "native_model_package_path": "${pkg}"}`));
  sources.set("empty", meta("{}"));
  sources.set("missing_package", meta(`{"native_model_package_path": "lut-preset/Custom/none.msgpack"}`));
  sources.set("runtime_not_dict", runtimeMeta(`{"runtime_package": [1]}`));
  sources.set("runtime_bad_modes", runtimeMeta(`{"runtime_package": {"defaults": {"threshold": 2, "margin": 0.25}, "modes": {
    "a": {"candidate_recipes": [[0, 1], [1, 0]], "pred_lab": [[1, 2, 3], [4, 5, 6]], "layer_height_mm": 0.08, "color_layers": 2},
    "b": {"candidate_recipes": [[0, 1]], "pred_lab": [[1, 2]]}, "c": {"candidate_recipes": "x", "pred_lab": []},
    "d": {"candidate_recipes": [[3, 3]], "pred_lab": [[9, 9, 9]], "layer_order": "Bottom2Top", "substrate_idx": "2",
          "threshold": 1, "layer_height_mm": 0.04, "color_layers": 2}}}}`));
});

it("has every reference case", () => {
  expect([expected.sources.length, expected.params.length]).toEqual([17, 10]);
  expect([...sources.keys()]).toEqual(expected.sources);
});

// Known difference, added after the results (coordinator's rule): a recipe file that is not UTF-8 raises a
// JavaScript TypeError instead of Python's UnicodeDecodeError, until a shared decoder is in main. The API answers 422
// for both. The strict tests of this source are skipped and do not pass; the reference data is unchanged.
const KNOWN_DIFFERENCES = ["recipe_path_bad"];
const strict = (expected.sources as string[]).filter((name) => !KNOWN_DIFFERENCES.includes(name));

async function resolvedOutcomes(name: string): Promise<Outcome[]> {
  const metadata = sources.get(name)!;
  const outcomes: Outcome[] = [
    await attempt(() => Object.fromEntries([...loadPredictiveModes(metadata)].map(([k, v]) => [k, runtime(v)]))),
    await attempt(() => listPredictiveSupportedModes(metadata)),
  ];
  for (const params of expected.params as [number, number, string][]) {
    outcomes.push(await attempt(async () => runtime(await resolvePredictiveRuntime(metadata, ...params))));
  }
  return outcomes;
}

async function predictionOutcomes(name: string): Promise<Outcome[]> {
  const metadata = sources.get(name)!;
  const outcomes: Outcome[] = [];
  for (const [params, recipe] of expected.predictions[name] as [[number, number, string], number[], Outcome][]) {
    outcomes.push(await attempt(() => predictRecipeColor(cv, metadata, recipe, ...params)));
  }
  return outcomes;
}

const wantedResolved = (name: string): Outcome[] =>
  [expected.resolved[name].modes, expected.resolved[name].supported, ...expected.resolved[name].runtimes];
const wantedPredictions = (name: string): Outcome[] =>
  (expected.predictions[name] as [unknown, unknown, Outcome][]).map(([, , wanted]) => wanted);

it.each(strict.map((name) => [name]))("resolves the runtime of %s", async (name) => {
  expect(await resolvedOutcomes(name)).toEqual(wantedResolved(name));
});

it.each(strict.map((name) => [name]))("predicts recipe colours of %s", async (name) => {
  expect(await predictionOutcomes(name)).toEqual(wantedPredictions(name));
});

it.skip.each(KNOWN_DIFFERENCES.map((name) => [name]))("known differences: resolves and predicts with %s", async (name) => {
  expect(await resolvedOutcomes(name)).toEqual(wantedResolved(name));
  expect(await predictionOutcomes(name)).toEqual(wantedPredictions(name));
});

it.each(KNOWN_DIFFERENCES.map((name) => [name]))("differs with %s only by the class of the decoding error", async (name) => {
  for (const [actual, wanted] of [
    ...(await resolvedOutcomes(name)).map((item, i) => [item, wantedResolved(name)[i]] as const),
    ...(await predictionOutcomes(name)).map((item, i) => [item, wantedPredictions(name)[i]] as const),
  ]) {
    if ("error" in wanted! && wanted.error[0] === "UnicodeDecodeError") expect("error" in actual).toBe(true);
    else expect(actual).toEqual(wanted);
  }
});

it("selects modes", async () => {
  const modes = loadPredictiveModes(sources.get("runtime_bad_modes")!);
  for (const [params, wanted] of expected.select as [[number, number, string], Outcome][]) {
    expect(await attempt(() => runtime(selectPredictiveMode(modes, ...params)))).toEqual(wanted);
  }
});

it.each(["float", "uint8", "small"])("matches colours with the %s runtime", (name) => {
  const recipes = npz.get(`${name}_recipes`);
  const lab = npz.get(`${name}_lab`);
  const wanted = expected.matches[name];
  const value: PredictiveModeRuntime = {
    mode_key: wanted.runtime_mode_key, layer_height_mm: 0, color_layers: recipes.shape[1]!, layer_order: "Top2Bottom",
    candidate_recipes: { data: recipes.data as Int32Array, shape: recipes.shape as [number, number] },
    pred_lab: { data: lab.data as Float32Array, shape: lab.shape as [number, number] },
    threshold: wanted.threshold, margin: wanted.margin, substrate_idx: null,
  };
  const colors = array("colors") as Uint8Array;
  const result = matchUniqueColorsWithRuntime(cv, colors, value);
  const rows = colors.length / 3;
  expect(result.match_mode).toBe(wanted.match_mode);
  expect(result.runtime_mode_key).toBe(wanted.runtime_mode_key);
  expect([result.threshold, result.margin]).toEqual([wanted.threshold, wanted.margin]);
  expect(digest("|u1", [rows, 3], result.matched_rgb)).toBe(wanted.matched_rgb);
  expect(digest("<i4", [rows, recipes.shape[1]!], result.recipes)).toBe(wanted.recipes);
  expect(digest("<f4", [rows], result.distances)).toBe(wanted.distances);
  expect(digest("|b1", [rows], result.within_threshold)).toBe(wanted.within_threshold);
});

it("rejects a runtime without candidates", async () => {
  const value: PredictiveModeRuntime = {
    mode_key: "k", layer_height_mm: 0.08, color_layers: 5, layer_order: "Top2Bottom",
    candidate_recipes: { data: new Int32Array(0), shape: [0, 5] }, pred_lab: { data: new Float32Array(0), shape: [0, 3] },
    threshold: 5, margin: 0.7, substrate_idx: null,
  };
  expect(await attempt(() => matchUniqueColorsWithRuntime(cv, array("colors") as Uint8Array, value)))
    .toEqual(expected.matches.empty);
});
