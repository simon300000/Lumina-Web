// SPDX-License-Identifier: AGPL-3.0-only
// The material-archive branch of generate_segmented_glb (s11_glb_preview.ts) against upstream ec3df716, as a
// standard installation without rasterio runs it (the Shapely v1 kernel).
//
// Rules, fixed before the Web results were seen, as in glb_scene.test.ts (level E, no tolerance): the warnings
// with their fields in order, whether a GLB is exported, color_contours (order of colours, contours, points and
// coordinates), the geometry names and their order, node names, vertices (float64 bytes), faces, metadata
// (height_segments, material_segments), the visual (PBR material name and base colour, or face colours), and every
// byte of the GLB. The kernel warnings come once per process, in the first case.
// Inputs: P03 results of tests/fixtures/rasterpipe/archive and synthetic arrays (a reduced case), with preview
// colours as int keys (str keys after JSON, the same lookups), str keys, slot names and color_conf.
// Reference data: tools/oracle/gen_rasterpipe_glb_archive.py (macOS arm64). It must not be changed to make a test
// pass. No known differences.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type LogLevel, setLogSink } from "../../src/api/structured_logging.ts";
import {
  type SegmentedGlbCache, buildSegmentedGlbScene, generateSegmentedGlb,
} from "../../src/core/pipeline/s11_glb_preview.ts";
import { readFileBytes } from "../../src/engine/storage.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { type PBRMaterial, TextureVisuals } from "../../src/lib/trimesh.ts";
import { initEarcut } from "../../src/wasm/earcut.ts";
import { initGeos } from "../../src/wasm/geos.ts";
import { loadOpenCV } from "../../src/wasm/opencv.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/glb_archive/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));
const cv = await loadOpenCV();

const array = (ref: { array: string }): any => npz.get(ref.array);
const numbers = (values: ArrayLike<number | bigint>): number[] => Array.from(values, Number);
const isRef = (value: any) => value !== null && typeof value === "object" && typeof value.array === "string";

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

/** The cache of a case: images and masks as ImageArrays, the material matrix as { dtype, shape, data }. */
function cacheOf(c: any): SegmentedGlbCache & Record<string, unknown> {
  const cache: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(structuredClone(c.cache)) as [string, any][]) {
    if (!isRef(value)) {
      cache[key] = value;
      continue;
    }
    const { dtype, shape, data } = array(value);
    if (key === "material_matrix") cache[key] = { dtype, shape, data: data.slice() };
    else cache[key] = { data: data.slice(), height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
  }
  return cache as SegmentedGlbCache & Record<string, unknown>;
}

const bytes = (values: Float64Array | Float32Array) => Buffer.from(values.buffer, values.byteOffset, values.byteLength);

describe("segmented GLB of a material archive: scene", () => {
  test.each(reference.cases.map((c: any) => [c.name, c]) as [string, any][])("%s", { timeout: 120_000 }, (_, c) => {
    warnings = [];
    const result = buildSegmentedGlbScene(cv, cacheOf(c));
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
      expect(JSON.parse(JSON.stringify(mesh.metadata)), name).toEqual(g.metadata);
      if ("material" in g.visual) {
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

describe("segmented GLB of a material archive: bytes", () => {
  test.each(reference.cases.filter((c: any) => c.exported).map((c: any) => [c.name, c]) as [string, any][])(
    "%s", { timeout: 120_000 }, async (_, c) => {
      expect(c.glb.export).toEqual({ file_type: "glb", suffix: ".glb", kwargs: ["buffer_postprocessor"] });
      const path = await generateSegmentedGlb(cv, cacheOf(c));
      expect(path).toMatch(/\.glb$/);
      const data = await readFileBytes(path!);
      const expected = array(c.glb.bytes).data as Uint8Array;
      const json = (glb: Uint8Array) =>
        new TextDecoder().decode(glb.subarray(20, 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true)));
      expect(json(data)).toBe(json(expected));
      expect(Buffer.from(data).equals(Buffer.from(expected))).toBe(true);
      expect(createHash("sha256").update(data).digest("hex")).toBe(c.glb.sha256);
    },
  );
});
