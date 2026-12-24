// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Shapely and OpenCV calls that upstream added with cloisonne, against Shapely 2.2.0 and
 * opencv-python 5.1.0.95 (tools/oracle/gen_cloisonne_natives.py; part of the calls come from
 * core/cloisonne*.py itself). Every type, order, coordinate, pixel, index and error is identical
 * (0 and -0 count as the same).
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import type { ImageArray, NumberArray } from "../../src/lib/types.ts";
import * as g from "../../src/wasm/geos.ts";
import { type OpenCV, loadOpenCV } from "../../src/wasm/opencv.ts";
import { readPool } from "./geos_fixtures.ts";

const root = new URL("../../../tests/fixtures/cloisonne_natives/", import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Case = { op: string } & Record<string, any>;
const cases = JSON.parse(readFileSync(new URL("cases.json", root), "utf8")) as Case[];
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const get = (key: string) => npz.get(key).data as any;
const pool = readPool(get, "pool");

function image<T extends NumberArray>(key: string): ImageArray<T> {
  const { data, shape } = npz.get(key);
  const [height, width, channels = 1] = shape as [number, number, number?];
  return { data: (data as T).slice() as T, height, width, channels };
}

/** Adding 0 turns -0 into 0. */
const plain = (values: ArrayLike<number>) => Array.from(values, (value) => value + 0);
const flat = (geometry: g.MaybeGeometry) => {
  const { ints, scales, coords } = g.encodeGeometries([geometry]);
  return { ints: [...ints], scales: [...scales], coords: plain(coords) };
};

let cv: OpenCV;
beforeAll(async () => {
  await g.initGeos();
  cv = await loadOpenCV();
});

const GEOMETRY: Record<string, (c: Case, a: g.Geometry) => g.MaybeGeometry> = {
  line_merge: (_, a) => g.lineMerge(a),
  node: (_, a) => g.node(a),
  clip_by_rect: (c, a) => g.clipByRect(a, ...(c.rect as [number, number, number, number])),
  maximum_inscribed_circle: (c, a) => g.maximumInscribedCircle(a, c.tolerance),
};
const OTHER: Record<string, (c: Case) => void> = {
  line_interpolate_point: (c) => {
    const line = pool[c.a] as g.LineString;
    const distances: Float64Array = get(c.distances);
    const points = g.lineInterpolatePoint(line, distances, c.normalized);
    expect(points.length).toBe(distances.length);
    expect(plain(g.getCoordinates(points))).toEqual(plain(get(c.coords)));
    expect(line.interpolate(distances[0]!, c.normalized)).toEqual(points[0]);
  },
  intersects_xy: (c) => {
    expect(g.intersectsXY(pool[c.a]!, get(c.x), get(c.y))).toEqual(get(c.inside));
    expect(g.containsXY(pool[c.a]!, get(c.x), get(c.y))).toEqual(get(c.contains));
  },
  dwithin: (c) => {
    const group = (c.group as number[]).map((index) => pool[index]!);
    g.withSTRtree(group, (tree) => {
      const [source, target] = tree.query(group, "dwithin", c.distance);
      expect([...source, ...target]).toEqual([...get(c.pairs)]);
      expect(tree.query(group[3]!, "dwithin", c.distance)).toEqual(get(c.single));
    });
  },
  Sobel: (c) => same(cv.Sobel(image(c.src), c.ddepth, c.dx, c.dy), c.out),
  watershed: (c) => {
    const markers = image<Int32Array>(c.markers);
    expect(cv.watershed(image<Uint8Array>(c.src), markers)).toBe(markers);
    same(markers, c.out);
  },
  distanceTransform: (c) => same(cv.distanceTransform(image<Uint8Array>(c.src), c.kind, c.mask), c.out),
  erode: (c) => same(cv.erode(image(c.src), image(c.kernel)), c.out),
  fillPoly: (c) => {
    const target = image<Uint8Array>(c.src);
    const points = (c.pts as string[]).map((key) => (get(key) as Int32Array).slice());
    cv.fillPoly(target, points, c.color, c.shift, c.offset);
    same(target, c.out);
  },
};

function same(actual: ImageArray<NumberArray>, key: string): void {
  const expected = image(key);
  expect([actual.height, actual.width, actual.channels, actual.data.constructor.name])
    .toEqual([expected.height, expected.width, expected.channels, expected.data.constructor.name]);
  let different = 0;
  let largest = 0;
  expected.data.forEach((value: number, i: number) => {
    if (actual.data[i] === value) return;
    different += 1;
    largest = Math.max(largest, Math.abs(actual.data[i]! - value));
  });
  expect({ different, largest }).toEqual({ different: 0, largest: 0 });
}

describe.each([...new Set(cases.map((c) => c.op))])("%s", (op) => {
  test.each(cases.map((c, index) => [index, c] as const).filter(([, c]) => c.op === op))("case %i", (_index, c) => {
    const geometry = GEOMETRY[op];
    if (!geometry) return OTHER[op]!(c);
    let result: g.MaybeGeometry;
    try {
      result = geometry(c, pool[c.a]!);
    } catch (error) {
      expect([(error as Error).name, (error as Error).message.trim()]).toEqual([c.error?.[0], c.error?.[1].trim()]);
      return;
    }
    expect(c.error).toBeUndefined();
    expect(flat(result)).toEqual(flat(pool[c.result]!));
  });
});

test("dwithin needs a distance", () => {
  g.withSTRtree([new g.Point(0, 0)], (tree) => {
    expect(() => tree.query(new g.Point(0, 0), "dwithin")).toThrow("distance parameter must be provided for dwithin predicate");
  });
});
