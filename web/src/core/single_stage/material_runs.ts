// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/single_stage/material_runs.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Selection, diagnostics and aggregation of material verification runs.
//
// - `material_calibration._fit_component` is `fitComponent` of material_calibration.ts; tests can replace it with
//   `setFitComponent`. The refit of combined samples also converts colours to Lab with OpenCV, which loads
//   asynchronously while `aggregateStageARuns` is synchronous: `computeSessionWhiteC0Reference`, which the save flow
//   awaits just before it, loads it (`prepareMaterialRuns`). Without a loaded OpenCV the refit throws
//   NotPortedError, before anything is written.
// - Paths are strings in a `MaterialTree`. A stage A file name that is absolute, or that leaves the tree with
//   "..", does not exist here (upstream would read it from the file system).
// - Python's list sort is emulated with its binary insertion sort, which is what CPython uses for fewer than 64
//   items; the order only differs from a stable sort when a key is NaN.
import { KeyError, OverflowError, PyTypeError, ValueError } from "../../engine/errors";
import { mean, norm } from "../../lib/np_reduce";
import { unique } from "../../lib/np_sort";
import { medianColumns } from "../../lib/np_stats";
import { pyFloatValue, pyGet, pyIterate, pyLower, pyRound, pyRoundInt, pyTypeName } from "../../lib/py_builtins";
import { PyFloat, pyFloat } from "../../lib/python_json";
import type { OpenCV } from "../../wasm/opencv";
import { previewStepIndices } from "../filament_display";
import { linearToSrgbUint8, rgbToLab } from "../material_color_solver";
import { nativeOpenCV } from "../native_reference";
import { fitComponent as calibrationFitComponent } from "./material_calibration";
import { NotPortedError } from "../pipeline/not_ported";
import * as materialFiles from "./material_files";
import type { MaterialRunsPort } from "./material_ports";
import { type MaterialTree, baseName, parentPath } from "./material_tree";
import {
  type Dict,
  compareCodePoints,
  deepcopyJson,
  get,
  hasKey,
  isDict,
  pyBool,
  pyInt,
  pyStr,
  pyStrip,
  setDefault,
  setKey,
  strOr,
  toInt,
} from "./python_support";

// ---------------------------------------------------------------------------- _fit_component

/** `material_calibration._fit_component(thickness_mm, white_obs, black_obs)`: `[E, k, C0_white, C0_black, rmse]`. */
export type FitComponent = (
  thicknessMm: Float64Array,
  whiteObs: Float64Array,
  blackObs: Float64Array,
) => [number, number, number, number, number];

let fitComponent: FitComponent | null = calibrationFitComponent;
let fitOpenCV: OpenCV | null = null;

/** Connect `_fit_component`, with a loaded OpenCV for the Lab conversion of the refit. `null` disconnects it. */
export function setFitComponent(fn: FitComponent | null, opencv: OpenCV | null = null): void {
  fitComponent = fn;
  fitOpenCV = opencv;
}

/** Loads the OpenCV of the refit's Lab conversion, unless one is connected. */
export async function prepareMaterialRuns(): Promise<void> {
  fitOpenCV ??= await nativeOpenCV();
}

function requireFit(): FitComponent {
  if (fitComponent === null) throw new NotPortedError("material_calibration._fit_component is not ported yet");
  return fitComponent;
}

// ---------------------------------------------------------------------------- Python helpers

const SINGLE_STAGE_BOARD_HEIGHT_MM = 34.0; // kit.SINGLE_STAGE_SPEC.board_height_mm
const VALID_IMAGE_SOURCES: ReadonlySet<string> = new Set(["raw", "restored"]); // material_calibration._VALID_IMAGE_SOURCES

/** Python `float(value)`; an integer beyond the float range is an OverflowError, as in Python. */
function toFloat(value: unknown): number {
  if (typeof value === "bigint") {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new OverflowError("int too large to convert to float");
    return number;
  }
  return pyFloatValue(value);
}

const F = (value: number): number | PyFloat => pyFloat(value);
const floats = (values: ArrayLike<number>): (number | PyFloat)[] => Array.from(values, F);
const round6 = (values: number[]): (number | PyFloat)[] => values.map((value) => F(pyRound(value, 6)));

/** A number of a JSON value, for a value known to be a number. */
function num(value: unknown): number {
  return value instanceof PyFloat ? value.value : Number(value);
}

/** `isinstance(value, (int, float)) and not isinstance(value, bool)`. */
function isIntOrFloat(value: unknown): boolean {
  return typeof value === "number" || typeof value === "bigint" || value instanceof PyFloat;
}

/** `type(value) is int`. */
function isExactInt(value: unknown): value is number | bigint {
  return typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));
}

/** `value or fallback`. */
function or<T>(value: unknown, fallback: T): unknown {
  return pyBool(value) ? value : fallback;
}

/** `list(value)`. */
function pyList(value: unknown): unknown[] {
  return [...pyIterate(value)];
}

/** `value[0]` of a non-empty value. */
function firstItem(value: unknown): unknown {
  if (Array.isArray(value)) return value[0];
  if (typeof value === "string") return Array.from(value)[0];
  if (isDict(value)) throw new KeyError(0);
  throw new PyTypeError(`'${pyTypeName(value)}' object is not subscriptable`);
}

/** `container[key] = value`. */
function setItem(container: unknown, key: string, value: unknown): void {
  if (isDict(container)) {
    setKey(container, key, value);
    return;
  }
  if (Array.isArray(container)) throw new PyTypeError("list indices must be integers or slices, not str");
  throw new PyTypeError(`'${pyTypeName(container)}' object does not support item assignment`);
}

/** Run `fn`, returning null for a TypeError or ValueError. */
function unlessValueError<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    if (materialFiles.isValueOrTypeError(error)) return null;
    throw error;
  }
}

/** `numpy.max` / `numpy.min` of a non-empty array: NaN if any value is NaN. */
function npMax(values: ArrayLike<number>): number {
  let result = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (Number.isNaN(value)) return NaN;
    if (value > result) result = value;
  }
  return result;
}

function npMin(values: ArrayLike<number>): number {
  let result = Infinity;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (Number.isNaN(value)) return NaN;
    if (value < result) result = value;
  }
  return result;
}

/** `numpy.mean` of a flat float64 array. */
function npMean(values: ArrayLike<number>): number {
  return mean(Float64Array.from(values));
}

/** `numpy.mean(rows, axis=0)` of a (rows, columns) float64 array. */
function meanRows(rows: number[][], columns: number): number[] {
  if (rows.some((row) => row.length !== columns)) {
    throw new ValueError(
      "setting an array element with a sequence. The requested array has an inhomogeneous shape after 1 " +
        `dimensions. The detected shape was (${rows.length},) + inhomogeneous part.`,
    );
  }
  return Array.from(mean({ data: Float64Array.from(rows.flat()), shape: [rows.length, columns] }, 0));
}

/** `items.sort(key=key)` as CPython does it for fewer than 64 items (count_run, then binary insertion). */
function pySortBy<T>(items: T[], key: (item: T) => number): void {
  const n = items.length;
  if (n < 2) return;
  const lt = (a: T, b: T) => key(a) < key(b);
  let run = 2;
  if (lt(items[1], items[0])) {
    while (run < n && lt(items[run], items[run - 1])) run++;
    items.splice(0, run, ...items.slice(0, run).reverse());
  } else {
    while (run < n && !lt(items[run], items[run - 1])) run++;
  }
  for (let start = run; start < n; start++) {
    const pivot = items[start];
    let left = 0;
    let right = start;
    while (left < right) {
      const middle = left + ((right - left) >> 1);
      if (lt(pivot, items[middle])) right = middle;
      else left = middle + 1;
    }
    items.splice(start, 1);
    items.splice(left, 0, pivot);
  }
}

