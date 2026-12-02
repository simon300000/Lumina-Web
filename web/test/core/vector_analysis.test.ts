// SPDX-License-Identifier: AGPL-3.0-only
//
// VectorProcessor.analyzeSvg (web/src/core/vector_engine/processor.ts) against VectorProcessor.analyze_svg of
// upstream core/vector_engine.py. Rules fixed on 2026-12-02, before the reference was generated and before the
// implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_analysis/cases.json (tools/oracle/gen_vector_analysis.py), with the API
// defaults: colour mode "4-Color (RYBW)", 60 mm, material_source "lut", LUT rybw4.npy, hue_weight 0, no hole
// compensation, no colour replacements.
//
// E (exact):
//   - the outcome of each case: success, or the error type and message;
//   - which parser made the geometry (native svg-core, or the legacy parser after a fallback), and every value
//     of stage_timings that is not a time;
//   - shape_data, clipped_shapes and matched_shapes: the number of records, their order, their keys and every
//     value that is not a geometry or a float (colours as integers, recipe, original_recipe, lut_idx,
//     matched_rgb, match_color, height_identity_rgb, draw orders, source kinds, native indices and ids);
//   - slot_names, num_channels, num_layers, color_conf, preview_colors (keys with their types, and order),
//     the colour mode after the analysis, and the parse warnings;
//   - which geometry is empty or missing, and the geometry type of each one.
//   A colour, recipe or LUT index is never accepted as a numerical error, however close.
//
// N (floating point), the limits of tests/fixtures/tolerances.json (geometry_defaults, float64 math):
//   - geometries (records, silhouette, image_vectorizer_bounds), in millimetres (SVG units × scale_factor of
//     the reference): Hausdorff distance at most 1e-4 mm, and area within 1e-6 relative or 1e-6 mm²;
//   - scale_factor, bbox and other floats (for example rgba_f64 and contributor weights): 1e-12, absolute or
//     relative;
//   - NaN only where the reference has NaN, infinities with the same sign.
//
// Not compared: the times in stage_timings, and three values of the runtime in it: native_extension_path (a local
// path, replaced by a placeholder in the reference), native_build_identity (the hash of the native module, which
// is another file in the Web) and native_replay_worker_count (the number of threads). This was added after the
// first generation stopped on the local path, before any Web result existed. svg_coordinate_domain is compared field by field under the same
// rules.
//
// Hole compensation (added 2026-12-02, before its reference and implementation): the cases of
// tests/fixtures/vector_analysis_holes/ (tools/oracle/gen_vector_analysis_holes.py) use the same rules, with
// svg_hole_compensation_enabled and the given limits. svg_holes_filled and svg_hole_added_area_mm2 of
// stage_timings are compared (E and float rules), the compensation time is not.
//
// LUT palettes (added 2026-12-02, before their reference and implementation): the cases of
// tests/fixtures/vector_analysis_palette/ (tools/oracle/gen_vector_analysis_palette.py) use the same rules, with
// a .json or .npz LUT whose palette replaces slot_names, preview_colors and the slots and preview of color_conf.
//
// Colour replacements (added 2026-12-02, before their reference and implementation): the cases of
// tests/fixtures/vector_analysis_replacements/ (tools/oracle/gen_vector_analysis_replacements.py) use the same
// rules, with the recorded replacement input (a {hex: hex} map or API records). The static LUT palette only;
// dynamic material projection stays not ported.
//
// Features that are not on the default path (hue_weight > 0, hole compensation, colour replacements,
// material archives) are not covered here; until they are ported they must raise, not be skipped.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeUserFiles } from "../../src/engine/user_files.ts";
import { KDTree } from "../../src/lib/kdtree.ts";
import { LUTManager } from "../../src/utils/lut_manager.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { type NativeSvgModule, loadNativeModule } from "../../src/core/native_svg_adapter.ts";
import { VectorAnalysis } from "../../src/core/vector_engine/analysis.ts";
import { initLegacySvg } from "../../src/core/vector_engine/legacy_entry.ts";
import { serializeParseClipCache } from "../../src/core/vector_engine/parse_clip_cache.ts";
import {
  VectorNotPortedError, VectorProcessor, clearParseClipCache, lutMatcher, peekParseClipCacheEntry,
  vectorParseClipCacheKey,
} from "../../src/core/vector_engine/processor.ts";
import { type MaybeGeometry, fromWkb, initGeos } from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { disposeSvgCore } from "../../src/wasm/svg_core.ts";
import { closeNumber, geometryDifference, num } from "./legacy_svg_compare.ts";

