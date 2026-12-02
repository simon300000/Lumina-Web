// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_material_runs.py, the _aggregate_stage_a_runs cases that call _fit_component.
// Here they run end to end with the real fitComponent (core/single_stage/material_calibration.ts) instead of the
// replayed calls of material_runs.test.ts.
//
// Pass criteria, fixed before this test was first run (level E): the same as material_runs.test.ts for these cases:
// the result as JSON (values, key order, int versus float), with `cross_val_rmse` and `rmse_linear` within 1e-14.
// fitComponent itself has fits that differ from upstream beyond its criteria (marked `unresolved:` by numerics,
// waiting for the user). A case whose saved values differ because of them is listed in UNRESOLVED: it is reported
// as skipped, not passed, and a separate test checks that exactly the listed cases differ.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { nativeOpenCV } from "../src/core/native_reference";
import { fitComponent } from "../src/core/single_stage/material_calibration";
import { aggregateStageARuns, setFitComponent } from "../src/core/single_stage/material_runs";
import { pyTypeName } from "../src/lib/py_builtins";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/material_runs/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8")) as any;

interface Case { name: string; input: string; output?: string; error?: [string, string]; fit_calls?: string }

/** Cases whose saved values differ because of the unresolved fitComponent differences. */
// Listed after the first run (5 failed | 1 passed): every case that calls _fit_component differs.
const UNRESOLVED: string[] = ["cross validation", "cross validation, one without samples", "refit fresh only", "refit two runs"];

const TOLERANT_KEYS = new Set(["cross_val_rmse", "rmse_linear"]);

/** The first difference, as a path, or null. */
function difference(actual: unknown, reference: unknown, path: string, tolerant: boolean): string | null {
  if (Array.isArray(reference)) {
    if (!Array.isArray(actual) || actual.length !== reference.length) return path;
    for (const [index, item] of reference.entries()) {
      const found = difference(actual[index], item, `${path}[${index}]`, tolerant);
      if (found !== null) return found;
    }
    return null;
  }
  if (reference !== null && typeof reference === "object" && !(reference instanceof PyFloat)) {
    if (actual === null || typeof actual !== "object") return path;
    if (JSON.stringify(Object.keys(actual)) !== JSON.stringify(Object.keys(reference))) return path;
    for (const [key, item] of Object.entries(reference)) {
      const found = difference((actual as Record<string, unknown>)[key], item, `${path}.${key}`,
        tolerant || TOLERANT_KEYS.has(key));
      if (found !== null) return found;
    }
    return null;
  }
  if (pyTypeName(actual) !== pyTypeName(reference)) return path;
  if (tolerant && pyTypeName(reference) === "float") {
    const a = Number(actual);
    const b = Number(reference);
    return (Number.isNaN(b) ? Number.isNaN(a) : Math.abs(a - b) <= 1e-14) ? null : path;
  }
  const text = (value: unknown) => pyJsonDumps(value, { ensureAscii: false });
  return text(actual) === text(reference) ? null : path;
}

const fitCases = (expected.aggregate_stage_a_runs as Case[]).filter((c) => c.fit_calls !== undefined);
const differing = new Map<string, string>();

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(expected.now.replace("+00:00", "Z")));
  setFitComponent(fitComponent, await nativeOpenCV());
});

afterAll(() => {
  vi.useRealTimers();
  setFitComponent(null);
});

it("has cases that call _fit_component", () => {
  expect(fitCases.length).toBeGreaterThan(0);
});

it.for(fitCases.map((c) => [UNRESOLVED.includes(c.name) ? `unresolved: ${c.name}` : c.name, c] as const))(
  "%s", async ([, c], context) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const args = pyJsonLoads(c.input) as any;
    let found: string | null;
    try {
      const output = aggregateStageARuns({
        materialName: args.material_name,
        paramsPayload: args.params_payload,
        fitSummary: args.fit_summary,
        materialSummary: args.material_summary,
        verificationRuns: args.verification_runs,
        sessionWhiteC0Reference: args.session_white_c0_reference,
      });
      found = c.error !== undefined ? "error expected"
        : difference(pyJsonLoads(pyJsonDumps(output, { ensureAscii: false })), pyJsonLoads(c.output!), "$", false);
    } catch (error) {
      const { name, message } = error as Error;
      found = c.error !== undefined && JSON.stringify([name.replace(/^Py/, ""), message]) === JSON.stringify(c.error)
        ? null : `error ${name}: ${message}`;
    }
    if (found !== null) differing.set(c.name, found);
    if (UNRESOLVED.includes(c.name)) {
      context.skip();
      return;
    }
    expect(found).toBeNull();
  },
);

it("only the UNRESOLVED cases differ", () => {
  expect([...differing.keys()].sort()).toEqual([...UNRESOLVED].sort());
});

/** Whether fitComponent gives another result than upstream for one of the case's recorded _fit_component calls. */
function fitDiffers(c: Case): boolean {
  const calls = pyJsonLoads(c.fit_calls!) as { thickness_mm: unknown[]; white_obs: unknown[]; black_obs: unknown[]; result: unknown[] }[];
  return calls.some((call) => {
    const result = fitComponent(
      Float64Array.from(call.thickness_mm, Number), Float64Array.from(call.white_obs, Number),
      Float64Array.from(call.black_obs, Number),
    );
    return result.some((value, index) => !Object.is(value, Number(call.result[index])));
  });
}

it("every UNRESOLVED case has a _fit_component call whose result differs from upstream", () => {
  for (const name of UNRESOLVED) expect(fitDiffers(fitCases.find((c) => c.name === name)!), name).toBe(true);
});
