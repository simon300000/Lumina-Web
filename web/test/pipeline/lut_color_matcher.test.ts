// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for lut_color_matcher.ts, written and committed before the file existed.
//
// Everything is level E, with no numeric tolerance: the selected indices, the float32 distances, and the
// final colours and recipes of every pixel, with their dtypes. The same applies to every tie.
// - Database path: Lab values are float64. Predictive path: they are float32 for both encodings, and the
//   distance from the tree is a float64 scalar. numpy.isclose compares them as float64. If that scalar
//   were a Python float, 25, 20, 14 and 15 colours of the four full predictive cases would select another
//   entry ("weak_differs" in cases.json). These four cases must always be tested up to the recipe. The
//   small float32 ties do not notice this difference and cannot replace them.
// - LUT colours keep the dtype of their file. Lab uses the lowest 8 bits. RGB distances use int32
//   differences and squares, which wrap, and add them as int64. The last test shows that the wrapping
//   changes the selection in the reference data.
// - The float32 Lab values of the predictive path are saved input from upstream, because predictive_lut
//   is another port.
// Not covered, so not supported by these tests: the runtime matcher, native model fallback and hue matching
// (they need predictive_lut and color_matching_hue_aware), and LUT colours that are not integers.
// Reference data: tools/oracle/gen_rasterpipe_matcher.py. It must not be changed to make a test pass. Before
// this file was committed, "lab" was added to the old cases and four int64 cases were added. Nothing else
// in the old cases changed.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  breakNearestTiesByRgbDistance,
  mapPixelsToLut,
  matchColorsToDb,
  rgbToLab,
} from "../../src/core/pipeline/processing_ops/lut_color_matcher.ts";
import { ValueError } from "../../src/engine/errors.ts";
import { KDTree } from "../../src/lib/kdtree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/matcher/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const { cases } = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as { cases: any[] };
const cv = await loadOpenCV();

const array = (ref: { array: string }): any => npz.get(ref.array);
const full = cases.filter((c) => c.fn === "match");
const ties = cases.filter((c) => c.fn === "ties");

function match(c: any) {
  const lutRgb = array(c.args.lut_rgb);
  const lutLab = rgbToLab(cv, lutRgb);
  return matchColorsToDb(cv, array(c.args.unique).data, {
    lutLab,
    tree: new KDTree(lutLab),
    lutRgb,
    runtimeLab: c.lab && { unique: array(c.lab.unique).data, lut: array(c.lab.lut).data },
  });
}

describe("from the colours to the recipes", () => {
  test.each(full.map((c) => [c.name, c]))("%s", (_, c) => {
    const copies = Object.values(c.args).filter(Boolean).map((r: any) => array(r).data.slice());
    const { indices, distances } = match(c);
    expect(indices).toBeInstanceOf(Int32Array);
    expect(indices).toEqual(array(c.result.indices).data);
    expect(distances).toBeInstanceOf(Float32Array);
    expect(distances).toEqual(array(c.result.distances).data);

    // As in the generator: the pixels are in the order of `unique`, but the unique colours are sorted.
    const unique = array(c.args.unique);
    const count = unique.shape[0];
    const code = (i: number) => (unique.data[3 * i] << 16) | (unique.data[3 * i + 1] << 8) | unique.data[3 * i + 2];
    const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => code(a) - code(b));
    const image = { data: unique.data, height: 1, width: count, channels: 3 };
    const mapped = mapPixelsToLut(
      image,
      Uint8Array.from(order.flatMap((i) => [...unique.data.subarray(3 * i, 3 * i + 3)])),
      Int32Array.from(order, (i) => indices[i]),
      array(c.args.lut_rgb),
      array(c.args.stacks),
    );
    expect(mapped.matchedRgb).toEqual(array(c.result.rgb));
    expect(mapped.materialMatrix).toEqual(array(c.result.recipes));
    expect(Object.values(c.args).filter(Boolean).map((r: any) => array(r).data)).toEqual(copies);
  });

  test("the four predictive cases that notice the scalar type are included", () => {
    expect(full.filter((c) => c.lab && c.weak_differs).map((c) => c.weak_differs)).toEqual([25, 20, 14, 15]);
  });
});

test.each(ties.map((c) => [c.name, c]))("tie: %s", (_, { args, query, result }) => {
  const [unique, uniqueLab, lutLab, lutRgb] = [args.unique, args.unique_lab, args.lut_lab, args.lut_rgb].map(array);
  const tree = new KDTree(lutLab.data);
  const nearest = tree.query(uniqueLab.data);
  expect(nearest.distances[0]).toBe(query.distance);
  expect(nearest.indices[0]).toBe(query.index);
  const resolved = breakNearestTiesByRgbDistance(
    unique.data, uniqueLab.data, lutLab.data, lutRgb, tree, nearest.distances, nearest.indices,
  );
  expect(resolved[0]).toBe(result.index);
});

test("missing input", () => {
  const unique = Uint8Array.of(1, 2, 3);
  const lutLab = new Float64Array(3);
  expect(matchColorsToDb(cv, new Uint8Array(0), { lutLab, tree: null })).toEqual({
    indices: new Int32Array(0),
    distances: new Float32Array(0),
  });
  const noTree = () => matchColorsToDb(cv, unique, { lutLab, tree: null });
  expect(noTree).toThrow(ValueError);
  expect(noTree).toThrow("KDTree is required for DB LUT matching");
  const noColors = () =>
    matchColorsToDb(cv, unique, {
      lutLab, tree: null, runtimeLab: { unique: new Float32Array(3), lut: new Float32Array(0) },
    });
  expect(noColors).toThrow(ValueError);
  expect(noColors).toThrow("lut_rgb is required for native DB matching in runtime Lab space");
});

test("wrapping squares change the selection in the reference data", () => {
  for (const c of full.filter((c) => c.name.includes("wrapping squares"))) {
    const unique = array(c.args.unique);
    const lut = array(c.args.lut_rgb);
    const selected = array(c.result.indices).data;
    let different = 0;
    for (let row = 0; row < unique.shape[0]; row++) {
      // All tied colours have the same lowest 8 bits as the input. Without wrapping, the nearest is the input.
      const delta = (entry: number) =>
        [0, 1, 2].reduce((sum, ch) => sum + (Number(lut.data[3 * entry + ch]) - unique.data[3 * row + ch]) ** 2, 0);
      const exact = Array.from({ length: lut.shape[0] }, (_, i) => i).findIndex((i) => delta(i) === 0);
      if (exact >= 0 && delta(selected[row]) !== 0) different++;
    }
    expect(different, c.name).toBeGreaterThan(0);
  }
});

test("an almost black colour takes the lowest of many equal black rows", () => {
  // From tests/test_lut_color_matcher_unit.py of upstream e31d78c8: more equal rows than the search returns at first.
  const rows = Array.from({ length: 200 }, (_, i) => (i % 5 === 1 ? [60 + (i * 7) % 196, 60 + (i * 31) % 196, 60 + (i * 13) % 196] : [0, 0, 0]));
  rows[0] = [200, 60, 90];
  const lutRgb = { dtype: "uint8", shape: [200, 3], data: Uint8Array.from(rows.flat()) } as any;
  const lutLab = rgbToLab(cv, lutRgb);
  for (const leafsize of [1, 4, 16, 64]) {
    const { indices } = matchColorsToDb(cv, Uint8Array.of(0, 0, 2), { lutLab, tree: new KDTree(lutLab, leafsize), lutRgb });
    expect([...indices], String(leafsize)).toEqual([2]);
  }
});