const root = new URL("../../../", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("tests/fixtures/vector_analysis/cases.json", root), "utf8"));
const SVG_FILES: Record<string, string> = {
  "common/basic_shapes": "tests/fixtures/common/svg/basic_shapes.svg",
  "common/holes": "tests/fixtures/common/svg/holes.svg",
  "common/occlusion": "tests/fixtures/common/svg/occlusion.svg",
  "common/touching": "tests/fixtures/common/svg/touching.svg",
  "upstream/simple_rect": "upstream/tests/fixtures/svg_vector/simple_rect.svg",
  "common/gradient": "tests/fixtures/common/svg/gradient.svg",
  "common/mask_pattern": "tests/fixtures/common/svg/mask_pattern.svg",
  "common/strokes": "tests/fixtures/common/svg/strokes.svg",
};
/** stage_timings: times, and values of the runtime (see the rules above). */
const NOT_COMPARED = /_(s|ms|seconds|bytes)$/;
const RUNTIME_KEYS = new Set(["native_extension_path", "native_build_identity", "native_replay_worker_count"]);
/** The legacy parser needs the expat WASM, which is not available here yet (main decides its source). */
const EXPAT_AVAILABLE = existsSync(new URL("build/wasm/expat/expat.js", root));

/** The LUT that the original loads from rybw4.npy with "4-Color (RYBW)" (rasterpipe's reference of load_lut). */
function rybw4Lut(cv: OpenCV) {
  return lutFromRasterpipe(cv, "hifi_rybw4_photo", "rybw4.npy");
}

/** A LUT as the original loads it, from rasterpipe's lut_data reference (the case that used this file). */
function lutFromRasterpipe(cv: OpenCV, rasterCase: string, lutPath: string) {
  const cases = JSON.parse(readFileSync(new URL("tests/fixtures/rasterpipe/lut_data/cases.json", root), "utf8"));
  const arrays = loadNpz(new Uint8Array(readFileSync(new URL("tests/fixtures/rasterpipe/lut_data/arrays.npz", root))));
  const c = cases[rasterCase];
  const array = (ref: { array: string }) => arrays.get(ref.array) as any;
  const lutLab = array(c.lut_lab).data as Float64Array;
  return lutMatcher({
    cv, lut_rgb: array(c.lut_rgb), ref_stacks: array(c.ref_stacks), lut: { lut_lab: lutLab, kdtree: new KDTree(lutLab) },
    lut_path: lutPath, hue_matcher: null,
  });
}

