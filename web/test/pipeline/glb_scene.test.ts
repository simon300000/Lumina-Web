// SPDX-License-Identifier: AGPL-3.0-only
// S11 (s11_glb_preview.ts) against upstream's run() with its default (v2) mesh kernel: the scene, and the GLB.
//
// Everything is level E: the geometry names and their order, node names, vertices (float64 bytes, so also
// the sign of zero), faces, metadata, the visual (face colours, or the name and base colour of the PBR
// material), color_contours (order of colours, contours and points, and every coordinate), whether a GLB
// is exported, the warnings with their fields, in order, and every byte of the GLB, which is written with
// the index-buffer sorting (buffer_postprocessor). The sorting is also compared on its own with synthetic
// blocks and trees.
// glb_path is a storage path; glb_filename is the name of upstream's file, which has the time in it.
// Reference data: tools/oracle/gen_rasterpipe_glb_scene.py (macOS arm64). It must not be changed to make a
// test pass.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type LogLevel, setLogSink } from "../../src/api/structured_logging.ts";
import {
  type GlbPreviewContext, buildColorExtrudedMesh, buildColorExtrudedMeshShapelyV1, buildGlbPreviewScene,
  generateSegmentedGlb, run,
  sortTriangleIndexBuffersForGzip,
} from "../../src/core/pipeline/s11_glb_preview.ts";
import { readFileBytes, writeFile } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { type PBRMaterial, TextureVisuals, Trimesh } from "../../src/lib/trimesh.ts";
import { checkWatertight, meshVolume } from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { initManifold } from "../../src/wasm/manifold.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/glb_scene/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const cv = await loadOpenCV();

const array = (ref: { array: string }): any => npz.get(ref.array);
const numbers = (values: ArrayLike<number | bigint>): number[] => Array.from(values, Number);

let warnings: Record<string, unknown>[] = [];
beforeAll(async () => {
  await Promise.all([initGeos(), initEarcut(), initManifold()]);
  setLogSink((text: string, level: LogLevel) => {
    const { timestamp, level: _, module, event, ...fields } = JSON.parse(text);
    if (level === "WARNING" && module === "lumina.core.pipeline.s11_glb_preview") {
      warnings.push(event === "external" ? fields : { ...fields, event });
    }
  });
});
afterAll(() => setLogSink(() => {}));

function context(c: any): GlbPreviewContext {
  const ctx: Record<string, unknown> = { ...c.ctx };
  const rgb = array(c.ctx.matched_rgb);
  const mask = array(c.ctx.mask_solid);
  ctx.matched_rgb = { data: rgb.data.slice(), height: rgb.shape[0], width: rgb.shape[1], channels: rgb.shape[2] };
  ctx.mask_solid = { data: mask.data.slice(), height: mask.shape[0], width: mask.shape[1], channels: 1 };
  if (c.outline) {
    const outline = new Trimesh(
      Float64Array.from(array(c.outline.vertices).data), Uint32Array.from(numbers(array(c.outline.faces).data)),
      // trimesh's box keeps its extents as a float64 array; JSON.parse() would make 2.0 an integer.
      { ...structuredClone(c.outline.metadata), extents: Float64Array.from(c.outline.metadata.extents) },
    );
    outline.visual.faceColors = [...array(c.outline.face_colors).data.subarray(0, 4)];
    ctx.preview_outline_mesh = outline;
  }
  return ctx as GlbPreviewContext;
}

const bytes = (values: Float64Array | Float32Array) => Buffer.from(values.buffer, values.byteOffset, values.byteLength);

