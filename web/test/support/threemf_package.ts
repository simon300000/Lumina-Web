// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setMachineRegistrySource } from "../../src/core/machine_registry.ts";
import { setMeshExportPartRanges } from "../../src/core/mesh_export_parts.ts";
import { decodePng } from "../../src/lib/pillow_cover_ops.ts";
import { Scene, Trimesh } from "../../src/lib/trimesh.ts";
import { openZipFile } from "../../src/lib/zip_file.ts";
import { detectWatermark } from "../../src/wasm/n3mf.ts";

const upstream = new URL("../../../upstream/", import.meta.url);

/** The registry files that the engine injects. */
export function installMachineRegistry(): void {
  const read = (path: string): string => readFileSync(new URL(`machine_registry/${path}`, upstream), "utf8");
  const index = "slicers/PrusaSlicer/3.0.0-alpha13/picker-assets.json";
  setMachineRegistrySource({ registryJson: read("registry.json"), assetIndexJson: { [index]: read(index) } });
}

/** `METADATA_DAY` of tools/oracle/threemf_common.py: the creation day in the metadata of the references. */
export const METADATA_DATE = "2026-12-02";

/** `uuid.uuid4` of tools/oracle/gen_threemf.py. */
export function fixedUuids(): { next: () => string; count: () => number } {
  let count = 0;
  return {
    next: () => {
      count += 1;
      return `00000000-0000-5234-8000-${count.toString(16).padStart(12, "0")}`;
    },
    count: () => count,
  };
}

const BOX_FACES = [
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
];

/** `build_scene` of tools/oracle/gen_threemf.py. */
export function buildScene(spec: any[]): Scene {
  const scene = new Scene();
  for (const item of spec) {
    const vertices: number[] = [];
    const faces: number[] = [];
    const ranges: [number, number, number, number][] = [];
    for (const [x0, y0, z0, x1, y1, z1] of item.boxes as number[][]) {
      const vertexCount = vertices.length / 3;
      const faceCount = faces.length / 3;
      vertices.push(
        x0!, y0!, z0!, x1!, y0!, z0!, x1!, y1!, z0!, x0!, y1!, z0!,
        x0!, y0!, z1!, x1!, y0!, z1!, x1!, y1!, z1!, x0!, y1!, z1!,
      );
      faces.push(...BOX_FACES.map((index) => index + vertexCount));
      ranges.push([vertexCount, vertexCount + 8, faceCount, faceCount + 12]);
    }
    for (const vertex of (item.unused ?? []) as number[][]) vertices.push(...vertex);
    const mesh = new Trimesh(Float64Array.from(vertices), Int32Array.from(faces), { ...item.metadata });
    if (item.parts) {
      setMeshExportPartRanges(mesh, ranges, { onlyWhenCombinedUnsafe: item.conditional ?? false });
    }
    scene.addGeometry(mesh, item.name);
  }
  return scene;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** `describe` of tools/oracle/gen_threemf.py. Reading an entry also checks its size and CRC. */
export async function describePackage(payload: Uint8Array<ArrayBuffer>): Promise<any> {
  const source = await openZipFile(new Blob([payload]));
  const view = new DataView(payload.buffer, payload.byteOffset);
  const entries: any[] = [];
  for (const info of source.entries) {
    const data = await source.read(info.name);
    const time = view.getUint16(info.headerOffset + 10, true);
    const date = view.getUint16(info.headerOffset + 12, true);
    const entry: any = {
      name: info.name,
      method: info.method,
      time: [(date >> 9) + 1980, (date >> 5) & 15, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2],
      flags: info.flags,
    };
    if (data[0] === 0x89 && data[1] === 0x50) {
      const image = decodePng(data);
      entry.png = [image.mode, image.width, image.height, sha256(image.data as Uint8Array)];
      delete entry.method;
    } else if (info.name.toLowerCase().endsWith(".3mf")) {
      entry.package = await describePackage(data);
    } else {
      entry.size = data.length;
      entry.sha256 = sha256(data);
    }
    entries.push(entry);
  }
  const watermark = await detectWatermark(payload);
  return { entries, l1: Buffer.from(watermark.payload).toString("base64"), l2: watermark.hasL2 };
}
