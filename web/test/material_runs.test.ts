// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_runs.py (core/single_stage/material_runs.py). The material library of
// tests/fixtures/material_runs/materials is written to the user's files as "materials/", and materials_list as
// "materials_list/". The current time is fixed to the reference's `now` on both sides.
//
// Pass criteria, fixed before the implementation was run (level E unless stated):
// - Every case gives the same result as JSON text (json.dumps): values, key order, int versus float, NaN; or the
//   same error type and message. Sets are compared as sorted lists, timestamps as UTC microseconds.
// - Cases that need _fit_component replay the reference's calls: each call must receive exactly the recorded
//   thickness and observation arrays, and returns the recorded result; all recorded calls must be made.
//   In these cases, values computed from exp() (`cross_val_rmse` and `rmse_linear`) may differ by at most 1e-14
//   (Math.exp and NumPy's exp are different libm; the values are root mean squares of residuals in [0, 1]).
//   Everything else in these cases, including sRGB bytes and Lab-based delta E, must be equal.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nativeOpenCV } from "../src/core/native_reference";
import { MaterialTree } from "../src/core/single_stage/material_tree";
import {
  aggregateStageARuns,
  buildVerificationRun,
  collectRunImageSources,
  coerceImageSource,
  computeSessionWhiteC0Reference,
  loadExistingVerificationRuns,
  materialRuns,
  measuredGradientPreview,
  parseIsoDatetime,
  setFitComponent,
  summarizeVerificationRuns,
  updateStageAPayloadMaterialName,
} from "../src/core/single_stage/material_runs";
import { changeUserFiles } from "../src/engine/user_files";
import { pyTypeName } from "../src/lib/py_builtins";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_runs/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;

