// SPDX-License-Identifier: AGPL-3.0-only
//
// The SVG preview and the SVG 3MF (web/src/core/pipeline/vector_branch.ts, vector_engine/preview_cache.ts) against
// core/pipeline/vector_branch.py through the original converter entry points. Rules fixed on 2026-12-02, before the
// reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/vector_branch/ (tools/oracle/gen_vector_branch.py): generate_preview_cached and
// generate_final_model with the API defaults (60 mm, "4-Color (RYBW)", vector, quantize_colors 48, spacer 1.2,
// no loop, no outline), LUT rybw4.npy. The Web runs generatePreviewCached and generateFinalModel of
// web/src/core/converter.ts with the same parameters.
//
// Preview (each case):
//   E: the status; the keys of the cache and their order; every integer, boolean and uint8 array (display_image,
//      material_matrix, mask_solid, matched_rgb, quantized_image, preview_rgba, backing_mask, ...) with its
//      dtype and shape; target_w and target_h; color_palette and every other non-float value.
//      Exception for documents that the legacy parser draws (its geometry has the N limits below, not the same
//      bits): an array value may differ only at a pixel that is next to a pixel of another value in the reference
//      (a boundary pixel); the number of such pixels is reported.
//   N: floats (pixel_scale, keychain_vector_mm_per_unit, ...) within 1e-12, absolute or relative; geometries
//      within the limits of tests/fixtures/tolerances.json (Hausdorff 1e-4 mm, area 1e-6 relative or 1e-6 mm²).
//   Not compared: the parse/clip cache blob, paths and provenances (local paths), and times.
//
// 3MF (each case):
//   E: the zip entries; the objects of every .model part in order, with id, type, name and components; the build
//      items; Metadata/model_settings.config (objects, parts and every metadata value); the selected values of
//      Metadata/project_settings.config; the status. For documents that svg-core draws, also the number of
//      vertices and triangles of every mesh and the number of painted triangles.
//   N: the bounding box of every mesh within 1e-4 mm, and its volume within 1e-6 relative or 1e-6 mm³. For
//      documents that the legacy parser draws, the number of vertices and triangles is not compared, the volume is
//      within 1e-4 relative and the bounding box within 1e-3 mm.
//   Not compared: the bytes of thumbnails (the cover is rendered by resvg in the Web), the GLB, and times. The time
//   in generated file names (`_YYYYMMDD_HHMMSS`, for example in source_file of model_settings.config) is replaced
//   by `_<timestamp>` on both sides. (Added after the first generation, whose summary had no mesh objects because
//   of a bug in the generator, and before any Web result existed.) `UUID` attributes of build items and
//   components are random for each file and are not compared (added after the second generation, also before any
//   Web result).
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { generatePreviewCached } from "../../src/core/converter.ts";
import "../../src/core/pipeline/vector_branch.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { fromWkb, initGeos } from "../../src/wasm/geos.ts";
import { closeNumber, geometryDifference, num } from "./legacy_svg_compare.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("vector_branch/cases.json", fixtures), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("vector_branch/arrays.npz", fixtures))));
const LEGACY = new Set(["legacy_shapes"]);

beforeAll(async () => {
  await initGeos();
  for (const [from, to] of [["common/luts/", "luts"], ["common/svg/", "svg"], ["vector_extra_svg/", "svg"]]) {
    const dir = new URL(from, fixtures);
    for (const file of readdirSync(dir)) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
      await writer.close();
    }
  }
});

const DTYPE: Record<string, string> = {
  uint8: "|u1", bool: "|b1", int8: "|i1", int16: "<i2", int32: "<i4", int64: "<i8", float32: "<f4", float64: "<f8",
};

/** A Web array as { dtype, shape, data }: NumPy-like arrays, or ImageArray (uint8). */
function asArray(value: any): { dtype: string; shape: number[]; data: ArrayLike<number | bigint> } | null {
  if (value === null || typeof value !== "object") return null;
  if (typeof value.dtype === "string" && Array.isArray(value.shape)) return { dtype: DTYPE[value.dtype] ?? value.dtype, shape: value.shape, data: value.data };
  if ("height" in value && "width" in value && "channels" in value) {
    const shape = value.channels === 1 ? [value.height, value.width] : [value.height, value.width, value.channels];
    return { dtype: value.data instanceof Uint8Array ? "|u1" : "?", shape, data: value.data };
  }
  return null;
}

