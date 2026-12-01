// SPDX-License-Identifier: AGPL-3.0-only

/** Complete flows of the legacy SVG parser. This has no access to files, so browser tests can use it too. */
import { parseDirect } from "../../src/core/vector_engine/legacy_direct.ts";
import { type LegacySvgOptions, analyzeLegacySvg } from "../../src/core/vector_engine/legacy_entry.ts";
import { filteredSource } from "../../src/core/vector_engine/legacy_filter.ts";
import { type GradientCv, OpenCvRequired } from "../../src/core/vector_engine/legacy_gradient.ts";
import { type LegacyProcessor, parseSvg } from "../../src/core/vector_engine/legacy_parse.ts";
import { BuiltinError } from "../../src/engine/errors.ts";
import { PyError } from "../../src/lib/types.ts";
import { type Geometry, type MaybeGeometry, ShapelyError } from "../../src/wasm/geos.ts";
import { closeNumber, geometryDifference, identical, num, ownershipDifference, sameNumber } from "./legacy_svg_compare.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Encoded = any;
export type Pool = readonly MaybeGeometry[];

export interface RunReference {
  options: { expand: boolean; width: number; single?: boolean; direct?: boolean; bands?: unknown; precision?: number };
  error?: [type: string, text: string];
  timeout?: number;
  log?: [level: string, event: string | null][];
  route: "direct" | "full";
  filtered?: Encoded;
  parsed?: { shapes: Encoded[]; scale: Encoded; bbox: Encoded[] };
  bounds?: number | null;
  warnings: string[];
  clipped?: Encoded[];
  silhouette?: number | null;
}
export interface DocumentReference {
  name: string;
  svg: { b: string };
  runs: RunReference[];
}

export interface Report {
  differences: string[];
  /** Geometries that were compared, and how many of them have identical coordinates. */
  geometries: number;
  identical: number;
}
export const newReport = (): Report => ({ differences: [], geometries: 0, identical: 0 });

/** Contours that were not saved are not an error of the port. */
export class NotVerified extends Error {}

export const bytesOf = (value: { b: string }): Uint8Array => Uint8Array.from(atob(value.b), (char) => char.charCodeAt(0));

export function compareGeometry(report: Report, label: string, actual: MaybeGeometry, wanted: MaybeGeometry, mm: number): void {
  report.geometries += 1;
  if (identical(actual, wanted)) report.identical += 1;
  const found = geometryDifference(actual, wanted, mm);
  if (found !== null) report.differences.push(`${label}: ${found}`);
}

export function compareValue(report: Report, label: string, actual: unknown, wanted: unknown): void {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(wanted)];
  if (a !== b) report.differences.push(`${label}: ${a?.slice(0, 300)} / ${b?.slice(0, 300)}`);
}

export function compareNumber(report: Report, label: string, actual: number, wanted: unknown, exact: boolean): void {
  const expected = num(wanted);
  if (!(exact ? sameNumber : closeNumber)(actual, expected)) {
    report.differences.push(`${label}: ${actual} / ${expected}${exact ? " (exact)" : ""}`);
  }
}

/** Compares the fields of a shape, their order, and its geometry. */
export function compareShape(
  report: Report, label: string, actual: object, wanted: [string, Encoded][], pool: Pool, mm: number, exact: boolean,
): void {
  compareValue(report, `${label} fields`, Object.keys(actual), wanted.map(([name]) => name));
  for (const [name, value] of wanted) {
    const found = (actual as Record<string, unknown>)[name];
    if (value !== null && typeof value === "object" && "g" in value) {
      compareGeometry(report, `${label}.${name}`, (found ?? null) as MaybeGeometry, value.g === null ? null : pool[value.g]!, mm);
    } else if (name === "stroke_width_svg") {
      compareNumber(report, `${label}.${name}`, found as number, value, exact);
    } else {
      compareValue(report, `${label}.${name}`, found, value);
    }
  }
}

export function compareShapes(
  report: Report, label: string, actual: readonly object[], wanted: readonly Encoded[], pool: Pool, mm: number, exact: boolean,
): void {
  compareValue(report, `${label} count`, actual.length, wanted.length);
  wanted.slice(0, actual.length).forEach((item, index) =>
    compareShape(report, `${label}[${index}]`, actual[index]!, item, pool, mm, exact));
}

/** Runs a function. Errors that Python does not have are differences. */
export function attempt<T>(report: Report, label: string, run: () => T): { value: T } | { error: [string, string] } {
  const started = performance.now();
  try {
    return { value: run() };
  } catch (error) {
    if (error instanceof OpenCvRequired || error instanceof NotVerified) throw error;
    if (!(error instanceof BuiltinError || error instanceof ShapelyError || error instanceof PyError)) {
      report.differences.push(`${label}: JavaScript error ${String((error as Error).stack ?? error).slice(0, 600)}`);
    }
    return { error: [(error as Error).name, (error as Error).message] };
  } finally {
    if (performance.now() - started > 60_000) report.differences.push(`${label}: longer than 60 seconds`);
  }
}