interface Case {
  name: string;
  input: string;
  output?: string;
  error?: [string, string];
  fit_calls?: string;
}

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  await changeUserFiles(async (changes) => {
    for (const top of ["materials", "materials_list"]) {
      const root = join(fixtures, top);
      for (const file of files(root)) {
        await changes.write(`${top}/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
      }
    }
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(expected.now.replace("+00:00", "Z")));
});

afterAll(() => {
  vi.useRealTimers();
  setFitComponent(null);
});

const TOLERANT_KEYS = new Set(["cross_val_rmse", "rmse_linear"]);

function jsonText(value: unknown): string {
  const plain = value instanceof Set ? [...value].sort() : value;
  return pyJsonDumps(plain, { ensureAscii: false });
}

/** Compare parsed JSON: same structure and number types; floats under TOLERANT_KEYS within 1e-14. */
function compare(actual: unknown, reference: unknown, path: string, tolerant: boolean): void {
  if (Array.isArray(reference)) {
    expect(Array.isArray(actual), path).toBe(true);
    expect((actual as unknown[]).length, path).toBe(reference.length);
    reference.forEach((item, index) => compare((actual as unknown[])[index], item, `${path}[${index}]`, tolerant));
    return;
  }
  if (reference !== null && typeof reference === "object" && !(reference instanceof PyFloat)) {
    expect(Object.keys(actual as object), path).toEqual(Object.keys(reference));
    for (const [key, item] of Object.entries(reference)) {
      compare((actual as Record<string, unknown>)[key], item, `${path}.${key}`, tolerant || TOLERANT_KEYS.has(key));
    }
    return;
  }
  expect(pyTypeName(actual), path).toBe(pyTypeName(reference));
  if (tolerant && pyTypeName(reference) === "float") {
    const a = Number(actual);
    const b = Number(reference);
    if (Number.isNaN(b)) expect(a, path).toBeNaN();
    else expect(Math.abs(a - b), path).toBeLessThanOrEqual(1e-14);
    return;
  }
  expect(jsonText(actual), path).toBe(jsonText(reference));
}

async function connectFit(c: Case): Promise<() => void> {
  if (c.fit_calls === undefined) {
    setFitComponent(null);
    return () => undefined;
  }
  const calls = pyJsonLoads(c.fit_calls) as { thickness_mm: unknown[]; white_obs: unknown[]; black_obs: unknown[]; result: unknown[] }[];
  let next = 0;
  setFitComponent((thickness, white, black) => {
    const call = calls[next++];
    expect(call, "an unexpected _fit_component call").toBeDefined();
    expect([...thickness]).toEqual(call.thickness_mm.map(Number));
    expect([...white]).toEqual(call.white_obs.map(Number));
    expect([...black]).toEqual(call.black_obs.map(Number));
    return call.result.map(Number) as [number, number, number, number, number];
  }, await nativeOpenCV());
  return () => expect(next, "number of _fit_component calls").toBe(calls.length);
}

async function check(c: Case, fn: () => unknown): Promise<void> {
  const done = await connectFit(c);
  let output: unknown;
  let error: [string, string] | undefined;
  try {
    output = await fn();
  } catch (caught) {
    const { name, message } = caught as Error;
    error = [name.replace(/^Py/, ""), message];
  }
  if (c.error !== undefined) {
    expect(error).toEqual(c.error);
    return;
  }
  expect(error).toBeUndefined();
  done();
  if (c.fit_calls === undefined) expect(jsonText(output)).toBe(c.output);
  else compare(pyJsonLoads(jsonText(output)), pyJsonLoads(c.output!), "$", false);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input = (c: Case): any => pyJsonLoads(c.input);
const cases = (name: string): [string, Case][] => (expected[name] as Case[]).map((c) => [c.name, c]);

describe("_coerce_image_source", () => {
  it.each(cases("coerce_image_source"))("%s", (_, c) => check(c, () => coerceImageSource(input(c))));
});

describe("_collect_run_image_sources", () => {
  it.each(cases("collect_run_image_sources"))("%s", (_, c) => check(c, () => collectRunImageSources(input(c))));
});

describe("_build_verification_run", () => {
  it.each(cases("build_verification_run"))("%s", (_, c) =>
    check(c, () => {
      const args = input(c);
      return buildVerificationRun({
        paramsPayload: args.params_payload,
        fitSummary: args.fit_summary,
        materialSummary: args.material_summary,
        sourceSummary: args.source_summary,
      });
    }));
});

describe("_update_stage_a_payload_material_name", () => {
  it.each(cases("update_stage_a_payload_material_name"))("%s", (_, c) =>
    check(c, () => {
      const [payload, name] = input(c);
      return updateStageAPayloadMaterialName(payload, name);
    }));
});

describe("_summarize_verification_runs", () => {
  it.each(cases("summarize_verification_runs"))("%s", (_, c) => check(c, () => summarizeVerificationRuns(input(c))));
});

describe("measured_gradient_preview", () => {
  it.each(cases("measured_gradient_preview"))("%s", (_, c) => check(c, () => measuredGradientPreview(input(c))));
});

describe("_aggregate_stage_a_runs", () => {
  it.each(cases("aggregate_stage_a_runs"))("%s", (_, c) =>
    check(c, () => {
      const args = input(c);
      return aggregateStageARuns({
        materialName: args.material_name,
        paramsPayload: args.params_payload,
        fitSummary: args.fit_summary,
        materialSummary: args.material_summary,
        verificationRuns: args.verification_runs,
        sessionWhiteC0Reference: args.session_white_c0_reference,
      });
    }));
});

describe("_parse_iso_datetime", () => {
  it.each(cases("parse_iso_datetime"))("%s", (_, c) =>
    check(c, () => {
      const micros = parseIsoDatetime(input(c));
      return micros === null ? null : String(micros);
    }));
});

describe("_load_existing_verification_runs", () => {
  it.each(cases("load_existing_verification_runs"))("%s", (_, c) =>
    check(c, async () => {
      const { directory, archive } = input(c);
      const tree = await MaterialTree.load("materials");
      return loadExistingVerificationRuns(tree, `materials/${directory}`, archive);
    }));
});

describe("_compute_session_white_c0_reference", () => {
  it.each(cases("compute_session_white_c0_reference"))("%s", (_, c) =>
    check(c, async () => {
      const { root, image_source: imageSource, anchor, exclude } = input(c);
      const tree = await MaterialTree.load(root);
      return computeSessionWhiteC0Reference(tree, root, {
        imageSource,
        capturedAtIso: anchor,
        excludeDirectory: `${root}/${exclude}`,
      });
    }));
});

it("materialRuns implements the port", () => {
  expect(Object.keys(materialRuns).sort()).toEqual([
    "aggregateStageARuns", "buildVerificationRun", "coerceImageSource", "collectRunImageSources",
    "computeSessionWhiteC0Reference", "loadExistingVerificationRuns", "measuredGradientPreview",
    "summarizeVerificationRuns", "updateStageAPayloadMaterialName",
  ]);
});

it("cases that need _fit_component throw NotPortedError without it", () => {
  setFitComponent(null);
  const c = (expected.aggregate_stage_a_runs as Case[]).find((item) => item.fit_calls !== undefined)!;
  const args = input(c);
  expect(() => aggregateStageARuns({
    materialName: args.material_name,
    paramsPayload: args.params_payload,
    fitSummary: args.fit_summary,
    materialSummary: args.material_summary,
    verificationRuns: args.verification_runs,
    sessionWhiteC0Reference: args.session_white_c0_reference,
  })).toThrow(/_fit_component is not ported yet/);
});
