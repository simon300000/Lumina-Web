// SPDX-License-Identifier: AGPL-3.0-only
// Wire sources of cloisonné designs and custom wire maps against upstream e31d78c8:
// tools/oracle/gen_cloisonne_sources.py. Needs build/wasm/{expat,geos,imagecodec,opencv,resvg,svg-core}.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { buildDesign } from "../../src/core/cloisonne.ts";
import { lineartLines, nativeLines, strokePath, structuralLines } from "../../src/core/cloisonne_structure.ts";
import { MAX_SEGMENTS, checkSvgSource } from "../../src/core/cloisonne_svg_budget.ts";
import { FORMATS, customWireGuide, wireMapThumbnail } from "../../src/core/cloisonne_wire_map.ts";
import { writeFile } from "../../src/engine/storage.ts";
import { initElementTree } from "../../src/lib/element_tree.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray } from "../../src/lib/types.ts";
import {
  type Geometry, type LineString, type Polygon, fromWkb, getParts, initGeos,
} from "../../src/wasm/geos.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/cloisonne_sources/", import.meta.url);
const json = (name: string): any => JSON.parse(readFileSync(new URL(`${name}.json`, root), "utf8"));
const arrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const load = (name: string): { data: any; shape: readonly number[] } => arrays.get(name.slice(1));
const loadGeometry = (name: string): Geometry => fromWkb(load(name).data);
const loadImage = (name: string): ImageArray<any> => {
  const { data, shape: [height, width, channels = 1] } = load(name);
  return { data: data.slice(), height: height!, width: width!, channels };
};
const loadMask = (name: string) => {
  const { data, height, width } = loadImage(name);
  return { data: Uint8Array.from(data, Number), height, width };
};

const cv = await loadOpenCV();
beforeAll(() => Promise.all([initGeos(), initElementTree()]));

/**
 * The largest difference of a coordinate. The parts and their points must be the same and in the same order; in rings
 * of `Polygon`s too.
 */
function difference(actual: Geometry, expected: Geometry): number {
  const paths = (geometry: Geometry): Float64Array[] => getParts(geometry).flatMap(getParts).flatMap((part) =>
    "rings" in part ? [...(part as Polygon).rings] : [(part as LineString).xy]);
  const [left, right] = [paths(actual), paths(expected)];
  expect(left.map((path) => path.length)).toEqual(right.map((path) => path.length));
  let largest = 0;
  left.forEach((path, index) => path.forEach((value, at) => {
    largest = Math.max(largest, Math.abs(value - right[index]![at]!));
  }));
  return largest;
}

const failureOf = async (run: () => unknown): Promise<{ type: string; message: string } | null> => {
  try {
    await run();
    return null;
  } catch (error: any) {
    return { type: error.error_type ?? error.constructor.name, message: error.message };
  }
};

describe("lines of a picture", () => {
  test.each(json("lines") as any[])("$kind: $name", { timeout: 60_000 }, (entry) => {
    const extract = entry.kind === "structural" ? structuralLines : lineartLines;
    const [rgb, solid] = [loadImage(entry.rgb), loadMask(entry.solid)];
    const lines = extract(rgb, solid, entry.pitch, entry.width, cv);
    expect(difference(lines, loadGeometry(entry.lines))).toBeLessThan(1e-12);
    expect(rgb.data).toEqual(loadImage(entry.rgb).data);
  });
});

describe("lines of an SVG", () => {
  // Where upstream ends in a KeyError, `lines` comes from the generator's corrected list of commands.
  test.each(json("native") as any[])("$name, $size mm", { timeout: 60_000 }, async (entry) => {
    const run = async () => nativeLines(await writeFile(entry.svg, ".svg"), entry.size, entry.height, entry.width);
    if (!entry.lines) {
      expect(await failureOf(run)).toEqual(entry.error);
      return;
    }
    const { lines, body } = await run();
    expect(difference(lines, loadGeometry(entry.lines))).toBeLessThan(1e-12);
    expect(difference(body, loadGeometry(entry.body))).toBeLessThan(1e-12);
  });
});

