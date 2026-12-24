// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The SVG checks of core/native_svg_adapter.py @ e31d78c8 with the real svg-core (tools/oracle/gen_svg_selection.py):
 * metadata of drawing programs, the choice of the rasterizer, and paint with an opacity below 0.01.
 *
 * Standard: exact text, decisions, counts and colours. Coordinates may differ by 1e-9 of the canvas, because
 * svg-core uses the math functions of its platform.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloisonneBudgetError } from "../../src/core/errors";
import {
  type NativeSvgModule, type PaintRecorder, NativeSvgFallback, analyzeNativeSvg, loadNativeModule,
  stripNonRenderingAuthoringElements, svgVectorRequiresRasterCompositing,
} from "../../src/core/native_svg_adapter";
import { VectorProcessor } from "../../src/core/vector_engine/processor";
import { ValueError } from "../../src/engine/errors";
import { openFileWriter } from "../../src/engine/storage";
import { type Geometry, Polygon, initGeos } from "../../src/wasm/geos";
import { loadOpenCV } from "../../src/wasm/opencv";
import { disposeSvgCore } from "../../src/wasm/svg_core";
import { load } from "../wasm/svg_core_cases";
import { rybw4Lut } from "./vector_analysis_compare";

type Rings = number[][][];
interface Analysis {
  error?: string; message?: string; reason_code?: string | null; fallback?: string;
  scale_factor: number; bbox: number[]; viewport: number[] | null; source_bbox: number[]; silhouette: Rings;
  shapes: [Rings, number[], number[], number][]; clipped: [Rings, number[], number[], number][]; counts: number[];
}
interface Case { svg: string; stripped: string | null; raster: boolean; analysis: Analysis }

const cases = load<Record<string, Case>>(new URL("../../../tests/fixtures/", import.meta.url), "svg_selection.json.gz");
const bytesOf = (name: string): Uint8Array => new Uint8Array(Buffer.from(cases[name]!.svg, "base64"));
const fileOf = (name: string): string => `uploads/${name.replaceAll("/", "_")}.svg`;

let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  native = (await loadNativeModule(1))!;
  for (const name of Object.keys(cases)) {
    const writer = await openFileWriter(fileOf(name));
    writer.write(bytesOf(name));
    await writer.close();
  }
});
afterAll(() => disposeSvgCore());

const rings = (geometry: Geometry): Rings =>
  (geometry instanceof Polygon ? [geometry] : (geometry as unknown as { geoms: Polygon[] }).geoms)
    .map((polygon) => polygon.rings.map((ring) => [...ring]));

function analyze(name: string): Analysis | Partial<Analysis> {
  try {
    const result = analyzeNativeSvg(bytesOf(name), 40, 0.05, { native });
    if (result instanceof NativeSvgFallback) return { fallback: result.reasonCode };
    const domain = result.svgCoordinateDomain!;
    const { stageTimings } = result as unknown as { stageTimings: Record<string, number> };
    return {
      scale_factor: result.scaleFactor, bbox: [...result.bbox],
      viewport: domain.sourceViewportBounds && [...domain.sourceViewportBounds], source_bbox: [...domain.sourceBbox],
      silhouette: rings(result.silhouette),
      shapes: result.shapeData.map((s) => [rings(s.poly), [...s.color], [...s.rgba_f64], s.native_draw_order]),
      clipped: result.clippedShapes.map((s) => [rings(s.geometry), [...s.color], [...s.rgba_f64], s.draw_order]),
      counts: ["native_raw_paint_count", "native_output_paint_count", "native_component_count"].map((key) => stageTimings[key]!),
    };
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    return { error: error.name, message: error.message, reason_code: (error as { reason_code?: string }).reason_code ?? null };
  }
}

