// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_sources.py (the original LUTManager.get_source_catalog() and
// resolve_source_selection() on the LUT library fixtures and the bundled data of upstream).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - get_source_catalog(): the same groups, items, names, colour modes, paths and native brand data, in order.
// - resolve_source_selection(): the same error, or the same display name and kind of path (a library or bundled
//   path, or a new temporary file); loading the returned file gives the same RGB, recipes and metadata. Temporary
//   paths have random names on both sides, so they are written as "<temp>".
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { changeUserFiles } from "../src/engine/user_files";
import type { NpyArray } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import { LUTManager } from "../src/utils/lut_manager";

type Outcome<T = unknown> = { value: T } | { error: [type: string, message: string] };

const fixtures = fileURLToPath(new URL("../../tests/fixtures/lut/", import.meta.url));
const expected = JSON.parse(readFileSync(join(fixtures, "sources.json"), "utf8")) as {
  catalog: unknown;
  results: [selection: Record<string, unknown>, result: Outcome][];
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
function digest(array: NpyArray): string {
  const data = array.data as ArrayBufferView;
  return createHash("sha256").update(`${DESCR[array.dtype]}|${array.shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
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

const isTemporary = (path: string) => !path.startsWith("lut-preset/") && !path.startsWith("assets/");

async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    const { name, message, constructor } = error as Error;
    return { error: [constructor === TypeError ? "JavaScript TypeError" : name.replace(/^Py/, ""), message] };
  }
}

beforeAll(async () => {
  const root = join(fixtures, "library");
  await changeUserFiles(async (changes) => {
    for (const file of listFiles(join(root, "lut-preset"))) {
      await changes.write(relative(root, file).split("\\").join("/"), new Uint8Array(readFileSync(file)));
    }
  });
  LUTManager.invalidatePresetCache();
});

it("has every reference case", () => {
  expect(expected.results.length).toBe(19);
});

it("builds the same source catalog", async () => {
  expect(JSON.parse(pyJsonDumps(await LUTManager.getSourceCatalog()))).toEqual(expected.catalog);
});

it.each(expected.results.map((item, index) => [index, item] as const))("resolves selection %i", async (_index, item) => {
  const [selection, wanted] = item;
  const result = await attempt(async () => {
    const [path, name] = await LUTManager.resolveSourceSelection(selection);
    const temporary = isTemporary(path);
    const { rgb, stacks, metadata } = await LUTManager.loadLutWithMetadata(path);
    let text = pyJsonDumps(withHexBytes(metadata.toDict()), { ensureAscii: false });
    if (temporary) text = text.split(path).join("<temp>");
    return {
      path: temporary ? "<temp>" : path,
      name,
      temporary,
      load: {
        suffix: path.slice(path.lastIndexOf(".")),
        rgb: digest(rgb),
        stacks: stacks === null ? null : digest(stacks),
        metadata: text.length < 100_000 ? text
          : { sha256: createHash("sha256").update(text).digest("hex"), length: [...text].length },
      },
    };
  });
  expect(result).toEqual(wanted);
});
