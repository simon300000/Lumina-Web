// SPDX-License-Identifier: AGPL-3.0-only
// Shared by tools/bench/vectorizer.mjs (Node) and tests/e2e/vectorizer_bench.spec.ts (Chromium).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");
export const DATA = join(ROOT, "tests/local-data/vectorizer-large");
export const CASES = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/vectorizer-large/cases.json"), "utf8"));

const FIELDS = [
  ["num_colors", 0], ["smoothness", 0.5], ["detail_level", -1], ["svg_enable_stroke", true],
  ["svg_stroke_width", 0.5], ["thin_line_max_radius", 2.5], ["enable_coverage_fix", true],
  ["min_coverage_ratio", 0.998], ["smoothing_spatial", 15], ["smoothing_color", 25],
  ["max_working_pixels", 3000000], ["slic_region_size", 20], ["edge_sensitivity", 0.8],
  ["refine_passes", 6], ["enable_antialias_detect", false], ["aa_tolerance", 10], ["curve_fit_error", 0.8],
  ["contour_simplify", 0.45], ["merge_segment_tolerance", 0.05], ["min_region_area", 50],
  ["max_merge_color_dist", 200], ["min_contour_area", 10], ["min_hole_area", 4],
];

/** Runs in a browser Worker (it must not use anything outside itself) or in Node. Same steps as VectorizerJob in web/src/wasm/vectorizer.ts. */
export async function measure({ url, data, width, height, channels, params }) {
  const pixels = data instanceof Uint8Array ? data : new Uint8Array(await (await fetch(data)).arrayBuffer()).slice(-width * height * channels);
  const times = [performance.now()];
  const m = await (await import(url)).default();
  times.push(performance.now());
  const error = () => m.UTF8ToString(m._nv_error());
  const out = m._malloc(4);
  if (m._nv_create(width, height, channels, 0, out)) throw new Error(error());
  const job = new DataView(m.HEAPU8.buffer).getUint32(out, true);
  const rowBytes = width * channels;
  const rows = Math.max(1, Math.min(height, Math.floor(2 ** 20 / rowBytes)));
  const buffer = m._malloc(rows * rowBytes);
  for (let y = 0; y < height; y += rows) {
    const n = Math.min(rows, height - y);
    m.HEAPU8.set(pixels.subarray(y * rowBytes, (y + n) * rowBytes), buffer);
    if (m._nv_put_rows(job, buffer, y, n)) throw new Error(error());
  }
  m._free(buffer);
  const config = m._malloc(params.length * 8);
  m.HEAPF64.set(params, config / 8);
  times.push(performance.now());
  if (m._nv_run(job, config)) throw new Error(error());
  times.push(performance.now());
  const svg = m._nv_svg(job) >>> 0;
  const text = new TextDecoder().decode(m.HEAPU8.subarray(svg, svg + m._nv_svg_size(job)));
  times.push(performance.now());
  const seconds = (i, j) => +((times[j] - times[i]) / 1000).toFixed(4);
  return {
    wall_s: seconds(0, 4), start_s: seconds(0, 1), copy_s: seconds(1, 2), run_s: seconds(2, 3), result_s: seconds(3, 4),
    wasm_memory_mib: Math.round(m.HEAPU8.byteLength / 2 ** 20), text,
  };
}

export function load(name) {
  const info = CASES.find((c) => c.name === name);
  const file = readFileSync(join(DATA, `${info.image}.npy`));
  const header = file.toString("latin1", 10, 10 + file.readUInt16LE(8));
  const shape = header.match(/'shape': \(([^)]*)\)/)[1].split(",").map(Number);
  const [height, width, channels] = [shape[0], shape[1], shape[2] || 1];
  const values = FIELDS.map(([key, value]) => Number(info.params[key] ?? value));
  return { info, file, width, height, channels, params: values };
}
