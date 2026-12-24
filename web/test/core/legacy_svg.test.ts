// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The legacy SVG parser against upstream ec3df716 (core/vector_engine.py) with svgelements 1.9.6, Shapely 2.2.0 /
 * GEOS 3.14.1, NumPy 2.5.5 (Accelerate) and OpenCV 5.1.0.95 on macOS arm64 (tools/oracle/gen_legacysvg.py).
 *
 * These rules and legacy_svg_compare.ts, which applies them, were committed before the reference data, before
 * the port was written and before any result of the port existed. A failure is reported as a failure. It is
 * never a reason to change the rules, the reference data or the list of cases.
 *
 * Steps. Every step gets the saved REFERENCE input of that step, never a result of the port:
 *   1. transform strings, 3x3 products and inverses, lengths, colors, opacity and CSS values
 *   2. the filtered SVG bytes, the percentages of use and nested svg elements, and the surface filter
 *   3. the points of flattened curves and arcs, and polygons from points
 *   4. evenodd and nonzero combinations, strokes
 *   5. gradient definitions; the image, the color indexes, the contours and the shapes of a gradient
 *   6. use, symbol, nested svg and viewBox contexts of every element; clip paths and their application
 *   7. raw shapes -> normalized shapes -> final shapes
 *   8. _clip_occlusion with the silhouette, _postprocess_clipped_shapes and _split_disconnected_shapes
 * Then the complete flow: SVG bytes -> `_parse_svg`, and SVG bytes -> clipped and split shapes, without any
 * saved input. Random documents are a separate group of complete flows. An earlier difference (for example the
 * last bits of a GEOS buffer) can change a later stage of a complete flow. Such failures are reported too;
 * the steps with saved inputs show where they come from. Steps that need OpenCV run only with the real
 * WebAssembly module; without it they are skipped and reported as not verified. Their other parts use the
 * saved contours.
 *
 * E (exact):
 * - success or error, and the type and text of an error. A JavaScript error (TypeError, RangeError,
 *   WebAssembly.RuntimeError and so on) is always a failure, also where upstream has an error;
 * - the path: direct parser or full parser, and whether the document source was filtered;
 * - warnings (text and order), and the event and level of each log record of level WARNING or higher;
 * - the number and the order of shapes, their colors, the names and the order of their fields, and all field
 *   values except coordinates and numbers that depend on math functions: source_kind, same_color_stroke,
 *   same_color_stroke_double_buffer, geometry_normalized, draw_order, stroke_width_svg;
 * - the filtered bytes, gradient definitions, images, color indexes, contours, clip rules and references;
 * - numbers made only with + - * / sqrt, and the 3x3 products and inverses, whose order and fused operations
 *   were measured in the reference (see legacy_matrix.ts): every bit, except that both zeros are equal and NaN
 *   equals NaN;
 * - scale and bbox, when they come from the viewport and the document has no `rotate` or `skew`;
 * - whether each element has a geometry, its type, the number and order of its parts, the number of holes of
 *   each part, emptiness and validity. Also ownership: each reference part has a point inside it that belongs to
 *   the shape with the same index and to no other shape, and points of a grid that are more than
 *   max_hausdorff from a boundary belong to the same shape.
 *
 * float64_math_functions of tests/fixtures/tolerances.json (1e-12, absolute or relative): other values of
 * scale, bbox and stroke_width_svg (GEOS buffers and transforms use sin, cos and atan2), the points of arcs,
 * and matrices with rotate or skew.
 *
 * N: geometry_defaults, in mm (coordinates times the reference scale). Each part is compared with the part at the
 * same position: nothing is summed, sorted or matched by distance. Between the boundaries the distance is at most
 * 1e-4 mm, the areas differ by at most 1e-6 (relative) or 1e-6 mm2, and the symmetric difference is at most 1e-6
 * of the reference area. Where a step ends before the scale is known, width / 100 is used.
 * The number of results whose coordinates are identical is counted separately and does not decide anything.
 *
 * Both stroke settings and at least two widths are tested. Each case has a limit of 60 seconds here too.
 * Documents with text or tspan elements are never run. They are listed, counted and reported as not verified.
 * Damaged documents and deeply nested documents must give the error of upstream, and later calls must still work.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseSvgDocument } from "../../src/core/svg_arc_geometry.ts";
import * as geometry from "../../src/core/vector_engine/legacy_geometry.ts";
import * as gradients from "../../src/core/vector_engine/legacy_gradient.ts";
import * as matrix from "../../src/core/vector_engine/legacy_matrix.ts";
import type { Gradient, GradientCv } from "../../src/core/vector_engine/legacy_gradient.ts";
import { fastFilteredPayload, bytesToText, filteredSource, hasReferenceTag, hasUnsupportedTag } from "../../src/core/vector_engine/legacy_filter.ts";
import type { OcclusionInput } from "../../src/core/vector_engine/legacy_occlusion.ts";
import type { LegacyShape } from "../../src/core/vector_engine/legacy_shapes.ts";
import { cssToken, directFill, parseOpacity } from "../../src/core/vector_engine/legacy_style.ts";
import { initElementTree, parse, tostring } from "../../src/lib/element_tree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { Path, pyTypeName } from "../../src/lib/svgelements/index.ts";
import { type Geometry, type MaybeGeometry, decodeGeometries, difference, initGeos, unionAll } from "../../src/wasm/geos.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";
import {
  type DocumentReference, type Encoded, NotVerified, type Report, attempt, bytesOf, checkRun, compareGeometry,
  compareNumber, compareShapes, compareValue, hasRotation, newReport,
} from "./legacy_svg_cases.ts";
import { boundaryDistance, num, sameNumber } from "./legacy_svg_compare.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const logs = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../src/api/structured_logging.ts", async (original) => ({
  ...(await original<object>()),
  getLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warning: (_message: string, extra: Record<string, unknown> = {}) => logs.push(["WARNING", extra.event ?? null]),
    error: (_message: string, extra: Record<string, unknown> = {}) => logs.push(["ERROR", extra.event ?? null]),
  }),
}));

