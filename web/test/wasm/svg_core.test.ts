// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares svg-core WebAssembly with the official 0.3.5 wheels for macOS arm64, macOS x86-64
 * (run with Rosetta 2) and Linux x86-64 (run in QEMU without hardware acceleration), and checks that the thread count never changes a result. The rules are in svg_core_compare.ts.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ValueError } from "../../src/engine/errors";
import { wasmMemoryBytes } from "../../src/wasm/loader";
import {
  RESULT_SCHEMA_VERSION, analyzeSvg, canonicalizeGridRegions, disposeSvgCore, findHolesMm, initSvgCore,
  projectRegionsToGrid, setSvgCoreEnv, svgCoreBuildIdentity, svgCoreBuildInfo, svgCoreMemoryBytes,
} from "../../src/wasm/svg_core";
import {
  type Cases, type Reference, LARGE, MEDIUM, SMALL, exists, load, number, runAnalyze, runHoles, runRegions, svgBytes,
} from "./svg_core_cases";
import {
  type Comparison, type Outcome, TOLERANCE, canonicalJson, compareAnalysis, compareRegions, toReference,
} from "./svg_core_compare";
import { FMA_CASES, LONG_DOUBLE_CASES } from "./svg_core_exceptions";

const TIMEOUT = 600_000;
const exceptions = new Set([...FMA_CASES, ...LONG_DOUBLE_CASES]);

const compareGrid = (a: number[][][][], b: number[][][][]) => compareRegions(a, b, { closed: true, tolerance: 0 });
const compareMm = (a: number[][][][], b: number[][][][]) =>
  compareRegions(a, b, { closed: false, tolerance: TOLERANCE.compensationMm });

function check<T>(expected: Outcome<T>, actual: Outcome<T>, compare: (a: T, b: T) => Comparison): string[] {
  if ("result" in expected && "result" in actual) return compare(expected.result, actual.result).problems;
  return canonicalJson(expected) === canonicalJson(actual) ? [] : [`${canonicalJson(expected)} != ${canonicalJson(actual)}`];
}

/** Ids and problems of every case outside the rules, for each reference platform. */
function compareAll(cases: Cases, references: Record<string, Reference>) {
  const failures: Record<string, Record<string, string[]>> = {};
  for (const name of Object.keys(references)) failures[name] = {};
  function run<C extends { id: string }, T>(
    kind: "analyze" | "regions" | "holes", list: C[], execute: (test: C) => Outcome<T>, compare: (a: T, b: T) => Comparison,
  ): void {
    for (const test of list) {
      const actual = execute(test);
      for (const [name, reference] of Object.entries(references)) {
        const expected = (reference[kind] as unknown as Record<string, Outcome<T> | undefined>)[test.id];
        const problems = expected ? check(expected, actual, compare) : ["missing reference"];
        if (problems.length > 0) failures[name]![test.id] = problems;
      }
    }
  }
  run("analyze", cases.analyze, runAnalyze, compareAnalysis);
  run("regions", cases.regions, runRegions, compareGrid);
  run("holes", cases.holes, runHoles, compareMm);
  return failures;
}

/** A platform file may only store the cases that differ from macOS arm64. */
function references(directory: URL): Record<string, Reference> {
  const mac = load<Reference>(directory, "darwin-arm64.json.gz");
  const complete = (name: string): Reference => {
    const delta = load<Reference>(directory, name);
    return {
      meta: delta.meta,
      analyze: { ...mac.analyze, ...delta.analyze },
      regions: { ...mac.regions, ...delta.regions },
      holes: { ...mac.holes, ...delta.holes },
    };
  };
  return {
    macArm64: mac,
    macX86: complete("darwin-x86_64.json.gz"),
    linuxX86: complete("linux-x86_64.json.gz"),
  };
}

const COMPLETE = ["cases.json.gz", "darwin-arm64.json.gz", "darwin-x86_64.json.gz", "linux-x86_64.json.gz"];

/** The x86-64 wheels have no exceptions. The arm64 exceptions must be exact for these cases. */
function checkPlatforms(directory: URL): void {
  const cases = load<Cases>(directory, "cases.json.gz");
  const native = references(directory);
  for (const [name, mantissaBits] of [["macArm64", 53], ["macX86", 64], ["linuxX86", 64]] as const) {
    expect(native[name]!.meta).toMatchObject({
      svg_core: "0.3.5", source_dirty: false, long_double_mantissa_bits: mantissaBits,
    });
  }
  const failures = compareAll(cases, native);
  expect(failures.linuxX86).toEqual({});
  expect(failures.macX86).toEqual({});
  const ids = [...cases.analyze, ...cases.regions, ...cases.holes].map((test) => test.id);
  expect(Object.keys(failures.macArm64!).sort()).toEqual(ids.filter((id) => exceptions.has(id)).sort());
}

afterAll(disposeSvgCore);

