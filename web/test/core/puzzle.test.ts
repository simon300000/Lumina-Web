// SPDX-License-Identifier: AGPL-3.0-only
/**
 * core/puzzle.ts against upstream core/puzzle.py (tests/fixtures/puzzle, tools/oracle/gen_puzzle.py).
 *
 * Tolerances, fixed before the port was run:
 * - E (exact): rows, cols, piece counts, layout_mode, warnings, labels, row/col numbers, bbox_px, every
 *   ring length and the number of holes, geometry types and part counts, the rounded millimetre values
 *   (bbox_mm, centroid_mm, derived_piece_*_mm; rounded to 4 decimals), payload bbox_px, error types and
 *   messages, and all pixels (overlays, overviews, piece masks, outline frames).
 * - Coordinates (polygon_px, holes_px, cut_edges_px, mask and outline geometry, boundary payloads): |difference| <=
 *   1e-9 px for each coordinate. The inputs are expected to match bit for bit (same GEOS 3.14.1, CPython's
 *   hypot, correctly rounded cubes, SHA-256), but GEOS is compiled to WebAssembly here and natively in the
 *   reference, so the last bits of derived coordinates are not required. 1e-9 px is far below anything that
 *   changes a pixel, a bounding box or a millimetre value rounded to 4 decimals.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import {
  type BoundaryPayload, type PuzzleLayout, type PuzzleLayoutConfigInit, buildPuzzleLayout,
  exportPieceBoundaryGeometry, insetBoundaryGeometryPayload, puzzleFrameMask, puzzleLayoutConfig, puzzleSourceOutline,
  rasterizePieceMask, renderAssemblyOverview, renderPuzzleOverlay, resolvePuzzleMaskGeometry,
  resolvePuzzlePieceRasterGrid,
} from "../../src/core/puzzle.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { initImageCodec } from "../../src/wasm/imagecodec.ts";
import * as g from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";

const COORDINATE_TOLERANCE = 1e-9;

const root = new URL("../../../tests/fixtures/puzzle/", import.meta.url);
type Outcome<T> = { value?: T; error?: [string, string] };
interface RingRecord { bbox_px: number[]; polygon: number; holes: number[] }
interface CaseRecord {
  name: string;
  config: Record<string, unknown>;
  mask?: { field: "solid_mask" | "mask_geometry"; pool?: number };
  mask_geometry: Outcome<number | null>;
  layout: {
    width_px: number; height_px: number; total_width_mm: number; total_height_mm: number; rows: number; cols: number;
    derived_piece_width_mm: number; derived_piece_height_mm: number; actual_piece_count: number; layout_mode: string;
    warnings: string[]; footprint: number;
    pieces: {
      row: number; col: number; label: string; polygon: number; holes: number[]; bbox_px: number[];
      bbox_mm: number[]; centroid_mm: number[]; cut_edges: number;
    }[];
  };
  raster_grids: [piece: number, mode: string, source: string | null, grid: number[]][];
  outlines?: [outer: number, inner: number, pool: number][];
  frames?: { piece: number; size: [number, number]; radius: number; outline: number | null; shape: number[] }[];
  source_digest?: string;
  overview_mode?: string;
  piece_masks?: { bbox_px: number[]; shape: number[]; dtype: string }[];
  boundaries?: ({ piece: number; result: RingRecord } & (
    { standalone: boolean; raster_size: number[] | null; inset_px: number } | { payload_inset: number }
  ))[];
}
const fixture = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as {
  cube_pow_correctly_rounded: boolean;
  cases: CaseRecord[];
  payloads: { payload: Record<string, unknown>; inset_px: number; result: Outcome<BoundaryPayload> }[];
  errors: Record<string, Outcome<never>>;
};
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const array = (key: string): any => npz.get(key);
const ringXY = array("ring_xy").data as Float64Array;
const ringOffsets = array("ring_offsets").data as Int32Array;
let pool: g.MaybeGeometry[];
let cv: OpenCV;

function ring(index: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = ringOffsets[index]!; i < ringOffsets[index + 1]!; i += 1) out.push([ringXY[2 * i]!, ringXY[2 * i + 1]!]);
  return out;
}

function expectRing(actual: readonly (readonly number[])[], index: number, where: string): void {
  const expected = ring(index);
  expect(actual.length, `${where}: ring length`).toBe(expected.length);
  let worst = 0;
  actual.forEach((point, i) => {
    worst = Math.max(worst, Math.abs(point[0]! - expected[i]![0]), Math.abs(point[1]! - expected[i]![1]));
  });
  expect(worst, `${where}: coordinates`).toBeLessThanOrEqual(COORDINATE_TOLERANCE);
}

function expectGeometry(actual: g.MaybeGeometry, expected: g.MaybeGeometry, where: string): void {
  if (expected === null) {
    expect(actual, where).toBeNull();
    return;
  }
  expect(actual, where).not.toBeNull();
  expect(actual!.geomType, `${where}: type`).toBe(expected.geomType);
  if (expected instanceof g.Polygon) {
    const rings = (actual as g.Polygon).rings;
    expect(rings.length, `${where}: rings`).toBe(expected.rings.length);
    expected.rings.forEach((xy, i) => expectXY(rings[i]!, xy, `${where}: ring ${i}`));
  } else if (expected instanceof g.BaseMultipartGeometry) {
    const parts = (actual as g.BaseMultipartGeometry).geoms;
    expect(parts.length, `${where}: parts`).toBe(expected.geoms.length);
    expected.geoms.forEach((part, i) => expectGeometry(parts[i]!, part, `${where}: part ${i}`));
  } else {
    expectXY((actual as g.LineString).xy, (expected as g.LineString).xy, where);
  }
}

function expectXY(actual: Float64Array, expected: Float64Array, where: string): void {
  expect(actual.length, `${where}: length`).toBe(expected.length);
  let worst = 0;
  for (let i = 0; i < actual.length; i += 1) worst = Math.max(worst, Math.abs(actual[i]! - expected[i]!));
  expect(worst, `${where}: coordinates`).toBeLessThanOrEqual(COORDINATE_TOLERANCE);
}

function expectPixels(actual: Uint8Array, key: string): void {
  const expected = array(key);
  const data = expected.data as Uint8Array;
  expect(actual.length, `${key}: size`).toBe(data.length);
  let differing = 0;
  for (let i = 0; i < data.length; i += 1) if (actual[i] !== data[i]) differing += 1;
  expect(differing, `${key}: differing bytes`).toBe(0);
}

function maskInput(key: string) {
  const { data, shape } = array(key) as { data: Uint8Array; shape: number[] };
  return { data, height: shape[0]!, width: shape[1]!, channels: 1 };
}

/** Same formula as source_rgba() in gen_puzzle.py. */
function sourceRgba(width: number, height: number, seed: number) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      data[o] = (x * 3 + seed) % 256;
      data[o + 1] = (y * 5 + 2 * seed) % 256;
      data[o + 2] = (x + y + 7 * seed) % 256;
      data[o + 3] = (Math.floor(x / 7) + Math.floor(y / 5)) % 4 === 0 ? 0 : x % 3 === 0 ? 128 : 255;
    }
  }
  return { data, height, width, channels: 4 };
}