const sortedNumbers = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b);

// ---------------------------------------------------------------------------- stage A vectors and runs

type Vectors = [e: number[], k: number[], whiteC0: number[], blackC0: number[]];

function extractStageAVectors(paramsPayload: unknown): Vectors {
  const parameters = or(pyGet(paramsPayload, "parameters"), {});
  const channels = or(pyGet(parameters, "channels"), []);
  if (!pyBool(channels) || !isDict(firstItem(channels))) {
    throw new ValueError("Stage A parameter payload is missing channel parameters");
  }
  const channel = firstItem(channels) as Dict;
  const substrates = pyIterate(or(pyGet(parameters, "substrates"), []));
  const substrate = (id: string) => substrates.find((item) => isDict(item) && get(item, "substrate_id") === id);
  const white: unknown = substrate("white");
  const black: unknown = substrate("black");
  if (!isDict(white) || !isDict(black)) {
    throw new ValueError("Stage A parameter payload is missing white/black substrate parameters");
  }
  let vectors: Vectors;
  try {
    vectors = [
      pyList(or(get(channel, "E"), [])).map(toFloat),
      pyList(or(get(channel, "k"), [])).map(toFloat),
      pyList(or(get(white, "C0"), [])).map(toFloat),
      pyList(or(get(black, "C0"), [])).map(toFloat),
    ];
  } catch (error) {
    if (!materialFiles.isValueOrTypeError(error)) throw error;
    throw new ValueError("Stage A parameter payload contains non-numeric channel vectors", { cause: error });
  }
  if (vectors.some((vector) => vector.length !== 3)) {
    throw new ValueError("Stage A parameter payload must contain 3-channel E/k/C0 vectors");
  }
  return vectors;
}

/** `_update_stage_a_payload_material_name(stage_a_payload, material_name)` */
export function updateStageAPayloadMaterialName(stageAPayload: Dict, materialName: string): Dict {
  const updated = deepcopyJson(stageAPayload);
  const parameters: unknown = pyGet(updated, "parameters");
  if (isDict(parameters)) {
    const channels: unknown = get(parameters, "channels");
    if (Array.isArray(channels) && channels.length > 0 && isDict(channels[0])) {
      setKey(channels[0], "color_name", materialName);
    }
  }
  const meta: unknown = get(updated, "meta");
  if (isDict(meta) && hasKey(meta, "material_name")) setKey(meta, "material_name", materialName);
  return updated;
}

interface FitSamples {
  schemaVersion: string;
  thicknessMm: number[];
  whiteLinear: number[][];
  blackLinear: number[][];
}

function samplesJson(samples: FitSamples): Dict {
  return {
    schema_version: samples.schemaVersion,
    thickness_mm: floats(samples.thicknessMm),
    white_linear: samples.whiteLinear.map(floats),
    black_linear: samples.blackLinear.map(floats),
  };
}

/** `_normalize_fit_samples_payload(value)`: null when the block is missing or malformed. */
function normalizeFitSamplesPayload(value: unknown): FitSamples | null {
  if (!isDict(value)) return null;
  const thicknessRaw: unknown = get(value, "thickness_mm");
  const whiteRaw: unknown = get(value, "white_linear");
  const blackRaw: unknown = get(value, "black_linear");
  if (!Array.isArray(thicknessRaw) || !Array.isArray(whiteRaw) || !Array.isArray(blackRaw)) return null;
  const thicknessMm = unlessValueError(() => thicknessRaw.map(toFloat));
  if (thicknessMm === null || thicknessMm.length === 0) return null;
  const matrix = (rows: unknown[]): number[][] | null => {
    if (rows.length !== thicknessMm.length) return null;
    const normalized: number[][] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 3) return null;
      const values = unlessValueError(() => row.map(toFloat));
      if (values === null) return null;
      normalized.push(values);
    }
    return normalized;
  };
  const whiteLinear = matrix(whiteRaw);
  const blackLinear = matrix(blackRaw);
  if (whiteLinear === null || blackLinear === null) return null;
  return { schemaVersion: strOr(get(value, "schema_version"), "1.0"), thicknessMm, whiteLinear, blackLinear };
}

function buildRun(
  paramsPayload: unknown,
  fitSummary: unknown,
  materialSummary: unknown,
  sourceSummary: unknown,
  capturedAt: string | null,
): Dict {
  const [e, k, whiteC0, blackC0] = extractStageAVectors(paramsPayload);
  const samples = normalizeFitSamplesPayload(pyGet(materialSummary, "fit_samples"));
  const run: Dict = {
    captured_at: capturedAt || materialFiles.nowIso(),
    params: { E: round6(e), k: round6(k), white_C0: round6(whiteC0), black_C0: round6(blackC0) },
    fit_summary: deepcopyJson(fitSummary),
    material_summary: deepcopyJson(materialSummary),
    source: deepcopyJson(sourceSummary),
  };
  if (samples !== null) run.samples = samplesJson(samples);
  return run;
}

/** `_build_verification_run(…)`; `captured_at` is the current time. */
export function buildVerificationRun(input: {
  paramsPayload: Dict;
  fitSummary: Dict;
  materialSummary: Dict;
  sourceSummary: Dict;
}): Dict {
  return buildRun(input.paramsPayload, input.fitSummary, input.materialSummary, input.sourceSummary, null);
}

// ---------------------------------------------------------------------------- measured preview

function printedBoardThickness(archive: Dict): number | bigint | PyFloat | null {
  const source: unknown = pyGet(archive, "source");
  const manifest: unknown = isDict(source) ? get(source, "kit_manifest") : null;
  const spec: unknown = isDict(manifest) ? get(manifest, "spec") : null;
  if (!isDict(spec)) return null;
  const height: unknown = get(spec, "layer_height_mm");
  const base: unknown = get(spec, "base_mm");
  const steps: unknown = get(spec, "max_step_layers");
  const edge = SINGLE_STAGE_BOARD_HEIGHT_MM;
  if (
    !(
      isIntOrFloat(height) && 0 < num(height) && num(height) <= edge &&
      isIntOrFloat(base) && 0 <= num(base) && num(base) <= edge &&
      isExactInt(steps) && steps > 0
    )
  ) {
    return null;
  }
  // SingleStageSpec.base_layers: int(round(base_mm / layer_height_mm)); round(inf) is an OverflowError.
  const ratio = num(base) / num(height);
  if (!Number.isFinite(ratio)) return null;
  const layers = BigInt(pyRoundInt(ratio)) + BigInt(steps);
  if (isExactInt(height)) {
    const depth = layers * BigInt(height);
    return 0 < depth && depth <= edge ? toInt(depth) : null;
  }
  const layerCount = Number(layers);
  if (!Number.isFinite(layerCount)) return null; // int too large to convert to float
  const depth = layerCount * num(height);
  return 0 < depth && depth <= edge ? F(pyRound(depth, 4)) : null;
}

function srgbRows(linear: number[][]): number[][] {
  const bytes = linearToSrgbUint8(Float64Array.from(linear.flat()));
  return linear.map((_, index) => Array.from(bytes.subarray(index * 3, index * 3 + 3)));
}

