// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compares svg-core WebAssembly with the official wheels (arm64: 0.3.6, others: 0.3.5), and checks that the thread count
 * never changes a result. The rules are in svg_core_compare.ts. Native references:
 *
 * - macOS arm64. This is the reference platform: every case must pass against it.
 * - Supplement: macOS x86-64 run with Rosetta 2 (tools/oracle/macos-x86_64/run.sh).
 * - Supplement: "Linux x86_64 (QEMU TCG)", only for the small and medium cases. It comes from one
 *   completed run on 2026-12-02 (02:01:58-02:05:55 UTC+8) and cannot be regenerated, because the
 *   QEMU setup was removed afterwards. If a committed case changes, remove its Linux result and
 *   list that case as not verified on Linux. Versions, checked against that run:
 *     cases.json.gz  ff321e82, SHA-256 ffcd411a...; later only split into small and medium
 *     scripts        svg_core_reference.py from ff321e82; QEMU run.py from aa20ba6c
 *     full output    SHA-256 c1d37d26...; the committed file is its difference from macOS arm64
 *     wheel          lumina_svg_core-0.3.5-cp312-cp312-manylinux_2_28_x86_64.whl,
 *                    SHA-256 4b02437a0dc58d232e34ed74dc81027add40bbb1da24c7902baeb759fd55c179
 *     guest          Debian 13 genericcloud amd64 20261130-2678 (SHA-512 f5bb8e84...), Linux
 *                    6.12.118, glibc 2.41, CPython 3.12.16, NumPy 2.5.5
 *     emulator       QEMU 11.1.4, TCG, CPU model Haswell-noTSX
 *
 * Not verified: other cases (including all large ones) on Linux, Windows, and real x86-64
 * hardware. Times from Rosetta 2 or QEMU are not performance results.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ValueError } from "../../src/engine/errors";
import { wasmMemoryBytes } from "../../src/wasm/loader";
import {
  RESULT_SCHEMA_VERSION, SVG_CORE_VERSION, analyzeSvg, canonicalizeGridRegions, disposeSvgCore, findHolesMm, initSvgCore,
  projectRegionsToGrid, recordPaintCommands, recordPaintCommandsSvg, setSvgCoreEnv, svgCoreBuildIdentity, svgCoreBuildInfo, svgCoreMemoryBytes,
} from "../../src/wasm/svg_core";
import {
  type Cases, type Reference, BOUNDARY, LARGE, MEDIUM, SMALL, STRESS, exists, load, number, runAnalyze, runHoles, runRegions, svgBytes,
} from "./svg_core_cases";
import {
  type Comparison, type Outcome, TOLERANCE, canonicalJson, compareAnalysis, compareRegions, toReference,
} from "./svg_core_compare";

const TIMEOUT = 600_000;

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

const LINUX = "linux-x86_64.json.gz";

/** Ids of the cases where two native references differ by the same rules. */
function differences(a: Reference, b: Reference): string[] {
  const ids: string[] = [];
  function add<T>(x: Record<string, Outcome<T>>, y: Record<string, Outcome<T>>, compare: (a: T, b: T) => Comparison) {
    for (const [id, value] of Object.entries(x)) if (check(value, y[id]!, compare).length > 0) ids.push(id);
  }
  add(a.analyze, b.analyze, compareAnalysis);
  add(a.regions, b.regions, compareGrid);
  add(a.holes, b.holes, compareMm);
  return ids;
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
    ...(exists(directory, LINUX) ? { linuxX86: complete(LINUX) } : {}),
  };
}

const COMPLETE = ["cases.json.gz", "darwin-arm64.json.gz", "darwin-x86_64.json.gz"];

/**
 * Every case must pass against arm64. The other wheels differ from arm64 in some cases (they do not
 * use FMA, and their long double is wider); WebAssembly must differ from them in the same cases.
 */
