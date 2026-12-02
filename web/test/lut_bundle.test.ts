// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_bundle.py (the original select_native_db_paths_for_mode() and
// LUTManager.load_native_bundle_exact_lookup(), on the bundled ColorDBs of upstream and two library files).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - select_native_db_paths_for_mode(): the same paths in the same order, or the same error.
// - load_native_bundle_exact_lookup(): None in the same cases; otherwise the same RGB (uint8) and recipes (int32),
//   compared by array_digest, with the same shape.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { LUTMetadata } from "../src/config/lut_metadata";
import { selectNativeDbPathsForMode } from "../src/core/native_reference";
import { changeUserFiles } from "../src/engine/user_files";
import type { NpyArray } from "../src/lib/npy";
import { LUTManager } from "../src/utils/lut_manager";

type Outcome<T = unknown> = { value: T } | { error: [type: string, message: string] };

const fixtures = fileURLToPath(new URL("../../tests/fixtures/lut/", import.meta.url));
const expected = JSON.parse(readFileSync(join(fixtures, "bundle.json"), "utf8")) as {
  keys: string[];
  select: [keys: string, mode: [number, number, string | null], result: Outcome<string[]>][];
  lookups: [keys: string, explicit: boolean, paths: string[], mode: [number, number, string | null], result: Outcome][];
};
const DBS = "assets/native_sources/ChromaPrint3D/data/dbs/PLA/BambuLab";
const ALL = ["CMYW_008_5L.json", "RYBWCMKG_004_10L_001.json", "RYBWCMKG_008_5L_001.json", "RYBW_008_5L.json"]
  .map((name) => `${DBS}/${name}`)
  .concat(["lut-preset/Custom/keyed_count.json", "lut-preset/Custom/none.json", "lut-preset/Custom/keyed.json"]);
const KEY_SETS: Record<string, string[] | null> = {
  all: expected.keys, four: expected.keys.slice(0, 4), none: null, other: ["White|PLA Basic", "Cyan|x"],
};

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

const DESCR: Record<string, string> = { uint8: "|u1", int32: "<i4", int64: "<i8" };

/** array_digest() of tools/oracle/oracle_common.py. */
function digest(array: NpyArray): string {
  const data = array.data as ArrayBufferView;
  return createHash("sha256").update(`${DESCR[array.dtype]}|${array.shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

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
});

it("has every reference case", () => {
  expect([expected.select.length, expected.lookups.length]).toEqual([32, 97]);
});

it("selects the same ColorDBs", async () => {
  for (const [keysName, [layers, height, order], wanted] of expected.select) {
    const result = await attempt(() => selectNativeDbPathsForMode(ALL, layers, height, KEY_SETS[keysName]!, order));
    expect(result, JSON.stringify([keysName, layers, height, order])).toEqual(wanted);
  }
});

it.each(expected.lookups.map((item, index) => [index, item] as const))("exact lookup %i", async (_index, item) => {
  const [keysName, explicit, paths, [layers, height, order], wanted] = item;
  const extensions = new Map<string, unknown>(keysName === "empty" ? [] : [
    ["native_db_paths", paths], ["native_db_subset_explicit", explicit],
    ...(KEY_SETS[keysName] ? [["native_channel_keys", KEY_SETS[keysName]] as [string, unknown]] : []),
  ]);
  const metadata = keysName === "empty"
    ? new LUTMetadata()
    : new LUTMetadata({ extensions, base_channel_idx: 2, layer_order: "Bottom2Top" });
  const result = await attempt(async () => {
    const found = await LUTManager.loadNativeBundleExactLookup(metadata, layers, height, order);
    return found === null ? null : [digest(found.rgb), digest(found.stacks), found.stacks.shape];
  });
  expect(result).toEqual(wanted);
});
