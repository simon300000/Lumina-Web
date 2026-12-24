// SPDX-License-Identifier: AGPL-3.0-only
//
// web/src/core/outline_preview.ts and relief_preview_layers.ts against core/outline_preview.py and
// core/relief_preview_layers.py @ e31d78c8. Reference: tests/fixtures/preview_layers
// (tools/oracle/gen_preview_layers.py).
//
// Everything is exact, also the triangles and their order and the decompressed atlas, except the positions: they are
// the float32 of float64 mm and must be within 1e-5 mm.
import { readFileSync } from "node:fs";
import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import { LUTMetadata } from "../../src/config/lut_metadata.ts";
import { buildOutlinePreview } from "../../src/core/outline_preview.ts";
import { buildReliefWallLayers } from "../../src/core/relief_preview_layers.ts";
import { loadNpz } from "../../src/lib/npy.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = new URL("../../../tests/fixtures/preview_layers/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));

const mapOf = (value: any): any => (value !== null && typeof value === "object" && !Array.isArray(value)
  ? new Map(Object.entries(value).map(([key, item]) => [key, mapOf(item)])) : value);

function decode(value: any): any {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decode);
  if ("array" in value) return arrays.get(value.array);
  if ("lut_metadata" in value && Object.keys(value).length === 1) return LUTMetadata.fromDict(mapOf(value.lut_metadata));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
}

const inflate = (text: string): Uint8Array =>
  unzlibSync(Uint8Array.from(atob(text), (character) => character.charCodeAt(0)));

describe("buildOutlinePreview", () => {
  it.each<[string, any]>(reference.outline.map((item: any) => [item.name, item]))("%s", async (_name, item: any) => {
    const gray = item.gray && arrays.get(item.gray.array) as any;
    const run = buildOutlinePreview(decode(item.cache),
      gray && { data: gray.data, height: gray.shape[0], width: gray.shape[1], channels: 1 }, item.options);
    if (item.error) {
      await expect(run).rejects.toMatchObject({ name: item.error[0], message: item.error[1] });
      return;
    }
    const { positions, indices, ...rest } = await run;
    const { positions: wantedPositions, indices: wantedIndices, ...wanted } = decode(item.result);
    expect(rest).toEqual(wanted);
    expect(indices).toEqual(Array.from(wantedIndices.data as ArrayLike<bigint>, Number));
    expect(positions.length).toBe(wantedPositions.data.length);
    const worst = positions.reduce((most, value, at) => Math.max(most, Math.abs(value - wantedPositions.data[at])), 0);
    expect(worst).toBeLessThanOrEqual(1e-5);
    // The response is JSON: no typed arrays.
    expect(Array.isArray(positions) && Array.isArray(indices)).toBe(true);
  });
});

describe("buildReliefWallLayers", () => {
  it.each<[string, any]>(reference.walls.map((item: any) => [item.name, item]))("%s", (_name, item: any) => {
    const run = () => buildReliefWallLayers(decode(item.cache), {
      sessionLayerHeight: item.options.session_layer_height, backingSlot: item.options.backing_slot,
    });
    if (item.error) {
      expect(run).toThrow(expect.objectContaining({ name: item.error[0], message: item.error[1] }));
      return;
    }
    const { rgba, cell_indices: cells, ...rest } = run();
    const { rgba: wantedRgba, cell_indices: wantedCells, ...wanted } = decode(item.result);
    expect(rest).toEqual(wanted);
    expect(inflate(rgba)).toEqual(wantedRgba.data);
    expect(cells === undefined).toBe(wantedCells === undefined);
    if (cells !== undefined) expect(inflate(cells)).toEqual(wantedCells.data);
  });
});