function checkPlatforms(directory: URL, platforms: string[]): void {
  const cases = load<Cases>(directory, "cases.json.gz");
  const native = references(directory);
  expect(Object.keys(native)).toEqual(platforms);
  for (const [name, reference] of Object.entries(native)) {
    expect(reference.meta).toMatchObject({
      // 0.3.6 only adds layer meshes. The small and boundary arm64 results were made again and are the same as
      // with 0.3.5; the other files were kept.
      svg_core: expect.stringMatching(/^0\.3\.[56]$/), source_dirty: false, long_double_mantissa_bits: name === "macArm64" ? 53 : 64,
    });
  }
  const failures = compareAll(cases, native);
  expect(failures.macArm64).toEqual({});
  const { macArm64: arm64, ...others } = native as Record<string, Reference>;
  for (const [name, reference] of Object.entries(others)) {
    expect(Object.keys(failures[name]!).sort(), name).toEqual(differences(reference, arm64!).sort());
  }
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

  it("matches the arm64 wheel everywhere", () => {
    checkPlatforms(SMALL, ["macArm64", "macX86", "linuxX86"]);
  }, TIMEOUT);

  it("records the same paint commands as the arm64 wheel", () => {
    const { svg_core, cases } = load<{ svg_core: string; cases: { id: string; expected: unknown }[] }>(SMALL, "recorder.json.gz");
    expect(svg_core).toBe(SVG_CORE_VERSION);
    const inputs = new Map(load<Cases>(SMALL, "cases.json.gz").analyze.map((test) => [test.id, svgBytes(test)]));
    // Typed arrays and numbers that JSON cannot hold, in the format of gen_svg_recorder.py. -0 stays -0.
    const plain = (value: unknown): unknown => {
      if (typeof value === "number" && !Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
      if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>, plain);
      if (Array.isArray(value)) return value.map(plain);
      if (value === null || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
    };
    // Arcs use sin and cos, where musl and the wheel's macOS library differ in the last digits.
    const same = (a: unknown, b: unknown): boolean => {
      if (typeof a === "number" && typeof b === "number") return Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a));
      if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
      const [x, y] = [Object.entries(a), b as Record<string, unknown>];
      return x.length === Object.keys(b).length && x.every(([key, value]) => key in y && same(value, y[key]));
    };
    // `bounds` comes from LunaSVG's float32 arcs. For a half circle the wheel's box is 0.02 of 4 higher than the
    // exact box that WebAssembly gives. Upstream only reads the width, to limit the number of curve segments.
    const close = (a: unknown[], b: unknown[]) => a.every((value, i) => value === b[i] ||
      Math.abs((value as number) - (b[i] as number)) <= (i === 2 ? 1e-6 : 0.006) * Math.max(Number(a[2]), Number(a[3])));
    const different = cases.filter(({ id, expected }) => {
      const { bounds, ...rest } = plain(recordPaintCommands(inputs.get(id)!)) as { bounds: unknown[] };
      const { bounds: expectedBounds, ...expectedRest } = expected as { bounds: unknown[] };
      return !same(expectedRest, rest) || !close(expectedBounds, bounds);
    });
    expect(different.map(({ id }) => id)).toEqual([]);
    expect(recordPaintCommandsSvg('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><path d="M0 0H1V1Z"/></svg>').commands[0])
      .toMatchObject({ kind: "fill", pathVerbs: ["move_to", "line_to", "line_to", "close"], sourceKind: expect.any(String) });
  }, TIMEOUT);

  it("makes the same decisions at rounding and threshold limits", () => {
    // Added after the Linux run, so these cases are not verified on Linux.
    checkPlatforms(BOUNDARY, ["macArm64", "macX86"]);
  }, TIMEOUT);

  it("gives the same results for deep and memory-heavy inputs", () => {
    // Also added after the Linux run.
    checkPlatforms(STRESS, ["macArm64", "macX86"]);
  }, TIMEOUT);

  // The Linux run did not include the large cases.
  for (const [name, directory, platforms] of [
    ["medium", MEDIUM, ["macArm64", "macX86", "linuxX86"]],
    ["large", LARGE, ["macArm64", "macX86"]],
  ] as const) {
    it.skipIf(!COMPLETE.every((file) => exists(directory, file)))(`matches ${platforms.join(", ")} for ${name} results`, () => {
      checkPlatforms(directory, [...platforms]);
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
