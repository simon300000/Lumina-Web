// SPDX-License-Identifier: AGPL-3.0-only

/** Worker results, memory and errors of the legacy SVG parser, and the rules of the parse and clip cache. */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, expect, test, vi } from "vitest";
import {
  MemoryError, ParseError, RecursionError, RuntimeError, ValueError, deserializeError, serializeError,
} from "../../src/engine/errors.ts";
import { wasmMemoryBytes } from "../../src/wasm/loader.ts";
import type { DocumentReference } from "./legacy_svg_cases.ts";
import type { TaskContext } from "../../src/engine/tasks.ts";

const fail = vi.hoisted(() => ({ unionAll: null as Error | null, trees: 0 }));
vi.mock("../../src/wasm/geos.ts", async (importOriginal) => {
  const geos = await importOriginal<typeof import("../../src/wasm/geos.ts")>();
  return {
    ...geos,
    unionAll: (...args: Parameters<typeof geos.unionAll>) => {
      if (fail.unionAll) throw fail.unionAll;
      return geos.unionAll(...args);
    },
    withSTRtree: (items: Parameters<typeof geos.withSTRtree>[0], use: (tree: import("../../src/wasm/geos.ts").STRtree) => unknown) =>
      geos.withSTRtree(items, (tree) => {
        const free = tree.free.bind(tree);
        fail.trees += 1;
        tree.free = () => {
          fail.trees -= 1;
          free();
        };
        return use(tree);
      }),
  };
});

const { GEOSException, box, geosMemoryBytes, MultiPolygon } = await import("../../src/wasm/geos.ts");
const { analyzeLegacySvg, initLegacySvg, withOpenCv } = await import("../../src/core/vector_engine/legacy_entry.ts");
const worker = await import("../../src/core/vector_engine/legacy_worker.ts");
const cache = await import("../../src/core/vector_engine/legacy_cache.ts");
const { coreSamples } = await import("./legacy_svg_core.ts");
const { runLegacySvgCheck } = await import("../../src/engine/e2e_legacysvg.ts");
const { bytesOf } = await import("./legacy_svg_cases.ts");

const { documents }: { documents: DocumentReference[] } = JSON.parse(gunzipSync(readFileSync(
  new URL("../../../tests/fixtures/legacysvg/documents.json.gz", import.meta.url),
)).toString("utf8"));
const svg = (name: string): Uint8Array => bytesOf(documents.find((item) => item.name === name)!.svg);
const context = { threads: 1 } as TaskContext;
const options = { targetWidthMm: 40, expandStrokeToFill: true };

beforeAll(() => initLegacySvg());

test("the results of the Worker functions survive structuredClone", async () => {
  const bytes = svg("layer/origin_outside");
  const result = worker.decodeLegacySvg(structuredClone(await worker.legacySvgWorker({ svg: bytes, options }, context)));
  const { stageTimings: _a, ...expected } = analyzeLegacySvg(bytes, options);
  const { stageTimings: _b, ...actual } = result;
  expect(actual).toEqual(expected);
  expect(Object.keys(actual.shapeData[0]!)).toEqual(Object.keys(expected.shapeData[0]!));
  expect(actual.imageVectorizerBounds).not.toBeNull();
  expect(actual.svgCoordinateDomain).toBeNull();

  const [shapes, scale] = worker.decodeSurfaceSvg(structuredClone(
    await worker.legacySurfaceSvgWorker({ svg: svg("gap/exact"), targetWidthMm: 40 }, context),
  ));
  // Without the generated gap fillers, only the square is left.
  expect([shapes.length, scale]).toEqual([1, 0.4]);
});

test("errors keep their class and text", async () => {
  for (const [name, type] of [
    ["damaged/truncated", ParseError], ["layer/infinite_only", GEOSException], ["deep/group/995", RecursionError],
    ["deep/very_deep/100000", RecursionError], ["damaged/rect_root", ValueError],
  ] as const) {
    const error = await worker.legacySvgWorker({ svg: svg(name), options }, context).then(() => null, (e: Error) => e);
    const expected = documents.find((item) => item.name === name)!.runs.find((run) => run.options.expand)!.error;
    if (expected === undefined) continue; // compared in legacy_svg.test.ts
    const copy = deserializeError(structuredClone(serializeError(error)));
    expect(copy, name).toBeInstanceOf(type);
    expect([copy.name, copy.message]).toEqual(expected);
  }
  expect(() => analyzeLegacySvg(svg("damaged/empty"), options)).toThrow("no element found: line 1, column 0");
});

test("a document with a gradient loads OpenCV or raises why it cannot", async () => {
  const run = vi.fn((cv: unknown) => analyzeLegacySvg(svg("gradient/linear"), options, cv as never).clippedShapes.length);
  const result = await withOpenCv(run).catch((error: Error) => error);
  expect(run.mock.calls[0]).toEqual([null]);
  if (result instanceof Error) expect(result.message).toMatch(/opencv/i); // not built
  else expect(run).toHaveBeenCalledTimes(2);
});

