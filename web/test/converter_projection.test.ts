// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance limits, written before edit_projection.ts, color_replay_scope.ts and preview_analysis_cache.ts
// existed. Everything is level E, without any tolerance:
// - Results have the same dtype, shape and values as NumPy 2.5.5 on macOS arm64. An input that the original
//   returns itself must be returned itself. Inputs must not change.
// - Errors have the same class and text.
// - decode_color_scope reads the exact `bits` strings that Python wrote, and accepts and rejects the same
//   damaged ones. For capture_color_scope, the packed bits, the shape and a valid zlib stream are compared, but
//   not the compressed bytes: like ZIP data (plan §8.3), they depend on the zlib version. The zlib stream is
//   read by Node's zlib and by decodeColorScope.
// - JavaScript cannot tell 13 from 13.0, so a shape with a whole float is not covered.
// Reference data: tools/oracle/gen_converter_projection.py. It must not be changed to make a test pass.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { expect, test } from "vitest";
import { captureColorScope, decodeColorScope } from "../src/core/color_replay_scope";
import { EditProjectionGrid, MAX_EDIT_PROJECTION_PIXELS } from "../src/core/edit_projection";
import type { NdArray } from "../src/core/ndarray";
import { REQUIRED_PREVIEW_ANALYSIS_REUSE, previewAnalysisReuseIsRequired } from "../src/core/preview_analysis_cache";
import type { MaterialMatrix } from "../src/core/recipe_order";
import { BuiltinError } from "../src/engine/errors";
import { loadNpz } from "../src/lib/npy";

type Key = string | null;
type Outcome<T> = { ok: T; error?: undefined } | { error: string; message: string };
type Grid = { source: number[]; target: number[] };
type Mask = NdArray<"bool">;

const directory = new URL("../../tests/fixtures/converter-projection/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("cases.json", directory), "utf8")) as {
  max_pixels: number;
  reuse_required: string;
  axis: [number, number, number[]][];
  axis_large: [number, number, string][];
  grid: (Grid & { limit: number | null; result: Outcome<[number[], number[], number]> })[];
  project: (Grid & { values: string; same: boolean; result: Outcome<string> })[];
  mask: (Grid & { values: string; solid: Key; result: Outcome<string> })[];
  sample: (Grid & { values: string; mask: string; result: Outcome<string> })[];
  change: (Grid & {
    edited: string; pristine: string; source_solid: Key; target_solid: Key; result: Outcome<string[]>;
  })[];
  replay: (Grid & {
    edited: string; pristine: string; fresh: string; source_solid: string; target_solid: string;
    result: Outcome<string[]>;
  })[];
  materials: (Grid & {
    edited: string; pristine: string; fresh: string; source_solid: string; target_solid: string;
    base: number; order: string; layers: number; result: Outcome<string[]>;
  })[];
  capture: {
    shape: [number, number]; color: [number, number, number]; solid: boolean;
    result: { ok: { shape: number[]; packed_sha256: string; packed?: string } };
  }[];
  decode: { scope: Record<string, unknown>; solid: string; result: Outcome<string> }[];
  reuse: [unknown, boolean][];
};
const npz = loadNpz(readFileSync(new URL("arrays.npz", directory)));
const load = (key: string) => npz.get(key) as NdArray;
const loadMask = (key: Key) => (key === null ? null : (load(key) as Mask));
const gridOf = ({ source, target }: Grid) =>
  new EditProjectionGrid(source as [number, number], target as [number, number]);

/** Run `call`, and compare its arrays or its error with the reference. Also check that no input changed. */
function check(inputs: NdArray[], result: Outcome<string | string[]>, call: () => NdArray | NdArray[]): void {
  const before = inputs.map((input) => structuredClone(input));
  if (result.error !== undefined) {
    let error: unknown;
    try {
      call();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BuiltinError);
    expect([(error as Error).name, (error as Error).message]).toEqual([result.error, result.message]);
  } else {
    const actual = call();
    if (Array.isArray(result.ok)) expect(actual).toEqual(result.ok.map(load));
    else expect(actual).toEqual(load(result.ok));
  }
  expect(inputs).toEqual(before);
}

test("every group of references is used", () => {
  const counts = Object.fromEntries(
    Object.entries(reference).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as unknown[]).length]),
  );
  expect(counts).toEqual({
    axis_large: 11, grid: 21, axis: 1600, project: 134, mask: 184, sample: 168, change: 252, replay: 79,
    materials: 165, capture: 62, decode: 249, reuse: 11,
  });
});

test("constants and preview_analysis_reuse_is_required", () => {
  expect(MAX_EDIT_PROJECTION_PIXELS).toBe(reference.max_pixels);
  expect(REQUIRED_PREVIEW_ANALYSIS_REUSE).toBe(reference.reuse_required);
  for (const [value, expected] of reference.reuse) expect(previewAnalysisReuseIsRequired(value)).toBe(expected);
});

test.each(reference.grid.map((c, i) => [i, c] as const))("grid %i", (_, { source, target, limit, result }) => {
  const make = () => {
    const grid = new EditProjectionGrid(
      source as [number, number], target as [number, number], ...(limit === null ? [] : [limit]),
    );
    return [grid.sourceShape, grid.targetShape, grid.maxTargetPixels];
  };
  if (result.error === undefined) return expect(make()).toEqual(result.ok);
  expect(make).toThrow(expect.objectContaining({ name: result.error, message: result.message }) as Error);
});