describe("SVG budget", () => {
  test.each(json("budget") as any[])("$name", { timeout: 60_000 }, async (entry) => {
    const path = await writeFile(entry.svg, ".svg");
    const checks: Record<string, (limit?: number) => unknown> = {
      source: (limit) => checkSvgSource(new TextEncoder().encode(entry.svg), { limit }),
      native: (limit) => nativeLines(path, 20, 20, 0.4, { limit }),
    };
    for (const [name, check] of Object.entries(checks)) {
      const expected = entry[name];
      if (typeof expected === "number") {
        expect(await failureOf(() => check(expected))).toBeNull();
        // The generator starts at 1, which is also the answer for a file without shapes.
        if (expected > 1) expect((await failureOf(() => check(expected - 1)))?.type).toBe("cloisonne_geometry_budget_exceeded");
      } else if (expected?.type === "ParseError") {
        expect((await failureOf(check))?.type).toBe("ParseError");
      } else if (expected) {
        expect(await failureOf(() => check())).toEqual(expected);
      }
    }
  });

  test("the limits stop work before it is done", () => {
    expect(MAX_SEGMENTS).toBe(250_000);
    const curve = {
      matrix: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
      pathVerbs: ["move_to" as const, "cubic_to" as const, "line_to" as const],
      pathPoints: Float64Array.of(0, 0, 1, 1, 1, 2, 2, 1, 3, 2),
    };
    expect(() => strokePath(curve, 1, 0.02, 5)).toThrow("curve-segment budget");
    expect(() => checkSvgSource(new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0${"l1 1".repeat(250_000)}"/></svg>`))).toThrow("Simplify");
  });
});

describe("custom wire maps", () => {
  const compare = (actual: ImageArray, name: string): void => {
    const { data, shape } = load(name);
    expect([actual.height, actual.width]).toEqual(shape.slice(0, 2));
    expect(Buffer.compare(actual.data, data)).toBe(0);
  };

  test("formats", () => {
    expect([...FORMATS.keys()]).toEqual([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
  });

  test.each(json("maps") as any[])("$name", { timeout: 60_000 }, async (entry) => {
    const bytes: Uint8Array<ArrayBuffer> = load(entry.file).data.slice();
    if (entry.error) {
      expect(await failureOf(() => wireMapThumbnail(bytes, entry.suffix))).toEqual(entry.error);
    } else {
      const { thumbnail, size } = await wireMapThumbnail(bytes, entry.suffix);
      expect(size).toEqual(entry.size);
      compare(thumbnail.toUint8Array(), entry.thumbnail);
    }
    const path = await writeFile(bytes, entry.suffix);
    for (const { height, width, box, invert, guide, error } of entry.guides) {
      const run = () => customWireGuide(
        { cloisonne_wire_map_path: path, cloisonne_wire_map_box: box, cloisonne_wire_map_invert: invert }, height, width);
      if (error) {
        expect(await failureOf(run)).toEqual(error);
        continue;
      }
      const image = await run();
      expect(image.channels).toBe(3);
      expect(image.data.every((value, i) => value === image.data[i - (i % 3)])).toBe(true);
      compare({ ...image, data: image.data.filter((_, i) => i % 3 === 0), channels: 1 }, guide);
    }
  });

  test("a missing map", async () => {
    expect((await failureOf(() => customWireGuide({}, 10, 10)))?.type).toBe("cloisonne_wire_map_required");
    expect((await failureOf(() => customWireGuide({ cloisonne_wire_map_path: "/none.png" }, 10, 10)))?.type)
      .toBe("cloisonne_invalid_wire_map");
  });
});

describe("designs", () => {
  const { svg, designs } = json("designs");
  test.each(designs as any[])("$source, $cells cells", { timeout: 120_000 }, async (entry) => {
    const design = await buildDesign({
      rgb: loadImage(entry.rgb), sourceRgb: loadImage(entry.artwork), solid: loadMask(entry.solid),
      stacks: loadImage(entry.stacks), pitch: 0.2, requestedWidth: 0.64, nozzle: 0.4, wireSource: entry.source,
      printedFill: entry.printed_fill, svgPath: entry.source === "svg" ? await writeFile(svg, ".svg") : null,
    }, { cv, wireLines: { structuralLines, lineartLines, nativeLines } });
    expect([design.cells.length, design.fills.length]).toEqual([entry.cells, entry.fills]);
    expect(design.maxWireThicknessMm).toBeCloseTo(entry.max_wire_thickness_mm, 6);
    const [wire, panes] = [loadGeometry(entry.wire), getParts(loadGeometry(entry.panes))];
    expect(design.wire.symmetricDifference(wire).area).toBeLessThan(1e-6 * wire.area);
    design.cells.forEach(({ footprint }, i) =>
      expect(footprint.symmetricDifference(panes[i]!).area).toBeLessThan(1e-6 * panes[i]!.area));
  });
});
