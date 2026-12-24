// SPDX-License-Identifier: AGPL-3.0-only
// Compares the calibration board generators of core/calibration.ts with upstream ec3df716
// (tests/fixtures/services/calibration/core.json from tools/oracle/gen_services_calibration.py).
//
// Rules (those of the reference script, fixed before the first Web run; everything is exact, class E):
// - return values: output file name, status text, previews as (mode, width, height, SHA-256 of the pixels);
// - Stats.increment calls: same keys, same order;
// - each export_scene_with_bambu_metadata call: all keyword arguments except the scene (output_path reduced to
//   its name; int and float are not told apart), and the scene: geometry and node names in order, and per
//   mesh the vertex and face counts, SHA-256 of float64 vertices and int64 faces, export part ranges (count
//   and SHA-256 of their compact JSON) and their flag, metadata name, colour of the first face;
// - each 3MF: describePackage (= threemf_common.describe): entry names, order, method, time, flags, size
//   and SHA-256 of non-PNG entries, decoded PNG pixels, L1 and L2 watermarks;
// - kit ZIPs: member names, order and method; 3MF members described as above, others by size and SHA-256;
// - 8-colour recipe JSON: size and SHA-256 of the text (taken from the returned page JSON, or from the kit
//   ZIP, which holds every JSON file the original wrote, in the original's sorted file name order);
// - number of UUIDs used; errors: type and text;
// - _resolve_backing_layers, _generate_voxel_mesh errors/results and _build_8color_preview_rgb: exact.
// UUIDs are the fixed sequence of threemf_common (restarted per case); the clock is 2026-01-02 03:04:05.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type CalibrationResult, build8colorPreviewRgb, generate5colorExtendedBatchZip, generate5colorExtendedBoard,
  generate8colorBatchZip, generate8colorBoard, generate8colorFullBatchZip, generateBwCalibrationBoard,
  generateCalibrationBoard, generateSmartBoard, generateSmartBoardRybw, generateVoxelMesh, resolveBackingLayers,
} from "../src/core/calibration.ts";
import { getMeshExportPartRanges, meshExportPartsAreConditional } from "../src/core/mesh_export_parts.ts";
import { ColorSystem } from "../src/config/color_system.ts";
import { readFileBytes } from "../src/engine/storage.ts";
import type { Image } from "../src/lib/pillow_image.ts";
import type { Scene } from "../src/lib/trimesh.ts";
import { openZipFile } from "../src/lib/zip_file.ts";
import { Stats } from "../src/utils/stats.ts";
import { METADATA_DATE, describePackage, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

const state = vi.hoisted(() => ({
  uuid4: null as null | (() => string),
  exports: [] as any[],
}));

vi.mock("../src/utils/bambu_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/bambu_3mf_writer.ts")>();
  return {
    ...original,
    exportSceneWithBambuMetadata: async (options: any) => {
      const entry: any = {
        output_name: options.outputPath,
        kwargs: {
          slot_names: [...options.slotNames],
          preview_colors: [...options.previewColors].map(([key, value]: any) => [key, [...value]]),
          material_types: [...options.materialTypes],
          settings: Object.entries(options.settings),
          color_mode: options.colorMode,
          cover_source: options.coverSource ?? null,
          printer_id: options.printerId,
          slicer: options.slicer,
          nozzle_size: options.nozzleSize,
          device_profile_id: options.deviceProfileId,
          build_plate_id: options.buildPlateId,
        },
        scene: describeScene(options.scene),
      };
      const path = await original.exportSceneWithBambuMetadata({ ...options, uuid4: state.uuid4 ?? undefined, metadataDate: METADATA_DATE });
      entry.package = await describePackage(await readFileBytes(path));
      state.exports.push(entry);
      return path;
    },
  };
});

const reference = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/services/calibration/core.json", import.meta.url), "utf8",
)) as any;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (view: ArrayBufferView): Uint8Array => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