describe("S11 scene", () => {
  test.each(reference.cases.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 60_000 }, async (_, c) => {
    warnings = [];
    const ctx = context(c);
    const result = await buildGlbPreviewScene(ctx, cv);
    expect(warnings).toEqual(c.warnings.map(({ message, extra }: any) => ({ message, ...extra })));
    expect(result !== null).toBe(c.exported);
    if (result === null) return;
    const { scene, colorContours } = result;

    expect([...colorContours.keys()]).toEqual(c.contour_keys);
    expect(Object.fromEntries(colorContours)).toEqual(c.color_contours);
    expect([...scene.geometry.keys()]).toEqual(c.geometry.map((g: any) => g.name));
    expect([...scene.nodes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(c.nodes);
    for (const [index, [name, mesh]] of [...scene.geometry].entries()) {
      const g = c.geometry[index];
      const vertices = array(g.vertices);
      expect(mesh.vertices, name).toBeInstanceOf(Float64Array);
      expect([mesh.vertexCount, 3], name).toEqual(vertices.shape);
      expect(bytes(mesh.vertices).equals(bytes(vertices.data)), `${name}: vertices`).toBe(true);
      expect(numbers(mesh.faces), name).toEqual(numbers(array(g.faces).data));
      // Typed arrays (the outline's extents) as lists, as in the reference.
      expect(Object.fromEntries(Object.entries(mesh.metadata).map(([key, value]) =>
        [key, ArrayBuffer.isView(value) ? Array.from(value as Float64Array) : value])), name).toEqual(g.metadata);
      if ("material" in g.visual) {
        expect(g.visual.dtype).toBe("|u1");
        expect(mesh.visual, name).toBeInstanceOf(TextureVisuals);
        const material = (mesh.visual as TextureVisuals).material as PBRMaterial;
        expect([material.name, [...material.baseColorFactor!]], name)
          .toEqual([g.visual.material, g.visual.base_color_factor]);
      } else {
        expect(mesh.visual, name).not.toBeInstanceOf(TextureVisuals);
        expect(mesh.visual.kind, name).toBe(g.visual.kind);
        expect(mesh.visual.faceColors, name).toEqual(array(g.visual.face_colors).data);
      }
    }
  });
});

// Upstream e31d78c8: `backing_mesh = backing_part if backing_part is not None else _build_backing_plate_mesh(...)`.
test("a batch preview shows the backing of S08 instead of a plate", async () => {
  const c = reference.cases.find((item: any) => item.outline && item.exported);
  const plain = (await buildGlbPreviewScene(context(c), cv))!.scene;
  const backing = new Trimesh(
    Float64Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1), Uint32Array.of(0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3), {},
  );
  const ctx = { ...context(c), preview_backing_mesh: backing };
  const { scene } = (await buildGlbPreviewScene(ctx, cv))!;
  expect([...scene.geometry.keys()]).toEqual([...plain.geometry.keys()]);
  const name = scene.nodes.get("backing_plate")!;
  for (const [key, mesh] of scene.geometry) {
    expect(numbers(mesh.vertices), key).toEqual(numbers((key === name ? backing : plain.geometry.get(key)!).vertices));
  }
  // Only batch previews use it.
  const single = (await buildGlbPreviewScene({ ...ctx, batch_preview: false }, cv))!.scene;
  expect(numbers(single.geometry.get(name)!.vertices)).toEqual(numbers(plain.geometry.get(name)!.vertices));
});

// The meshes of kernels.json (tools/oracle/gen_rasterpipe_glb.py). "default" is the v2 kernel; "v1" and "fallback" (v2
// cannot be imported) are the Shapely v1 kernel, which a failure of v2 selects (glb_kernel_fallback.test.ts). Vertices,
// faces and face colours are E; the closed state is E and the volume is within 1e-12, relative (another order of sums).
describe("kernel meshes", () => {
  const glbRoot = new URL("../../../tests/fixtures/rasterpipe/glb/", import.meta.url);
  const kernels = JSON.parse(readFileSync(new URL("kernels.json", glbRoot), "utf8"));
  const glbArrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", glbRoot))));
  const run = (setting: string) => kernels.runs.find((r: any) => r.setting === setting);
  test("the settings use the expected kernels", () => {
    expect(run("fallback").meshes.map((m: any) => m.mesh)).toEqual(run("v1").meshes.map((m: any) => m.mesh));
    expect(run("fallback").meshes.every((m: any) => m.used.join() === "shapely_v1")).toBe(true);
    expect(run("default").meshes.every((m: any) => m.used.join() === "native_v2")).toBe(true);
    expect(run("default").meshes.length).toBe(9);
  });
  const kernelCases: [string, typeof buildColorExtrudedMesh, any][] = [
    ...run("default").meshes.map((m: any) => [`v2, ${m.name}`, buildColorExtrudedMesh, m]),
    ...run("v1").meshes.map((m: any) => [`v1, ${m.name}`, buildColorExtrudedMeshShapelyV1, m]),
  ];
  test.each(kernelCases)("%s", (_, build, m) => {
    const { data, shape } = glbArrays.get(m.mask.array) as any;
    warnings = [];
    const mesh = build(
      { data: data.slice(), height: shape[0], width: shape[1], channels: 1 }, shape[0], kernels.total_layers, kernels.rgba,
    );
    expect(warnings).toEqual([]);
    if (m.mesh === null) {
      expect(mesh).toBe(null);
      return;
    }
    const get = (ref: { array: string }): any => glbArrays.get(ref.array);
    expect(bytes(mesh!.vertices).equals(bytes(get(m.mesh.vertices).data))).toBe(true);
    expect(numbers(mesh!.faces)).toEqual(numbers(get(m.mesh.faces).data));
    expect(mesh!.visual.faceColors).toEqual(get(m.mesh.face_colors).data);
    expect(checkWatertight(mesh!).isWatertight).toBe(m.mesh.watertight);
    expect(Math.abs(meshVolume(mesh!) - m.mesh.volume)).toBeLessThanOrEqual(1e-12 * Math.abs(m.mesh.volume));
  });
});

