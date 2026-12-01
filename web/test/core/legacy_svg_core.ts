// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A small set of documents for browser tests, compared with the rules in legacy_svg.test.ts, also those that are
 * known to fail. Pass `coreSamples()` to `runLegacySvgCheck` in web/src/engine/e2e_legacysvg.ts. There are no
 * gradients, which need OpenCV.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { loadNpz } from "../../src/lib/npy.ts";
import { decodeGeometries, encodeGeometries } from "../../src/wasm/geos.ts";
import type { DocumentReference, Encoded, RunReference } from "./legacy_svg_cases.ts";

export interface CoreSamples {
  documents: DocumentReference[];
  /** The geometries that the documents refer to, and their numbers. */
  geometry: { ints: number[]; scales: number[]; coords: number[] };
  indices: number[];
}

export const CORE = [
  "vectorizer/default-output", "common/basic_shapes", "common/clip_path", "common/css", "common/holes",
  "common/nested_viewbox", "common/occlusion", "common/paint_order", "common/short_arcs", "common/strokes",
  "common/touching", "common/use_transform", "common/bad_truncated", "common/empty",
  "direct/curves", "direct/arc_then_smooth", "direct/bad_path", "gap/regex", "paint/important", "paint/rotated",
  "rule/many_holes/nonzero", "rule/star_plus/evenodd", "rule/overlap_reverse/nonzero",
  "clip/nested_groups", "clip/bbox_transform", "clip/use_xlink", "clip/bad_transform",
  "viewport/nested_offset_use", "viewport/use_symbol_nested", "viewport/use_percent_values", "viewport/root_transform",
  "layer/curves", "layer/origin_outside", "layer/nan", "layer/infinite_only", "layer/overflow",
  "damaged/utf16", "damaged/entity", "damaged/unknown_encoding", "damaged/rect_root", "damaged/long_arc",
  "deep/group/992", "deep/group/993", "deep/group/995", "deep/clip/990", "deep/svg_viewbox/991", "deep/svg_visible/992",
  "deep/dependencies/994", "deep/very_deep/100000", "deep/very_deep_direct/5000",
  "large/shapes1000", "large/parts2048", "large/parts2048_close",
  // These fail in Node because of the last bits of math functions and GEOS buffers.
  "gap/only", "stroke/closed", "damaged/bad_number",
];

const root = new URL("../../../tests/fixtures/legacysvg/", import.meta.url);

/** Two runs of each document: both stroke settings with a width of 40 mm. */
export function coreSamples(): string {
  const all: DocumentReference[] =
    JSON.parse(gunzipSync(readFileSync(new URL("documents.json.gz", root))).toString("utf8")).documents;
  const documents = CORE.map((name) => {
    const document = all.find((item) => item.name === name);
    if (!document) throw new Error(`unknown sample ${name}`);
    return { ...document, runs: document.runs.slice(0, 2) };
  });

  const indices = new Set<number>();
  const collect = (value: Encoded): void => {
    if (value === null || typeof value !== "object") return;
    if (typeof value.g === "number") indices.add(value.g);
    else Object.values(value).forEach(collect);
  };
  const runs: RunReference[] = documents.flatMap((document) => document.runs);
  for (const run of runs) {
    collect([run.parsed?.shapes, run.clipped]);
    for (const index of [run.bounds, run.silhouette]) if (typeof index === "number") indices.add(index);
  }
  const npz = loadNpz(new Uint8Array(readFileSync(new URL("geometry.npz", root))));
  const array = (name: string): any => npz.get(`g_${name}`).data;
  const pool = decodeGeometries({
    count: array("count")[0], ints: array("ints"), scales: array("grids"), coords: array("coords"),
  });
  const { ints, scales, coords } = encodeGeometries([...indices].map((index) => pool[index]!));
  if (!coords.every(Number.isFinite)) throw new Error("JSON cannot hold these coordinates");
  const samples: CoreSamples = {
    documents, geometry: { ints: [...ints], scales: [...scales], coords: [...coords] }, indices: [...indices],
  };
  return JSON.stringify(samples);
}