/** array_digest() of oracle_common.py for a uint8 (H, W, 4) array. */
function digest(data: Uint8Array, height: number, width: number): string {
  return createHash("sha256").update(`|u1|${height},${width},4|`).update(data).digest("hex");
}

function configOf(record: CaseRecord): PuzzleLayoutConfigInit {
  const c = record.config as Record<string, never>;
  const init: PuzzleLayoutConfigInit = {
    widthPx: c.width_px, heightPx: c.height_px, totalWidthMm: c.total_width_mm, totalHeightMm: c.total_height_mm,
  };
  const names: [string, keyof PuzzleLayoutConfigInit][] = [
    ["style", "style"], ["sizing_mode", "sizingMode"], ["piece_width_mm", "pieceWidthMm"],
    ["piece_height_mm", "pieceHeightMm"], ["rows", "rows"], ["cols", "cols"],
    ["target_piece_count", "targetPieceCount"], ["seed", "seed"], ["connector_style", "connectorStyle"],
    ["irregularity_strength", "irregularityStrength"], ["min_neck_width_mm", "minNeckWidthMm"],
  ];
  for (const [python, ts] of names) if (python in c) (init as Record<string, unknown>)[ts] = c[python];
  const extra = init as Record<string, unknown>;
  if (record.mask?.field === "solid_mask") extra.solidMask = maskInput(`${record.name}_solid_mask`);
  if (record.mask?.field === "mask_geometry") extra.maskGeometry = pool[record.mask.pool!];
  return init;
}

function expectBoundary(actual: BoundaryPayload, expected: RingRecord, where: string): void {
  expect(actual.bbox_px, `${where}: bbox_px`).toEqual(expected.bbox_px);
  expectRing(actual.polygon_px, expected.polygon, `${where}: polygon`);
  expect(actual.holes_px.length, `${where}: holes`).toBe(expected.holes.length);
  actual.holes_px.forEach((hole, i) => expectRing(hole, expected.holes[i]!, `${where}: hole ${i}`));
}