describe("S11 run", () => {
  test.each(reference.cases.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 60_000 }, async (_, c) => {
    const ctx = context(c);
    await run(ctx, { cv });
    expect(typeof ctx._hifi_timings?.glb_preview_s).toBe("number");
    if (!c.exported) {
      expect(ctx.glb_path).toBe(null);
      expect(ctx.glb_filename).toBeUndefined();
      return;
    }
    expect(c.glb.export).toEqual({ file_type: "glb", suffix: ".glb", kwargs: ["buffer_postprocessor"] });
    expect(ctx.glb_path).toMatch(/\.glb$/);
    expect(ctx.glb_filename).toMatch(/^photo_Preview_\d{8}_\d{6}\.glb$/);
    const data = await readFileBytes(ctx.glb_path!);
    const expected = array(c.glb.bytes).data as Uint8Array;
    // The JSON chunk first, so that a difference is readable.
    const json = (glb: Uint8Array) =>
      new TextDecoder().decode(glb.subarray(20, 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true)));
    expect(json(data)).toBe(json(expected));
    expect(Buffer.from(data).equals(Buffer.from(expected))).toBe(true);
    expect(createHash("sha256").update(data).digest("hex")).toBe(c.glb.sha256);
  });

  test("an existing preview GLB is reused", async () => {
    const path = await writeFile(new Uint8Array([1, 2, 3]), ".glb");
    const messages: string[] = [];
    const ctx = { ...context(reference.cases[0]), preview_glb_path: path, progress: (_: number, m: string) => messages.push(m) };
    await run(ctx, { cv });
    expect(ctx.glb_path).toBe(path);
    expect(messages).toEqual(["复用 3D 预览中... | Reusing 3D preview..."]);
    expect(typeof ctx._hifi_timings?.glb_preview_s).toBe("number");
  });

  test("a missing preview GLB is made again", async () => {
    const ctx = { ...context(reference.cases[2]), preview_glb_path: "missing/preview.glb" };
    await run(ctx, { cv });
    expect(ctx.glb_path).not.toBe("missing/preview.glb");
    expect(Buffer.from(await readFileBytes(ctx.glb_path!)).equals(Buffer.from(array(reference.cases[2].glb.bytes).data)))
      .toBe(true);
  });

  // S02 (/generate) hands mask_solid on as { dtype: "bool", shape, data }; P03 (preview) as an ImageArray. Upstream
  // has one numpy array for both, so the GLB must be the same, every byte (with the backing plate).
  test.each(reference.cases.filter((c: any) => c.exported).map((c: any) => [c.name, c]) as [string, any][])(
    "mask_solid as { dtype, shape, data }: %s", { timeout: 60_000 }, async (_, c) => {
      const ctx = context(c);
      const mask = ctx.mask_solid as any;
      (ctx as Record<string, unknown>).mask_solid = { dtype: "bool", shape: [mask.height, mask.width], data: mask.data };
      expect(c.nodes.map(([name]: [string]) => name)).toContain("backing_plate");
      await run(ctx, { cv });
      expect(Buffer.from(await readFileBytes(ctx.glb_path!)).equals(Buffer.from(array(c.glb.bytes).data))).toBe(true);
    },
  );

  // The material-archive branch is compared in glb_archive.test.ts; a matrix that is not an array is ignored.
  test("a material matrix that is not an array gives the LUT meshes", async () => {
    const ctx = { ...context(reference.cases[0]) };
    expect(await generateSegmentedGlb(cv, {
      matched_rgb: ctx.matched_rgb, mask_solid: ctx.mask_solid, material_source: "material_archive", material_matrix: {},
    })).toMatch(/\.glb$/);
  });
});

describe("index buffer sorting", () => {
  const hex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));
  test.each(reference.postprocessor.map((c: any) => [c.name, c]) as [string, any][])("%s", (_, c) => {
    const items = new Map<string, Uint8Array>(c.blocks.map((block: string, index: number) => [`block${index}`, hex(block)]));
    const accessors = Array.isArray(c.accessors) ? structuredClone(c.accessors)
      : new Map(Object.entries(structuredClone(c.accessors)));
    sortTriangleIndexBuffersForGzip(items, { accessors, meshes: structuredClone(c.meshes) } as any);
    expect([...items.values()].map((block) => Buffer.from(block).toString("hex"))).toEqual(c.result);
  });
});
