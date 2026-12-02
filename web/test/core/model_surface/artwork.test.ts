// SPDX-License-Identifier: AGPL-3.0-only
/**
 * core/model_surface/artwork.ts against upstream core/model_surface/artwork.py
 * (tests/fixtures/model_surface/artwork, tools/oracle/gen_model_surface_artwork.py).
 *
 * Levels, fixed before any Web result was seen (see rules.ts):
 * - E (exact): the result fields (output suffix, width_px, height_px, target_width_mm, target_height_mm);
 *   PNG output compared on decoded pixels: mode, size and every RGBA byte (the PNG bytes themselves are not
 *   compared, zlib may compress differently); the flattened SVG text, character for character; error class
 *   and message; exactly one new file on success and none on error.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { ValueError } from "../../../src/engine/errors.ts";
import { listFilePaths, readFileBytes, writeFile } from "../../../src/engine/storage.ts";
import { initElementTree } from "../../../src/lib/element_tree.ts";
import { loadNpz } from "../../../src/lib/npy.ts";
import { openImageAsync } from "../../../src/lib/pillow_open.ts";
import { initGeos } from "../../../src/wasm/geos.ts";
import { initImageCodec } from "../../../src/wasm/imagecodec.ts";
import { renderSurfaceArtwork, surfacePlacement } from "../../../src/core/model_surface/artwork.ts";
import {
  EdgeMode, ModelSurfaceError, type SurfaceFootprint, type Vec2,
} from "../../../src/core/model_surface/types.ts";

const root = new URL("../../../../tests/fixtures/model_surface/artwork/", import.meta.url);
type Outcome<T> = { value?: T; error?: [string, string] };
interface FootprintRecord {
  outer: number[][]; holes: number[][][]; bounds_min: number[]; bounds_max: number[];
  bounds_width_mm: number; bounds_height_mm: number; area_mm2: number; hole_count: number;
}
interface ResultRecord {
  suffix: string; width_px: number; height_px: number; target_width_mm: number; target_height_mm: number;
  files_in_output_dir: number; png_mode?: string; png_size?: number[]; svg_text?: string;
}
interface CaseRecord {
  name: string; source: string; footprint: string; placement: Record<string, number | string>;
  pixels_per_mm: number | null; result: Outcome<ResultRecord>;
}
const fixture = JSON.parse(readFileSync(new URL("artwork.json", root), "utf8")) as {
  footprints: Record<string, FootprintRecord>; cases: CaseRecord[];
};
const pixels = loadNpz(new Uint8Array(readFileSync(new URL("artwork_pixels.npz", root))));

const ERRORS: Record<string, new (...args: never[]) => Error> = { ValueError, ModelSurfaceError };

function footprintOf(record: FootprintRecord): SurfaceFootprint {
  const ring = (points: number[][]): Vec2[] => points.map(([x, y]) => [x!, y!] as const);
  return {
    frame: { origin: [0, 0, 0], normal: [0, 0, 1], u_axis: [1, 0, 0], v_axis: [0, 1, 0] },
    outer: ring(record.outer),
    holes: record.holes.map(ring),
    bounds_min: [record.bounds_min[0]!, record.bounds_min[1]!],
    bounds_max: [record.bounds_max[0]!, record.bounds_max[1]!],
    bounds_width_mm: record.bounds_width_mm,
    bounds_height_mm: record.bounds_height_mm,
    area_mm2: record.area_mm2,
    hole_count: record.hole_count,
    face_indices: [],
  };
}

function placementOf(fields: Record<string, number | string>) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === "mode") out.mode = value === "inset" ? EdgeMode.INSET : EdgeMode.EDGE_TO_EDGE;
    else out[key] = typeof value === "string" ? Number(value) : value;
  }
  return surfacePlacement(out);
}

beforeAll(async () => {
  await Promise.all([initGeos(), initImageCodec(), initElementTree()]);
});

describe("render_surface_artwork", () => {
  for (const item of fixture.cases) {
    test(item.name, async () => {
      const name = item.source;
      const bytes = new Uint8Array(readFileSync(new URL(`inputs/${name}`, root)));
      const sourcePath = await writeFile(bytes, name.slice(name.lastIndexOf(".")));
      const before = new Set(await listFilePaths());
      const run = () => renderSurfaceArtwork({
        sourcePath,
        footprint: footprintOf(fixture.footprints[item.footprint]!),
        placement: placementOf(item.placement),
        ...(item.pixels_per_mm === null ? {} : { pixelsPerMm: item.pixels_per_mm }),
      });
      const created = async () => (await listFilePaths()).filter((path) => !before.has(path));
      if (item.result.error) {
        const [type, message] = item.result.error;
        const error = await run().then(() => null, (caught: unknown) => caught);
        expect(error, "error class").toBeInstanceOf(ERRORS[type]!);
        expect((error as Error).constructor).toBe(ERRORS[type]);
        expect((error as Error).message).toBe(message);
        expect(await created()).toEqual([]);
        return;
      }
      const expected = item.result.value!;
      const result = await run();
      expect(await created()).toEqual([result.output_path]);
      expect(result.output_path.slice(result.output_path.lastIndexOf("."))).toBe(expected.suffix);
      expect([result.width_px, result.height_px, result.target_width_mm, result.target_height_mm])
        .toEqual([expected.width_px, expected.height_px, expected.target_width_mm, expected.target_height_mm]);
      const output = await readFileBytes(result.output_path);
      if (expected.svg_text !== undefined) {
        expect(new TextDecoder().decode(output)).toBe(expected.svg_text);
        return;
      }
      const image = await openImageAsync(output);
      expect([image.mode, ...image.size]).toEqual([expected.png_mode, ...expected.png_size!]);
      const actual = image.convert("RGBA").toUint8Array();
      const reference = pixels.get(item.name)!;
      expect(reference.shape).toEqual([image.height, image.width, 4]);
      const want = reference.data as Uint8Array;
      let mismatched = 0;
      for (let index = 0; index < want.length; index += 1) if (actual.data[index] !== want[index]) mismatched += 1;
      expect(mismatched, "differing RGBA bytes").toBe(0);
    });
  }
});
