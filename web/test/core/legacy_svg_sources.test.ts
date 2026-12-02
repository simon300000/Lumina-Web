// SPDX-License-Identifier: AGPL-3.0-only

/**
 * An analysis of the failures in legacy_svg.test.ts, not a test of the port: it decides nothing. It runs the failed
 * cases again, first with the results of the math functions of the reference, and then also with its GEOS
 * buffers (tools/oracle/gen_legacysvg_sources.py). A case that then has no differences only differed because of
 * these results. It only runs when LEGACYSVG_SOURCES=1 and the recorded data exists, and it prints its result.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test, vi } from "vitest";
import type { GradientCv } from "../../src/core/vector_engine/legacy_gradient.ts";
import { initElementTree } from "../../src/lib/element_tree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { BaseGeometry, Geometry, MaybeGeometry } from "../../src/wasm/geos.ts";
import type { DocumentReference } from "./legacy_svg_cases.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const active = vi.hoisted(() => ({
  functions: null as Record<string, Map<string, number>> | null,
  buffer: null as ((geometry: any, distance: number, options: any, quadSegs: number) => any) | null,
  missed: { functions: 0, buffers: 0 },
}));
const bits = vi.hoisted(() => {
  const view = new DataView(new ArrayBuffer(8));
  return (x: number): string => {
    view.setFloat64(0, x);
    return view.getBigUint64(0).toString(16);
  };
});

vi.mock("../../src/lib/py_math.ts", async (importOriginal) => {
  const original = await importOriginal<Record<string, any>>();
  return Object.fromEntries(Object.entries(original).map(([name, value]) => {
    if (!/^(a?sin|a?cos|a?tan|atan2|numpySin|numpyCos)$/.test(name)) return [name, value];
    return [name, (...args: number[]) => {
      const own = value(...args);
      if (active.functions === null) return own;
      const saved = active.functions[name]?.get(args.map(bits).join(" "));
      if (saved === undefined) active.missed.functions += 1;
      return saved ?? own;
    }];
  }));
});

vi.mock("../../src/wasm/geos.ts", async (importOriginal) => {
  const geos = await importOriginal<any>();
  const prototype = geos.BaseGeometry.prototype;
  const method = prototype.buffer;
  prototype.buffer = function (this: BaseGeometry, distance: number, options: any = {}) {
    return active.buffer?.(this, distance, options, 16) ?? method.call(this, distance, options);
  };
  return {
    ...geos,
    buffer: (geometry: any, distance: number, options: any = {}) =>
      (Array.isArray(geometry) ? geometry : [geometry]).map((item) =>
        active.buffer?.(item, distance, options, 8) ?? geos.buffer(item, distance, options)),
  };
});

const directory = new URL("../../../tests/local-data/legacysvg/", import.meta.url);
const fixtures = new URL("../../../tests/fixtures/legacysvg/", import.meta.url);
const load = (url: URL): any => JSON.parse(gunzipSync(readFileSync(url)).toString("utf8"));

test.runIf(process.env.LEGACYSVG_SOURCES === "1")("sources of the differences", async () => {
  const { decodeGeometries, encodeGeometries, initGeos } = await import("../../src/wasm/geos.ts");
  const { checkRun, bytesOf, newReport, NotVerified } = await import("./legacy_svg_cases.ts");
  const { OpenCvRequired } = await import("../../src/core/vector_engine/legacy_gradient.ts");
  const { createHash } = await import("node:crypto");
  await initGeos();
  await initElementTree();
  const pools = (url: URL): MaybeGeometry[] => {
    const npz = loadNpz(new Uint8Array(readFileSync(url)));
    const array = (name: string): any => npz.get(`g_${name}`).data;
    return decodeGeometries({
      count: array("count")[0], ints: array("ints"), coords: array("coords"),
      scales: (array("grids") as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
    });
  };
  const pool = pools(new URL("geometry.npz", fixtures));
  const saved = load(new URL("sources.json.gz", directory));
  const sources = pools(new URL("sources.npz", directory));

  const fromHex = (text: string): number => {
    if (text === "nan") return NaN;
    if (/inf$/.test(text)) return text.startsWith("-") ? -Infinity : Infinity;
    const [, sign, whole, fraction, exponent] = /^(-?)0x([01])\.([0-9a-f]*)p([+-]\d+)$/.exec(text)!;
    const size = parseInt(whole!, 16) + parseInt(fraction || "0", 16) / 16 ** fraction!.length;
    return (sign ? -1 : 1) * size * 2 ** Number(exponent);
  };
  const functions: Record<string, Map<string, number>> = {};
  for (const [name, entries] of Object.entries<Record<string, string>>(saved.functions)) {
    functions[name] = new Map(Object.entries(entries).map(([args, value]) =>
      [args.split(" ").map(fromHex).map(bits).join(" "), fromHex(value)]));
  }
  const tan = Math.tan;
  Math.tan = (x) => active.functions?.numpyTan?.get(bits(x)) ?? tan(x);

  const keyOf = (geometry: MaybeGeometry, parameters: unknown[]): string => {
    const { ints, coords } = encodeGeometries([geometry]);
    const hash = createHash("sha256").update(JSON.stringify(parameters)).update(ints);
    return hash.update(coords.map((value) => value + 0)).digest("hex");
  };
  const buffers = new Map<string, MaybeGeometry>(saved.buffers.map(([input, parameters, output]: any) =>
    [keyOf(sources[input]!, parameters), sources[output]!]));
  const codes: Record<string, number> = { round: 1, flat: 2, mitre: 2, square: 3, bevel: 3 };
  const replay = (geometry: Geometry, distance: number, options: any, quadSegs: number) => {
    const join = options.joinStyle ?? "round";
    const found = buffers.get(keyOf(geometry, [
      distance, options.quadSegs ?? quadSegs, codes[options.capStyle ?? "round"],
      typeof join === "number" ? join : codes[join], options.mitreLimit ?? 5,
    ]));
    if (found === undefined) active.missed.buffers += 1;
    return found;
  };

  const { documents, upstream } = load(new URL("documents.json.gz", fixtures));
  const all: DocumentReference[] = [...documents, ...upstream, ...load(new URL("random.json.gz", fixtures))];
  // Gradients need the real OpenCV module; without it their cases are left out, as in legacy_svg.test.ts.
  let cv: GradientCv | null = null;
  try {
    cv = await (await import("../../src/wasm/opencv.ts")).loadOpenCV();
  } catch {
    console.log("OpenCV is not built: cases with gradients are left out");
  }
  const result: Record<string, string[]> = { math: [], math_and_buffers: [], other: [] };
  const details: string[] = [];
  for (const name of saved.names as string[]) {
    const item = all.find((document) => document.name === name)!;
    for (const run of item.runs) {
      const differences = (useFunctions: boolean, useBuffers: boolean): string[] => {
        active.functions = useFunctions ? functions : null;
        active.buffer = useBuffers ? replay : null;
        active.missed = { functions: 0, buffers: 0 };
        const report = newReport();
        try {
          checkRun(report, bytesOf(item.svg), run, pool, cv);
        } finally {
          active.functions = null;
          active.buffer = null;
        }
        return report.differences;
      };
      try {
        if (differences(false, false).length === 0) continue;
        const label = `${name} ${JSON.stringify(run.options)}`;
        if (differences(true, false).length === 0) {
          result.math!.push(label);
          continue;
        }
        const left = differences(true, true);
        result[left.length === 0 ? "math_and_buffers" : "other"]!.push(label);
        if (left.length > 0) details.push(`${label}: missed ${JSON.stringify(active.missed)}: ${left.slice(0, 4).join("; ")}`);
      } catch (error) {
        if (!(error instanceof OpenCvRequired || error instanceof NotVerified)) throw error;
      }
    }
  }
  Math.tan = tan;
  console.log(Object.fromEntries(Object.entries(result).map(([kind, list]) => [kind, list.length])), details);
  writeFileSync(new URL("../../../build/legacysvg/sources.json", import.meta.url), JSON.stringify({ ...result, details }, null, 1));
  expect(result.math!.length + result.math_and_buffers!.length + result.other!.length).toBeGreaterThan(0);
}, 600_000);