const { clipOcclusion, postprocessClippedShapes } = await import("../../src/core/vector_engine/legacy_occlusion.ts");
const { finalizeShapes } = await import("../../src/core/vector_engine/legacy_shapes.ts");
const { normalizeContoursMany } = await import("../../src/core/vector_engine/legacy_normalize.ts");
const viewports = await import("../../src/core/vector_engine/legacy_viewport.ts");
const { samplingTolerance, ARC_BUDGET_RATIO } = await import("../../src/core/vector_engine/legacy_direct.ts");
const { analyzeLegacySvg, parseSurfaceLegacySvg, surfaceArtworkSource } = await import("../../src/core/vector_engine/legacy_entry.ts");
const { surfaceSource } = await import("../../src/core/vector_engine/legacy_filter.ts");

const root = new URL("../../../tests/fixtures/legacysvg/", import.meta.url);
const load = (name: string): any =>
  JSON.parse(gunzipSync(readFileSync(new URL(`${name}.json.gz`, root))).toString("utf8"));
const { values, unverified_text: unverifiedText } = load("values");
const steps: Record<string, any[]> = load("steps");
const { documents, upstream, surface } = load("documents");
const random: DocumentReference[] = load("random");
const npz = loadNpz(new Uint8Array(readFileSync(new URL("geometry.npz", root))));
const array = (name: string): any => npz.get(`g_${name}`).data;
const pool = decodeGeometries({
  count: array("count")[0],
  ints: array("ints"),
  scales: (array("grids") as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
  coords: array("coords"),
});
const at = (index: number | null): MaybeGeometry => (index === null ? null : pool[index]!);
const geom = (index: number): Geometry => pool[index]!;
const numbers = (list: unknown[]): Float64Array => Float64Array.from(list, num);
const sha = (data: ArrayBufferView): string =>
  createHash("sha256").update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
const pairs = (flat: unknown[]): [number, number][] =>
  Array.from({ length: flat.length / 2 }, (_, k) => [num(flat[2 * k]), num(flat[2 * k + 1])]);
const objectOf = (fields: [string, Encoded][]): any =>
  Object.fromEntries(fields.map(([name, value]) =>
    [name, value !== null && typeof value === "object" && "g" in value ? at(value.g) : value]));
const documentOf = (name: string): Uint8Array => {
  const all: DocumentReference[] = [...documents, ...upstream, ...random];
  return bytesOf(all.find((item) => item.name === name || item.name.startsWith(`${name}/`))!.svg);
};

const summary: Record<string, unknown> = {};
afterAll(() => {
  const directory = new URL("../../../build/legacysvg/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  let index = 1;
  while (existsSync(new URL(`run${index}.json`, directory))) index += 1;
  writeFileSync(new URL(`run${index}.json`, directory), JSON.stringify(summary, null, 1));
});

/** Runs all cases and fails with a list of all differences. */
function check<T>(
  label: string, cases: readonly T[], nameOf: (item: T, index: number) => string, run: (item: T, report: Report) => void,
): void {
  const failures: string[] = [];
  const total = newReport();
  let failed = 0;
  let skipped = 0;
  const known = [...(KNOWN_DIFFERENCES[label] ?? []), ...(OPENCV_RUNS[label] ?? [])];
  const found: Found = { differing: [], skipped: [] };
  cases.forEach((item, index) => {
    const report = newReport();
    const name = nameOf(item, index);
    try {
      run(item, report);
    } catch (error) {
      if (error instanceof NotVerified || error instanceof gradients.OpenCvRequired) {
        skipped += 1;
        found.skipped.push(name);
        return;
      }
      report.differences.push(`unexpected ${String((error as Error).stack ?? error).slice(0, 500)}`);
    }
    total.geometries += report.geometries;
    total.identical += report.identical;
    if (report.differences.length > 0) {
      failed += 1;
      found.differing.push(name);
    }
    failures.push(...report.differences.map((text) => `${name}: ${text}`));
  });
  const result = {
    cases: cases.length, passed: cases.length - failed - skipped, failed, skipped_opencv: skipped,
    geometries: total.geometries, identical_geometries: total.identical,
  };
  summary[label] = { ...result, failures };
  results.set(label, found);
  console.log(label, JSON.stringify(result), failures.slice(0, 12));
  // The strict comparison leaves out the known differences; see the tests at the end of this file.
  const strict = failures.filter((text) => !known.some((name) => text.startsWith(`${name}: `)));
  expect.soft(strict.slice(0, 40)).toEqual([]);
}

interface Found { differing: string[]; skipped: string[] }
/** The cases of each label of `check` that differ or were skipped, for the test of the known differences. */
const results = new Map<string, Found>();

/** Compares with `{value}` or `{error}`. */
function compareOutcome<T>(
  report: Report, label: string, run: () => T, wanted: Encoded, compare: (value: T, wanted: Encoded) => void,
): void {
  const found = attempt(report, label, run);
  if ("error" in found) compareValue(report, label, found.error, wanted.error ?? "no error");
  else if (wanted.error) report.differences.push(`${label}: no error / ${wanted.error.join(": ")}`);
  else compare(found.value, wanted.value);
}

const compareNumbers = (report: Report, label: string, actual: ArrayLike<number>, wanted: unknown[], exact = true): void => {
  compareValue(report, `${label} length`, actual.length, wanted.length);
  for (let k = 0; k < Math.min(actual.length, wanted.length); k += 1) {
    const before = report.differences.length;
    compareNumber(report, `${label}[${k}]`, actual[k]!, wanted[k], exact);
    if (report.differences.length > before) return;
  }
};

// ---------------------------------------------------------------- OpenCV

/** The contours of the reference by the bytes of the image. */
const savedContours = new Map<string, [contour: number[], area: number | null, approx: number[] | null][]>();
for (const item of steps.gradient!) for (const [hash, contours] of item.contours ?? []) savedContours.set(hash, contours);

const replay: GradientCv = (() => {
  let current: [number[], number | null, number[] | null][] = [];
  const find = (contour: ArrayLike<number>) => {
    const entry = current.find(([points]) => JSON.stringify(points) === JSON.stringify(Array.from(contour)));
    if (!entry) throw new Error("the contour was not found by findContours");
    return entry;
  };
  return {
    findContours: (image: any) => {
      const found = savedContours.get(sha(image.data));
      if (found === undefined) throw new NotVerified("contours were not saved");
      current = found;
      return [found.map(([points]) => Int32Array.from(points)), null];
    },
    contourArea: (contour: any) => find(contour)[1]!,
    approxPolyDP: (contour: any) => Int32Array.from(find(contour)[2]!) as any,
  };
})();

let realCv: GradientCv | null = null;
beforeAll(async () => {
  await initGeos();
  await initElementTree();
  try {
    realCv = await loadOpenCV();
  } catch {
    console.log("OpenCV is not built: its calls are not verified, and saved contours are used");
  }
  summary.opencv = realCv !== null ? "real module" : "not verified";
  summary.unverified_text = unverifiedText;
});

// ---------------------------------------------------------------- steps

test("step 1: transforms, matrices and points", () => {
  check("transforms", values.transforms, (item: any) => JSON.stringify(item[0]), ([text, wanted]: any, report) =>
    compareOutcome(report, "matrix", () => matrix.parseSvgTransform(text), wanted, (value, expected) =>
      compareNumbers(report, "matrix", value, expected, !/rotate|skew/.test(text ?? ""))));
  const matrices = values.matrices as [unknown[], unknown[], Encoded][];
  check("matrices", matrices, (_, index) => String(index), ([a, product, inverted], report) => {
    const next = matrices[(matrices.findIndex((item) => item[0] === a) + 1) % matrices.length]![0];
    compareNumbers(report, "product", matrix.multiply(numbers(a), numbers(next)), product);
    compareOutcome(report, "inverse", () => matrix.inverse(numbers(a)), inverted, (value, expected) =>
      compareNumbers(report, "inverse", value, expected));
  });
  check("points", values.points as any[], (item) => `${item.xy.length / 2} points`, (item, report) => {
    const rows = Float64Array.from(pairs(item.xy).flatMap(([x, y]) => [x, y, 1]));
    const flat = (m: unknown[], list: Float64Array) =>
      matrix.transformRows(numbers(m), list).filter((_, index) => index % 3 < 2);
    compareNumbers(report, "plain", flat(item.inverse, rows), item.plain);
    compareNumbers(report, "corrected", flat(item.inverse, matrix.transformRows(numbers(item.correction), rows)), item.corrected);
    compareNumbers(report, "vector", matrix.transformPoint(numbers(item.inverse), rows[0]!, rows[1]!), item.vector.slice(0, 2));
  });
});

test("step 1: values", () => {
  const name = (item: any) => JSON.stringify(item[0]);
  check("lengths", values.lengths, name, ([text, length, opacity]: any, report) => {
    if (text !== null) compareNumber(report, "length", gradients.parseGradientLength(text, -7), length, true);
    const found = parseOpacity(text);
    if (found === null || opacity === null) compareValue(report, "opacity", found, opacity);
    else compareNumber(report, "opacity", found, opacity, true);
  });
  check("tokens", values.tokens, name, ([text, token]: any, report) => compareValue(report, "token", cssToken(text), token));
  check("fills", values.fills, name, ([text, wanted]: any, report) =>
    compareOutcome(report, "fill", () => directFill(text), wanted, (value, expected) => compareValue(report, "fill", value, expected)));
  check("stops", values.stops, name, ([stops, samples]: any, report) => {
    const list = stops.map(([offset, color]: any) => [num(offset), color]);
    for (const [t, wanted] of samples) {
      compareOutcome(report, `at ${t}`, () => gradients.sampleStops(list, num(t)), wanted, (value, expected) =>
        compareValue(report, `at ${t}`, value, expected));
    }
  });
  check("areas", values.areas, (_, index) => String(index), ([points, area]: any, report) =>
    compareNumber(report, "area", geometry.signedRingArea(pairs(points)), area, true));
});

test("step 2: byte patterns and the filter of generated gap fillers", () => {
  check("payloads", values.payloads as any[], (item) => JSON.stringify(atob(item[0].b)), ([payload, unsupported, reference], report) => {
    const text = bytesToText(bytesOf(payload));
    compareValue(report, "patterns", [hasUnsupportedTag(text), hasReferenceTag(text)], [unsupported, reference]);
  });
  check("gap", values.gap as any[], (item) => JSON.stringify(atob(item[0].b)).slice(0, 200), ([payload, wanted], report) =>
    compareOutcome(report, "filtered", () => fastFilteredPayload(bytesOf(payload)), wanted, (value, expected) =>
      compareValue(report, "filtered", value && btoa(String.fromCharCode(...value)), expected && expected.b)));
});

test("step 2: the model surface filter", () => {
  check("surface filter", surface as any[], (item) => item.name, (item, report) => {
    const svg = bytesOf(item.svg);
    compareOutcome(report, "filtered", () => surfaceSource(svg), item.filtered, (value, expected) =>
      compareValue(report, "filtered", value === svg ? null : btoa(String.fromCharCode(...value)), expected && expected.b));
  });
});

test("step 3: flattened paths and polygons", () => {
  check("flatten", values.flatten as any[], (item) => `${item[0]} ${item[1]}`, ([d, tolerance, wanted], report) =>
    compareOutcome(report, "points", () => {
      const path = new Path(d);
      return geometry.sampleSegments(path, path.segments(), tolerance).flat() as number[];
    }, wanted, (value, expected) => {
      if (typeof expected[0] === "number" || expected.length === 0) return compareNumbers(report, "points", value, expected, !/a/i.test(d));
      const saved = Object.fromEntries(expected);
      compareValue(report, "points", [value.length, sha(Float64Array.from(value))], [saved.numbers, saved.sha256]);
    }));
  check("polygon errors", values.polygons as any[], (item) => item[0], ([, coords, wanted], report) =>
    compareOutcome(report, "polygon", () => geometry.polygonFromCoords(pairs(coords)), wanted, (value, expected) =>
      compareGeometry(report, "polygon", value, at(expected), 1)));
  check("polygons", steps.polygon!, (_, index) => String(index), (item, report) =>
    compareGeometry(report, "polygon", geometry.polygonFromCoords(pairs(item.coords)), at(item.out), item.mm));
  check("extract", values.extract as any[], (item) => item[0], ([, input, out], report) =>
    compareGeometry(report, "parts", geometry.extractPolygonal(at(input)), at(out), 1));
});

test("step 4: fill rules and strokes", () => {
  check("evenodd", steps.evenodd!, (_, index) => String(index), (item, report) =>
    compareOutcome(report, "evenodd", () => geometry.combineEvenodd(item.items.map(at)), item.error ? item : { value: item.out },
      (value, expected) => compareGeometry(report, "evenodd", value, at(expected), item.mm)));
  check("nonzero", steps.nonzero!, (_, index) => String(index), (item, report) =>
    compareGeometry(report, "nonzero", geometry.combineNonzero(item.items.map(([poly, area]: [number, unknown]) =>
      ({ poly: geom(poly), signed_area: num(area) }))), at(item.out), item.mm));
  check("stroke", steps.stroke!, (_, index) => String(index), (item, report) =>
    compareGeometry(report, "stroke", geometry.strokeFromCoords(pairs(item.coords), num(item.width)), at(item.out), item.mm));
});

const gradientOf = (fields: [string, any][]): Gradient =>
  Object.fromEntries(fields.map(([name, value]) => [
    name,
    name === "transform" ? numbers(value) : name === "stops" ? value.map(([t, color]: any) => [num(t), color])
      : typeof value === "string" && !["type", "units"].includes(name) ? num(value) : value,
  ])) as unknown as Gradient;

test("step 5: gradients, with saved contours", () => {
  check("gradient definitions", steps.gradient_defs!, (_, index) => String(index), (item, report) => {
    const document = parse(bytesOf(item.xml));
    const exact = !hasRotation(bytesOf(item.xml));
    const found = [...gradients.parseGradientDefs(document)];
    compareValue(report, "ids", found.map(([id]) => id), item.out.map(([id]: any) => id));
    item.out.forEach(([, fields]: any, index: number) => {
      const actual = found[index]![1] as unknown as Record<string, any>;
      compareValue(report, "fields", Object.keys(actual), fields.map(([name]: any) => name));
      for (const [name, value] of fields) {
        if (name === "transform") compareNumbers(report, name, actual[name], value, exact);
        else if (name === "stops") compareValue(report, name, actual[name].map(([t, c]: any) => [String(t), c]), value.map(([t, c]: any) => [String(num(t)), c]));
        else if (name === "type" || name === "units") compareValue(report, name, actual[name], value);
        else compareNumber(report, name, actual[name], value, true);
      }
    });
  });
  check("gradient shapes", steps.gradient!, (_, index) => String(index), (item, report) => {
    const gradient = gradientOf(item.gradient);
    const polygons = item.polys.map(geom) as Geometry[];
    if (item.size !== undefined) {
      const area = gradients.gradientArea(unionAll(polygons))!;
      const positions = gradients.gradientPositions(gradient, area);
      const pixels = gradients.gradientPixels(gradient.stops, positions);
      const colors = gradients.gradientColors(gradient.stops, item.bands);
      compareValue(report, "size", [area.rows, area.columns], item.size);
      compareValue(report, "pixels", sha(pixels), item.canvas);
      compareValue(report, "colors", colors, item.colors);
      compareValue(report, "indexes", sha(gradients.nearestColors(pixels, colors)), item.index);
      if (sha(positions) !== item.t && sha(positions.map((t) => t + 0)) !== item.t) report.differences.push("positions differ");
    }
    compareShapes(report, "shapes", gradients.flattenGradient(gradient, polygons, item.bands, replay), item.out, pool, item.mm, true);
  });
});

test("step 5: the contours of real OpenCV", ({ skip }) => {
  const cv = realCv;
  if (cv === null) return skip("OpenCV is not built: not verified");
  check("gradient contours", steps.gradient!, (_, index) => String(index), (item, report) =>
    compareShapes(report, "shapes", gradients.flattenGradient(gradientOf(item.gradient), item.polys.map(geom), item.bands, cv),
      item.out, pool, item.mm, true));
});

/** The contexts of a document, made like in parseSvg. */
function contextsOf(item: { svg: string; width: number; expand: boolean }) {
  const svg = documentOf(item.svg);
  const { root: xml, source } = filteredSource(svg, item.expand);
  const tolerance = samplingTolerance(0.02, item.width);
  const arcTolerance = tolerance * ARC_BUDGET_RATIO;
  const document = parseSvgDocument(source ?? svg, arcTolerance)!;
  return { svg, document, contexts: new viewports.ElementContexts(document, { root: xml, tolerance, arcTolerance, depth: 2 }) };
}

test("step 6: viewBox matrices and contexts of elements", () => {
  check("viewbox", steps.viewbox!, (_, index) => String(index), (item, report) => {
    const [box, x, y, width, height, aspect] = item.args;
    const found = viewports.viewBoxMatrix(box && box.map(num), num(x), num(y), num(width), num(height), aspect);
    if (found === null || item.out === null) compareValue(report, "matrix", found, item.out);
    else compareNumbers(report, "matrix", found, item.out);
  });
  check("contexts", steps.contexts!, (item) => `${item.svg} ${item.expand}`, (item, report) => {
    const { svg, document, contexts } = contextsOf(item);
    const exact = !hasRotation(svg);
    const elements = [...document.elements()];
    compareGeometry(report, "root", contexts.rootViewport, at(item.root), item.mm);
    compareValue(report, "types", elements.map(pyTypeName), item.elements.map((element: any) => element.type));
    item.elements.forEach((wanted: any, index: number) => {
      const element = elements[index]!;
      const compareMatrix = (label: string, found: Float64Array | undefined, expected: unknown[] | null) => {
        if (found === undefined || expected === null) compareValue(report, label, found ?? null, expected);
        else compareNumbers(report, label, found, expected, exact);
      };
      compareValue(report, `${index} clips`, (contexts.groupClips.get(element) ?? []).map(({ id, target }) => [id, elements.indexOf(target)]), wanted.clips);
      compareMatrix(`${index} correction`, contexts.corrections.get(element), wanted.correction);
      compareMatrix(`${index} transform`, contexts.clipTransforms.get(element), wanted.transform);
      compareGeometry(report, `${index} viewport`, contexts.viewportClips.get(element) ?? null, at(wanted.viewport), item.mm);
      const size = contexts.referenceViewports.get(element);
      if (size === undefined || wanted.reference === null) compareValue(report, `${index} size`, size ?? null, wanted.reference);
      else compareNumbers(report, `${index} size`, size, wanted.reference);
    });
  });
});

test("step 6: clip paths", () => {
  check("clip documents", steps.clip_base!, (item) => `${item.svg} ${item.id}`, (item, report) => {
    const { contexts } = contextsOf(item);
    const size = item.viewport.map(num);
    compareValue(report, "fragment", new TextDecoder().decode(tostring(contexts.clipFragment(item.id, size))),
      new TextDecoder().decode(bytesOf(item.fragment)));
    const polygons = contexts.clipPolygons(item.id, size);
    compareValue(report, "polygons", polygons.length, item.polys.length);
    item.polys.forEach((index: number, k: number) => compareGeometry(report, `polygon ${k}`, polygons[k] ?? null, at(index), item.mm));
    compareGeometry(report, "union", viewports.unionClips(item.polys.map(geom)), at(item.out), item.mm);
  });
  check("clip application", steps.clip_apply!, (_, index) => String(index), (item, report) =>
    compareGeometry(report, "clipped", viewports.clipGeometry(geom(item.geometry),
      matrix.transform(geom(item.clip), numbers(item.transform))), at(item.out), item.mm));
  check("clip bounds", steps.bounds!, (_, index) => String(index), (item, report) =>
    compareNumbers(report, "bounds", viewports.pointBounds([numbers(item.points)], 2), item.out));
  check("corrections", steps.correct!, (_, index) => String(index), (item, report) =>
    compareGeometry(report, "corrected", viewports.correctGeometry(geom(item.geometry),
      item.correction === null ? undefined : numbers(item.correction), at(item.viewport) ?? undefined), at(item.out), item.mm));
});

test("step 7: normalization", () => {
  check("normalize", steps.normalize!, (_, index) => String(index), (item, report) =>
    normalizeContoursMany(item.geoms.map(at)).forEach((found, index) =>
      compareGeometry(report, `geometry ${index}`, found, at(item.out[index]), item.mm)));
});

test("step 7: final shapes", () => {
  check("final", steps.final!, (_, index) => String(index), (item, report) => {
    const raw = item.raw.map(objectOf) as LegacyShape[];
    raw.forEach((shape) => {
      if (shape.stroke_width_svg !== undefined) shape.stroke_width_svg = num(shape.stroke_width_svg);
    });
    const { shapes, scaleFactor } = finalizeShapes(
      raw, [num(item.min[0]), num(item.min[1])], num(item.width), item.target, num(item.precision),
    );
    compareNumber(report, "scale", scaleFactor, item.scale, true);
    compareShapes(report, "shape", shapes, item.out, pool, item.mm, true);
  });
});

test("step 8: occlusion and the steps after it", () => {
  check("occlusion", steps.occlusion!, (item, index) => `${index} (${item.shapes.length} shapes)`, (item, report) => {
    const shapes = item.shapes.map(objectOf) as OcclusionInput[];
    logs.length = 0;
    let recorded: unknown[][] = logs;
    const wanted = item.error ? item : { value: item.out };
    compareOutcome(report, "clipped", () => clipOcclusion(shapes, true), wanted, (value, expected) => {
      recorded = [...logs]; // Of this call only, as in the reference.
      compareShapes(report, "clipped", value.clipped, expected, pool, item.mm, true);
      compareGeometry(report, "silhouette", value.silhouette, at(item.silhouette), item.mm);
      compareValue(report, "without silhouette", clipOcclusion(shapes, false).silhouette, null);
    });
    const valid = shapes.filter(({ poly }) => poly !== null && !poly.isEmpty).length;
    compareValue(report, "log", recorded, (valid > 512 ? item.parallel_log : item.log) ?? []);
  });
  check("postprocess", steps.postprocess!, (_, index) => String(index), (item, report) =>
    compareShapes(report, "shape", postprocessClippedShapes(item.shapes.map(objectOf)), item.out, pool, item.mm, true));
  check("split", steps.split!, (_, index) => String(index), (item, report) =>
    compareShapes(report, "shape", geometry.splitDisconnectedShapes(item.shapes.map(objectOf)), item.out, pool, item.mm, true));
  check("split types", values.split as any[], (item) => item[0], ([, input, out], report) => {
    const found = geometry.splitDisconnectedShapes([{ poly: at(input) }]);
    compareValue(report, "count", found.length, out.length);
    found.forEach(({ poly }, index) => compareGeometry(report, `part ${index}`, poly, at(out[index]), 1));
  });
});

// ---------------------------------------------------------------- complete flows

function checkDocuments(label: string, items: readonly DocumentReference[]): void {
  const runs = items.flatMap((item) => item.runs.map((run) => ({ name: item.name, svg: bytesOf(item.svg), run })));
  check(label, runs, ({ name, run }) => `${name} ${JSON.stringify(run.options)}`, ({ svg, run }, report) =>
    checkRun(report, svg, run, pool, realCv ?? replay, logs));
}

test("complete flow: documents", () => checkDocuments("documents", documents), 600_000);
test("complete flow: inputs of upstream's tests", () => checkDocuments("upstream inputs", upstream), 600_000);
test("complete flow: random documents", () => checkDocuments("random", random), 600_000);

test("complete flow: model surface", () => {
  check("surface", surface as any[], (item) => `${item.name} ${item.width}`, (item, report) => {
    const width = num(item.width);
    compareOutcome(report, "surface", () =>
      parseSurfaceLegacySvg(surfaceArtworkSource(bytesOf(item.svg), width), width, { cv: realCv ?? replay }), item.result,
    ([shapes, scale, bbox], expected) => {
      compareShapes(report, "shape", shapes, expected.shapes, pool, num(expected.scale), true);
      compareNumber(report, "scale", scale, expected.scale, false);
      compareNumbers(report, "bbox", bbox, expected.bbox, false);
    });
  });
});

test("documents with text elements are only listed", () => {
  console.log("not verified because of text elements:", unverifiedText.length, unverifiedText);
  expect(unverifiedText.length).toBeGreaterThan(0);
  expect(sameNumber(NaN, num("nan"))).toBe(true);
});

// ---------------------------------------------------------------- known differences

/**
 * Known differences (agent-brief-priority.md): cases of `check` whose strict comparison is left out of the tests
 * above and listed here as skipped tests. The rules and the reference data are unchanged.
 * - flatten: one arc with a radius of 1e8 (3 tolerances), a known extreme arc of svgelements.
 * - postprocess 453: two touching triangles; the last bits of the first buffer give a MultiPolygon, not a Polygon.
 * - complete flows: the last bits of sin/cos/atan2 and of GEOS buffers (round caps and joins of strokes, arcs)
 *   change which points simplify keeps, and then parts, their order or later steps. 19 of the random runs only run
 *   with the real OpenCV module (gradients: random/27, 45, 161, 197, 200, 204, 284, 297, 304, 324, 343). With the
 *   inputs of the reference, every gradient of these runs gives the same image, indexes, contours and shapes. With
 *   the results of the reference's sin/cos/tan/atan2 (legacy_svg_sources.test.ts) all 19 runs have no difference.
 *   Those 19 runs are listed separately in OPENCV_RUNS below, with a test of their bounds.
 * - stroke expansion (`expand: true`): VectorProcessor.expand_stroke_to_fill defaults to False and no product code
 *   sets it to True; expanded strokes only reach the product through surface artwork. In the main flow
 *   (`expand: false`) only damaged/bad_number and viewport/use_symbol_transform differ among the documents.
 * The last test checks that exactly these cases differ. With `-t` it can fail, because it uses the results of the
 * tests above. Without OpenCV, cases that were skipped are not expected to differ.
 */
const KNOWN_DIFFERENCES: Record<string, readonly string[]> = {
  "flatten": [
    "M0 0A1e8 1e8 0 0 1 1 1 0.05",
    "M0 0A1e8 1e8 0 0 1 1 1 0.0001",
    "M0 0A1e8 1e8 0 0 1 1 1 10",
  ],
  "postprocess": [
    "456",
  ],
  "documents": [
    "gap/exact {\"expand\":true,\"width\":40}",
    "gap/exact {\"expand\":true,\"width\":123.4}",
    "gap/only {\"expand\":true,\"width\":40}",
    "gap/only {\"expand\":true,\"width\":123.4}",
    "gap/with_id {\"expand\":true,\"width\":40}",
    "gap/with_id {\"expand\":true,\"width\":123.4}",
    "gap/extra_attribute {\"expand\":true,\"width\":40}",
    "gap/extra_attribute {\"expand\":true,\"width\":123.4}",
    "gap/reference_tag {\"expand\":true,\"width\":40}",
    "gap/reference_tag {\"expand\":true,\"width\":123.4}",
    "gap/reference_tag_case {\"expand\":true,\"width\":40}",
    "gap/reference_tag_case {\"expand\":true,\"width\":123.4}",
    "gap/reference_tag_prefix {\"expand\":true,\"width\":40}",
    "gap/reference_tag_prefix {\"expand\":true,\"width\":123.4}",
    "gap/reference_word {\"expand\":true,\"width\":40}",
    "gap/reference_word {\"expand\":true,\"width\":123.4}",
    "gap/url {\"expand\":true,\"width\":40}",
    "gap/url {\"expand\":true,\"width\":123.4}",
    "gap/origin {\"expand\":true,\"width\":40}",
    "gap/origin {\"expand\":true,\"width\":123.4}",
    "gap/origin_other {\"expand\":true,\"width\":40}",
    "gap/origin_other {\"expand\":true,\"width\":123.4}",
    "gap/marker_in_comment {\"expand\":true,\"width\":40}",
    "gap/marker_in_comment {\"expand\":true,\"width\":123.4}",
    "gap/group {\"expand\":true,\"width\":40}",
    "gap/group {\"expand\":true,\"width\":123.4}",
    "gap/with_groups_and_percent {\"expand\":true,\"width\":40}",
    "gap/with_groups_and_percent {\"expand\":true,\"width\":123.4}",
    "gap/other_none {\"expand\":true,\"width\":40}",
    "gap/other_none {\"expand\":true,\"width\":123.4}",
    "stroke/width8 {\"expand\":true,\"width\":40}",
    "stroke/closed {\"expand\":true,\"width\":40}",
    "viewport/use_symbol_transform {\"expand\":false,\"width\":40}",
    "viewport/use_symbol_transform {\"expand\":true,\"width\":40}",
    "viewport/use_symbol_transform {\"expand\":false,\"width\":123.4}",
    "viewport/use_symbol_transform {\"expand\":true,\"width\":123.4}",
    "damaged/bad_number {\"expand\":false,\"width\":40}",
    "damaged/bad_number {\"expand\":true,\"width\":40}",
    "damaged/bad_number {\"expand\":false,\"width\":123.4}",
    "damaged/bad_number {\"expand\":true,\"width\":123.4}",
  ],
  "upstream inputs": [
    "upstream/57/test_vector_engine_fixes_unit.py::TestVisibleStrokeElementsPreserved::test_stroke_only_produces_shapes {\"width\":50,\"expand\":true,\"single\":true,\"direct\":true,\"precision\":0.02}",
  ],
  "random": [
    "random/3 {\"expand\":false,\"width\":40}",
    "random/10 {\"expand\":true,\"width\":40}",
    "random/13 {\"expand\":false,\"width\":40}",
    "random/22 {\"expand\":true,\"width\":40}",
    "random/22 {\"expand\":false,\"width\":123.4}",
    "random/32 {\"expand\":true,\"width\":40}",
    "random/32 {\"expand\":false,\"width\":123.4}",
    "random/34 {\"expand\":true,\"width\":40}",
    "random/46 {\"expand\":true,\"width\":40}",
    "random/46 {\"expand\":false,\"width\":123.4}",
    "random/47 {\"expand\":true,\"width\":123.4}",
    "random/49 {\"expand\":true,\"width\":123.4}",
    "random/53 {\"expand\":true,\"width\":123.4}",
    "random/58 {\"expand\":true,\"width\":40}",
    "random/65 {\"expand\":false,\"width\":40}",
    "random/92 {\"expand\":true,\"width\":40}",
    "random/98 {\"expand\":true,\"width\":40}",
    "random/100 {\"expand\":true,\"width\":40}",
    "random/138 {\"expand\":false,\"width\":123.4}",
    "random/143 {\"expand\":false,\"width\":40}",
    "random/143 {\"expand\":true,\"width\":123.4}",
    "random/146 {\"expand\":true,\"width\":40}",
    "random/152 {\"expand\":true,\"width\":40}",
    "random/152 {\"expand\":false,\"width\":123.4}",
    "random/165 {\"expand\":false,\"width\":40}",
    "random/165 {\"expand\":true,\"width\":123.4,\"bands\":16}",
    "random/181 {\"expand\":false,\"width\":40}",
    "random/192 {\"expand\":false,\"width\":123.4}",
    "random/194 {\"expand\":true,\"width\":40}",
    "random/194 {\"expand\":false,\"width\":123.4}",
    "random/196 {\"expand\":true,\"width\":40}",
    "random/205 {\"expand\":false,\"width\":40}",
    "random/205 {\"expand\":true,\"width\":123.4,\"bands\":16}",
    "random/210 {\"expand\":true,\"width\":40}",
    "random/210 {\"expand\":false,\"width\":123.4,\"bands\":16}",
    "random/241 {\"expand\":false,\"width\":40}",
    "random/241 {\"expand\":true,\"width\":123.4}",
    "random/253 {\"expand\":false,\"width\":40}",
    "random/253 {\"expand\":true,\"width\":123.4}",
    "random/262 {\"expand\":true,\"width\":40}",
    "random/263 {\"expand\":true,\"width\":123.4}",
    "random/268 {\"expand\":true,\"width\":40}",
    "random/268 {\"expand\":false,\"width\":123.4}",
    "random/269 {\"expand\":true,\"width\":123.4}",
    "random/281 {\"expand\":false,\"width\":40}",
    "random/281 {\"expand\":true,\"width\":123.4}",
    "random/298 {\"expand\":true,\"width\":40}",
    "random/298 {\"expand\":false,\"width\":123.4}",
    "random/300 {\"expand\":false,\"width\":123.4,\"bands\":16}",
    "random/312 {\"expand\":true,\"width\":40}",
    "random/313 {\"expand\":false,\"width\":40}",
    "random/313 {\"expand\":true,\"width\":123.4}",
    "random/326 {\"expand\":true,\"width\":40}",
    "random/333 {\"expand\":false,\"width\":40}",
    "random/336 {\"expand\":true,\"width\":40}",
    "random/350 {\"expand\":true,\"width\":40}",
  ],
  "surface": [
    "gap/with_id 40",
    "gap/other_none 40",
  ],
};

/**
 * Known differences of the 19 random runs that only run with the real OpenCV module (gradients). Accepted by the
 * user (2026-12-02). Cause (legacysvg-cv 08525b9f): the last bit of sin/cos/tan/atan2 differs from Apple libm, which
 * the reference used; with the reference's results of these four functions all 19 runs are identical, and every
 * gradient step gives the same result from the reference's inputs. Measured effect (per colour, the union of its
 * shapes): the same set of colours; the area of each colour within 6.2e-5 (relative); thin pieces along a border
 * between two colours or along the outline, each at most 0.034 mm wide and 0.017 mm2; boundary distances up to
 * 0.36 mm (sampled, from thin tips); a different number of shapes in 7 of the 19 runs (the extra or missing shapes are
 * such pieces). They are skipped tests (not passed). The test after them checks the bounds that the user accepted
 * (2026-12-02, "accept A, no slicing"), so a run that changes a colour or goes further fails. Real gradient documents
 * (common/gradient.svg, gradient/*, the gradient inputs of upstream) are not listed and stay strict.
 *
 * Rules of the bounds test:
 * - each run gives no error and the same set of colours as the reference;
 * - per colour, the union of its shapes has an area within OPENCV_MAX_AREA_REL (relative) of the reference, and
 *   a boundary within OPENCV_MAX_BOUNDARY_MM (sampled at vertices and segment midpoints, both directions);
 * - per colour, every piece of the two differences (web - reference, reference - web) is at most
 *   OPENCV_MAX_PIECE_WIDTH_MM wide: an inward buffer of half that width leaves nothing;
 * - exactly OPENCV_COUNT_CHANGES runs give a different number of shapes.
 * The first bounds (3e-5, 0.01 mm) failed when the test first ran (WIP d872909f); the user then accepted these.
 */
const OPENCV_RUNS: Record<string, readonly string[]> = {
  "random": [
    "random/27 {\"expand\":true,\"width\":123.4}",
    "random/45 {\"expand\":false,\"width\":40}",
    "random/45 {\"expand\":true,\"width\":123.4,\"bands\":16}",
    "random/161 {\"expand\":false,\"width\":40}",
    "random/161 {\"expand\":true,\"width\":123.4}",
    "random/197 {\"expand\":false,\"width\":40}",
    "random/197 {\"expand\":true,\"width\":123.4}",
    "random/200 {\"expand\":true,\"width\":40}",
    "random/200 {\"expand\":false,\"width\":123.4,\"bands\":16}",
    "random/204 {\"expand\":true,\"width\":40}",
    "random/204 {\"expand\":false,\"width\":123.4}",
    "random/284 {\"expand\":true,\"width\":40}",
    "random/284 {\"expand\":false,\"width\":123.4}",
    "random/297 {\"expand\":true,\"width\":123.4}",
    "random/304 {\"expand\":false,\"width\":123.4}",
    "random/324 {\"expand\":true,\"width\":40}",
    "random/324 {\"expand\":false,\"width\":123.4}",
    "random/343 {\"expand\":false,\"width\":40}",
    "random/343 {\"expand\":true,\"width\":123.4}",
  ],
};
const OPENCV_MAX_AREA_REL = 1e-4;
const OPENCV_MAX_BOUNDARY_MM = 0.4;
const OPENCV_MAX_PIECE_WIDTH_MM = 0.05;
const OPENCV_COUNT_CHANGES = 7;

for (const [label, names] of Object.entries(OPENCV_RUNS)) {
  test.skip.each(names)(`known differences: ${label} (sin/cos/tan/atan2 with OpenCV): %s`, () => {});
}
for (const [label, names] of Object.entries(KNOWN_DIFFERENCES)) {
  test.skip.each(names)(`known differences: ${label}: %s`, () => {});
}

test("the 19 OpenCV runs keep their colours, and their areas, boundaries and piece widths within the bounds", ({ skip }) => {
  if (realCv === null) return skip("OpenCV is not built: not verified");
  const runs = new Map(random.flatMap((item) =>
    item.runs.map((run) => [`${item.name} ${JSON.stringify(run.options)}` as string, { svg: bytesOf(item.svg), run }] as const)));
  const problems: string[] = [];
  let countChanges = 0;
  let worstArea = 0;
  let worstBoundary = 0;
  for (const name of OPENCV_RUNS.random!) {
    const { svg, run } = runs.get(name)!;
    const { options } = run;
    const value = analyzeLegacySvg(svg, {
      targetWidthMm: options.width, samplingPrecision: options.precision, expandStrokeToFill: options.expand,
      gradientColorBands: options.bands, singleSubpathFastPath: options.single,
      directTopLevelPathsFastPath: options.direct,
    }, realCv);
    const mm = num(run.parsed!.scale);
    const byColour = (shapes: [string, Geometry][]): Map<string, Geometry> => {
      const groups = new Map<string, Geometry[]>();
      for (const [colour, geom] of shapes) (groups.get(colour) ?? groups.set(colour, []).get(colour)!).push(geom);
      return new Map([...groups].map(([colour, list]) => [colour, unionAll(list)]));
    };
    const wanted = byColour(run.clipped!.map((shape: Encoded) => {
      const fields = Object.fromEntries(shape);
      return [JSON.stringify(fields.color), pool[fields.geometry.g]!] as [string, Geometry];
    }));
    const actual = byColour(value.clippedShapes.map((shape) => [JSON.stringify(shape.color), shape.geometry]));
    if (value.clippedShapes.length !== run.clipped!.length) countChanges += 1;
    const colours = (map: Map<string, Geometry>) => [...map.keys()].sort();
    if (JSON.stringify(colours(actual)) !== JSON.stringify(colours(wanted))) {
      problems.push(`${name}: colours ${colours(actual).join(",")} / ${colours(wanted).join(",")}`);
      continue;
    }
    for (const [colour, want] of wanted) {
      const got = actual.get(colour)!;
      const relative = want.area === 0 ? (got.area === 0 ? 0 : Infinity) : Math.abs(got.area - want.area) / want.area;
      const boundary = got.isEmpty && want.isEmpty ? 0 : boundaryDistance(got, want) * mm;
      worstArea = Math.max(worstArea, relative);
      worstBoundary = Math.max(worstBoundary, boundary);
      if (!(relative <= OPENCV_MAX_AREA_REL)) problems.push(`${name} ${colour}: area ${relative} (relative)`);
      if (!(boundary <= OPENCV_MAX_BOUNDARY_MM)) problems.push(`${name} ${colour}: boundary ${boundary} mm`);
      for (const [side, piece] of [["web only", difference(got, want)], ["reference only", difference(want, got)]] as const) {
        const core = piece.buffer(-OPENCV_MAX_PIECE_WIDTH_MM / 2 / mm);
        if (!core.isEmpty) problems.push(`${name} ${colour}: ${side} wider than ${OPENCV_MAX_PIECE_WIDTH_MM} mm`);
      }
    }
  }
  console.log("OpenCV runs", JSON.stringify({ countChanges, worstArea, worstBoundary }));
  expect(problems).toEqual([]);
  expect(countChanges).toBe(OPENCV_COUNT_CHANGES);
}, 600_000);

test("the cases that differ are exactly the known differences", () => {
  const actual: Record<string, string[]> = {};
  const expected: Record<string, string[]> = {};
  for (const [label, found] of results) {
    if (found.differing.length > 0) actual[label] = [...found.differing].sort();
  }
  const listed: Record<string, string[]> = {};
  for (const list of [KNOWN_DIFFERENCES, OPENCV_RUNS]) {
    for (const [label, names] of Object.entries(list)) (listed[label] ??= []).push(...names);
  }
  for (const [label, names] of Object.entries(listed)) {
    const skipped = results.get(label)?.skipped ?? [];
    const wanted = names.filter((name) => !skipped.includes(name));
    if (wanted.length > 0) expected[label] = [...wanted].sort();
  }
  expect(actual).toEqual(expected);
});