/** `measured_gradient_preview(archive)`: one saved capture's paired observations as a thumbnail. */
export function measuredGradientPreview(archive: Dict): Dict {
  const summary: unknown = pyGet(archive, "material_summary");
  const runs: unknown = get(archive, "verification_runs");
  const candidates: unknown[] = isDict(summary) ? [get(summary, "fit_samples")] : [];
  if (Array.isArray(runs)) {
    for (const run of [...runs].reverse()) if (isDict(run)) candidates.push(get(run, "samples"));
  }
  for (const candidate of candidates) {
    const samples = normalizeFitSamplesPayload(candidate);
    if (samples === null) continue;
    const thickness = samples.thicknessMm;
    const observations = [...samples.blackLinear.flat(), ...samples.whiteLinear.flat()];
    if (
      !thickness.every(Number.isFinite) || thickness.some((value) => value < 0) ||
      !observations.every(Number.isFinite) || observations.some((value) => value < 0 || value > 1)
    ) {
      continue;
    }
    const ordered = unique(Float64Array.from(thickness), { index: true }).index;
    if (ordered.length < 2) continue;
    const indices = previewStepIndices(ordered.length).map((index) => ordered[index]);
    const swatches: Dict = {
      source: "measured",
      black: srgbRows(indices.map((index) => samples.blackLinear[index])),
      white: srgbRows(indices.map((index) => samples.whiteLinear[index])),
    };
    const depth = printedBoardThickness(archive);
    if (depth !== null) swatches.board_thickness_mm = depth;
    return { preview_swatches: swatches };
  }
  return {};
}

// ---------------------------------------------------------------------------- existing runs

