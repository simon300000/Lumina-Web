// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for the 2D part of S11's Shapely v1 kernel (the polygons of a mask, and the filter for
// valid polygons), written and committed before these functions existed in s11_glb_preview.ts.
//
// Everything is level E: the number and order of polygons and rings, the first point and direction of each
// ring, every coordinate, and the area. There is no numeric tolerance. The coordinates of a mask are whole
// numbers, and upstream joins the meshes in the order of the polygons. A polygon whose area equals the
// minimum is kept.
// The reference data has the polygons that the unchanged upstream function gives to extrude_polygon.
// Not tested here: the extrusion and its height, colours, and warnings. They need trimesh, which is not in
// main. Their rules are in glb_helpers.test.ts. Until they are ported and tested, S11 is not complete.
// Reference data: tools/oracle/gen_rasterpipe_glb_regions.py (macOS arm64). It must not be changed to make a
// test pass.
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { colorRegionPolygons, iterValidPolygons } from "../../src/core/pipeline/s11_glb_preview.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import {
  type Geometry, GeometryCollection, LineString, MultiPolygon, Point, Polygon, box, initGeos,
} from "../../src/wasm/geos.ts";

type Ring = [number, number][];

const root = new URL("../../../tests/fixtures/rasterpipe/glb_regions/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));

beforeAll(() => initGeos());

const ringsOf = (polygon: Polygon): Ring[] =>
  polygon.rings.map((ring) => Array.from({ length: ring.length / 2 }, (_, i) => [ring[2 * i], ring[2 * i + 1]]));

const regions: [string, any][] = reference.regions.map((c: any) => [`${c.mask}, height ${c.height}`, c]);
test.each(regions)("%s", (_, c) => {
  const { data, shape } = npz.get(c.mask) as any;
  const mask = { data: data.slice(), height: shape[0], width: shape[1], channels: 1 };
  const polygons = colorRegionPolygons(mask, c.height);
  expect(polygons.map(ringsOf)).toEqual(c.polygons.map((p: any) => p.rings));
  expect(mask.data).toEqual(data);
});

function shapeOf(name: string, source: { type: string; polygons: Ring[][] } | null): Geometry | null {
  if (source === null) return null;
  const polygons = source.polygons.map((rings) => new Polygon(rings[0], rings.slice(1)));
  switch (source.type) {
    case "Polygon": return polygons[0] ?? new Polygon();
    case "MultiPolygon": return new MultiPolygon(polygons);
    case "Point": return new Point(1, 2);
    case "LineString": return new LineString([[0, 0], [1, 1]]);
    case "GeometryCollection": return new GeometryCollection([box(0, 0, 1, 1)]);
    default: throw new Error(`Unknown shape: ${name}`);
  }
}

const filtered: [string, any][] = reference.filtered.map((c: any) => [c.name, c]);
test.each(filtered)("valid polygons: %s", (name, c) => {
  const polygons = iterValidPolygons(shapeOf(name, c.source), 1e-4);
  expect(polygons.map((p) => ({ rings: ringsOf(p), area: p.area }))).toEqual(c.result);
});