function errorOf(run: () => unknown): [string, string] | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return [(error as Error).name, (error as Error).message];
  }
}

async function asyncErrorOf(run: () => Promise<unknown>): Promise<[string, string] | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return [(error as Error).name, (error as Error).message];
  }
}

beforeAll(async () => {
  await g.initGeos();
  await initImageCodec();
  cv = await loadOpenCV();
  pool = g.decodeGeometries({
    count: array("pool_count").data[0],
    ints: array("pool_ints").data,
    scales: (array("pool_grids").data as Float64Array).map((grid) => (grid === 0 ? 0 : 1 / grid)),
    coords: array("pool_coords").data,
  });
});

test("the reference platform rounds the cubes of the Bezier parameters correctly", () => {
  expect(fixture.cube_pow_correctly_rounded).toBe(true);
});

describe.each(fixture.cases.map((record) => [record.name, record] as const))("%s", (_name, record) => {
  let layout: PuzzleLayout;
  beforeAll(async () => {
    layout = await buildPuzzleLayout(puzzleLayoutConfig(configOf(record)));
  });

  test("mask geometry", () => {
    const actual = resolvePuzzleMaskGeometry(puzzleLayoutConfig(configOf(record)));
    const index = record.mask_geometry.value;
    expectGeometry(actual, index === null || index === undefined ? null : pool[index]!, "mask");
  });

  test("layout", () => {
    const expected = record.layout;
    expect({
      width_px: layout.widthPx, height_px: layout.heightPx, total_width_mm: layout.totalWidthMm,
      total_height_mm: layout.totalHeightMm, rows: layout.rows, cols: layout.cols,
      derived_piece_width_mm: layout.derivedPieceWidthMm, derived_piece_height_mm: layout.derivedPieceHeightMm,
      actual_piece_count: layout.actualPieceCount, layout_mode: layout.layoutMode, warnings: layout.warnings,
    }).toEqual({ ...expected, pieces: undefined, footprint: undefined });
    expectGeometry(layout.outlineFootprintPx!, pool[expected.footprint]!, "footprint");
    expect(layout.pieces.length).toBe(expected.pieces.length);
    layout.pieces.forEach((piece, i) => {
      const e = expected.pieces[i]!;
      const where = `piece ${i} (${e.label})`;
      expect([piece.row, piece.col, piece.label], where).toEqual([e.row, e.col, e.label]);
      expect([...piece.bboxPx], where).toEqual(e.bbox_px);
      expect([...piece.bboxMm], where).toEqual(e.bbox_mm);
      expect([...piece.centroidMm], where).toEqual(e.centroid_mm);
      expectRing(piece.polygonPx, e.polygon, `${where}: polygon`);
      expect(piece.holesPx.length, `${where}: holes`).toBe(e.holes.length);
      piece.holesPx.forEach((hole, k) => expectRing(hole, e.holes[k]!, `${where}: hole ${k}`));
      expectGeometry(piece.cutEdgesPx, pool[e.cut_edges]!, `${where}: cut edges`);
    });
  });

  test.runIf(record.piece_masks !== undefined)("overlays, overviews and piece masks", async () => {
    const name = record.name;
    expectPixels((await renderPuzzleOverlay(layout, false, null, cv)).data as Uint8Array, `${name}_overlay`);
    expectPixels((await renderPuzzleOverlay(layout, true, null, cv)).data as Uint8Array, `${name}_overlay_labels`);
    const visibility = maskInput(`${name}_visibility`);
    expectPixels(
      (await renderPuzzleOverlay(layout, true, visibility, cv)).data as Uint8Array, `${name}_overlay_visible`,
    );
    if (record.source_digest !== undefined) {
      const source = sourceRgba(layout.widthPx, layout.heightPx, name.length);
      expect(digest(source.data, source.height, source.width)).toBe(record.source_digest);
      const overview = await renderAssemblyOverview(source, layout, true, { cv });
      expect(overview.mode).toBe(record.overview_mode);
      expectPixels(overview.data as Uint8Array, `${name}_overview`);
      const masked = await renderAssemblyOverview(source, layout, false, { visibilityMask: visibility, cv });
      expectPixels(masked.data as Uint8Array, `${name}_overview_mask`);
    }
    const masks = array(`${name}_piece_masks`).data as Uint8Array;
    let offset = 0;
    layout.pieces.forEach((piece, i) => {
      const [bbox, local] = rasterizePieceMask(piece);
      const e = record.piece_masks![i]!;
      expect([[...bbox], [local.height, local.width], local.channels]).toEqual([e.bbox_px, e.shape, 1]);
      const expected = masks.subarray(offset, offset + local.data.length);
      offset += local.data.length;
      let differing = 0;
      for (let k = 0; k < expected.length; k += 1) if (local.data[k] !== expected[k]) differing += 1;
      expect(differing, `piece mask ${i}`).toBe(0);
    });
    expect(offset).toBe(masks.length);
  });

  test("raster grids", () => {
    for (const [piece, mode, source, grid] of record.raster_grids) {
      expect(resolvePuzzlePieceRasterGrid(layout.pieces[piece]!, mode, source), `piece ${piece} ${mode}`).toEqual(grid);
    }
  });

  test.runIf(record.frames !== undefined)("outline frames", () => {
    for (const [outer, inner, index] of record.outlines!) {
      expectGeometry(puzzleSourceOutline(layout, outer, inner), pool[index]!, `outline ${outer} ${inner}`);
    }
    const bits = array(`${record.name}_frames`).data as Uint8Array;
    let offset = 0;
    for (const { piece, size, radius, outline, shape } of record.frames!) {
      const mask = puzzleFrameMask(layout, layout.pieces[piece]!, size, radius, outline === null ? null : pool[outline]!);
      expect([mask.height, mask.width]).toEqual(shape);
      let differing = 0;
      mask.data.forEach((value, k) => {
        if (value !== ((bits[(offset + k) >> 3]! >> (7 - ((offset + k) & 7))) & 1)) differing += 1;
      });
      expect(differing, `frame of piece ${piece}, ${size}, outline ${outline}`).toBe(0);
      offset += mask.data.length;
    }
    expect(Math.ceil(offset / 8)).toBe(bits.length);
  });

  test.runIf(record.boundaries !== undefined)("boundary exports and payload insets", () => {
    for (const [i, entry] of record.boundaries!.entries()) {
      const piece = layout.pieces[entry.piece]!;
      const where = `boundary ${i} (piece ${entry.piece})`;
      if ("payload_inset" in entry) {
        const base = exportPieceBoundaryGeometry(piece);
        expectBoundary(insetBoundaryGeometryPayload(base, entry.payload_inset), entry.result, where);
        continue;
      }
      const source = entry.standalone ? { ...piece, cutEdgesPx: null } : piece;
      const rasterSize = entry.raster_size === null ? null : (entry.raster_size as [number, number]);
      expectBoundary(
        exportPieceBoundaryGeometry(source, { rasterSize, insetPx: entry.inset_px }), entry.result, where,
      );
    }
  });
});

