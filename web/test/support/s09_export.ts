// SPDX-License-Identifier: AGPL-3.0-only
import {
  getMeshExportPartRanges, meshExportPartsAreConditional, setMeshExportPartRanges,
} from "../../src/core/mesh_export_parts.ts";
import { Scene, Trimesh } from "../../src/lib/trimesh.ts";
import { openZipFile } from "../../src/lib/zip_file.ts";
import { buildScene as buildBoxes, describePackage } from "./threemf_package.ts";

const decode = (text: string): ArrayBuffer => new Uint8Array(Buffer.from(text, "base64")).buffer;
const encode = (data: ArrayBufferView): string =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");

/** `build` of tools/oracle/gen_s09_export.py. */
export function buildScene(spec: any[]): Scene {
  const scene = new Scene();
  for (const item of spec) {
    if (!item.vertices) {
      scene.addGeometry(buildBoxes([item]).geometry.get(item.name)!, item.name);
      continue;
    }
    const mesh = new Trimesh(new Float64Array(decode(item.vertices)), new Int32Array(decode(item.faces)));
    if (item.parts) setMeshExportPartRanges(mesh, item.parts);
    scene.addGeometry(mesh, item.name);
  }
  return scene;
}

/** `describe_scene` of tools/oracle/gen_s09_export.py: the exact float64 bytes, so -0 and 0 differ.
 * Every NaN has the same bytes. */
export function describeScene(scene: Scene): any[] {
  return [...scene.geometry].map(([name, mesh]) => ({
    name,
    vertices: encode(Float64Array.from(mesh.vertices, (value) => (Number.isNaN(value) ? NaN : value))),
    faces: encode(Int32Array.from(mesh.faces)),
    metadata: { ...mesh.metadata },
    parts: getMeshExportPartRanges(mesh)
      .map((part) => [part.vertexStart, part.vertexStop, part.faceStart, part.faceStop]),
    conditional: meshExportPartsAreConditional(mesh),
  }));
}

/** `describe_output` of tools/oracle/gen_s09_export.py. */
export async function describeOutput(payload: Uint8Array<ArrayBuffer>, isZip: boolean): Promise<any> {
  if (!isZip) return describePackage(payload);
  const archive = await openZipFile(new Blob([payload]));
  const entries = [];
  for (const { name, method } of archive.entries) {
    entries.push({ name, method, package: await describePackage(await archive.read(name)) });
  }
  return { entries };
}