function describeScene(scene: Scene): any {
  return {
    nodes: [...scene.nodes.keys()],
    meshes: [...scene.geometry].map(([name, mesh]) => {
      const parts = getMeshExportPartRanges(mesh)
        .map((part) => [part.vertexStart, part.vertexStop, part.faceStart, part.faceStop]);
      return {
        name,
        vertex_count: mesh.vertexCount,
        face_count: mesh.faceCount,
        vertices: sha256(bytesOf(Float64Array.from(mesh.vertices))),
        faces: sha256(bytesOf(BigInt64Array.from(mesh.faces, (value) => BigInt(value)))),
        parts: [parts.length, sha256(new TextEncoder().encode(JSON.stringify(parts)))],
        conditional: meshExportPartsAreConditional(mesh),
        metadata_name: mesh.metadata.name ?? null,
        face_color: mesh.faceCount ? [...mesh.visual.faceColors.subarray(0, 4)] : null,
      };
    }),
  };
}

const describeImage = (image: Image | null): any =>
  image === null ? null : [image.mode, image.width, image.height, sha256(bytesOf(image.data))];

async function describeZip(payload: Uint8Array<ArrayBuffer>): Promise<{ members: any[]; json: any[] }> {
  const archive = await openZipFile(new Blob([payload]));
  const members: any[] = [];
  const json: any[] = [];
  for (const info of archive.entries) {
    const data = await archive.read(info.name);
    const member: any = { name: info.name, method: info.method };
    if (info.name.toLowerCase().endsWith(".3mf")) {
      member.package = await describePackage(data as Uint8Array<ArrayBuffer>);
    } else {
      member.size = data.length;
      member.sha256 = sha256(data);
      if (info.name.endsWith(".json")) json.push({ name: info.name, size: data.length, sha256: member.sha256 });
    }
    members.push(member);
  }
  json.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { members, json };
}

const DEVICE_KEYS: Record<string, string> = {
  printer_id: "printerId", slicer: "slicer", nozzle_size: "nozzleSize", device_profile_id: "deviceProfileId",
  build_plate_id: "buildPlateId",
};
const device = (kwargs: Record<string, unknown>): any =>
  Object.fromEntries(Object.entries(kwargs).filter(([key]) => key in DEVICE_KEYS).map(([key, value]) => [
    DEVICE_KEYS[key], value,
  ]));

type Call = (args: any[], kwargs: any) => Promise<CalibrationResult & { json?: any }>;
const CALLS: Record<string, Call> = {
  generate_bw_calibration_board: (a, kw) =>
    generateBwCalibrationBoard(a[0] ?? 5.0, a[1] ?? 0.8, a[2] ?? "White", a[3] ?? null, device(kw)),
  generate_calibration_board: (a, kw) => generateCalibrationBoard(a[0], a[1], a[2], a[3], a[4] ?? null, device(kw)),
  generate_smart_board: (a, kw) => generateSmartBoard(a[0] ?? 5.0, a[1] ?? 0.8, {
    backingThicknessMm: kw.backing_thickness_mm ?? null, ...device(kw),
  }),
  generate_smart_board_rybw: (a, kw) => generateSmartBoardRybw(a[0], a[1], a[2] ?? null, device(kw)),
  generate_8color_board: (a, kw) => generate8colorBoard(a[0], a[1], a[2], a[3] ?? null, device(kw)),
  generate_8color_batch_zip: (a, kw) => generate8colorBatchZip(a[0], a[1], a[2] ?? null, device(kw)),
  generate_8color_full_batch_zip: (a, kw) => generate8colorFullBatchZip(a[0], a[1], a[2] ?? null, device(kw)),
  generate_5color_extended_board: (a, kw) =>
    generate5colorExtendedBoard(a[0], a[1], a[2], a[3] ?? null, device(kw)),
  generate_5color_extended_batch_zip: (a, kw) =>
    generate5colorExtendedBatchZip(a[0], a[1], a[2] ?? null, device(kw)),
};

