// SPDX-License-Identifier: AGPL-3.0-only

/** Test inputs and references created by tools/oracle/gen_svg_core_cases.py and svg_core_reference.py. */

import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { BuiltinError } from "../../src/engine/errors";
import {
  analyzeSvg, canonicalizeGridRegions, findHolesMm, projectRegionsToGrid,
} from "../../src/wasm/svg_core.ts";
import {
  polygonsToReference, toReference,
  type Outcome, type ReferenceAnalysis, type ReferenceRegions,
} from "./svg_core_compare.ts";

type Num = number | string;

export interface Cases {
  analyze: { id: string; svg?: string; svg_b64?: string; width: Num; tolerance: Num; strokes: boolean }[];
  regions: { id: string; op: "project" | "canonicalize"; regions: Num[][][]; units?: Num }[];
  holes: { id: string; rings: Num[][]; area: Num; width: Num }[];
}

export interface Reference {
  meta: Record<string, unknown>;
  analyze: Record<string, Outcome<ReferenceAnalysis>>;
  regions: Record<string, Outcome<ReferenceRegions>>;
  holes: Record<string, Outcome<ReferenceRegions>>;
}

export const SMALL = new URL("../../../tests/fixtures/svg_core/", import.meta.url);
/** Created by tools/oracle/gen_svg_core_boundary.py. */
export const BOUNDARY = new URL("boundary/", SMALL);
/** Deep and memory-heavy cases, created by tools/oracle/gen_svg_core_stress.py. */
export const STRESS = new URL("stress/", SMALL);
/** Not committed: run the scripts in tools/oracle to create them. */
export const MEDIUM = new URL("../../../tests/local-data/svg_core/medium/", import.meta.url);
export const LARGE = new URL("../../../tests/local-data/svg_core/large/", import.meta.url);

export function exists(directory: URL, name: string): boolean {
  return existsSync(new URL(name, directory));
}

export function load<T>(directory: URL, name: string): T {
  return JSON.parse(gunzipSync(readFileSync(new URL(name, directory))).toString()) as T;
}

export function number(value: Num): number {
  if (typeof value === "number") return value;
  return value === "nan" ? Number.NaN : value === "inf" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
}

export function svgBytes(test: Cases["analyze"][number]): Uint8Array {
  return test.svg === undefined ? Buffer.from(test.svg_b64!, "base64") : new TextEncoder().encode(test.svg);
}

function outcome<T>(run: () => T): Outcome<T> {
  try {
    return { result: run() };
  } catch (error) {
    if (!(error instanceof BuiltinError)) throw error;
    return { error: (error as Error).name, message: (error as Error).message };
  }
}

const ring = (values: Num[]) => Float64Array.from(values, number);

export const runAnalyze = (test: Cases["analyze"][number]) =>
  outcome(() => toReference(analyzeSvg(svgBytes(test), number(test.width), number(test.tolerance), test.strokes)));

export const runRegions = (test: Cases["regions"][number]) =>
  outcome(() => {
    const regions = test.regions.map((rings) => rings.map(ring));
    const result = test.op === "project"
      ? projectRegionsToGrid(regions, number(test.units!))
      : canonicalizeGridRegions(regions);
    return result.map(polygonsToReference);
  });

export const runHoles = (test: Cases["holes"][number]) =>
  outcome(() => findHolesMm(test.rings.map(ring), number(test.area), number(test.width)).map(polygonsToReference));
