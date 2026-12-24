// SPDX-License-Identifier: AGPL-3.0-only
// Shared by five_color_combination.test.ts and five_color_router.test.ts (reference: tools/oracle/gen_five_color.py).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { changeUserFiles } from "../../src/engine/user_files.ts";
import type { NpyArray } from "../../src/lib/npy.ts";
import { PyFloat } from "../../src/lib/python_json.ts";
import type { Scene } from "../../src/lib/trimesh.ts";
import { LUTManager } from "../../src/utils/lut_manager.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const upstream = new URL("../../../upstream/", import.meta.url);

export const expected = JSON.parse(
  gunzipSync(readFileSync(new URL("five_color/expected.json.gz", fixtures))).toString("utf8"),
) as any;

/** Write the reference LUT library to the user files. */
export async function installLibrary(): Promise<void> {
  await changeUserFiles(async (changes) => {
    for (const [path, source] of Object.entries(expected.library as Record<string, string>)) {
      const [kind, relative] = source.split(/:(.*)/s) as [string, string];
      const bytes = readFileSync(new URL(relative, kind === "upstream" ? upstream : fixtures));
      await changes.write(path, new Uint8Array(bytes));
    }
  });
  LUTManager.invalidatePresetCache();
}

const DTYPES: Record<string, NpyArray["dtype"]> = {
  "|b1": "bool", "|u1": "uint8", "|i1": "int8", "<u2": "uint16", "<i2": "int16", "<u4": "uint32", "<i4": "int32",
  "<u8": "uint64", "<i8": "int64", "<f4": "float32", "<f8": "float64",
};
const DESCR = Object.fromEntries(Object.entries(DTYPES).map(([descr, dtype]) => [dtype, descr]));

/** `make_array` of the generator. */
export function makeArray(spec: { dtype: string; shape: number[]; data?: unknown[]; zeros?: boolean }): NpyArray {
  const size = spec.shape.reduce((a, b) => a * b, 1);
  if (spec.dtype.startsWith("<U")) return { dtype: "str", shape: spec.shape, data: spec.data as string[] };
  const dtype = DTYPES[spec.dtype];
  if (dtype === undefined) throw new Error(`unsupported dtype ${spec.dtype}`);
  const values = spec.zeros ? new Array<number>(size).fill(0) : (spec.data as (number | boolean)[]);
  const numbers = values.map(Number);
  const data = (() => {
    switch (dtype) {
      case "bool": case "uint8": return Uint8Array.from(numbers);
      case "int8": return Int8Array.from(numbers);
      case "uint16": return Uint16Array.from(numbers);
      case "int16": return Int16Array.from(numbers);
      case "uint32": return Uint32Array.from(numbers);
      case "int32": return Int32Array.from(numbers);
      case "uint64": return BigUint64Array.from(numbers, (v) => BigInt(v));
      case "int64": return BigInt64Array.from(numbers, (v) => BigInt(v));
      case "float32": return Float32Array.from(numbers);
      default: return Float64Array.from(numbers);
    }
  })();
  return { dtype, shape: spec.shape, data } as NpyArray;
}

/** array_digest() of tools/oracle/oracle_common.py for numeric arrays. */
export function digest(array: NpyArray): string {
  const data = array.data as ArrayBufferView;
  return createHash("sha256").update(`${DESCR[array.dtype]}|${array.shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

/** `pyval` of the generator. */
export function pyval(value: unknown): unknown {
  if (typeof value === "boolean") return { bool: value };
  if (value instanceof PyFloat) return { float: value.value };
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(pyval);
  return value;
}

const encode = (data: ArrayBufferView): string =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");

/** `describe_scene` of the generator. */
export function describeScene(scene: Scene): any[] {
  return [...scene.geometry].map(([name, mesh]) => {
    const colors = mesh.visual.faceColors;
    const unique = new Map<string, number[]>();
    for (let i = 0; i < colors.length; i += 4) {
      const row = Array.from(colors.subarray(i, i + 4));
      unique.set(row.join(","), row);
    }
    const rows = [...unique.values()].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]! || a[3]! - b[3]!);
    return {
      name,
      vertices: encode(Float64Array.from(mesh.vertices)),
      faces: encode(Int32Array.from(mesh.faces)),
      face_colors: rows,
      metadata: Object.fromEntries(Object.entries(mesh.metadata)
        .filter(([, value]) => typeof value === "string" || typeof value === "number")),
    };
  });
}

export const maskTimestamp = (text: string): string =>
  text.replace(/RecipeSwatch_(\d+)x_\d{8}_\d{6}\.3mf/g, "RecipeSwatch_$1x_<timestamp>.3mf");

/** The exporter options in the keyword names of the original call (without the scene). */
export function exporterKwargs(options: any): Record<string, unknown> {
  return {
    output_path: `<models>/${maskTimestamp(options.outputPath)}`,
    slot_names: options.slotNames,
    material_types: Object.fromEntries(options.materialTypes),
    preview_colors: Object.fromEntries([...options.previewColors].map(([key, value]) => [String(key), [...value]])),
    settings: options.settings,
    color_mode: options.colorMode,
    printer_id: options.printerId,
    slicer: options.slicer,
    nozzle_size: options.nozzleSize,
    device_profile_id: options.deviceProfileId,
    build_plate_id: options.buildPlateId,
    cover_source: options.coverSource,
    ...(options.faceOrientation === undefined ? {} : { face_orientation: options.faceOrientation }),
  };
}

export const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
