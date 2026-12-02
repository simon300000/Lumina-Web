// SPDX-License-Identifier: AGPL-3.0-only
// Face colours and scene names against trimesh 5.2.2. The expected values were printed once by
// `tools/oracle/run.sh python tools/oracle/gen_trimesh_visual.py`.
import { describe, expect, it } from "vitest";
import { type ColorInput, PBRMaterial, Scene, TextureVisuals, Trimesh } from "../src/lib/trimesh.ts";
import { PyFloat } from "../src/lib/python_json.ts";

const mesh = (metadata: Record<string, unknown> = {}): Trimesh =>
  new Trimesh(new Float64Array(9), new Int32Array(9), metadata);
const rows = (data: Uint8Array): number[][] =>
  Array.from({ length: data.length / 4 }, (_, index) => Array.from(data.subarray(index * 4, index * 4 + 4)));

describe("trimesh face colours", () => {
  it.each<[string, ColorInput | null, number[][], number[], string | null]>([
    ["default", null, [[102, 102, 102, 255]], [102, 102, 102, 255], null],
    ["rgb", [10, 20, 30], [[10, 20, 30, 255]], [10, 20, 30, 255], "face"],
    ["rgba", [10, 20, 30, 40], [[10, 20, 30, 40]], [10, 20, 30, 40], "face"],
    ["float", [0.5, 0.25, new PyFloat(1)], [[128, 64, 255, 255]], [128, 64, 255, 255], "face"],
    ["float clip", [1.5, -0.5, 0.0019607843, 0.0058823529], [[255, 0, 0, 1]], [255, 0, 0, 1], "face"],
    ["wrap", [256, -1, 300], [[0, 255, 44, 255]], [0, 255, 44, 255], "face"],
  ])("%s", (_name, value, faces, main, kind) => {
    const item = mesh();
    if (value !== null) item.visual.faceColors = value;
    expect(rows(item.visual.faceColors)).toEqual([faces[0], faces[0], faces[0]]);
    expect(Array.from(item.visual.mainColor)).toEqual(main);
    expect(item.visual.kind).toBe(kind);
  });

  it("takes one colour per face, and picks the main colour like trimesh", () => {
    const item = mesh();
    item.visual.faceColors = [[1, 2, 3], [4, 5, 6], [1, 2, 3]];
    expect(rows(item.visual.faceColors)).toEqual([[1, 2, 3, 255], [4, 5, 6, 255], [1, 2, 3, 255]]);
    expect(Array.from(item.visual.mainColor)).toEqual([1, 2, 3, 255]);
    item.visual.faceColors = [[9, 0, 0, 255], [0, 9, 0, 255], [0, 0, 9, 1]];
    expect(Array.from(item.visual.mainColor)).toEqual([0, 0, 9, 1]);
  });
});

describe("trimesh scene names", () => {
  it("makes geometry and node names unique", () => {
    const scene = new Scene();
    const nodes = [
      scene.addGeometry(mesh(), "a"), scene.addGeometry(mesh(), "a"), scene.addGeometry(mesh(), "a_1"),
      scene.addGeometry(mesh(), "b_7"), scene.addGeometry(mesh(), "b_7"),
      scene.addGeometry(mesh({ name: "named" })), scene.addGeometry(mesh()),
      scene.addGeometry(mesh(), "world"), scene.addGeometry(mesh(), "y", "x"),
    ];
    expect([...scene.geometry.keys()]).toEqual(["a", "a_1", "a_2", "b_7", "b_8", "named", "geometry_6", "world", "y"]);
    expect(nodes).toEqual(["a", "a_1", "a_2", "b_7", "b_8", "named", "geometry_6", "world_1", "x"]);
  });
});

describe("trimesh material visuals", () => {
  it("have no colours, and copies keep the material", () => {
    const item = mesh();
    const material = new PBRMaterial({ name: "m", baseColorFactor: [1, 2, 3, 4] });
    item.visual = new TextureVisuals(material);
    expect(item.visual.kind).toBe("texture");
    expect(() => item.visual.faceColors).toThrow("'TextureVisuals' object has no attribute 'face_colors'");
    const copy = new Trimesh(item.vertices, item.faces);
    copy.visual = item.visual.copy(copy);
    expect((copy.visual as TextureVisuals).material).toBe(material);
    expect(() => copy.visual.copyFrom(item.visual)).toThrow();
  });
});

describe("trimesh scene copies", () => {
  it("copy meshes deeply and scene metadata shallowly, like Scene.copy", () => {
    const scene = new Scene();
    const domain = { origin: [0, 1] };
    scene.metadata.layered_coordinate_domain = domain;
    const original = mesh({ nested: { a: [1] } });
    original.visual.faceColors = [1, 2, 3];
    scene.addGeometry(original, "a", "node a");
    const copy = scene.copy();
    expect([...copy.nodes]).toEqual([["node a", "a"]]);
    expect(copy.metadata.layered_coordinate_domain).toBe(domain);
    copy.metadata.extra = 1;
    expect(scene.metadata).not.toHaveProperty("extra");
    const copied = copy.geometry.get("a")!;
    expect(copied).not.toBe(original);
    expect(copied.metadata).toEqual(original.metadata);
    expect(copied.metadata.nested).not.toBe(original.metadata.nested);
    expect(copied.visual.faceColors).toEqual(original.visual.faceColors);
  });
});
