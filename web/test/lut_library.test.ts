// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_library.py (the original utils/lut_manager.py on its own small LUT library).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - get_all_lut_files(), get_lut_choices(), get_lut_path() and migrated_preset_aliases(): the same names, order and
//   files (paths relative to the library, starting with "lut-preset/").
// - infer_color_mode() and load_lut_with_metadata() for every file: the same result or the same Python error
//   class and message. Arrays: the same dtype, shape and SHA-256 of their bytes (array_digest). Metadata: the same
//   JSON text of LUTMetadata.to_dict() (order of keys, 1 / 1.0).
// - infer_default_metadata(): the same JSON text.
// - A metadata text of 100,000 characters or more is compared by its SHA-256 and length. Bytes are {"$bytes": hex}.
// Not covered here: stage model JSON files. selected_db_paths outside the library and the bundled data (absolute
// or ".." paths), which upstream resolves against its working folder, are not compared.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { changeUserFiles } from "../src/engine/user_files";
import type { NpyArray } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import { LUTManager } from "../src/utils/lut_manager";

type Outcome<T> = { value: T } | { error: [type: string, message: string] };
interface Digest { dtype: string; shape: number[]; sha256: string }
interface Loaded { rgb: Digest; stacks: Digest | null; metadata: string | { sha256: string; length: number } }

const directory = fileURLToPath(new URL("../../tests/fixtures/lut/library/", import.meta.url));
const expected = JSON.parse(readFileSync(join(directory, "expected.json"), "utf8")) as {
  files: Record<string, string>;
  choices: string[];
  paths: Record<string, string | null>;
  aliases: Record<string, string>;
  loads: Record<string, { mode: Outcome<string>; load: Outcome<Loaded> }>;
  defaults: [name: string, path: string, count: number, mode: string | null, json: string][];
};

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

const DESCR: Record<string, string> = {
  bool: "|b1", uint8: "|u1", int8: "|i1", uint16: "<u2", int16: "<i2", uint32: "<u4", int32: "<i4",
  uint64: "<u8", int64: "<i8", float32: "<f4", float64: "<f8",
};

/** array_digest() of tools/oracle/oracle_common.py. */
function digest(array: NpyArray): Digest {
  const data = array.data as ArrayBufferView;
  const hash = createHash("sha256").update(`${DESCR[array.dtype]}|${array.shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
  return { dtype: DESCR[array.dtype]!, shape: array.shape, sha256: hash };
}

/** Bytes as {"$bytes": hex}, like json.dumps(..., default=...) in the generator. */
function withHexBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return new Map([["$bytes", Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")]]);
  }
  if (Array.isArray(value)) return value.map(withHexBytes);
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, withHexBytes(item)]));
  return value;
}

async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    // JavaScript errors such as TypeError have no Python name, so they never match a reference error.
    const { name, message, constructor } = error as Error;
    return { error: [constructor === TypeError ? "JavaScript TypeError" : name.replace(/^Py/, ""), message] };
  }
}

beforeAll(async () => {
  const files = listFiles(join(directory, "lut-preset"));
  await changeUserFiles(async (changes) => {
    for (const file of files) {
      await changes.write(relative(directory, file).split("\\").join("/"), new Uint8Array(readFileSync(file)));
    }
  });
  LUTManager.invalidatePresetCache();
});

it("has every reference case", () => {
  expect([Object.keys(expected.files).length, Object.keys(expected.loads).length, expected.defaults.length])
    .toEqual([53, 61, 7]);
});

it("finds the same LUT files in the same order", async () => {
  expect(Object.fromEntries(await LUTManager.getAllLutFiles())).toEqual(expected.files);
  expect([...(await LUTManager.getAllLutFiles()).keys()]).toEqual(Object.keys(expected.files));
  expect(await LUTManager.getLutChoices()).toEqual(expected.choices);
  for (const [name, path] of Object.entries(expected.paths)) expect(await LUTManager.getLutPath(name), name).toBe(path);
  expect(Object.fromEntries(await LUTManager.migratedPresetAliases())).toEqual(expected.aliases);
});

it.each(Object.entries(expected.loads))("loads %s", async (path, wanted) => {
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]*$/, "");
  expect(await attempt(() => LUTManager.inferColorMode(name, path))).toEqual(wanted.mode);
  expect(await attempt(async () => {
    const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(path);
    const text = pyJsonDumps(withHexBytes(metadata.toDict()), { ensureAscii: false });
    return {
      rgb: digest(rgb),
      stacks: stacks === null ? null : digest(stacks),
      metadata: text.length < 100_000 ? text
        : { sha256: createHash("sha256").update(text).digest("hex"), length: [...text].length },
    };
  })).toEqual(wanted.load);
});

it.each(expected.defaults)("infer_default_metadata(%j, %j, %j, %j)", (name, path, count, mode, json) => {
  expect(pyJsonDumps(LUTManager.inferDefaultMetadata(name, path, count, mode).toDict(), { ensureAscii: false }))
    .toBe(json);
});
