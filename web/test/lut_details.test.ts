// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_details.py (the original core/lut_details on its own small LUT library, with
// upstream's assets/lut_details_aliases.json).
//
// Pass criteria, fixed before the implementation was written (level E, no exceptions):
// - normalize_lookup_token(), AliasResolver.canonicalize_manufacturer()/canonicalize_material(),
//   build_search_tokens() and canonicalize_lut_manufacturer(): the same text and lists, in the same order.
// - LutParser._is_sensitive_local_path() for every value and key: the same answer.
// - LutDetailService._compute_lab_hull(): the same points in the same order. Floats are compared exactly; -0 equals 0.
// - get_catalog(): the same groups, items, order and every field, including `display`. `revision` is not compared
//   with the reference (upstream uses time.monotonic_ns()); it must be the same digit string for every item.
// - get_lut_details() for every catalog name and three missing or broken names: every field equal (floats exactly,
//   -0 equals 0); raw_metadata as the same json.dumps(ensure_ascii=False) text (key order, 1 / 1.0); errors with the
//   same Python class and message.
// - A library whose files all fail to parse: the same RuntimeError.
// Paths are library paths ("lut-preset/..."). Not covered: the 5 second catalog cache and the file signature cache
// (they keep earlier results while files change), and paths outside the library.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { AliasResolver, normalizeLookupToken } from "../src/core/lut_details/aliases";
import { canonicalizeLutManufacturer } from "../src/core/lut_details/identity";
import { LutParser } from "../src/core/lut_details/parser";
import { LutDetailService, clearLutDetailsServiceCache, getLutDetailsService } from "../src/core/lut_details/service";
import { changeUserFiles } from "../src/engine/user_files";
import { pyJsonDumps } from "../src/lib/python_json";
import { LUTManager } from "../src/utils/lut_manager";

type Outcome<T> = { value: T } | { error: [type: string, message: string] };
interface Expected {
  aliases: {
    normalize: string[];
    manufacturer: string[];
    material: string[];
    identity: string[];
    search_tokens: string[][];
  };
  sensitive: [value: string, key: string | null, result: boolean][];
  hulls: [points: number[][], hull: number[][]][];
  catalog: { groups: { manufacturer: string; items: Record<string, unknown>[] }[] };
  details: Record<string, Outcome<{ fields: Record<string, unknown>; raw_metadata: string }>>;
  broken_catalog: Outcome<unknown>;
}

const directory = fileURLToPath(new URL("../../tests/fixtures/lut/details/", import.meta.url));
const expected = JSON.parse(readFileSync(join(directory, "expected.json"), "utf8")) as Expected;
const TOKENS = ["", "  ", "Bambu Lab", "bambu-lab", "BAMBU_LAB", " 拓竹 ", "Ａliz", "ẞtraße", "a&b/c\\d", "x\u00a0y", "pla+",
  "PLA Basic", "petg", "Ba", "unknown", "İstanbul", "ﬁ", "\u2028z"];
const ALIASES = "assets/lut_details_aliases.json";

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

async function useLibrary(root: string): Promise<void> {
  await changeUserFiles(async (changes) => {
    await changes.removeDirectory("lut-preset");
    for (const file of listFiles(join(root, "lut-preset"))) {
      await changes.write(relative(root, file).split("\\").join("/"), new Uint8Array(readFileSync(file)));
    }
  });
  LUTManager.invalidatePresetCache();
  clearLutDetailsServiceCache();
}

/** Plain JSON values: Maps become objects (in order) and -0 becomes 0, as in the reference. */
function plain(value: unknown): unknown {
  return JSON.parse(pyJsonDumps(value, { ensureAscii: false }));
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
  await useLibrary(directory);
});

it("has every reference case", () => {
  expect([expected.catalog.groups.flatMap((group) => group.items).length, Object.keys(expected.details).length,
    expected.sensitive.length, expected.hulls.length]).toEqual([25, 28, 230, 7]);
});

it("normalizes and canonicalizes names like upstream", async () => {
  const resolver = await AliasResolver.fromFile(ALIASES);
  expect(TOKENS.map(normalizeLookupToken)).toEqual(expected.aliases.normalize);
  expect(TOKENS.map((value) => resolver.canonicalizeManufacturer(value))).toEqual(expected.aliases.manufacturer);
  expect(TOKENS.map((value) => resolver.canonicalizeMaterial(value))).toEqual(expected.aliases.material);
  const identity = [];
  for (const value of [null, ...TOKENS]) identity.push(await canonicalizeLutManufacturer(value));
  expect(identity).toEqual(expected.aliases.identity);
  expect([
    resolver.buildSearchTokens({
      canonical: "Bambu Lab", rawValues: ["bambu-lab x"], aliases: resolver.aliasesForManufacturer("Bambu Lab"),
    }),
    resolver.buildSearchTokens({ canonical: "PLA", rawValues: null, aliases: resolver.aliasesForMaterial("PLA") }),
    resolver.buildSearchTokens({ canonical: "", rawValues: ["", "  "], aliases: null }),
    resolver.buildSearchTokens({ canonical: "a-b_c", rawValues: ["A B", "a&b"], aliases: ["x/y\\z", "ẞ"] }),
  ]).toEqual(expected.aliases.search_tokens);
});

it("finds the same local paths", () => {
  const parser = new LutParser();
  expect(expected.sensitive.map(([value, key]) => [value, key, parser.isSensitiveLocalPath(value, key)]))
    .toEqual(expected.sensitive);
});

it.each(expected.hulls.map((hull, index) => [index, ...hull] as const))("Lab hull %i", (_, points, hull) => {
  expect(plain(LutDetailService.computeLabHull(Float32Array.from(points.flat())))).toEqual(hull);
});

it("builds the same catalog", async () => {
  const catalog = plain(await (await getLutDetailsService()).getCatalog()) as Expected["catalog"];
  const revisions = new Set(catalog.groups.flatMap((group) => group.items.map((item) => item.revision)));
  expect(revisions.size).toBe(1);
  expect([...revisions][0]).toMatch(/^\d+$/);
  for (const group of catalog.groups) for (const item of group.items) item.revision = "<revision>";
  expect(catalog).toEqual(expected.catalog);
});

it.each(Object.entries(expected.details))("details of %s", async (name, wanted) => {
  const service = await getLutDetailsService();
  await service.getCatalog();
  expect(await attempt(async () => {
    const { raw_metadata: raw, ...fields } = await service.getLutDetails(name);
    return { fields: plain(fields), raw_metadata: pyJsonDumps(raw, { ensureAscii: false }) };
  })).toEqual(wanted);
});

it("fails like upstream when every file fails to parse", async () => {
  await useLibrary(join(directory, "broken"));
  expect(await attempt(async () => plain(await (await getLutDetailsService()).getCatalog()))).toEqual(expected.broken_catalog);
  await useLibrary(directory);
});