/** `material_dir / name` in the tree, with ".." resolved. Null when it is absolute or leaves the tree. */
function joinTreePath(directory: string, name: string): string | null {
  if (name.startsWith("/")) return null;
  const parts = directory === "" ? [] : directory.split("/");
  for (const part of name.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

/** `_load_existing_verification_runs(material_dir, archive_payload)` */
export async function loadExistingVerificationRuns(
  tree: MaterialTree,
  materialDir: string,
  archivePayload: Dict,
): Promise<Dict[]> {
  const storedRuns: unknown = pyGet(archivePayload, "verification_runs");
  if (Array.isArray(storedRuns) && storedRuns.length > 0) {
    return storedRuns.filter(isDict).map((run) => deepcopyJson(run));
  }
  const filename = strOr(get(archivePayload, "stage_a_params_file"), "stage_A_parameters.json");
  const stageAPath = joinTreePath(materialDir, filename);
  if (stageAPath === null || !tree.exists(stageAPath)) return [];
  let paramsPayload: unknown;
  try {
    paramsPayload = await materialFiles.readJson(tree, stageAPath);
  } catch (error) {
    if (materialFiles.isJsonReadError(error)) return [];
    throw error;
  }
  try {
    return [
      buildRun(
        paramsPayload,
        or(get(archivePayload, "fit_summary"), {}),
        or(get(archivePayload, "material_summary"), {}),
        or(get(archivePayload, "source"), {}),
        pyStr(
          pyBool(get(archivePayload, "updated_at"))
            ? get(archivePayload, "updated_at")
            : pyBool(get(archivePayload, "created_at"))
              ? get(archivePayload, "created_at")
              : materialFiles.nowIso(),
        ),
      ),
    ];
  } catch (error) {
    if (error instanceof ValueError) return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------- refit

/** `_average_numeric_vectors(vectors, fallback)` */
function averageNumericVectors(vectors: unknown[][], fallback: number[]): number[] {
  const normalized: number[][] = [];
  for (const vector of vectors) {
    const values = unlessValueError(() => vector.map(toFloat));
    if (values === null || values.length !== fallback.length) continue;
    normalized.push(values);
  }
  if (normalized.length === 0) return [...fallback];
  return meanRows(normalized, fallback.length);
}

interface CombinedSamples {
  thickness: number[];
  white: number[][];
  black: number[][];
}

/** `_collect_combined_run_samples(verification_runs)`: null unless every run has samples. */
function collectCombinedRunSamples(runs: Dict[]): CombinedSamples | null {
  if (runs.length === 0) return null;
  const combined: CombinedSamples = { thickness: [], white: [], black: [] };
  for (const run of runs) {
    const samples = normalizeFitSamplesPayload(pyGet(run, "samples"));
    if (samples === null) return null;
    combined.thickness.push(...samples.thicknessMm);
    combined.white.push(...samples.whiteLinear);
    combined.black.push(...samples.blackLinear);
  }
  return combined;
}

const column = (rows: number[][], channel: number) => Float64Array.from(rows, (row) => row[channel]);

interface ChannelFit {
  e: number[];
  k: number[];
  c0White: number[];
  c0Black: number[];
  rmse: number[];
}

function fitChannels(thickness: number[], white: number[][], black: number[][]): ChannelFit {
  const fit = requireFit();
  const result: ChannelFit = { e: [], k: [], c0White: [], c0Black: [], rmse: [] };
  const t = Float64Array.from(thickness);
  for (let channel = 0; channel < 3; channel++) {
    const [e, k, c0White, c0Black, rmse] = fit(t, column(white, channel), column(black, channel));
    result.e.push(e);
    result.k.push(k);
    result.c0White.push(c0White);
    result.c0Black.push(c0Black);
    result.rmse.push(rmse);
  }
  return result;
}

/** `E + (C0 - E) * exp(-k * t)` for (samples, 3) rows, flattened. */
function predictSubstrateLinear(e: number[], k: number[], c0: number[], thickness: number[]): Float64Array {
  const out = new Float64Array(thickness.length * 3);
  for (let s = 0; s < thickness.length; s++) {
    for (let c = 0; c < 3; c++) {
      const decay = Math.exp(-k[c] * thickness[s]);
      out[s * 3 + c] = e[c] + (c0[c] - e[c]) * decay;
    }
  }
  return out;
}

/** `_refit_combined_samples(thickness_mm, white_linear, black_linear)` */
function refitCombinedSamples(samples: CombinedSamples): { fit: ChannelFit; validation: Dict } {
  const fit = fitChannels(samples.thickness, samples.white, samples.black);
  if (fitOpenCV === null) throw new NotPortedError("OpenCV for material_calibration._rgb_to_lab_float is not connected");
  const predicted = Float64Array.from([
    ...predictSubstrateLinear(fit.e, fit.k, fit.c0White, samples.thickness),
    ...predictSubstrateLinear(fit.e, fit.k, fit.c0Black, samples.thickness),
  ]);
  const observed = Float64Array.from([...samples.white.flat(), ...samples.black.flat()]);
  const observedLab = rgbToLab(fitOpenCV, linearToSrgbUint8(observed));
  const predictedLab = rgbToLab(fitOpenCV, linearToSrgbUint8(predicted));
  const rows = observed.length / 3;
  const deltaE = norm({ data: observedLab.map((value, index) => value - predictedLab[index]), shape: [rows, 3] }, 1);
  const squares = predicted.map((value, index) => (value - observed[index]) ** 2);
  return {
    fit,
    validation: {
      mean_delta_e: F(deltaE.length > 0 ? npMean(deltaE) : 0.0),
      max_delta_e: F(deltaE.length > 0 ? npMax(deltaE) : 0.0),
      rmse_linear: F(observed.length > 0 ? Math.sqrt(npMean(squares)) : 0.0),
    },
  };
}

// ---------------------------------------------------------------------------- image sources and warnings

/** `_coerce_image_source(value)` */
export function coerceImageSource(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const candidate = pyLower(pyStrip(value));
  return VALID_IMAGE_SOURCES.has(candidate) ? candidate : null;
}

/** `_collect_run_image_sources(verification_runs)` */
export function collectRunImageSources(verificationRuns: Dict[]): Set<string> {
  const seen = new Set<string>();
  for (const run of verificationRuns) {
    const source: unknown = pyGet(run, "source");
    if (!isDict(source)) continue;
    const tag = coerceImageSource(get(source, "image_source"));
    if (tag !== null) seen.add(tag);
  }
  return seen;
}

/** `_collect_run_warnings(verification_runs)` */
function collectRunWarnings(runs: Dict[]): string[] {
  const values: string[] = [];
  for (const run of runs) {
    const fitSummary = or(pyGet(run, "fit_summary"), {});
    if (!isDict(fitSummary)) continue;
    const warnings: unknown = get(fitSummary, "warnings");
    if (Array.isArray(warnings)) {
      for (const value of warnings) if (pyStrip(pyStr(value))) values.push(pyStr(value));
    }
  }
  return [...new Set(values)].sort(compareCodePoints);
}

// ---------------------------------------------------------------------------- run selection

const BIAS_FLAG_C0_WHITE_HIGH = "c0_white_avg_gt_0_95";
const BIAS_FLAG_C0_WHITE_LOW = "c0_white_avg_lt_0_60";
const BIAS_FLAG_IMAGE_SOURCE_RESTORED = "image_source_restored";
const BIAS_FLAG_WHITE_SUBSTRATE_FLAT = "white_substrate_flat";
const BIAS_FLAG_BLACK_SUBSTRATE_FLAT = "black_substrate_flat";
const BIAS_FLAG_ORIENTATION_UNRELIABLE = "orientation_unreliable";
const BIAS_FLAG_MEAN_DE_HIGH = "mean_de_gt_3";
const BIAS_FLAG_C0_SESSION_OUTLIER = "c0_session_outlier";

const C0_WHITE_AVG_HIGH_THRESHOLD = 0.95;
const C0_WHITE_AVG_LOW_THRESHOLD = 0.6;
const MEAN_DELTA_E_HIGH_THRESHOLD = 3.0;
const C0_WHITE_PAIRWISE_RATIO_THRESHOLD = 1.5;
const C0_SESSION_OUTLIER_ABS_THRESHOLD = 0.05;
const C0_SESSION_OUTLIER_REL_THRESHOLD = 0.05;
const C0_SESSION_WINDOW_HOURS = 24.0;

/** Flags that mean the capture itself is compromised; only these drop a historical run. */
const STRUCTURAL_BIAS_FLAGS: ReadonlySet<string> = new Set([
  BIAS_FLAG_C0_WHITE_HIGH,
  BIAS_FLAG_C0_WHITE_LOW,
  BIAS_FLAG_IMAGE_SOURCE_RESTORED,
  BIAS_FLAG_WHITE_SUBSTRATE_FLAT,
  BIAS_FLAG_BLACK_SUBSTRATE_FLAT,
  BIAS_FLAG_MEAN_DE_HIGH,
  BIAS_FLAG_C0_SESSION_OUTLIER,
]);

/** `_safe_mean(values)` */
function safeMean(values: unknown[] | null): number | null {
  if (values === null || values.length === 0) return null;
  const numbers = unlessValueError(() => values.map(toFloat));
  if (numbers === null) return null;
  return npMean(numbers);
}

function dictOrEmpty(run: unknown, key: string): Dict {
  const value: unknown = pyGet(run, key);
  return isDict(value) ? value : {};
}

interface BiasScore {
  flags: string[];
  structural: string[];
  whiteC0Avg: number | null;
  imageSource: string | null;
}

/** `_score_run_bias(run)` */
function scoreRunBias(run: unknown): BiasScore {
  const flags: string[] = [];
  const params = dictOrEmpty(run, "params");
  const whiteC0: unknown = get(params, "white_C0");
  const whiteC0Avg = safeMean(Array.isArray(whiteC0) ? whiteC0 : null);
  if (whiteC0Avg !== null && whiteC0Avg > C0_WHITE_AVG_HIGH_THRESHOLD) flags.push(BIAS_FLAG_C0_WHITE_HIGH);
  if (whiteC0Avg !== null && whiteC0Avg < C0_WHITE_AVG_LOW_THRESHOLD) flags.push(BIAS_FLAG_C0_WHITE_LOW);

  const source = dictOrEmpty(run, "source");
  const imageSource: unknown = get(source, "image_source");
  const imageSourceStr = typeof imageSource === "string" ? imageSource : null;
  if (imageSourceStr === "restored") flags.push(BIAS_FLAG_IMAGE_SOURCE_RESTORED);

  const fitSummary = dictOrEmpty(run, "fit_summary");
  const ranking: unknown = get(fitSummary, "orientation_ranking");
  if (isDict(ranking)) {
    const whiteInfo: unknown = get(ranking, "white_orientation_info");
    if (isDict(whiteInfo) && get(whiteInfo, "flat") === true) flags.push(BIAS_FLAG_WHITE_SUBSTRATE_FLAT);
    const blackInfo: unknown = get(ranking, "black_orientation_info");
    if (isDict(blackInfo) && get(blackInfo, "flat") === true) flags.push(BIAS_FLAG_BLACK_SUBSTRATE_FLAT);
    if (get(ranking, "orientation_reliable") === false) flags.push(BIAS_FLAG_ORIENTATION_UNRELIABLE);
  }
  const overallValidation: unknown = get(fitSummary, "overall_validation");
  if (isDict(overallValidation)) {
    const meanDe: unknown = get(overallValidation, "mean_delta_e");
    if (isIntOrFloat(meanDe) && toFloat(meanDe) > MEAN_DELTA_E_HIGH_THRESHOLD) flags.push(BIAS_FLAG_MEAN_DE_HIGH);
  }
  return {
    flags,
    structural: flags.filter((flag) => STRUCTURAL_BIAS_FLAGS.has(flag)),
    whiteC0Avg,
    imageSource: imageSourceStr,
  };
}

/** `_cross_val_score_runs(verification_runs, candidate_indices)`: linear RMSE of each run predicting the others. */
function crossValScoreRuns(runs: Dict[], candidateIndices: number[]): Map<number, number> {
  const scores = new Map<number, number>();
  if (candidateIndices.length < 2) return scores;
  const samplesPerIndex = new Map<number, FitSamples>();
  for (const index of candidateIndices) {
    const samples = normalizeFitSamplesPayload(pyGet(runs[index], "samples"));
    if (samples !== null) samplesPerIndex.set(index, samples);
  }
  if (samplesPerIndex.size < 2) return scores;
  for (const [fitIndex, own] of samplesPerIndex) {
    const fit = fitChannels(own.thicknessMm, own.whiteLinear, own.blackLinear);
    const residual: number[] = [];
    for (const [otherIndex, other] of samplesPerIndex) {
      if (otherIndex === fitIndex) continue;
      const predWhite = predictSubstrateLinear(fit.e, fit.k, fit.c0White, other.thicknessMm);
      const predBlack = predictSubstrateLinear(fit.e, fit.k, fit.c0Black, other.thicknessMm);
      const white = other.whiteLinear.flat();
      const black = other.blackLinear.flat();
      for (let i = 0; i < white.length; i++) residual.push(predWhite[i] - white[i]);
      for (let i = 0; i < black.length; i++) residual.push(predBlack[i] - black[i]);
    }
    if (residual.length === 0) continue;
    scores.set(fitIndex, Math.sqrt(npMean(residual.map((value) => value * value))));
  }
  return scores;
}

/** `_check_run_against_session_c0(run, reference)`: null when the run is within the thresholds. */
function checkRunAgainstSessionC0(run: unknown, reference: Dict): Dict | null {
  const params = dictOrEmpty(run, "params");
  const whiteC0Raw: unknown = get(params, "white_C0");
  if (!Array.isArray(whiteC0Raw) || whiteC0Raw.length !== 3) return null;
  const values = unlessValueError(() => whiteC0Raw.map(toFloat));
  if (values === null) return null;
  const medianList: unknown = pyGet(reference, "median");
  if (!Array.isArray(medianList) || medianList.length !== 3) return null;
  const median = unlessValueError(() => medianList.map(toFloat));
  if (median === null) return null;
  const absDiff = values.map((value, index) => Math.abs(value - median[index]));
  const relDiff = absDiff.map((diff, index) => diff / Math.max(Math.abs(median[index]), 1e-6));
  const maxAbs = npMax(absDiff);
  const maxRel = npMax(relDiff);
  const absThreshold = toFloat(
    hasKey(reference, "abs_threshold") ? reference.abs_threshold : C0_SESSION_OUTLIER_ABS_THRESHOLD,
  );
  const relThreshold = toFloat(
    hasKey(reference, "rel_threshold") ? reference.rel_threshold : C0_SESSION_OUTLIER_REL_THRESHOLD,
  );
  if (maxAbs <= absThreshold && maxRel <= relThreshold) return null;
  return {
    run_white_c0: floats(values),
    session_median: floats(median),
    max_abs_diff: F(maxAbs),
    max_rel_diff: F(maxRel),
    abs_threshold: F(absThreshold),
    rel_threshold: F(relThreshold),
    sample_count: toInt(pyInt(or(get(reference, "sample_count"), 0))),
  };
}

interface Selection {
  json: Dict;
  selectedIndices: number[];
}

/** `_select_runs_for_refit(verification_runs, session_white_c0_reference=…)` */
function selectRunsForRefit(runs: Dict[], sessionReference: Dict | null): Selection {
  const crossValThreshold = 3;
  if (runs.length === 0) {
    return {
      json: {
        selected_indices: [],
        excluded_runs: [],
        selection_strategy: "bias_filter_v1",
        run_scores: [],
        fresh_index: null,
      },
      selectedIndices: [],
    };
  }
  const freshIndex = runs.length - 1;
  const historicalIndices = Array.from({ length: freshIndex }, (_, index) => index);
  const whiteAverages: (number | null)[] = [];
  const runScores: Dict[] = runs.map((run, index) => {
    const bias = scoreRunBias(run);
    whiteAverages.push(bias.whiteC0Avg);
    return {
      index,
      is_fresh: index === freshIndex,
      bias_flag_count: bias.flags.length,
      bias_flags: bias.flags,
      structural_flag_count: bias.structural.length,
      structural_flags: bias.structural,
      white_c0_avg: bias.whiteC0Avg === null ? null : F(bias.whiteC0Avg),
      image_source: bias.imageSource,
      cross_val_rmse: null,
    };
  });
  const excluded: Dict[] = [];

  // Layer 1: drop historical runs with more structural flags than the fresh run.
  const freshStructural = runScores[freshIndex].structural_flag_count as number;
  let cleanHistorical = historicalIndices.filter(
    (index) => (runScores[index].structural_flag_count as number) <= freshStructural,
  );
  for (const index of historicalIndices) {
    if (cleanHistorical.includes(index)) continue;
    excluded.push({
      index,
      reason: "bias_filter",
      bias_flags: [...runScores[index].bias_flags],
      structural_flags: [...runScores[index].structural_flags],
    });
  }
  let selectionStrategy = "bias_filter_v1";

  // Layer 1.5: white_C0 averages more than 1.5× apart from the fresh run.
  const freshWhite = whiteAverages[freshIndex];
  if (freshWhite !== null && freshWhite > 0.0) {
    const survived: number[] = [];
    for (const index of cleanHistorical) {
      const runWhite = whiteAverages[index];
      if (runWhite === null || runWhite <= 0.0) {
        survived.push(index);
        continue;
      }
      const high = freshWhite > runWhite ? freshWhite : runWhite; // max(run, fresh)
      const low = freshWhite < runWhite ? freshWhite : runWhite; // min(run, fresh)
      const ratio = high / low;
      if (ratio > C0_WHITE_PAIRWISE_RATIO_THRESHOLD) {
        excluded.push({
          index,
          reason: "c0_white_pairwise_mismatch",
          bias_flags: [...runScores[index].bias_flags],
          structural_flags: [...runScores[index].structural_flags],
          fresh_white_c0_avg: F(freshWhite),
          run_white_c0_avg: F(runWhite),
          ratio: F(ratio),
        });
      } else {
        survived.push(index);
      }
    }
    cleanHistorical = survived;
  }

  // Layer 2: cross-validation when enough historical runs survive.
  if (cleanHistorical.length >= crossValThreshold) {
    const candidates = [...cleanHistorical, freshIndex];
    const cvScores = crossValScoreRuns(runs, candidates);
    for (const index of candidates) {
      const score = cvScores.get(index);
      if (score !== undefined) runScores[index].cross_val_rmse = F(score);
    }
    if (cvScores.size > 0) {
      selectionStrategy = "bias_filter_v1+cross_val";
      const withScore = cleanHistorical.filter((index) => cvScores.has(index));
      if (withScore.length > 0) {
        pySortBy(withScore, (index) => cvScores.get(index)!);
        const keepCount = Math.max(1, Math.floor((withScore.length + 1) / 2));
        const kept = new Set(withScore.slice(0, keepCount));
        for (const index of cleanHistorical) if (!cvScores.has(index)) kept.add(index);
        for (const index of cleanHistorical) {
          if (kept.has(index)) continue;
          const score = cvScores.get(index);
          excluded.push({
            index,
            reason: "cross_val",
            bias_flags: [...runScores[index].bias_flags],
            cross_val_rmse: score === undefined ? null : F(score),
          });
        }
        cleanHistorical = sortedNumbers(kept);
      }
    }
  }

  let selectedIndices = sortedNumbers(new Set([...cleanHistorical, freshIndex]));

  // Layer 1.7: every selected run against the median white_C0 of the session.
  if (sessionReference !== null) {
    const survivors: number[] = [];
    let anyOutlier = false;
    for (const index of selectedIndices) {
      const diagnostic = checkRunAgainstSessionC0(runs[index], sessionReference);
      if (diagnostic === null) {
        survivors.push(index);
        continue;
      }
      const score = runScores[index];
      if (!score.bias_flags.includes(BIAS_FLAG_C0_SESSION_OUTLIER)) {
        score.bias_flags.push(BIAS_FLAG_C0_SESSION_OUTLIER);
        score.bias_flag_count = score.bias_flags.length;
      }
      if (!score.structural_flags.includes(BIAS_FLAG_C0_SESSION_OUTLIER)) {
        score.structural_flags.push(BIAS_FLAG_C0_SESSION_OUTLIER);
        score.structural_flag_count = score.structural_flags.length;
      }
      excluded.push({
        index,
        reason: "c0_session_outlier",
        bias_flags: [...score.bias_flags],
        structural_flags: [...score.structural_flags],
        ...diagnostic,
      });
      anyOutlier = true;
    }
    selectedIndices = survivors;
    if (anyOutlier && !selectionStrategy.includes("session_c0")) selectionStrategy = `${selectionStrategy}+session_c0`;
  }

  return {
    json: {
      selected_indices: selectedIndices,
      excluded_runs: excluded,
      selection_strategy: selectionStrategy,
      run_scores: runScores,
      fresh_index: freshIndex,
    },
    selectedIndices,
  };
}

// ---------------------------------------------------------------------------- session reference

/**
 * `datetime.fromisoformat` of CPython 3.12 (the C version, which works on UTF-8 bytes), as microseconds since
 * 1970 in UTC. A value without a time zone is UTC, as in `_parse_iso_datetime`. Null when Python raises.
 */
function fromIsoformat(text: string): bigint | null {
  const points = Array.from(text);
  if (points.length < 7) return null;
  for (const position of [7, 8, 10]) {
    if (position > points.length) break;
    if (/^\p{Surrogate}$/u.test(points[position] ?? "")) {
      points[position] = "T";
      break;
    }
  }
  const joined = points.join("");
  if (/\p{Surrogate}/u.test(joined)) return null; // cannot be encoded as UTF-8
  const bytes = new TextEncoder().encode(joined);
  const length = bytes.length;
  const at = (index: number) => bytes[index] ?? 0;
  const isDigit = (index: number) => at(index) >= 0x30 && at(index) <= 0x39;
  const digits = (start: number, count: number): number | null => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (!isDigit(start + i)) return null;
      value = value * 10 + at(start + i) - 0x30;
    }
    return value;
  };

  // _find_isoformat_datetime_separator
  let separator: number;
  if (length === 7) {
    separator = 7;
  } else if (at(4) === 0x2d) {
    if (at(5) === 0x57) {
      if (length < 8) return null;
      if (length > 8 && at(8) === 0x2d) {
        if (length === 9) return null;
        separator = length > 10 && isDigit(10) ? 8 : 10;
      } else {
        separator = 8;
      }
    } else {
      separator = 10;
    }
  } else if (at(4) === 0x57) {
    let index = 7;
    while (index < length && isDigit(index)) index++;
    separator = index < 9 ? index : index % 2 === 0 ? 7 : 8;
  } else {
    separator = 8;
  }

  // parse_isoformat_date
  const year = digits(0, 4);
  if (year === null) return null;
  let p = 4;
  const usesSeparator = at(p) === 0x2d;
  if (usesSeparator) p++;
  let ordinal: number;
  if (at(p) === 0x57) {
    p++;
    const week = digits(p, 2);
    if (week === null) return null;
    p += 2;
    let day = 1;
    if (p < separator) {
      if (usesSeparator && at(p++) !== 0x2d) return null;
      const parsed = digits(p, 1);
      if (parsed === null) return null;
      day = parsed;
    }
    if (year < 1 || year > 9999) return null;
    const firstDay = dayOrdinal(year, 1, 1);
    if (week <= 0 || week >= 53) {
      const firstWeekday = firstDay % 7;
      if (!(week === 53 && (firstWeekday === 4 || (firstWeekday === 3 && isLeap(year))))) return null;
    }
    if (day <= 0 || day >= 8) return null;
    const firstWeekday = (firstDay + 6) % 7;
    let week1Monday = firstDay - firstWeekday;
    if (firstWeekday > 3) week1Monday += 7;
    ordinal = week1Monday + (week - 1) * 7 + day - 1;
    if (ordinal < 1 || ordinal > dayOrdinal(9999, 12, 31)) return null;
  } else {
    const month = digits(p, 2);
    if (month === null) return null;
    p += 2;
    if (usesSeparator && at(p++) !== 0x2d) return null;
    const day = digits(p, 2);
    if (day === null) return null;
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
    ordinal = dayOrdinal(year, month, day);
  }

  let seconds = 0;
  let microseconds = 0;
  let offsetMicroseconds = 0n;
  if (length > separator) {
    p = separator;
    const lead = at(p);
    p += (lead & 0x80) === 0 ? 1 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf0) === 0xf0 ? 4 : 2;
    const end = length;
    // parse_isoformat_time
    let zone = p;
    do {
      const c = at(zone);
      if (c === 0x2b || c === 0x2d || c === 0x5a) break;
    } while (++zone < end);
    const time = parseTime(at, digits, p, zone);
    if (time.rv < 0) return null;
    if (zone === end) {
      if (time.rv === 1) return null;
    } else if (at(zone) === 0x5a) {
      if (at(zone + 1) !== 0) return null;
    } else {
      const sign = at(zone) === 0x2d ? -1 : 1;
      const offset = parseTime(at, digits, zone + 1, end);
      if (offset.rv !== 0) return null;
      const offsetSeconds = sign * (offset.values[0] * 3600 + offset.values[1] * 60 + offset.values[2]);
      if (offsetSeconds !== 0) {
        const total = BigInt(offsetSeconds) * 1_000_000n + BigInt(sign * offset.microsecond);
        if (total <= -86_400_000_000n || total >= 86_400_000_000n) return null;
        offsetMicroseconds = total;
      }
    }
    const [hour, minute, second] = time.values;
    if (hour > 23 || minute > 59 || second > 59) return null;
    seconds = hour * 3600 + minute * 60 + second;
    microseconds = time.microsecond;
  }
  const days = BigInt(ordinal - dayOrdinal(1970, 1, 1));
  return (days * 86_400n + BigInt(seconds)) * 1_000_000n + BigInt(microseconds) - offsetMicroseconds;
}

/** parse_hh_mm_ss_ff of CPython: rv is 0 at the end of the text, 1 when more follows, negative on errors. */
function parseTime(
  at: (index: number) => number,
  digits: (start: number, count: number) => number | null,
  start: number,
  end: number,
): { rv: number; values: number[]; microsecond: number } {
  const values = [0, 0, 0];
  let p = start;
  let hasSeparator = true;
  for (let i = 0; i < 3; i++) {
    const value = digits(p, 2);
    if (value === null) return { rv: -3, values, microsecond: 0 };
    values[i] = value;
    p += 2;
    const c = at(p++);
    if (i === 0) hasSeparator = c === 0x3a;
    if (p >= end) return { rv: c !== 0 ? 1 : 0, values, microsecond: 0 };
    if (hasSeparator && c === 0x3a) continue;
    if (c === 0x2e || c === 0x2c) break;
    if (!hasSeparator) p--;
    else return { rv: -4, values, microsecond: 0 };
  }
  const toParse = Math.min(end - p, 6);
  let microsecond = digits(p, toParse);
  if (microsecond === null) return { rv: -3, values, microsecond: 0 };
  p += toParse;
  if (toParse < 6) microsecond *= 10 ** (6 - toParse);
  while (at(p) >= 0x30 && at(p) <= 0x39) p++;
  return { rv: at(p) !== 0 ? 1 : 0, values, microsecond };
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  return month === 2 ? (isLeap(year) ? 29 : 28) : [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** `date(year, month, day).toordinal()`; day 1 is 0001-01-01. */
function dayOrdinal(year: number, month: number, day: number): number {
  const y = year - 1;
  const before = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334][month - 1] + (month > 2 && isLeap(year) ? 1 : 0);
  return y * 365 + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + before + day;
}

/** `_parse_iso_datetime(value)` as microseconds since 1970 (UTC), or null. */
export function parseIsoDatetime(value: unknown): bigint | null {
  if (typeof value !== "string") return null;
  let text = pyStrip(value);
  if (!text) return null;
  if (text.endsWith("Z")) text = `${text.slice(0, -1)}+00:00`;
  return fromIsoformat(text);
}

const SESSION_WINDOW_MICROSECONDS = BigInt(C0_SESSION_WINDOW_HOURS * 3600) * 1_000_000n;

/** `_collect_session_white_c0_samples(…)`: the white_C0 of other materials in the same session. */
async function collectSessionWhiteC0Samples(
  tree: MaterialTree,
  materialsRoot: string,
  imageSource: string | null,
  capturedAt: bigint | null,
  excludeDirectory: string | null,
): Promise<number[][]> {
  if (!tree.exists(materialsRoot)) return [];
  const samples: number[][] = [];
  for (const archivePath of tree.files(materialsRoot)) {
    if (baseName(archivePath) !== "material.json") continue;
    if (excludeDirectory !== null && parentPath(archivePath) === excludeDirectory) continue;
    let payload: unknown;
    try {
      payload = await materialFiles.readJson(tree, archivePath);
    } catch (error) {
      if (materialFiles.isJsonReadError(error)) continue;
      throw error;
    }
    const runs: unknown = pyGet(payload, "verification_runs");
    if (!Array.isArray(runs)) continue;
    const aggregation: unknown = get(payload as Dict, "aggregation");
    const archiveImageSource: unknown = isDict(aggregation) ? get(aggregation, "image_source") : null;
    const archiveImageSourceStr = typeof archiveImageSource === "string" ? archiveImageSource : null;
    for (const run of runs) {
      if (!isDict(run)) continue;
      const runSource = dictOrEmpty(run, "source");
      const runImageSourceValue: unknown = get(runSource, "image_source");
      const runImageSource = typeof runImageSourceValue === "string" ? runImageSourceValue : archiveImageSourceStr;
      if (imageSource !== runImageSource) continue;
      const runCaptured = parseIsoDatetime(get(run, "captured_at"));
      if (capturedAt !== null) {
        if (runCaptured === null) continue;
        const difference = runCaptured > capturedAt ? runCaptured - capturedAt : capturedAt - runCaptured;
        if (difference > SESSION_WINDOW_MICROSECONDS) continue;
      }
      const params = dictOrEmpty(run, "params");
      const whiteC0Raw: unknown = get(params, "white_C0");
      if (!Array.isArray(whiteC0Raw) || whiteC0Raw.length !== 3) continue;
      const values = unlessValueError(() => whiteC0Raw.map(toFloat));
      if (values === null) continue;
      samples.push(values);
    }
  }
  return samples;
}

/** Path as a `MaterialTree` path: no empty or "." parts. */
function cleanPath(path: string): string {
  return path.split("/").filter((part) => part !== "" && part !== ".").join("/");
}

/** `_compute_session_white_c0_reference(materials_root, …)`: the per-channel median white_C0 of the session. */
export async function computeSessionWhiteC0Reference(
  tree: MaterialTree,
  materialsRoot: string,
  options: { imageSource: string | null; capturedAtIso: string | null; excludeDirectory: string },
): Promise<Dict | null> {
  await prepareMaterialRuns();
  const capturedAt = parseIsoDatetime(options.capturedAtIso);
  const samples = await collectSessionWhiteC0Samples(
    tree,
    cleanPath(materialsRoot),
    options.imageSource,
    capturedAt,
    cleanPath(options.excludeDirectory),
  );
  if (samples.length === 0) return null;
  const median = medianColumns(Float64Array.from(samples.flat()), samples.length, 3);
  return {
    median: floats(median),
    sample_count: samples.length,
    image_source: options.imageSource,
    window_hours: F(C0_SESSION_WINDOW_HOURS),
    abs_threshold: F(C0_SESSION_OUTLIER_ABS_THRESHOLD),
    rel_threshold: F(C0_SESSION_OUTLIER_REL_THRESHOLD),
    captured_at_anchor: options.capturedAtIso,
  };
}

// ---------------------------------------------------------------------------- aggregation

const toSrgbList = (values: number[]): number[] => Array.from(linearToSrgbUint8(Float64Array.from(values)));

/** `_aggregate_stage_a_runs(…)`: the parameters, fit summary and material summary. */
export function aggregateStageARuns(input: {
  materialName: string;
  paramsPayload: Dict;
  fitSummary: Dict;
  materialSummary: Dict;
  verificationRuns: Dict[];
  sessionWhiteC0Reference: Dict | null;
}): [params: Dict, fitSummary: Dict, materialSummary: Dict] {
  const { materialName, paramsPayload, fitSummary, materialSummary, verificationRuns } = input;
  const [fallbackE, fallbackK, fallbackWhite, fallbackBlack] = extractStageAVectors(paramsPayload);
  const aggregatedWarnings = collectRunWarnings(verificationRuns);

  const selection = selectRunsForRefit(verificationRuns, input.sessionWhiteC0Reference);
  const selectedRuns = selection.selectedIndices.map((index) => verificationRuns[index]);

  let aggE: number[];
  let aggK: number[];
  let aggWhite: number[];
  let aggBlack: number[];
  let aggregationMethod: string;
  let overallValidation: unknown;
  const combined = collectCombinedRunSamples(selectedRuns);
  if (combined !== null) {
    const { fit, validation } = refitCombinedSamples(combined);
    [aggE, aggK, aggWhite, aggBlack] = [fit.e, fit.k, fit.c0White, fit.c0Black];
    aggregationMethod = "refit_combined_samples";
    const ov: Dict = { ...validation, channel_rmse: floats(fit.rmse) };
    const perRunMeanDe: number[] = [];
    for (const run of selectedRuns) {
      const runOv: unknown = or(pyGet(or(pyGet(run, "fit_summary"), {}), "overall_validation"), {});
      // ov["mean_delta_e"]: KeyError, TypeError and ValueError skip the run.
      if (!isDict(runOv) || !hasKey(runOv, "mean_delta_e")) continue;
      const value = unlessValueError(() => toFloat(runOv.mean_delta_e));
      if (value !== null) perRunMeanDe.push(value);
    }
    if (perRunMeanDe.length > 0) ov.best_run_mean_delta_e = F(npMin(perRunMeanDe));
    overallValidation = ov;
  } else {
    const vectors = (key: string) =>
      selectedRuns.map((run) => pyList(or(pyGet(or(pyGet(run, "params"), {}), key), [])));
    aggE = averageNumericVectors(vectors("E"), fallbackE);
    aggK = averageNumericVectors(vectors("k"), fallbackK);
    aggWhite = averageNumericVectors(vectors("white_C0"), fallbackWhite);
    aggBlack = averageNumericVectors(vectors("black_C0"), fallbackBlack);
    aggregationMethod = "mean";

    const meanDeltaE: number[] = [];
    const maxDeltaE: number[] = [];
    const rmseLinear: number[] = [];
    const channelRmse: number[][] = [];
    for (const run of selectedRuns) {
      const runFitSummary = or(pyGet(run, "fit_summary"), {});
      if (!isDict(runFitSummary)) continue;
      let ov = or(get(runFitSummary, "overall_validation"), {});
      if (!isDict(ov)) ov = {};
      const runOv = ov as Dict;
      unlessValueError(() => {
        if (hasKey(runOv, "mean_delta_e")) meanDeltaE.push(toFloat(runOv.mean_delta_e));
        if (hasKey(runOv, "max_delta_e")) maxDeltaE.push(toFloat(runOv.max_delta_e));
        if (hasKey(runOv, "rmse_linear")) rmseLinear.push(toFloat(runOv.rmse_linear));
      });
      const perRun: unknown = get(runOv, "channel_rmse");
      if (Array.isArray(perRun)) {
        const values = unlessValueError(() => perRun.map(toFloat));
        if (values !== null) channelRmse.push(values);
      }
    }
    const ov: unknown = deepcopyJson(or(pyGet(fitSummary, "overall_validation"), {}));
    if (meanDeltaE.length > 0) {
      setItem(ov, "mean_delta_e", F(npMean(meanDeltaE)));
      setItem(ov, "best_run_mean_delta_e", F(npMin(meanDeltaE)));
    }
    if (maxDeltaE.length > 0) setItem(ov, "max_delta_e", F(npMax(maxDeltaE)));
    if (rmseLinear.length > 0) setItem(ov, "rmse_linear", F(npMean(rmseLinear)));
    if (channelRmse.length > 0) setItem(ov, "channel_rmse", floats(meanRows(channelRmse, channelRmse[0].length)));
    overallValidation = ov;
  }

  setItem(overallValidation, "verification_count", verificationRuns.length);
  setItem(overallValidation, "aggregation_method", aggregationMethod);
  setItem(overallValidation, "selected_run_count", selectedRuns.length);
  setItem(overallValidation, "selection_strategy", selection.json.selection_strategy);

  const aggregatedFitSummary: unknown = deepcopyJson(fitSummary);
  setItem(aggregatedFitSummary, "colors", [materialName]);
  setItem(aggregatedFitSummary, "warnings", aggregatedWarnings);
  setItem(aggregatedFitSummary, "overall_validation", overallValidation);

  const aggregatedMaterialSummary: unknown = deepcopyJson(materialSummary);
  setItem(aggregatedMaterialSummary, "white_zero_rgb", toSrgbList(aggWhite));
  setItem(aggregatedMaterialSummary, "black_zero_rgb", toSrgbList(aggBlack));
  setItem(aggregatedMaterialSummary, "estimated_rgb", toSrgbList(aggE));
  setItem(aggregatedMaterialSummary, "estimated_k", round6(aggK));
  setItem(aggregatedMaterialSummary, "verification_count", verificationRuns.length);
  setItem(aggregatedMaterialSummary, "aggregation_method", aggregationMethod);
  setItem(aggregatedMaterialSummary, "selected_run_count", selectedRuns.length);
  if (isDict(aggregatedMaterialSummary)) delete aggregatedMaterialSummary.fit_samples;

  const aggregatedParams = deepcopyJson(paramsPayload);
  const meta: unknown = setDefault(aggregatedParams, "meta", {});
  setItem(meta, "generated_at", materialFiles.nowIso());
  setItem(meta, "warnings", aggregatedWarnings);
  setItem(meta, "verification_count", verificationRuns.length);
  setItem(meta, "aggregation_method", aggregationMethod);
  setItem(meta, "selection", deepcopyJson(selection.json));
  const parameters = setDefault(aggregatedParams, "parameters", {}) as Dict;
  const channels: unknown = or(pyGet(parameters, "channels"), []);
  if (pyBool(channels) && isDict(firstItem(channels))) {
    const channel = firstItem(channels) as Dict;
    setKey(channel, "color_name", materialName);
    setKey(channel, "E", round6(aggE));
    setKey(channel, "k", round6(aggK));
  }
  for (const substrate of pyIterate(or(get(parameters, "substrates"), []))) {
    if (!isDict(substrate)) continue;
    if (get(substrate, "substrate_id") === "white") setKey(substrate, "C0", round6(aggWhite));
    else if (get(substrate, "substrate_id") === "black") setKey(substrate, "C0", round6(aggBlack));
  }
  const fittedSubstrates: unknown = setDefault(aggregatedParams, "fitted_substrates", {});
  setItem(fittedSubstrates, "white", { C0: round6(aggWhite) });
  setItem(fittedSubstrates, "black", { C0: round6(aggBlack) });
  const validation: unknown = setDefault(aggregatedParams, "validation", {});
  setItem(validation, "overall", overallValidation);
  return [aggregatedParams, aggregatedFitSummary as Dict, aggregatedMaterialSummary as Dict];
}

// ---------------------------------------------------------------------------- history

/** `_safe_float_list(value)` */
function safeFloatList(value: unknown): (number | PyFloat)[] {
  if (!Array.isArray(value)) return [];
  return floats(unlessValueError(() => value.map(toFloat)) ?? []);
}

/** `_summarize_verification_runs(verification_runs)` */
export function summarizeVerificationRuns(verificationRuns: Dict[]): Dict[] {
  return verificationRuns.map((run, position) => {
    let runFitSummary = or(pyGet(run, "fit_summary"), {});
    let runMaterialSummary = or(get(run, "material_summary"), {});
    let runSource = or(get(run, "source"), {});
    let runParams = or(get(run, "params"), {});
    if (!isDict(runFitSummary)) runFitSummary = {};
    if (!isDict(runMaterialSummary)) runMaterialSummary = {};
    if (!isDict(runSource)) runSource = {};
    if (!isDict(runParams)) runParams = {};
    let overallValidation = or(get(runFitSummary as Dict, "overall_validation"), {});
    if (!isDict(overallValidation)) overallValidation = {};
    const ov = overallValidation as Dict;
    let meanDeltaE: number | null = null;
    let rmseLinear: number | null = null;
    unlessValueError(() => {
      if (hasKey(ov, "mean_delta_e")) meanDeltaE = toFloat(ov.mean_delta_e);
      if (hasKey(ov, "rmse_linear")) rmseLinear = toFloat(ov.rmse_linear);
    });
    const material = runMaterialSummary as Dict;
    const params = runParams as Dict;
    const source = runSource as Dict;
    return {
      verification_index: position + 1,
      captured_at: get(run, "captured_at") as unknown,
      mean_delta_e: meanDeltaE === null ? null : F(meanDeltaE),
      rmse_linear: rmseLinear === null ? null : F(rmseLinear),
      estimated_rgb: materialFiles.safeRgbTriplet(get(material, "estimated_rgb")),
      estimated_k: safeFloatList(or(get(material, "estimated_k"), get(params, "k"))),
      e_values: safeFloatList(get(params, "E")),
      k_values: safeFloatList(get(params, "k")),
      white_c0_values: safeFloatList(get(params, "white_C0")),
      black_c0_values: safeFloatList(get(params, "black_C0")),
      white_detected_orientation: get(source, "white_detected_orientation") as unknown,
      black_detected_orientation: get(source, "black_detected_orientation") as unknown,
    };
  });
}

export const materialRuns: MaterialRunsPort = {
  loadExistingVerificationRuns,
  summarizeVerificationRuns,
  measuredGradientPreview,
  coerceImageSource,
  collectRunImageSources,
  buildVerificationRun,
  computeSessionWhiteC0Reference,
  aggregateStageARuns,
  updateStageAPayloadMaterialName,
};
