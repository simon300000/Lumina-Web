// SPDX-License-Identifier: AGPL-3.0-only
// The rybw4 LUT matcher and the comparison of vector_analysis.test.ts, shared by the tests of the vector analysis.
import { readFileSync } from "node:fs";
import { lutMatcher } from "../../src/core/vector_engine/processor.ts";
import { KDTree } from "../../src/lib/kdtree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { type MaybeGeometry, fromWkb } from "../../src/wasm/geos.ts";
import type { OpenCV } from "../../src/wasm/opencv.ts";
import { closeNumber, geometryDifference, num } from "./legacy_svg_compare.ts";

const root = new URL("../../../", import.meta.url);
/** stage_timings: times, and values of the runtime (see the rules above). */
export const NOT_COMPARED = /_(s|ms|seconds|bytes)$/;
export const RUNTIME_KEYS = new Set(["native_extension_path", "native_build_identity", "native_replay_worker_count"]);

/** The LUT that the original loads from rybw4.npy with "4-Color (RYBW)" (rasterpipe's reference of load_lut). */
export function rybw4Lut(cv: OpenCV) {
  return lutFromRasterpipe(cv, "hifi_rybw4_photo", "rybw4.npy");
}

/** A LUT as the original loads it, from rasterpipe's lut_data reference (the case that used this file). */
export function lutFromRasterpipe(cv: OpenCV, rasterCase: string, lutPath: string) {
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
export function differences(actual: unknown, wanted: any, mm: number, path: string, out: string[]): void {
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