test("loose payloads", () => {
  for (const [i, entry] of fixture.payloads.entries()) {
    let actual: BoundaryPayload | undefined;
    const error = errorOf(() => (actual = insetBoundaryGeometryPayload(entry.payload, entry.inset_px)));
    expect(error, `payload ${i}`).toEqual(entry.result.error);
    if (entry.result.value) expect(actual, `payload ${i}`).toEqual(entry.result.value);
  }
});

test("errors", async () => {
  const base = { widthPx: 10, heightPx: 10, totalWidthMm: 10, totalHeightMm: 10 };
  expect(await asyncErrorOf(() => buildPuzzleLayout(puzzleLayoutConfig({ ...base, widthPx: 0 }))))
    .toEqual(fixture.errors.zero_width!.error);
  expect(await asyncErrorOf(() => buildPuzzleLayout(puzzleLayoutConfig({ ...base, totalHeightMm: 0 }))))
    .toEqual(fixture.errors.zero_height_mm!.error);
  const solidMask = { data: new Uint8Array(80).fill(1), height: 10, width: 8, channels: 1 };
  expect(await asyncErrorOf(() =>
    buildPuzzleLayout(puzzleLayoutConfig({ widthPx: 10, heightPx: 8, totalWidthMm: 10, totalHeightMm: 8, solidMask }))))
    .toEqual(fixture.errors.mask_shape!.error);
  const small = await buildPuzzleLayout(puzzleLayoutConfig({
    widthPx: 20, heightPx: 10, totalWidthMm: 20, totalHeightMm: 10, sizingMode: "grid", rows: 1, cols: 2,
  }));
  const visibility = { data: new Uint8Array(200).fill(1), height: 20, width: 10, channels: 1 };
  expect(await asyncErrorOf(() => renderPuzzleOverlay(small, false, visibility, cv)))
    .toEqual(fixture.errors.visibility_shape!.error);
});
