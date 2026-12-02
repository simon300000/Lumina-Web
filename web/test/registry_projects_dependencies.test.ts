// SPDX-License-Identifier: AGPL-3.0-only
// core/projects/dependencies.py @ ec3df716 against references made by the original
// (tools/oracle/gen_registry_projects.py → tests/fixtures/registry_projects/dependencies.json).
//
// Pass criteria, fixed before the Web results were seen:
// - validate_npz_budget(): accepted or rejected exactly as the original, with the same error class and text.
// - pack_lut_source(): the same members in the same order and method; the data of every member except lut.npz is
//   identical; lut.npz holds the same arrays (dtype, shape, bytes) and the same metadata_json text. Unpacking the
//   result and loading it gives the same arrays and metadata; the runtime LUT (load_lut) has identical lut_rgb,
//   ref_stacks and layer_order, or the same error.
// - unpack_lut_source(): the same accepted/rejected outcome with the same error class and text (paths written
//   relative to the owned directory as `<root>/…`); accepted sources give identical arrays, the same metadata text
//   (rebound dependencies as `<root>/dependencies/…`), the same files and identical bytes of every written file
//   except lut.npz.
// ZIP and NPZ bytes are not compared (zipfile stores the current time).
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { TempDirectory } from "../src/core/projects/temp_directory";
import { packLutSource, unpackLutSource, validateNpzBudget } from "../src/core/projects/dependencies";
import { lutMsgpackDumps, lutMsgpackLoads } from "../src/core/lut_payload";
import { loadLut } from "../src/core/pipeline/processing_ops/lut_loader";
import { readFileBytes, writeFile } from "../src/engine/storage";
import { changeUserFiles } from "../src/engine/user_files";
import { type NpyArray, loadNpz } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import { ZipReader } from "../src/lib/zip";
import { LUTManager } from "../src/utils/lut_manager";
import { type OpenCV, loadOpenCV } from "../src/wasm/opencv";

const ROOT = new URL("../../tests/fixtures/registry_projects/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("dependencies.json", ROOT), "utf8"));
const bytes = (name: string) => new Uint8Array(readFileSync(new URL(name, ROOT)));
const b64 = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");

const DTYPES: Record<string, string> = {
  bool: "|b1", uint8: "|u1", int8: "|i1", uint16: "<u2", int16: "<i2", uint32: "<u4", int32: "<i4", uint64: "<u8",
  int64: "<i8", float32: "<f4", float64: "<f8",
};

function record(array: NpyArray) {
  const data = array.data as unknown as Uint8Array;
  return { dtype: DTYPES[array.dtype], shape: array.shape, data: b64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) };
}

function describeNpz(data: Uint8Array) {
  const npz = loadNpz(data);
  const out: Record<string, unknown> = {};
  for (const key of npz.files) {
    const value = npz.get(key);
    out[key] = value.dtype === "str" ? (value.data as string[])[0] : record(value);
  }
  return out;
}

function describePackage(data: Uint8Array) {
  const archive = new ZipReader(data);
  return archive.entries.map((entry) => {
    const content = archive.read(entry);
    return entry.name.endsWith(".npz")
      ? { name: entry.name, compress_type: entry.method, npz: describeNpz(content) }
      : { name: entry.name, compress_type: entry.method, data: b64(content) };
  });
}

/** Storage paths of the directory, written as the reference writes paths below its root. */
function relative(value: unknown, directory: TempDirectory): unknown {
  if (typeof value === "string") {
    const name = directory.relativeName(value);
    return name === null ? value : `<root>/${name}`;
  }
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, relative(v, directory)]));
  if (Array.isArray(value)) return value.map((item) => relative(item, directory));
  return value;
}

async function describeLut(path: string, directory: TempDirectory) {
  const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(path);
  return {
    path: relative(path, directory),
    rgb: record(rgb),
    stacks: stacks === null ? null : record(stacks),
    metadata: pyJsonDumps(relative(metadata.toDict(), directory), { ensureAscii: false }),
  };
}

function errorOf(error: unknown, directory: TempDirectory | null = null) {
  if (!(error instanceof Error)) throw error;
  let message = error.message;
  if (directory) message = message.replace(/[\w.-]+\/[\w.-]+/g, (path) => String(relative(path, directory)));
  return { error: error.name, message };
}

let cv: OpenCV;
beforeAll(async () => {
  cv = await loadOpenCV();
});