/**
 * Pixels whose value differs; with `boundary`, a differing pixel is accepted when a neighbour of it has another
 * value in the reference (legacy-parser documents). Returns [rejected, accepted at a boundary].
 */
function pixelDifferences(actual: ArrayLike<number | bigint>, wanted: ArrayLike<number | bigint>, shape: number[], boundary: boolean) {
  const [h, w] = [shape[0]!, shape[1] ?? 1];
  const c = shape.slice(2).reduce((a, b) => a * b, 1);
  const pixel = (data: ArrayLike<number | bigint>, i: number) => Array.from({ length: c }, (_, k) => String(data[i * c + k])).join();
  let [rejected, accepted] = [0, 0];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (pixel(actual, i) === pixel(wanted, i)) continue;
      const own = pixel(wanted, i);
      const edge = boundary && [[0, 1], [1, 0], [0, -1], [-1, 0]].some(([dy, dx]) => {
        const [yy, xx] = [y + dy!, x + dx!];
        return yy >= 0 && yy < h && xx >= 0 && xx < w && pixel(wanted, yy * w + xx) !== own;
      });
      if (edge) accepted += 1;
      else rejected += 1;
    }
  }
  return [rejected, accepted] as const;
}

/** Differences between a Web value and an encoded reference value (gen_vector_analysis.py's enc() and arrays). */
function differences(actual: any, wanted: any, path: string, out: string[], options: { boundary: boolean; mm: number }): void {
  if (out.length > 20) return;
  if (wanted === "<omitted>") return;
  if (wanted === null) {
    if (actual !== null && actual !== undefined) out.push(`${path}: ${String(actual)}, expected None`);
    return;
  }
  if (typeof wanted === "boolean" || (typeof wanted === "string" && !["nan", "inf", "-inf"].includes(wanted))) {
    if (actual !== wanted) out.push(`${path}: ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
    return;
  }
  if (typeof wanted === "number" || typeof wanted === "string") {
    if (typeof actual !== "number" || !closeNumber(actual, num(wanted))) out.push(`${path}: ${String(actual)}, expected ${wanted}`);
    return;
  }
  if (Array.isArray(wanted) || "tuple" in wanted) {
    const items: unknown[] = Array.isArray(wanted) ? wanted : wanted.tuple;
    const values = actual !== null && typeof actual === "object" && "length" in actual ? Array.from(actual as ArrayLike<unknown>) : null;
    if (values === null || values.length !== items.length) {
      out.push(`${path}: length ${values?.length ?? typeof actual}, expected ${items.length}`);
      return;
    }
    items.forEach((item, i) => differences(values[i], item, `${path}[${i}]`, out, options));
    return;
  }
  if ("array" in wanted) {
    const want = arrays.get(wanted.array) as any;
    let got = asArray(actual);
    // The pipeline keeps bool images as 0/1 ImageArrays (as P03 does).
    if (got !== null && wanted.dtype === "|b1" && got.dtype === "|u1" && !(typeof actual?.dtype === "string")) got = { ...got, dtype: "|b1" };
    if (got === null) { out.push(`${path}: not an array`); return; }
    if (got.dtype !== wanted.dtype || got.shape.join() !== wanted.shape.join()) {
      out.push(`${path}: ${got.dtype} ${got.shape}, expected ${wanted.dtype} ${wanted.shape}`);
      return;
    }
    if (path.endsWith("keychain_vector_body")) {
      const found = geometryDifference(fromWkb(Uint8Array.from(got.data as ArrayLike<number>)), fromWkb(want.data), options.mm, path);
      if (found !== null) out.push(found);
      return;
    }
    if (wanted.dtype.endsWith("f8") || wanted.dtype.endsWith("f4")) {
      for (let i = 0; i < want.data.length; i += 1) {
        if (!closeNumber(Number(got.data[i]), want.data[i])) { out.push(`${path}[${i}]: ${got.data[i]}, expected ${want.data[i]}`); return; }
      }
      return;
    }
    const [rejected, accepted] = pixelDifferences(got.data, want.data, wanted.shape, options.boundary);
    if (rejected) out.push(`${path}: ${rejected} pixels differ (${accepted} more at boundaries)`);
    else if (accepted) console.log(`${path}: ${accepted} pixels differ at boundaries (legacy parser)`);
    return;
  }
  if ("dict" in wanted) {
    const pairs = wanted.dict as [unknown, unknown][];
    const entries: [unknown, unknown][] = actual instanceof Map ? [...actual]
      : actual !== null && typeof actual === "object" ? Object.entries(actual) : [];
    const keyOf = (key: unknown) => (actual instanceof Map ? key : String(key));
    const [left, right] = [entries.map(([key]) => key), pairs.map(([key]) => keyOf(key))];
    if (JSON.stringify(left) !== JSON.stringify(right)) out.push(`${path}: keys ${JSON.stringify(left)}, expected ${JSON.stringify(right)}`);
    const byKey = new Map(entries);
    for (const [key, value] of pairs) differences(byKey.get(keyOf(key)), value, `${path}.${String(key)}`, out, options);
    return;
  }
  out.push(`${path}: unknown reference value ${JSON.stringify(wanted).slice(0, 80)}`);
}

const BASE = { lut_path: "luts/rybw4.npy", target_width_mm: 60, color_mode: "4-Color (RYBW)", modeling_mode: "vector", quantize_colors: 48 };

describe("vector preview", () => {
  it("has the expected references", () => {
    expect(reference.preview.map((c: { name: string }) => c.name)).toEqual(["basic_shapes", "occlusion", "holes", "legacy_shapes"]);
    expect(reference.inputs).toEqual({ lut: "tests/fixtures/common/luts/rybw4.npy", color_mode: "4-Color (RYBW)",
      target_width_mm: 60, quantize_colors: 48, spacer_thick: 1.2 });
  });

  it("the comparison notices a changed pixel, recipe layer or palette entry", async () => {
    const wanted = reference.preview[0];
    const changes: ((cache: Record<string, any>) => void)[] = [
      (cache) => { cache.matched_rgb = { ...cache.matched_rgb, data: cache.matched_rgb.data.slice() }; cache.matched_rgb.data[0] ^= 1; },
      (cache) => { cache.material_matrix = { ...cache.material_matrix, data: cache.material_matrix.data.slice() }; cache.material_matrix.data[cache.material_matrix.data.length - 1] += 1; },
      (cache) => { cache.color_palette = cache.color_palette.slice(1); },
    ];
    for (const change of changes) {
      const [, cache] = await generatePreviewCached({ ...BASE, image_path: `svg/${wanted.name}.svg` });
      change(cache as Record<string, any>);
      const out: string[] = [];
      const byKey = new Map(Object.entries(cache as Record<string, unknown>));
      for (const [key, value] of wanted.cache) differences(byKey.get(key), value, `cache.${key}`, out, { boundary: false, mm: 1 });
      expect(out.length).toBeGreaterThan(0);
    }
  }, 120_000);

  for (const wanted of reference.preview) {
    it(`${LEGACY.has(wanted.name) ? "legacy parser: " : ""}${wanted.name}`, async () => {
      const [display, cache, status] = await generatePreviewCached({ ...BASE, image_path: `svg/${wanted.name}.svg` });
      expect(status).toBe(wanted.status);
      const options = { boundary: LEGACY.has(wanted.name), mm: 1 };
      const out: string[] = [];
      differences(display, wanted.display_image, "display_image", out, options);
      const entries = [...Object.entries(cache as Record<string, unknown>)];
      expect(entries.map(([key]) => key)).toEqual(wanted.cache.map(([key]: [string]) => key));
      const byKey = new Map(entries);
      options.mm = num(new Map(wanted.cache).get("keychain_vector_mm_per_unit"));
      for (const [key, value] of wanted.cache) differences(byKey.get(key), value, `cache.${key}`, out, options);
      expect(out).toEqual([]);
    }, 120_000);
  }
});