test("running out of memory is never handled, and STRtrees are always freed", () => {
  const names = ["layer/occlusion", "rule/star_plus/nonzero", "clip/circle", "large/shapes1000"];
  for (const name of names) {
    fail.unionAll = new MemoryError("Could not allocate memory");
    let error: unknown;
    try {
      analyzeLegacySvg(svg(name), options);
    } catch (reason) {
      error = reason;
    } finally {
      fail.unionAll = null;
    }
    expect(error, name).toBeInstanceOf(MemoryError);
    expect(error).not.toBeInstanceOf(RuntimeError);
    expect(analyzeLegacySvg(svg(name), options).clippedShapes.length).toBeGreaterThan(0);
  }
  // The silhouette and the faces have their own handling of errors.
  fail.unionAll = new GEOSException("forced");
  try {
    const result = analyzeLegacySvg(svg("layer/occlusion"), options);
    expect(result.silhouette).toBeNull();
  } finally {
    fail.unionAll = null;
  }
  expect(fail.trees).toBe(0);
});

test("repeated calls do not use more native memory", () => {
  const names = documents.map((item) => item.name).filter((name) =>
    /^(clip|viewport|rule|damaged|layer|stroke|direct|gap)\//.test(name) || /^deep\/(group|clip|svg_viewbox)\//.test(name));
  const run = () => {
    for (const name of names) {
      try {
        analyzeLegacySvg(svg(name), options);
      } catch {
        // Errors are part of this test. Their values are compared in legacy_svg.test.ts.
      }
    }
  };
  run();
  run();
  const before = [geosMemoryBytes(), wasmMemoryBytes()];
  for (let round = 0; round < 12; round += 1) run();
  expect([geosMemoryBytes(), wasmMemoryBytes()]).toEqual(before);
  expect(fail.trees).toBe(0);
  console.log("documents per round:", names.length, "GEOS and all WebAssembly bytes:", before);
}, 300_000);

test("the core samples for browsers run here too", async () => {
  vi.stubGlobal("self", globalThis);
  const samples = coreSamples();
  const { results } = await runLegacySvgCheck({ samples });
  const failed = results.filter((item) => item.differences.length > 0).map((item) => item.name.split(" ")[0]);
  console.log("core samples:", results.length, "bytes:", samples.length, "failed:", failed);
  // The same samples as in legacy_svg.test.ts fail.
  expect([...new Set(failed)]).toEqual(["gap/only", "stroke/closed", "damaged/bad_number"]);
}, 120_000);

test("the cache key, the copies and the order in which entries are removed", () => {
  const bytes = new TextEncoder().encode("<svg/>");
  const base = {
    targetWidthMm: 40, samplingPrecision: 0.02, expandStrokeToFill: false,
    nativeBuildIdentity: "build", nativeRuntimeIdentity: ["native", "0.3.5", 1],
  };
  const key = (changes: object = {}, data = bytes) => cache.parseClipCacheKey(data, { ...base, ...changes });
  expect(key({ targetWidthMm: 40.00004 })).toBe(key());
  expect(key({ gradientColorBands: null })).toBe(key());
  expect(key({ gradientColorBands: "16" })).toBe(key({ gradientColorBands: 16 }));
  const keys = [
    key(), key({ targetWidthMm: 40.0001 }), key({ samplingPrecision: 0.03 }), key({ expandStrokeToFill: true }),
    key({ gradientColorBands: 16 }), key({ gradientColorBands: "x" }), key({ nativeBuildIdentity: "other" }),
    key({ nativeRuntimeIdentity: ["legacy", "", 0] }), key({}, new TextEncoder().encode("<svg />")),
  ];
  expect(new Set(keys).size).toBe(keys.length);

  const entries = new Map<string, number>();
  for (let index = 0; index < 8; index += 1) cache.storeParseClipCacheEntry(entries, `k${index}`, index);
  expect(cache.getParseClipCacheEntry(entries, "k0")).toBe(0); // now the newest
  expect(cache.getParseClipCacheEntry(entries, "none")).toBeNull();
  cache.storeParseClipCacheEntry(entries, "k1", 10); // keeps its age
  cache.storeParseClipCacheEntry(entries, "k8", 8);
  expect([...entries.keys()]).toEqual(["k2", "k3", "k4", "k5", "k6", "k7", "k0", "k8"]);

  const geometry = new MultiPolygon([box(0, 0, 1, 1)]);
  const entry = {
    shape_data: [{ poly: geometry }], clipped_shapes: [{ geometry }], silhouette: geometry, image_vectorizer_bounds: null,
    scale_factor: 1, bbox: [0, 0, 1, 1], parse_warnings: ["a"], geometry_stage_timings: { parse_s: 1 },
    svg_coordinate_domain: null,
  };
  const copy = cache.copyParseClipCacheEntry(entry);
  expect(copy).toEqual(entry);
  expect(copy.shape_data[0]).not.toBe(entry.shape_data[0]);
  expect(copy.shape_data[0]!.poly).toBe(geometry);
  expect(copy.parse_warnings).not.toBe(entry.parse_warnings);
});