const statsCalls: string[] = [];

beforeAll(() => {
  installMachineRegistry();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
  vi.spyOn(Stats, "increment").mockImplementation(async (key: string) => {
    statsCalls.push(key);
    return 1;
  });
});

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("calibration generators match upstream", () => {
  for (const item of reference.cases) {
    it(item.name, async () => {
      statsCalls.length = 0;
      state.exports = [];
      const uuids = fixedUuids();
      state.uuid4 = uuids.next;
      const actual: any = {};
      try {
        const result = await CALLS[item.function]!(item.args, item.kwargs);
        const [output, previews, status] = result;
        actual.output_name = output === null ? null : output.filename;
        actual.previews = previews === null ? null : previews.map(describeImage);
        actual.status = status;
        actual.recipe_json = [];
        if (output !== null && output.filename.endsWith(".zip")) {
          const { members, json } = await describeZip(await readFileBytes(output.path));
          actual.zip = members;
          actual.recipe_json = json;
        }
        if (result.json) {
          const data = await readFileBytes(result.json.path);
          actual.recipe_json = [{ name: result.json.filename, size: data.length, sha256: sha256(data) }];
        }
      } catch (error) {
        actual.error = { type: (error as Error).name, message: (error as Error).message };
      } finally {
        state.uuid4 = null;
      }
      actual.uuid_count = uuids.count();
      actual.stats = [...statsCalls];

      expect(actual.error ?? null).toEqual(item.error ?? null);
      expect(actual.stats).toEqual(item.stats);
      expect(state.exports.length).toBe(item.exports.length);
      item.exports.forEach((expected: any, index: number) => {
        const got = state.exports[index];
        expect(got.output_name, `export ${index}`).toBe(expected.output_name);
        expect(got.kwargs, `export ${index} kwargs`).toEqual(Object.fromEntries(
          Object.entries(expected.kwargs).map(([key, value]) => [key, value]),
        ));
        expect(got.scene, `export ${index} scene`).toEqual(expected.scene);
        expect(got.package, `export ${index} 3MF`).toEqual(expected.package);
      });
      expect(actual.output_name).toBe(item.output_name);
      expect(actual.status).toBe(item.status);
      expect(actual.previews).toEqual(item.previews);
      if (item.zip) expect(actual.zip).toEqual(item.zip);
      expect(actual.recipe_json).toEqual(item.recipe_json);
      expect(actual.uuid_count).toBe(item.uuid_count);
    }, 600_000);
  }
});

describe("calibration helpers match upstream", () => {
  it("_resolve_backing_layers", () => {
    for (const [value, expected] of reference.backing_layers) expect(resolveBackingLayers(value), String(value)).toBe(expected);
  });

  it("_generate_voxel_mesh", () => {
    for (const item of reference.voxel_mesh) {
      const size = item.shape.reduce((a: number, b: number) => a * b, 1);
      const volume = { data: new Uint8Array(size), shape: item.shape, dtype: "int64" };
      let outcome: any;
      try {
        const mesh = generateVoxelMesh(volume, 0, item.grid[0], item.grid[1]);
        outcome = { result: mesh === null ? null : [mesh.vertexCount, mesh.faceCount] };
      } catch (error) {
        outcome = { error: { type: (error as Error).name, message: (error as Error).message } };
      }
      expect(outcome).toEqual(item.error ? { error: item.error } : { result: item.result });
    }
  });

  it("_build_8color_preview_rgb", () => {
    const { stacks, rgb, empty_shape: emptyShape } = reference.preview_rgb;
    expect([...build8colorPreviewRgb(stacks, ColorSystem.EIGHT_COLOR.preview)]).toEqual(rgb.flat());
    expect([build8colorPreviewRgb([], {}).length / 3, 3]).toEqual(emptyShape);
  });
});