describe("validate_npz_budget", () => {
  for (const item of fixture.budget) {
    test(item.name, () => {
      let actual: unknown = { ok: true };
      try {
        validateNpzBudget(bytes(item.file));
      } catch (error) {
        actual = errorOf(error);
      }
      expect(actual).toEqual(item.ok ? { ok: true } : { error: item.error, message: item.message });
    });
  }
});

async function packSource(name: string): Promise<string> {
  if (name === "classic_32" || name === "classic_1024") return writeFile(bytes(`lut/${name}.npy`), ".npy");
  if (name === "merged_npz") {
    // The reference wrote this with LUTManager.save_npz_with_metadata; the same file is written here.
    return writeMergedSource();
  }
  if (name === "native_model") {
    const db = await writeFile(bytes("lut/native_db.json"), ".json");
    const model = lutMsgpackLoads(bytes("lut/native_model_without_db.msgpack")) as Map<string, unknown>;
    model.set("selected_db_paths", [db]);
    // The model's name is its colour mode, so it is saved as "model.msgpack" like the reference.
    const path = "lut-preset/Custom/model.msgpack";
    await changeUserFiles((files) => files.write(path, lutMsgpackDumps(model)));
    return path;
  }
  return `${"0".repeat(8)}/absent.npz`;
}

async function writeMergedSource(): Promise<string> {
  const { LUTMetadata, paletteEntry } = await import("../src/config/lut_metadata");
  const metadata = new LUTMetadata({
    palette: [paletteEntry({ color: "青", material: "PETG" }), paletteEntry({ color: "暖白", material: "PETG" })],
    base_channel_idx: 1, layer_order: "Bottom2Top", color_mode: "Merged", max_color_layers: 5,
  });
  metadata.extensions = new Map<string, unknown>([
    ["source_references", ["x"]], ["note_path", "/somewhere/else"],
    ["kept", new Map<string, unknown>([["path_hint", 1], ["v", 2]])],
  ]) as typeof metadata.extensions;
  return LUTManager.saveNpzWithMetadata(
    "source.npz",
    { dtype: "uint8", shape: [2, 3], data: Uint8Array.from([20, 120, 220, 250, 240, 230]) },
    { dtype: "int32", shape: [2, 5], data: Int32Array.from([0, 1, 0, 1, 0, 1, 1, 1, 1, 1]) },
    metadata,
  );
}

describe("pack_lut_source", () => {
  for (const item of fixture.pack) {
    test(item.name, async () => {
      const source = await packSource(item.name);
      let data: Uint8Array;
      try {
        data = await packLutSource(source);
      } catch (error) {
        expect(errorOf(error)).toEqual({ error: item.error, message: item.message });
        return;
      }
      expect(item.error).toBeUndefined();
      expect(describePackage(data)).toEqual(item.members);
      const directory = TempDirectory.create("restored");
      const path = await unpackLutSource(data, directory);
      expect(await describeLut(path, directory)).toEqual(item.unpacked);
      expect(await directory.names()).toEqual(item.unpacked_files);
      if (item.runtime) {
        let runtime: unknown;
        try {
          const lut = await loadLut(cv, path, item.runtime.color_mode);
          runtime = {
            color_mode: item.runtime.color_mode, lut_rgb: record(lut.lut_rgb), ref_stacks: record(lut.ref_stacks),
            layer_order: lut.layer_order,
          };
        } catch (error) {
          runtime = { color_mode: item.runtime.color_mode, ...errorOf(error, directory) };
        }
        const { cause: _cause, ...expected } = item.runtime;
        expect(runtime).toEqual(expected);
      }
    });
  }
});

describe("unpack_lut_source", () => {
  for (const item of fixture.unpack) {
    test(item.name, async () => {
      const directory = TempDirectory.create("import");
      let actual: unknown;
      try {
        const path = await unpackLutSource(bytes(item.file), directory);
        const written: Record<string, string> = {};
        for (const name of await directory.names()) {
          if (!name.endsWith(".npz")) written[name] = b64(await readFileBytes(directory.path(name)));
        }
        actual = { result: await describeLut(path, directory), files: await directory.names(), written };
      } catch (error) {
        actual = errorOf(error, directory);
      }
      expect(actual).toEqual(item.error
        ? { error: item.error, message: item.message.replace("<work>/unpack/" + item.name, "<root>") }
        : { result: item.result, files: item.files, written: item.written });
    });
  }
});
