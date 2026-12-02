// SPDX-License-Identifier: AGPL-3.0-only
// The scene of S11 (s11_glb_preview.ts) against upstream's run(), up to the GLB export, as a standard
// installation without rasterio builds it (the Shapely v1 kernel).
//
// Everything is level E: the geometry names and their order, node names, vertices (float64 bytes, so also
// the sign of zero), faces, metadata, the visual (face colours, or the name and base colour of the PBR
// material), color_contours (order of colours, contours and points, and every coordinate), whether a GLB
// would be exported, and the warnings with their fields, in order. The kernel warnings come once per process,
// in the first case.
// run() itself throws NotPortedError where upstream exports, and sets glb_path to null where upstream
// returns None without exporting.
// Reference data: tools/oracle/gen_rasterpipe_glb_scene.py (macOS arm64). It must not be changed to make a
// test pass.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type LogLevel, setLogSink } from "../../src/api/structured_logging.ts";
import {
  type GlbPreviewContext, NotPortedError, buildColorExtrudedMesh, buildGlbPreviewScene, run,
} from "../../src/core/pipeline/s11_glb_preview.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { Trimesh } from "../../src/lib/trimesh.ts";
import { checkWatertight, meshVolume } from "../../src/lib/trimesh_ops.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/glb_scene/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const cv = await loadOpenCV();

const array = (ref: { array: string }): any => npz.get(ref.array);
const numbers = (values: ArrayLike<number | bigint>): number[] => Array.from(values, Number);

let warnings: Record<string, unknown>[] = [];
beforeAll(async () => {
  await Promise.all([initGeos(), initEarcut()]);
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
      structuredClone(c.outline.metadata),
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
    const { scene, materials, colorContours } = result;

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
      expect(mesh.metadata, name).toEqual(g.metadata);
      if ("material" in g.visual) {
        expect(g.visual.dtype).toBe("|u1");
        expect(mesh.visual.kind, name).toBe(null);
        const material = materials.get(name)!;
        expect([material.name, [...material.baseColorFactor]], name).toEqual([g.visual.material, g.visual.base_color_factor]);
      } else {
        expect(materials.has(name), name).toBe(false);
        expect(mesh.visual.kind, name).toBe(g.visual.kind);
        expect(mesh.visual.faceColors, name).toEqual(array(g.visual.face_colors).data);
      }
    }
  });
});

// The meshes of kernels.json (tools/oracle/gen_rasterpipe_glb.py), for the rules in glb_helpers.test.ts:
// "fallback" is what a standard installation does. Vertices, faces and face colours are E here, stricter
// than those rules; the closed state is E and the volume is within 1e-12, relative (another order of sums).
describe("kernel meshes", () => {
  const glbRoot = new URL("../../../tests/fixtures/rasterpipe/glb/", import.meta.url);
  const kernels = JSON.parse(readFileSync(new URL("kernels.json", glbRoot), "utf8"));
  const glbArrays = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", glbRoot))));
  const fallback = kernels.runs.find((r: any) => r.setting === "fallback");
  const v1 = kernels.runs.find((r: any) => r.setting === "v1");
  test("v1 and the fallback have the same reference meshes", () => {
    expect(fallback.meshes.map((m: any) => m.mesh)).toEqual(v1.meshes.map((m: any) => m.mesh));
    expect(fallback.meshes.every((m: any) => m.used.join() === "shapely_v1")).toBe(true);
  });
  test.each(fallback.meshes.map((m: any) => [m.name, m]) as [string, any][])("%s", (_, m) => {
    const { data, shape } = glbArrays.get(m.mask.array) as any;
    const mesh = buildColorExtrudedMesh(
      { data: data.slice(), height: shape[0], width: shape[1], channels: 1 }, kernels.height, kernels.total_layers,
      kernels.rgba,
    );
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
  test.each(reference.cases.slice(0, 4).map((c: any) => [c.name, c]) as [string, any][])("%s", async (_, c) => {
    const ctx = context(c);
    if (c.exported) {
      await expect(run(ctx, { cv })).rejects.toThrow(NotPortedError);
      expect(ctx.glb_path).toBeUndefined();
    } else {
      await run(ctx, { cv });
      expect(ctx.glb_path).toBe(null);
      expect(typeof ctx._hifi_timings?.glb_preview_s).toBe("number");
    }
  });

  test("a reusable GLB path needs the GLB files", async () => {
    await expect(run({ ...context(reference.cases[0]), preview_glb_path: "preview.glb" }, { cv }))
      .rejects.toThrow(NotPortedError);
  });
});