describe("svg-core", () => {
  beforeAll(() => initSvgCore({ threads: 4 }));

  it("is built as expected", () => {
    expect(svgCoreBuildInfo()).toEqual({
      resultSchema: RESULT_SCHEMA_VERSION, recorderSchema: 4, longDoubleBytes: 16, longDoubleMantissaBits: 113, sizeTBytes: 4,
    });
    expect(svgCoreBuildIdentity()).toMatch(/^[0-9a-f]{64}$/);
    expect(wasmMemoryBytes()).toBe(svgCoreMemoryBytes());
  });

  it("matches both x86-64 wheels everywhere, and macOS arm64 except in the known cases", () => {
    checkPlatforms(SMALL);
  }, TIMEOUT);

  for (const [name, directory] of [["medium", MEDIUM], ["large", LARGE]] as const) {
    it.skipIf(!COMPLETE.every((file) => exists(directory, file)))(`matches all platforms for ${name} results`, () => {
      checkPlatforms(directory);
    }, TIMEOUT);
  }

  it("gives identical results for every thread count", () => {
    const cases = load<Cases>(SMALL, "cases.json.gz").analyze;
    const run = (threads: string | null) => {
      setSvgCoreEnv("LUMINA_SVG_REPLAY_THREADS", threads);
      let parallel = 0;
      const results = cases.map((test) => {
        const result = analyzeSvg(svgBytes(test), number(test.width), number(test.tolerance), test.strokes);
        if (result.replayWorkerCount > 1) parallel += 1;
        return canonicalJson(toReference(result));
      });
      return { results, parallel };
    };
    const serial = run("1");
    expect(serial.parallel).toBe(0);
    for (const threads of ["2", "4", null]) {
      const other = run(threads);
      if (threads !== null) expect(other.parallel).toBeGreaterThan(300);
      const different = cases.filter((_, i) => other.results[i] !== serial.results[i]).map((test) => test.id);
      expect(different).toEqual([]);
    }
  }, TIMEOUT);

  it("retries serially when a parallel task fails, with the same result", () => {
    const test = load<Cases>(SMALL, "cases.json.gz").analyze.find((c) => c.id === "analyze:generated:topology/shared-edges")!;
    const run = () => toReference(analyzeSvg(svgBytes(test), 200, 0.02));
    setSvgCoreEnv("LUMINA_SVG_REPLAY_THREADS", "1");
    const serial = run();
    setSvgCoreEnv("LUMINA_SVG_REPLAY_THREADS", "4");
    setSvgCoreEnv("LUMINA_SVG_TEST_REPLAY_FAIL_AFTER", "3");
    try {
      expect(canonicalJson(run())).toBe(canonicalJson(serial));
    } finally {
      setSvgCoreEnv("LUMINA_SVG_TEST_REPLAY_FAIL_AFTER", null);
      setSvgCoreEnv("LUMINA_SVG_REPLAY_THREADS", null);
    }
  });

  it("reports odd coordinate counts like arrays of the wrong shape", () => {
    const odd = [new Float64Array(3)];
    expect(() => projectRegionsToGrid([odd], 1)).toThrow(new ValueError("Projection rings must have shape (N, 2)"));
    expect(() => canonicalizeGridRegions([odd])).toThrow(new ValueError("Projection rings must have shape (N, 2)"));
    expect(() => findHolesMm(odd, 1, 1)).toThrow(
      new ValueError("SVG compensation rings require float64 Nx2 coordinates"));
  });

  it("frees every result", () => {
    const svg = new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${Array.from({ length: 300 }, (_, i) =>
        `<circle cx="${i % 97}" cy="${(i * 7) % 89}" r="9" fill="#${(i * 99991 % 0xffffff).toString(16).padStart(6, "0")}" />`,
      ).join("")}</svg>`);
    const ring = Float64Array.from([0, 0, 9, 0, 9, 9, 0, 9, 0, 0]);
    const round = () => {
      analyzeSvg(svg, 100, 0.02);
      projectRegionsToGrid([[ring]], 1);
      findHolesMm([ring], 1, 1);
      expect(() => projectRegionsToGrid([[ring]], -1)).toThrow(ValueError);
    };
    for (let i = 0; i < 5; i += 1) round();
    const before = svgCoreMemoryBytes();
    for (let i = 0; i < 100; i += 1) round();
    expect(svgCoreMemoryBytes()).toBe(before);
  }, TIMEOUT);
});

describe("thread limit", () => {
  // Every path has more than 128 points, so svg-core uses threads by its default rule.
  const svg = new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${Array.from({ length: 32 }, (_, i) =>
      `<path d="M${i} 0${Array.from({ length: 200 }, (_, k) => `L${(i + (k % 2)).toFixed(2)} ${k / 3}`).join("")}Z"/>`,
    ).join("")}</svg>`);

  it.each([1, 2, 4, 3])("uses at most %i threads", async (threads) => {
    await initSvgCore({ threads });
    const result = analyzeSvg(svg, 100, 0.02);
    expect(result.status).toBe("supported");
    expect(result.replayWorkerCount).toBe(threads);
  });

  it("rejects an invalid limit", async () => {
    await expect(initSvgCore({ threads: 0 })).rejects.toThrow(RangeError);
  });
});
