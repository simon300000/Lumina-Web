// SPDX-License-Identifier: AGPL-3.0-only
// The GLB export against trimesh 5.2.2 (tools/oracle/gen_trimesh_glb.py). Rule, fixed before the
// port: the same bytes; no tolerance.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { PBRMaterial, Scene, TextureVisuals, Trimesh } from "../src/lib/trimesh.ts";
import { type GltfAccessor, type GltfBufferItems, type GltfTree, exportSceneGlb } from "../src/lib/trimesh_gltf.ts";
import { pyJsonLoads } from "../src/lib/python_json.ts";

const cases = pyJsonLoads(readFileSync(
  new URL("../../tests/fixtures/trimesh_glb/cases.json", import.meta.url), "utf8")) as any[];

function mesh(spec: any): Trimesh {
  const result = new Trimesh(Float64Array.from(spec.vertices.flat(), Number), Int32Array.from(spec.faces.flat(), Number),
    { ...(spec.metadata ?? {}) });
  const visual = spec.visual;
  if (visual?.kind === "face") {
    if (!("faceColors" in result.visual)) throw new Error("no face colours");
    result.visual.faceColors = visual.colors.map((row: unknown[]) => row.map(Number));
  } else if (visual?.kind === "material") {
    result.visual = new TextureVisuals(new PBRMaterial({
      name: visual.name, baseColorFactor: visual.rgba.map(Number),
    }));
  }
  return result;
}

/** The postprocessor of the generator: sorts the first index block and notes what it saw. */
function sortPostprocessor(bufferItems: GltfBufferItems, tree: GltfTree): void {
  const accessors = tree.accessors as Map<string, GltfAccessor>;
  const first = [...accessors.values()][0]!;
  const key = [...bufferItems.keys()][first.bufferView as number]!;
  const data = bufferItems.get(key)!;
  const indices = new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
  const rows = Array.from({ length: indices.length / 3 }, (_, row) => Array.from(indices.subarray(row * 3, row * 3 + 3)));
  rows.sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!);
  bufferItems.set(key, new Uint8Array(Uint32Array.from(rows.flat()).buffer));
  (tree.asset as Record<string, unknown>).extras = { items: bufferItems.size, accessors: accessors.size };
}

describe("trimesh GLB export", () => {
  test.each(cases.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    let scene = new Scene();
    Object.assign(scene.metadata, item.metadata ?? {});
    for (const spec of item.geometry) scene.addGeometry(mesh(spec), spec.geom, spec.node);
    // A copy must export the same bytes.
    if (item.metadata) scene = scene.copy();
    const options = item.postprocessor === "sort" ? { bufferPostprocessor: sortPostprocessor } : {};
    if (item.error) {
      expect(() => exportSceneGlb(scene, options)).toThrow(item.error);
      return;
    }
    const actual = exportSceneGlb(scene, options);
    const expected = Buffer.from(item.glb, "base64");
    if (!Buffer.from(actual).equals(expected)) {
      // Show the JSON chunks first, which are easier to compare.
      const json = (data: Uint8Array) => Buffer.from(data.subarray(20, 20 + new DataView(data.buffer,
        data.byteOffset).getUint32(12, true))).toString("latin1");
      expect(json(actual)).toBe(json(expected));
    }
    expect(Buffer.from(actual).equals(expected)).toBe(true);
  });
});
