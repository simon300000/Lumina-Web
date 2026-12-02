// SPDX-License-Identifier: AGPL-3.0-only
// Compares Trimesh.bounds and Scene.bounds with trimesh (tests/fixtures/trimesh_bounds/cases.json from
// tools/oracle/gen_trimesh_bounds.py).
//
// Rules, committed before Scene.bounds was changed: every value is exact, NaN is at the same places, and
// the result is null in the same cases. As in tests/fixtures/tolerances.json, -0 equals 0.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Scene, Trimesh } from "../src/lib/trimesh.ts";

const cases: any[] = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/trimesh_bounds/cases.json", import.meta.url), "utf8"),
);

/** `float.fromhex`. */
function fromHex(text: string): number {
  if (text === "nan") return NaN;
  if (text === "inf") return Infinity;
  if (text === "-inf") return -Infinity;
  const [, sign, integer, fraction, exponent] = /^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;
  const mantissa = parseInt(integer! + fraction!, 16) / 16 ** fraction!.length;
  return (sign ? -1 : 1) * mantissa * 2 ** Number(exponent);
}

const normalize = (bounds: ArrayLike<number> | null): number[] | null =>
  (bounds === null ? null : Array.from(bounds, (value) => (value === 0 ? 0 : value)));
const decode = (bounds: string[] | null): number[] | null => normalize(bounds && bounds.map(fromHex));

describe("bounds", () => {
  it.each(cases.map((item) => [item.name, item]))("%s", (_name, item) => {
    const scene = new Scene();
    const meshes = item.meshes.map((mesh: any, index: number) => {
      const result = new Trimesh(Float64Array.from(mesh.vertices, fromHex), Int32Array.from(mesh.faces));
      scene.addGeometry(result, `m${index}`);
      return result;
    });
    expect(meshes.map((mesh: Trimesh) => normalize(mesh.bounds))).toEqual(item.mesh_bounds.map(decode));
    expect(normalize(scene.bounds)).toEqual(decode(item.scene_bounds));
  });
});
