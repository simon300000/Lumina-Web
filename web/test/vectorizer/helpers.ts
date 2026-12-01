// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { type VectorizerConfig, type VectorizerImage, type VectorizerModule, VectorizerJob, loadVectorizer } from "../../src/wasm/vectorizer";
import { loadNpz } from "../../src/lib/npy";
import type { VectorizerOutput } from "./metrics";

const FIXTURES = new URL("../../../tests/fixtures/vectorizer/", import.meta.url);
export const fixture = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));

// VectorizeParams defaults; vectorizer_api.test.ts checks the schema against upstream.
export const DEFAULTS: VectorizerConfig = {
  num_colors: 0, smoothness: 0.5, detail_level: -1, svg_enable_stroke: true, svg_stroke_width: 0.5,
  thin_line_max_radius: 2.5, enable_coverage_fix: true, min_coverage_ratio: 0.998, smoothing_spatial: 15,
  smoothing_color: 25, max_working_pixels: 3000000, slic_region_size: 20, edge_sensitivity: 0.8,
  refine_passes: 6, enable_antialias_detect: false, aa_tolerance: 10, curve_fit_error: 0.8,
  contour_simplify: 0.45, merge_segment_tolerance: 0.05, min_region_area: 50, max_merge_color_dist: 200,
  min_contour_area: 10, min_hole_area: 4,
};

export interface Case {
  name: string;
  image: string;
  params: Partial<VectorizerConfig>;
  expected: VectorizerOutput;
  variants: VectorizerOutput[];
}

export function loadCases(): Case[] {
  const bytes = gunzipSync(fixture("cases.json.gz"));
  const { svgs, cases } = JSON.parse(new TextDecoder().decode(bytes)) as { svgs: string[]; cases: Case[] };
  for (const item of cases) {
    for (const output of [item.expected, ...item.variants]) output.svg = svgs[Number(output.svg)];
  }
  return cases;
}

export function loadImages(): Record<string, VectorizerImage> {
  const file = loadNpz(fixture("images.npz"));
  return Object.fromEntries(file.files.map((name) => {
    const { shape, data } = file.get(name);
    return [name, { height: shape[0], width: shape[1], channels: (shape[2] ?? 1) as 1 | 3 | 4, data: data as Uint8Array }];
  }));
}

export function vectorize(
  module: VectorizerModule,
  image: VectorizerImage,
  params: Partial<VectorizerConfig> = {},
): VectorizerOutput {
  const job = VectorizerJob.create(module, image);
  try {
    const result = job.run({ ...DEFAULTS, ...params });
    return {
      svg: result.svg_content,
      width: result.width,
      height: result.height,
      num_shapes: result.num_shapes,
      num_colors: result.resolved_num_colors,
      palette: result.palette.map((color) => "#" + color.map((v) => v.toString(16).padStart(2, "0")).join("")),
    };
  } finally {
    job.dispose();
  }
}

/** build.sh wasm-upstream: the same build from the unmodified 0.2.0 sources. Null if it is not built. */
export async function loadUpstreamVectorizer(): Promise<VectorizerModule | null> {
  const url = new URL("../../../build/test/vectorizer-upstream/vectorizer.js", import.meta.url);
  if (!existsSync(url)) return null;
  return (await import(/* @vite-ignore */ url.href)).default();
}

export { loadVectorizer };