test("axis indices", () => {
  for (const [source, target, expected] of reference.axis) {
    expect([source, target, ...EditProjectionGrid.axisIndices(source, target)]).toEqual([source, target, ...expected]);
  }
});

test.each(reference.axis_large)("axis indices %i → %i", (source, target, key) => {
  expect(BigInt64Array.from(EditProjectionGrid.axisIndices(source, target), BigInt)).toEqual(load(key).data);
});

test.each(reference.project.map((c, i) => [i, c] as const))("project %i", (_, c) => {
  const values = load(c.values);
  check([values], c.result, () => {
    const projected = gridOf(c).project(values);
    if (c.same) expect(projected).toBe(values);
    else expect(projected.data.buffer).not.toBe(values.data.buffer);
    return projected;
  });
});

test.each(reference.mask.map((c, i) => [i, c] as const))("project_mask %i", (_, c) => {
  const values = load(c.values);
  const solid = loadMask(c.solid);
  check([values, ...(solid ? [solid] : [])], c.result, () => gridOf(c).projectMask(values, solid));
});

test.each(reference.sample.map((c, i) => [i, c] as const))("sample_target_mask %i", (_, c) => {
  const values = load(c.values);
  const mask = loadMask(c.mask)!;
  check([values, mask], c.result, () => gridOf(c).sampleTargetMask(values, mask));
});

test.each(reference.change.map((c, i) => [i, c] as const))("changes %i", (_, c) => {
  const [edited, pristine] = [load(c.edited), load(c.pristine)];
  const [sourceSolid, targetSolid] = [loadMask(c.source_solid), loadMask(c.target_solid)];
  check([edited, pristine], c.result, () => [
    gridOf(c).sourceChangeMask(edited, pristine, sourceSolid),
    gridOf(c).projectChangeMask(edited, pristine, { sourceSolid, targetSolid }),
  ]);
});

test.each(reference.replay.map((c, i) => [i, c] as const))("replay %i", (_, c) => {
  const [edited, pristine, fresh] = [load(c.edited), load(c.pristine), load(c.fresh)];
  const [sourceSolid, targetSolid] = [loadMask(c.source_solid)!, loadMask(c.target_solid)!];
  check([edited, pristine, fresh, sourceSolid, targetSolid], c.result, () =>
    gridOf(c).replay(edited, pristine, fresh, { sourceSolid, targetSolid }),
  );
});

test.each(reference.materials.map((c, i) => [i, c] as const))("replay_materials %i", (_, c) => {
  const [edited, pristine, fresh] = [load(c.edited), load(c.pristine), load(c.fresh)] as MaterialMatrix[];
  const [sourceSolid, targetSolid] = [loadMask(c.source_solid)!, loadMask(c.target_solid)!];
  check([edited, pristine, fresh, sourceSolid, targetSolid], c.result, () =>
    gridOf(c).replayMaterials(edited, pristine, fresh, {
      sourceSolid, targetSolid, baseChannelIdx: c.base, layerOrder: c.order, targetLayers: c.layers,
    }),
  );
});

test.each(reference.capture.map((c, i) => [i, c] as const))("capture_color_scope %i", (_, c) => {
  const [height, width] = c.shape;
  const size = height * width;
  const rgb: NdArray<"uint8"> = { dtype: "uint8", shape: [height, width, 3], data: new Uint8Array(size * 3) };
  for (let i = 0; i < size; i++) rgb.data.set([i % 3, i % 2, 0], i * 3);
  const solid: Mask = { dtype: "bool", shape: [height, width], data: new Uint8Array(size) };
  for (let i = 0; i < size; i++) solid.data[i] = (Math.floor(i / width) * 3 + (i % width) * 5 + 2) % 7 ? 1 : 0;

  const scope = captureColorScope(rgb, c.color, c.solid ? solid : null);
  expect(Object.keys(scope)).toEqual(["shape", "bits"]);
  expect(scope.shape).toEqual(c.result.ok.shape);
  expect(scope.bits).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
  const packed = inflateSync(Buffer.from(scope.bits, "base64"));
  expect(createHash("sha256").update(packed).digest("hex")).toBe(c.result.ok.packed_sha256);
  if (c.result.ok.packed !== undefined) expect(packed.toString("base64")).toBe(c.result.ok.packed);

  const all: Mask = { dtype: "bool", shape: [height, width], data: new Uint8Array(size).fill(1) };
  const decoded = decodeColorScope(scope, all);
  const expected = Uint8Array.from({ length: size }, (_unused, i) =>
    i % 3 === c.color[0] && i % 2 === c.color[1] && c.color[2] === 0 && (!c.solid || solid.data[i]) ? 1 : 0,
  );
  expect(decoded).toEqual({ dtype: "bool", shape: [height, width], data: expected });
});

test.each(reference.decode.map((c, i) => [i, c] as const))("decode_color_scope %i", (_, c) => {
  const solid = loadMask(c.solid)!;
  check([solid], c.result, () => decodeColorScope(c.scope, solid));
});
