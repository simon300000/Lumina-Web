// SPDX-License-Identifier: AGPL-3.0-only
// Tests of config/bed_manager.ts (BedManager), computeBedModelRect and createBedMesh (p06_bed_rendering.ts)
// and generateEmptyBedGlb (s11_glb_preview.ts) against tests/fixtures/rasterpipe/bed
// (tools/oracle/gen_rasterpipe_bed.py, upstream ec3df716 with trimesh 5.2.2).
//
// Level E, with no tolerance: every BedManager result and bed rectangle; the faces and texture pixels of each
// bed mesh; a bed too small for its border gives null; the bytes of each empty-bed GLB (geometry, PNG texture
// and JSON).
// Known differences (not passes): the float64 vertices and UV coordinates of the bed meshes. The corners use
// Math.cos and Math.sin, which differ from NumPy (macOS libm) in the last bit for some angles. Effect: none on
// the product; the mesh is only exported to GLB, which stores float32, and every GLB is byte for byte the same.
// The list of arrays that differ is checked, and every value must equal the reference as float32.
// Reference data must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { BedManager } from "../../src/config/bed_manager.ts";
import { computeBedModelRect, createBedMesh } from "../../src/core/pipeline/p06_bed_rendering.ts";
import { generateEmptyBedGlb } from "../../src/core/pipeline/s11_glb_preview.ts";
import { readFileBytes } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { SimpleMaterial, TextureVisuals } from "../../src/lib/trimesh.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";

const dir = new URL("../../../tests/fixtures/rasterpipe/bed/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("cases.json", dir), "utf8"));
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", dir))));
const array = (ref: { array: string }) => Array.from((npz.get(ref.array) as any).data as ArrayLike<number | bigint>, Number);

beforeAll(() => initEarcut());

const KNOWN_DIFFERENCES = ["180 180 true", "256 256 false", "350 320 true", "220 250 false"]
  .flatMap((name) => [`${name} vertices`, `${name} uv`]);

describe("BedManager", () => {
  const ref = reference.bed_manager;
  test("defaults and options", () => {
    expect(BedManager.DEFAULT_BED).toBe(ref.default_bed);
    expect(BedManager.getChoices()).toEqual(ref.choices);
    expect(BedManager.getAllBedOptions()).toEqual(ref.all_bed_options);
  });
  test("getBedSize", () => {
    for (const [label, size] of ref.bed_size) expect([label, BedManager.getBedSize(label)]).toEqual([label, size]);
  });
  test("computeScale", () => {
    for (const [w, h, scale] of ref.compute_scale) expect(BedManager.computeScale(w, h)).toBe(scale);
  });
});

test("computeBedModelRect", () => {
  for (const { args, result } of reference.rects) {
    expect([args, computeBedModelRect(...(args as [number, number, number | null, string | null]))]).toEqual([args, result]);
  }
});

describe("createBedMesh", () => {
  for (const c of reference.meshes as any[]) test(c.args.join(" "), () => {
    const [w, h, dark] = c.args;
    const mesh = createBedMesh(w, h, dark);
    if (c.mesh === null) {
      expect(mesh).toBeNull();
      return;
    }
    expect(mesh).not.toBeNull();
    expect(Array.from(mesh!.faces)).toEqual(array(c.mesh.faces));
    const visual = mesh!.visual as TextureVisuals;
    const image = (visual.material as SimpleMaterial).image!;
    expect(image.mode).toBe(c.mesh.texture_mode);
    expect([image.height, image.width, 3]).toEqual(c.mesh.texture.shape);
    const pixels = Buffer.from(image.toUint8Array().data);
    expect(pixels.equals(Buffer.from(Uint8Array.from(array(c.mesh.texture))))).toBe(true);
  });
});

const meshArrays = (): [string, ArrayLike<number>, number[]][] => reference.meshes.filter((c: any) => c.mesh !== null).flatMap((c: any) => {
  const mesh = createBedMesh(c.args[0], c.args[1], c.args[2])!;
  const uv = (mesh.visual as TextureVisuals).uv!;
  return [[`${c.args.join(" ")} vertices`, mesh.vertices, array(c.mesh.vertices)],
    [`${c.args.join(" ")} uv`, uv, array(c.mesh.uv)]] as [string, ArrayLike<number>, number[]][];
});

test.skip("known differences: bed mesh vertices and UV coordinates are the same float64 values", () => {
  for (const [name, actual, expected] of meshArrays()) expect([name, Array.from(actual)]).toEqual([name, expected]);
});

test("the bed mesh arrays that differ are the known ones, and they are equal as float32", () => {
  const differ = meshArrays().filter(([, actual, expected]) => {
    expect(Array.from(actual, Math.fround)).toEqual(expected.map(Math.fround));
    return Array.from(actual).some((v, i) => v !== expected[i]);
  }).map(([name]) => name);
  expect(differ).toEqual(KNOWN_DIFFERENCES);
});

describe("generateEmptyBedGlb", () => {
  for (const c of reference.glbs as any[]) test(c.args.join(" "), async () => {
    const path = await generateEmptyBedGlb(...(c.args as [number | null, number | null, boolean]));
    expect(path).not.toBeNull();
    const bytes = await readFileBytes(path!);
    expect(Buffer.from(bytes).equals(Buffer.from(Uint8Array.from(array(c.glb))))).toBe(true);
  });
  test("a bed too small for its border gives null", async () => {
    expect(await generateEmptyBedGlb(1, 1)).toBeNull();
  });
});