/** Numbers within 1e-9 (relative above 1); everything else is the same. */
function expectClose(actual: unknown, expected: unknown, path: string): void {
  if (typeof expected === "number" && typeof actual === "number") {
    expect(Math.abs(actual - expected), path).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(expected)));
  } else if (expected !== null && typeof expected === "object") {
    expect(Object.keys(actual as object).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) {
      expectClose((actual as Record<string, unknown>)[key], value, `${path}.${key}`);
    }
  } else expect(actual, path).toEqual(expected);
}

describe("SVG checks before the vector engine", () => {
  it("removes the metadata of drawing programs as upstream does", () => {
    for (const [name, { stripped }] of Object.entries(cases)) {
      expect(stripNonRenderingAuthoringElements(bytesOf(name)), name).toBe(stripped);
    }
  });

  it("gives the same geometry, fallback or error, also without nearly transparent paint", () => {
    for (const [name, { analysis }] of Object.entries(cases)) expectClose(analyze(name), analysis, name);
  });

  it("selects the rasterizer for the same files", async () => {
    for (const [name, { raster }] of Object.entries(cases)) {
      expect(await svgVectorRequiresRasterCompositing(fileOf(name), "vector"), name).toBe(raster);
    }
  });

  it("starts the paint recorder only when the text can have such an effect", async () => {
    let loads = 0;
    const answer = (reasonCode: string) => ({ status: "unsupported" as const, reasonCode });
    const recorder = (reason: string): PaintRecorder =>
      ({ recordPaintCommands: () => answer(reason), recordPaintCommandsSvg: () => answer(reason) });
    const decide = (name: string, reason: string, mode = "vector") => svgVectorRequiresRasterCompositing(
      fileOf(name), mode, { loadRecorder: async () => ((loads += 1), recorder(reason)) });
    expect(await decide("solid_alpha", "unsupported_paint_server")).toBe(false);
    expect(await decide("gradient", "unsupported_paint_server", "high-fidelity")).toBe(false);
    expect(loads).toBe(0);
    for (const [name, reason] of [
      ["filter_attribute", "unsupported_filter"], ["filter_style", "unsupported_filter"],
      ["blend_style", "unsupported_blend_mode"], ["isolation", "unsupported_blend_mode"],
      ["stop_opacity", "unsupported_partial_alpha"], ["gradient/utf16le", "unsupported_paint_server"],
    ] as const) expect(await decide(name, reason), name).toBe(true);
    expect(loads).toBe(6);
    // Other files, and files that cannot be read.
    for (const path of [null, "", ".svg", "uploads/missing.svg", "uploads/gradient.png"]) {
      expect(await svgVectorRequiresRasterCompositing(path, "vector"), String(path)).toBe(false);
    }
  });

  it("limits the number of coordinates", () => {
    const run = (maxCoordinates: number) => () => analyzeNativeSvg(bytesOf("solid_alpha"), 40, 0.05, { native, maxCoordinates });
    expect(run(1)).toThrow(CloisonneBudgetError);
    expect(run(1000)).not.toThrow();
  });
});

it("blends translucent colours of the native engine over white, and opaque ones not", async () => {
  // test_native_alpha_on_white_and_over_opaque_paint of tests/test_vector_native_svg_selection_unit.py
  const svg = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="10" height="10" fill="blue"/>'
    + '<rect width="20" height="10" fill="red" opacity="0.5"/>'
    + '<rect x="15" width="5" height="10" fill="blue" fill-opacity="0.5"/></svg>');
  const processor = VectorProcessor.fromImgProcessor(rybw4Lut(await loadOpenCV()), "4-Color (RYBW)");
  processor.expand_stroke_to_fill = false;
  // The second run uses the parse cache, which keeps the original colours.
  for (let run = 0; run < 2; run += 1) {
    const analysis = await processor.analyzeSvg(svg, 20, null, { native });
    expect(analysis.stage_timings.geometry_backend).toBe("native");
    expect(new Set(analysis.clipped_shapes.map((shape) => shape.color.join())))
      .toEqual(new Set(["255,128,128", "128,0,128", "128,64,191"]));
  }
});
