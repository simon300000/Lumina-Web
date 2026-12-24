// SPDX-License-Identifier: AGPL-3.0-only
// Cloisonné from the request to the files, against convert_image_to_3d (tools/oracle/gen_cloisonne_pipeline.py): the
// meshes of the scene, every entry of the 3MF file, and the bytes of the preview GLB.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { beforeAll, expect, test, vi } from "vitest";
import { convertImageTo3d } from "../../src/core/converter.ts";
import { openFileWriter, readFileBytes } from "../../src/engine/storage.ts";
import type { Scene, Trimesh } from "../../src/lib/trimesh.ts";
import { initImageCodec } from "../../src/wasm/imagecodec.ts";
import { describeOutput } from "../support/s09_export.ts";
import { METADATA_DATE, describePackage, fixedUuids, installMachineRegistry } from "../support/threemf_package.ts";
import { digest } from "./rastermesh_support.ts";

/** What S09 gets in a test, and the scene that it exported. */
const s09 = vi.hoisted(() => ({ name: "", scene: null as unknown }));

vi.mock("../../src/core/pipeline/s09_export_3mf.ts", async (original) => {
  const actual = await original<typeof import("../../src/core/pipeline/s09_export_3mf.ts")>();
  return {
    ...actual,
    run: async (ctx: any, dependencies: any) => {
      const result = await actual.run(ctx, {
        ...dependencies, generateModelFilename: () => `${s09.name}.3mf`, uuid4: fixedUuids().next,
        metadataDate: METADATA_DATE,
      });
      s09.scene = describeScene(result.scene);
      return result;
    },
  };
});

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const { base, cases } = JSON.parse(readFileSync(new URL("cloisonne_pipeline/cases.json", fixtures), "utf8"));
/** With this variable, the test also writes its 3MF and GLB files, to look at them. */
const out = process.env.CLOISONNE_OUT;

function describeScene(scene: Scene): unknown[] {
  return [...scene.geometry].map(([name, mesh]: [string, Trimesh]) => ({
    name, vertices: mesh.vertices.length / 3, faces: mesh.faces.length / 3,
    arrays: digest(mesh.vertices, [mesh.vertices.length / 3, 3], "float64").slice(0, 16)
      + digest(mesh.faces, [mesh.faces.length / 3, 3], "uint32").slice(0, 16),
  }));
}

beforeAll(async () => {
  await initImageCodec();
  installMachineRegistry();
  if (out) mkdirSync(out, { recursive: true });
  for (const [from, to] of [["common/luts/", "luts"], ["cloisonne_pipeline/", "cloisonne"]]) {
    for (const file of readdirSync(new URL(from!, fixtures))) {
      const writer = await openFileWriter(`${to}/${file}`);
      writer.write(new Uint8Array(readFileSync(new URL(from + file, fixtures))));
      await writer.close();
    }
  }
});

async function convert(name: string) {
  const params = { ...base, ...cases[name].params };
  for (const key of ["image_path", "cloisonne_wire_map_path", "backing_mask_path", "piece_boundary_geometry_path"]) {
    if (params[key]) params[key] = `cloisonne/${params[key]}`;
  }
  params.lut_path = `luts/${params.lut_path}`;
  if (params.free_color_set) params.free_color_set = new Set(params.free_color_set);
  s09.name = name;
  s09.scene = null;
  return convertImageTo3d(params);
}

test("there are references for every wire source", () => {
  expect(Object.keys(cases).length).toBeGreaterThan(35);
});

test.each(Object.keys(cases))("%s", { timeout: 60_000 }, async (name) => {
  const expected = cases[name];
  if (expected.error) {
    const error: any = await convert(name).then(() => null, (reason) => reason);
    expect([error?.name, error?.message]).toEqual([expected.error[0], expected.error[2]]);
    return;
  }
  const [path, glbPath, , status] = await convert(name);
  expect(status).toBe(expected.status);
  if (!expected.file) return expect(path).toBeNull();
  const payload = await readFileBytes(path!);
  const glb = glbPath === null ? null : await readFileBytes(glbPath);
  if (out) {
    writeFileSync(`${out}/${expected.file}`, payload);
    if (glb) writeFileSync(`${out}/${name}.glb`, glb);
  }
  expect(s09.scene).toEqual(expected.scene.map(({ bounds: _bounds, volume: _volume, ...mesh }: any) => mesh));
  if (expected.file.endsWith(".zip")) {
    // The outer ZIP is written as a stream, so its header flags differ; describeOutput() leaves them out.
    const entries = expected.package.entries.map(({ name, method, package: project }: any) =>
      ({ name, method, package: project }));
    expect(await describeOutput(payload as Uint8Array<ArrayBuffer>, true)).toEqual({ entries });
  } else {
    expect(await describePackage(payload as Uint8Array<ArrayBuffer>)).toEqual(expected.package);
  }
  expect(glb && { sha256: createHash("sha256").update(glb).digest("hex"), size: glb.length })
    .toEqual(expected.glb && { sha256: expected.glb.sha256, size: expected.glb.size });
});