/** Differences between a Web value and an encoded reference value (see gen_vector_analysis.py's enc()). */
function differences(actual: unknown, wanted: any, mm: number, path: string, out: string[]): void {
  if (out.length > 20) return;
  if (wanted === null) {
    if (actual !== null && actual !== undefined) out.push(`${path}: ${String(actual)}, expected None`);
    return;
  }
  if (typeof wanted === "boolean" || (typeof wanted === "string" && !["nan", "inf", "-inf"].includes(wanted))) {
    if (actual !== wanted) out.push(`${path}: ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
    return;
  }
  if (typeof wanted === "number" || typeof wanted === "string") {
    const value = typeof actual === "bigint" ? Number(actual) : actual;
    if (typeof value !== "number" || !closeNumber(value, num(wanted))) {
      out.push(`${path}: ${String(actual)}, expected ${wanted}`);
    }
    return;
  }
  if (Array.isArray(wanted) || "tuple" in wanted) {
    const items: unknown[] = Array.isArray(wanted) ? wanted : wanted.tuple;
    const values = actual !== null && typeof actual === "object" && "length" in actual
      ? Array.from(actual as ArrayLike<unknown>) : null;
    if (values === null || values.length !== items.length) {
      out.push(`${path}: length ${values?.length ?? typeof actual}, expected ${items.length}`);
      return;
    }
    items.forEach((item, i) => differences(values[i], item, mm, `${path}[${i}]`, out));
    return;
  }
  if ("wkb" in wanted) {
    const found = geometryDifference((actual ?? null) as MaybeGeometry, fromWkb(wanted.wkb), mm, path);
    if (found !== null) out.push(found);
    return;
  }
  if ("dict" in wanted) {
    const pairs = wanted.dict as [unknown, unknown][];
    const entries: [unknown, unknown][] = actual instanceof Map ? [...actual]
      : actual !== null && typeof actual === "object" ? Object.entries(actual) : [];
    const keyOf = (key: unknown) => (actual instanceof Map ? key : String(key));
    const kept = pairs.filter(([key]) => !(path.endsWith("stage_timings") && (NOT_COMPARED.test(String(key)) || RUNTIME_KEYS.has(String(key)))));
    const actualKept = entries.filter(([key]) => !(path.endsWith("stage_timings") && (NOT_COMPARED.test(String(key)) || RUNTIME_KEYS.has(String(key)))));
    const [left, right] = [actualKept.map(([key]) => key), kept.map(([key]) => keyOf(key))];
    if (JSON.stringify(left) !== JSON.stringify(right)) out.push(`${path}: keys ${JSON.stringify(left)}, expected ${JSON.stringify(right)}`);
    const byKey = new Map(actualKept);
    for (const [key, value] of kept) differences(byKey.get(keyOf(key)), value, mm, `${path}.${String(key)}`, out);
    return;
  }
  if ("dataclass" in wanted) {
    // Python's field names; SvgCoordinateDomain has them in camelCase, the native records keep them.
    const object = (actual ?? {}) as Record<string, unknown>;
    for (const [name, value] of wanted.fields as [string, unknown][]) {
      const camel = name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      differences(name in object ? object[name] : object[camel], value, mm, `${path}.${name}`, out);
    }
    return;
  }
  out.push(`${path}: unknown reference value ${JSON.stringify(wanted).slice(0, 80)}`);
}

let cv: OpenCV;
let native: NativeSvgModule;
beforeAll(async () => {
  await initGeos();
  cv = await loadOpenCV();
  native = await loadNativeModule(1);
  if (EXPAT_AVAILABLE) await initLegacySvg();
});
afterAll(() => disposeSvgCore());

describe("VectorProcessor.analyzeSvg", () => {
  it("has the reference of every case", () => {
    expect(reference.cases.map((c: { name: string }) => c.name)).toEqual(Object.keys(SVG_FILES));
    expect(reference.inputs).toEqual({ lut: "tests/fixtures/common/luts/rybw4.npy", color_mode: "4-Color (RYBW)",
      target_width_mm: 60, layer_height_mm: 0.08 });
  });

  it("the comparison notices a changed recipe, colour, geometry or preview key", async () => {
    const wanted = reference.cases[0];
    const fresh = async () => {
      clearParseClipCache();
      const processor = VectorProcessor.fromImgProcessor(rybw4Lut(cv), reference.inputs.color_mode);
      const svg = new Uint8Array(readFileSync(new URL(SVG_FILES[wanted.name]!, root)));
      return processor.analyzeSvg(svg, reference.inputs.target_width_mm, null, { native, cv });
    };
    const count = (analysis: VectorAnalysis) => {
      const out: string[] = [];
      for (const [field, value] of Object.entries(wanted.analysis)) {
        differences((analysis as unknown as Record<string, unknown>)[field], value, num(wanted.analysis.scale_factor), field, out);
      }
      return out.length;
    };
    expect(count(await fresh())).toBe(0);
    const changes: ((a: VectorAnalysis) => void)[] = [
      (a) => { a.matched_shapes[0]!.recipe = a.matched_shapes[0]!.recipe.map((v, i) => (i === 0 ? v + 1 : v)); },
      (a) => { a.matched_shapes[1]!.matched_rgb = [0, 0, 1]; },
      (a) => { a.clipped_shapes[0]!.geometry = a.clipped_shapes[1]!.geometry; },
      (a) => { a.preview_colors = new Map([...a.preview_colors].map(([k, v]) => [String(k), v])); },
    ];
    for (const change of changes) {
      const analysis = await fresh();
      change(analysis);
      expect(count(analysis)).toBeGreaterThan(0);
    }
  });

  it("reuses the session's parse/clip cache file", async () => {
    const wanted = reference.cases.find((c: { name: string }) => c.name === "common/occlusion");
    const svg = new Uint8Array(readFileSync(new URL(SVG_FILES[wanted.name]!, root)));
    const processorOf = () => VectorProcessor.fromImgProcessor(rybw4Lut(cv), reference.inputs.color_mode);
    clearParseClipCache();
    const first = processorOf();
    const fresh = await first.analyzeSvg(svg, 60, null, { native, cv });
    const key = vectorParseClipCacheKey(first, svg, 60, native);
    const file = serializeParseClipCache(key, peekParseClipCacheEntry(key)!);
    clearParseClipCache();
    const second = processorOf();
    second._parse_clip_cache_path = "session/vector_parse_clip_cache";
    const cached = await second.analyzeSvg(svg, 60, null, { native, cv, parseClipCacheArtifact: file });
    expect(cached.stage_timings.native_cache_hit).toBe(true);
    const out: string[] = [];
    differences(cached.matched_shapes, wanted.analysis.matched_shapes, num(wanted.analysis.scale_factor), "matched_shapes", out);
    differences(cached.silhouette, wanted.analysis.silhouette, num(wanted.analysis.scale_factor), "silhouette", out);
    expect(out).toEqual([]);
    expect(cached.matched_shapes.map((s) => s.recipe)).toEqual(fresh.matched_shapes.map((s) => s.recipe));
    // A file for another document is not used: the analysis parses again.
    clearParseClipCache();
    const third = processorOf();
    third._parse_clip_cache_path = "session/vector_parse_clip_cache";
    const other = new Uint8Array(readFileSync(new URL(SVG_FILES["common/holes"]!, root)));
    expect((await third.analyzeSvg(other, 60, null, { native, cv, parseClipCacheArtifact: file })).stage_timings.native_cache_hit).toBe(false);
  });

  const caseTest = (
    wanted: any, svgFile: string, configure: (processor: VectorProcessor) => void, prefix = "", keepCache = false,
    lut = () => rybw4Lut(cv), colorMode: string = reference.inputs.color_mode, replacements: unknown = null,
  ) => {
    const legacy = wanted.analysis?.stage_timings?.dict?.some(([k, v]: [string, string]) => k === "geometry_backend" && v === "legacy");
    const title = `${prefix}${legacy ? "legacy parser: " : ""}${wanted.name}`;
    it.skipIf(legacy && !EXPAT_AVAILABLE)(legacy && !EXPAT_AVAILABLE ? `missing WASM (expat): ${title}` : title, async () => {
      if (!keepCache) clearParseClipCache();
      const processor = VectorProcessor.fromImgProcessor(lut(), colorMode);
      processor.layer_height_mm = reference.inputs.layer_height_mm;
      configure(processor);
      const svg = new Uint8Array(readFileSync(new URL(svgFile, root)));
      const run = () => processor.analyzeSvg(svg, reference.inputs.target_width_mm, replacements, { native, cv });
      if (wanted.error) {
        await expect(run()).rejects.toThrow(wanted.error[1]);
        await run().then(() => undefined, (error: Error) => expect(error.constructor.name).toBe(wanted.error[0]));
        return;
      }
      let analysis: VectorAnalysis;
      try {
        analysis = await run();
      } catch (error) {
        if (error instanceof VectorNotPortedError) throw new Error(`not ported: ${error.message}`);
        throw error;
      }
      const mm = num(wanted.analysis.scale_factor);
      const out: string[] = [];
      for (const [field, value] of Object.entries(wanted.analysis)) {
        differences((analysis as unknown as Record<string, unknown>)[field], value, mm, field, out);
      }
      differences(processor.parse_warnings, wanted.parse_warnings, mm, "parse_warnings", out);
      differences(processor.color_mode, wanted.color_mode_after, mm, "color_mode", out);
      expect(out).toEqual([]);
    });
  };

  for (const wanted of reference.cases) caseTest(wanted, SVG_FILES[wanted.name]!, () => undefined);

  const holes = JSON.parse(readFileSync(new URL("tests/fixtures/vector_analysis_holes/cases.json", root), "utf8"));
  // The generator ran these cases in this order in one process, so later cases of the same SVG hit the in-memory
  // parse cache (compensation is not part of its key). Keep that order and the cache between them.
  it("has the hole-compensation inputs", () => {
    expect(holes.inputs).toEqual(reference.inputs);
    clearParseClipCache();
  });
  for (const wanted of holes.cases) {
    caseTest(wanted, `tests/fixtures/common/svg/${wanted.svg}`, (processor) => {
      processor.svg_hole_compensation_enabled = true;
      processor.svg_hole_max_area_mm2 = wanted.max_hole_area_mm2;
      processor.svg_hole_max_width_mm = wanted.max_hole_width_mm;
    }, "hole compensation: ", true);
  }

  // Colour replacements. The generator analysed the SVG once without replacements first (same process, so the
  // cases hit the parse cache); do the same.
  const replacementCases = JSON.parse(readFileSync(new URL("tests/fixtures/vector_analysis_replacements/cases.json", root), "utf8"));
  it("analyses the replacement SVG once first", async () => {
    expect(replacementCases.inputs).toEqual(reference.inputs);
    clearParseClipCache();
    const processor = VectorProcessor.fromImgProcessor(rybw4Lut(cv), reference.inputs.color_mode);
    await processor.analyzeSvg(new Uint8Array(readFileSync(new URL("tests/fixtures/common/svg/basic_shapes.svg", root))),
      reference.inputs.target_width_mm, null, { native, cv });
  });
  for (const wanted of replacementCases.cases) {
    caseTest(wanted, `tests/fixtures/common/svg/${wanted.svg}`, () => undefined, "replacements: ", true,
      undefined, undefined, wanted.replacements);
  }

  // LUT palettes: the files are read from user storage, like a LUT of the user's library.
  const palettes = JSON.parse(readFileSync(new URL("tests/fixtures/vector_analysis_palette/cases.json", root), "utf8"));
  const RASTER_CASE: Record<string, string> = {
    "rybw4_keyed.json": "hifi_keyed_no_cleanup", "merged.npz": "hifi_merged_constrained",
  };
  it("stores the palette LUTs", async () => {
    expect(palettes.inputs).toEqual({ target_width_mm: 60, layer_height_mm: 0.08 });
    await changeUserFiles(async (changes) => {
      for (const name of Object.keys(RASTER_CASE)) {
        await changes.write(`lut-preset/Custom/${name}`, new Uint8Array(readFileSync(new URL(`tests/fixtures/common/luts/${name}`, root))));
      }
    });
    LUTManager.invalidatePresetCache();
    // As for the hole cases: one process, so a later case of the same SVG hits the parse cache (the LUT is not
    // part of its key).
    clearParseClipCache();
  });
  for (const wanted of palettes.cases) {
    caseTest(wanted, `tests/fixtures/common/svg/${wanted.svg}`, () => undefined, "palette: ", true,
      () => lutFromRasterpipe(cv, RASTER_CASE[wanted.lut]!, `lut-preset/Custom/${wanted.lut}`), wanted.color_mode);
  }
});