/** Whether the document has transforms that use sin, cos or tan. */
export const hasRotation = (svg: Uint8Array): boolean => /rotate|skew/i.test(new TextDecoder("latin1").decode(svg));

/** Which values of the bounding box come from the viewport: no shape of the reference reaches that side. */
function viewportSides(shapes: readonly Encoded[], bbox: readonly Encoded[], pool: Pool): [boolean, boolean, boolean, boolean] {
  const bounds = shapes.flatMap((shape) => {
    const geometry = pool[shape.find(([name]: [string]) => name === "poly")[1].g]!;
    return geometry.isEmpty ? [] : [geometry.bounds];
  });
  const [, , width, height] = bbox.map(num) as [number, number, number, number];
  return [
    bounds.every((b) => b[0] > 0), bounds.every((b) => b[1] > 0),
    bounds.every((b) => b[2] < width), bounds.every((b) => b[3] < height),
  ];
}

/** Compares one complete flow. `logs` collects the log records of the port. */
export function checkRun(
  report: Report, svg: Uint8Array, run: RunReference, pool: Pool, cv: GradientCv | null, logs?: unknown[][],
): void {
  const { options } = run;
  const exact = !hasRotation(svg);
  const settings: LegacySvgOptions = {
    targetWidthMm: options.width,
    samplingPrecision: options.precision,
    expandStrokeToFill: options.expand,
    gradientColorBands: options.bands,
    singleSubpathFastPath: options.single,
    directTopLevelPathsFastPath: options.direct,
  };

  if (run.filtered !== undefined) {
    const filtered = attempt(report, "filter", () => filteredSource(svg, options.expand));
    if ("error" in filtered) {
      compareValue(report, "filter error", filtered.error, run.filtered.error);
    } else {
      const { root, source } = filtered.value;
      const [hasRoot, wanted] = run.filtered.value ?? [];
      compareValue(report, "filter", [root !== null, source && btoa(String.fromCharCode(...source.subarray(0, 60_000)))],
        [hasRoot, wanted && btoa(atob(wanted.b).slice(0, 60_000))]);
      compareValue(report, "filter size", source?.length, wanted ? atob(wanted.b).length : undefined);
    }
  }

  const processor: LegacyProcessor = {
    sampling_precision: options.precision ?? 0.02,
    gradient_color_bands: options.bands,
    _parse_expand_stroke_to_fill: options.expand,
    _parse_single_subpath_fast_path: options.single,
    _parse_direct_top_level_paths_fast_path: options.direct,
    parse_warnings: [],
  };
  const parsed = attempt(report, "parse", () => parseSvg(processor, svg, options.width, { cv }));
  compareValue(report, "warnings", processor.parse_warnings, run.warnings);
  const direct = !options.expand && options.direct !== false
    ? attempt(report, "direct", () => parseDirect(svg, options.width, options.precision ?? 0.02))
    : null;
  compareValue(report, "route", direct && "value" in direct && direct.value ? "direct" : "full", run.route);
  if (run.parsed === undefined) {
    compareValue(report, "parse error", "error" in parsed ? parsed.error : "no error", run.error);
  } else if ("error" in parsed) {
    report.differences.push(`parse error: ${parsed.error.join(": ")} / none`);
  } else {
    const [shapes, scale, bbox] = parsed.value;
    const wanted = run.parsed;
    const mm = num(wanted.scale);
    compareShapes(report, "shape", shapes, wanted.shapes, pool, mm, exact);
    const [left, top, right, bottom] = viewportSides(wanted.shapes, wanted.bbox, pool);
    compareNumber(report, "scale", scale, wanted.scale, exact && left && right);
    [left, top, left && right, top && bottom].forEach((fromViewport, index) =>
      compareNumber(report, `bbox[${index}]`, bbox[index]!, wanted.bbox[index], exact && fromViewport));
    compareGeometry(report, "image bounds", processor._last_image_vectorizer_bounds ?? null,
      run.bounds == null ? null : pool[run.bounds]!, mm);
  }

  if (logs) logs.length = 0;
  const analyzed = attempt(report, "flow", () => analyzeLegacySvg(svg, settings, cv));
  if (logs) compareValue(report, "log", logs, run.log ?? []);
  if (run.error !== undefined || "error" in analyzed) {
    compareValue(report, "flow error", "error" in analyzed ? analyzed.error : "no error", run.error ?? "no error");
    return;
  }
  const mm = num(run.parsed!.scale);
  const { value } = analyzed;
  compareValue(report, "flow warnings", value.parseWarnings, run.warnings);
  compareShapes(report, "clipped", value.clippedShapes, run.clipped!, pool, mm, exact);
  compareGeometry(report, "silhouette", value.silhouette, run.silhouette == null ? null : pool[run.silhouette]!, mm);
  const wanted = run.clipped!.map((shape: Encoded) => pool[shape[0][1].g]!);
  const actual = value.clippedShapes.map((shape) => shape.geometry);
  if (actual.length === wanted.length && wanted.length < 300 && !actual.every((item, index) => identical(item, wanted[index]!))) {
    const found = ownershipDifference(actual, wanted as Geometry[], mm);
    if (found !== null) report.differences.push(`ownership: ${found}`);
  }
}
