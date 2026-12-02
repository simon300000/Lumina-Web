// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_lut_merger.py (the original core/lut_merger.py on formula inputs and on the LUT library
// fixtures), in tests/fixtures/lut/merger/expected.json.
//
// Pass criteria, fixed before the implementation was written:
// - Level E for everything: modes, counts, errors (registered class and message), RGB and recipe arrays (dtype, shape,
//   values or SHA-256 of dtype|shape|bytes), the order of entries, merge statistics, exact and Delta-E duplicates
//   (which colours are kept), warnings, merged metadata (JSON text), entry sources, palettes, remaps, saved files.
// - One tolerance: Delta E 2000 values that the original rounds to 6 decimals (compare_luts_by_recipe: delta_e00 of
//   each item and mean/median/p95/max) may differ by at most 1e-6, one step of that rounding, because the shared
//   Delta E is checked to 1e-9 (tolerances.json "delta_e00"). The order of worst_diffs is still E.
// Paths: the original read "<library>/lut-preset/..."; here the library is in user files with the same paths, and
// written files go to "lut-preset/Custom/merger/".
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { LUTMetadata } from "../src/config/lut_metadata";
import {
  LUTMerger, MODE_MAX_MATERIAL, MODE_PRIORITY, SIZE_TO_MODE, detectModeBySize,
} from "../src/core/lut_merger";
import { lutJsonLoads } from "../src/core/lut_payload";
import { serializeError } from "../src/engine/errors";
import { changeUserFiles, readUserFileBytes } from "../src/engine/user_files";
import { type NpyArray, type NpzFile, npLoad } from "../src/lib/npy";
import { pyJsonDumps } from "../src/lib/python_json";
import { LUTManager } from "../src/utils/lut_manager";

const fixtures = fileURLToPath(new URL("../../tests/fixtures/lut/", import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expected = JSON.parse(readFileSync(join(fixtures, "merger", "expected.json"), "utf8")) as Record<string, any>;

interface Spec {
  dtype: string;
  shape: number[];
  data: number[];
}
type Outcome = { value: unknown } | { error: [string, string] };

const TYPED: Record<string, (values: number[]) => NpyArray["data"]> = {
  uint8: (v) => Uint8Array.from(v),
  uint16: (v) => Uint16Array.from(v),
  int16: (v) => Int16Array.from(v),
  int32: (v) => Int32Array.from(v),
  int64: (v) => BigInt64Array.from(v, (x) => BigInt(x)),
  float64: (v) => Float64Array.from(v),
};

function fromSpec(spec: Spec): NpyArray;
function fromSpec(spec: Spec | null): NpyArray | null;
function fromSpec(spec: Spec | null): NpyArray | null {
  if (spec === null) return null;
  return { dtype: spec.dtype, shape: spec.shape, data: TYPED[spec.dtype]!(spec.data) } as NpyArray;
}

const DESCR: Record<string, string> = {
  bool: "|b1", uint8: "|u1", int8: "|i1", uint16: "<u2", int16: "<i2", uint32: "<u4", int32: "<i4",
  uint64: "<u8", int64: "<i8", float32: "<f4", float64: "<f8",
};

function spec(array: NpyArray): Spec {
  return { dtype: array.dtype, shape: [...array.shape], data: Array.from(array.data as ArrayLike<number | bigint>, Number) };
}

/** summary() of the generator: the array for up to 60 values, otherwise its digest. */
function summary(array: NpyArray | null): unknown {
  if (array === null) return null;
  const size = array.shape.reduce((a, b) => a * b, 1);
  if (size <= 60) return spec(array);
  const data = array.data as ArrayBufferView;
  const digest = createHash("sha256").update(`${DESCR[array.dtype]}|${array.shape.join(",")}|`)
    .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
  return { dtype: array.dtype, shape: [...array.shape], digest };
}

async function attempt(run: () => unknown): Promise<Outcome> {
  try {
    return { value: await run() };
  } catch (error) {
    const { registered, message } = serializeError(error);
    return { error: [registered ?? `JavaScript ${(error as Error).name}`, message] };
  }
}

const meta = (name: string) => LUTMetadata.fromDict(lutJsonLoads(JSON.stringify(expected.metadata[name])));
const metaText = (metadata: LUTMetadata | null) =>
  metadata === null ? null : pyJsonDumps(metadata.toDict(), { ensureAscii: false });
const lib = (name: string) => `lut-preset/${name}`;

function listFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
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

const DELTA_KEYS = new Set(["delta_e00", "mean_delta_e00", "median_delta_e00", "p95_delta_e00", "max_delta_e00"]);

/** Plain JSON data, with Delta E values within 1e-6 of the reference replaced by the reference value. */
function alignDeltas(actual: unknown, wanted: unknown): unknown {
  const plain = JSON.parse(JSON.stringify(actual));
  const walk = (a: any, w: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (a === null || w === null || typeof a !== "object" || typeof w !== "object") return;
    for (const key of Object.keys(a)) {
      if (DELTA_KEYS.has(key) && typeof a[key] === "number" && typeof w[key] === "number"
        && Math.abs(a[key] - w[key]) <= 1e-6 + 1e-12) a[key] = w[key];
      else walk(a[key], w[key]);
    }
  };
  walk(plain, wanted);
  return plain;
}

describe("module tables", () => {
  it("has the same constants", () => {
    const c = expected.constants;
    expect([...SIZE_TO_MODE].sort(([a], [b]) => a - b)).toEqual(c.size_to_mode);
    expect([...MODE_PRIORITY]).toEqual(c.mode_priority);
    expect([...MODE_MAX_MATERIAL]).toEqual(c.mode_max_material);
    expect(c.detect_by_size.map(([n]: [number]) => [n, detectModeBySize(n)])).toEqual(c.detect_by_size);
    expect(LUTMerger.recipeLabelsFromKey([-1, 0, 7, 8, -2, 3])).toEqual(expected.labels);
  });
});

describe("detect_color_mode", () => {
  it.each(expected.detect as [string, Outcome][])("%s", async (name, wanted) => {
    expect(await attempt(async () => [...(await LUTMerger.detectColorMode(lib(name)))])).toEqual(wanted);
  });
});

describe("load_lut_with_stacks", () => {
  it.each((expected.load as [[string, string], Outcome][]).map(([c, r]) => [`${c[0]} as ${c[1]}`, c, r] as const))(
    "%s", async (_label, [name, mode], wanted) => {
      expect(await attempt(async () => {
        const [rgb, stacks] = await LUTMerger.loadLutWithStacks(lib(name), mode);
        return { rgb: summary(rgb), stacks: summary(stacks) };
      })).toEqual(wanted);
    },
  );
});

describe("_rebuild_stacks_from_index", () => {
  it.each((expected.rebuild as [[Spec, number, string, string | null], Outcome][]).map((item, i) => [i, ...item] as const))(
    "case %i", async (_i, [rgb, count, mode, path], wanted) => {
      expect(await attempt(async () => {
        const [outRgb, stacks] = await LUTMerger.rebuildStacksFromIndex(fromSpec(rgb), count, mode, path);
        return { rgb: summary(outRgb), stacks: summary(stacks) };
      })).toEqual(wanted);
    },
  );
});

describe("simple checks", () => {
  it("validate_compatibility", () => {
    const results = (expected.compat as [string[], unknown][]).map(([modes]) => [modes, [...LUTMerger.validateCompatibility(modes)]]);
    expect(results).toEqual(expected.compat);
  });

  it("validate_print_params", () => {
    const results = (expected.print_params as [string[], unknown][])
      .map(([names]) => [names, [...LUTMerger.validatePrintParams(names.map(meta))]]);
    expect(results).toEqual(expected.print_params);
  });

  it.each((expected.normalize as [[Spec | null, string, string | null, string | null], Outcome][]).map((item, i) => [i, ...item] as const))(
    "normalize_stacks_for_compare %i", async (_i, [stacks, mode, path, metadata], wanted) => {
      expect(await attempt(() => spec(LUTMerger.normalizeStacksForCompare(
        fromSpec(stacks), mode, path, metadata === null ? null : meta(metadata),
      )))).toEqual(wanted);
    },
  );
});

describe("compare_luts_by_recipe", () => {
  it.each((expected.compare as [[Spec, Spec, Spec, Spec, number], Outcome][]).map((item, i) => [i, ...item] as const))(
    "case %i", async (_i, [rgbA, stacksA, rgbB, stacksB, topN], wanted) => {
      const result = await attempt(() =>
        LUTMerger.compareLutsByRecipe(fromSpec(rgbA), fromSpec(stacksA), fromSpec(rgbB), fromSpec(stacksB), topN));
      expect(alignDeltas(result, wanted)).toEqual(wanted);
    },
  );

  it.each(expected.compare_files as [[string, string], Outcome][])("library %s", async ([nameA, nameB], wanted) => {
    const result = await attempt(async () => {
      const loaded = [];
      for (const name of [nameA, nameB]) {
        const [mode] = await LUTMerger.detectColorMode(lib(name));
        const [rgb, stacks] = await LUTMerger.loadLutWithStacks(lib(name), mode as string);
        const { metadata } = await LUTManager.loadLutWithMetadata(lib(name));
        loaded.push([rgb, LUTMerger.normalizeStacksForCompare(stacks, mode as string, lib(name), metadata)] as const);
      }
      return LUTMerger.compareLutsByRecipe(loaded[0]![0], loaded[0]![1], loaded[1]![0], loaded[1]![1], 10);
    });
    expect(alignDeltas(result, wanted)).toEqual(wanted);
  });
});

describe("palettes", () => {
  it("merge_palettes", () => {
    const results = (expected.palettes as [[string[], number[]], unknown][]).map(([[names, priorities]]) => [
      [names, priorities],
      LUTMerger.mergePalettes(names.map(meta), priorities).map((e) => [e.color, e.material, e.hex_color, e.color_name]),
    ]);
    expect(results).toEqual(expected.palettes);
  });

  it("build_channel_remap_by_name", () => {
    const results = (expected.remaps as [[string, string], unknown][]).map(([[a, b]]) => [
      [a, b], [...LUTMerger.buildChannelRemapByName(meta(a).palette, meta(b).palette)].sort(([x], [y]) => x - y),
    ]);
    expect(results).toEqual(expected.remaps);
  });

  it.each((expected.reindex as [[Spec | null, string], Outcome][]).map((item, i) => [i, ...item] as const))(
    "reindex_canonical_stacks_for_palette %i", async (_i, [stacks, palette], wanted) => {
      expect(await attempt(() => {
        const result = LUTMerger.reindexCanonicalStacksForPalette(fromSpec(stacks), meta(palette).palette);
        return result === null ? null : spec(result);
      })).toEqual(wanted);
    },
  );
});

describe("merge_luts", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  it.each((expected.merge as [any, Outcome][]).map((item, i) => [i, ...item] as const))("case %i", async (_i, c, wanted) => {
    const result = await attempt(async () => {
      const entries: [NpyArray, NpyArray, string][] = [];
      if (c.library) {
        for (const [name, mode] of c.library as [string, string][]) {
          const [rgb, stacks] = await LUTMerger.loadLutWithStacks(lib(name), mode);
          entries.push([rgb, stacks, mode]);
        }
      } else {
        for (const [rgb, stacks, mode] of c.entries as [Spec, Spec, string][]) entries.push([fromSpec(rgb), fromSpec(stacks), mode]);
      }
      const metadata = c.metadata === null ? null : (c.metadata as string[]).map(meta);
      const output = c.output ? `lut-preset/Custom/merger/${c.output}` : null;
      const [rgb, stacks, stats] = await LUTMerger.mergeLuts(entries, c.threshold, metadata, output, c.names);
      let saved: Record<string, unknown> | null = null;
      if (output !== null) {
        let bytes: Uint8Array | null = null;
        try {
          bytes = await readUserFileBytes(output);
        } catch {
          bytes = null;
        }
        if (bytes !== null) {
          const file = npLoad(bytes) as NpzFile;
          saved = Object.fromEntries(file.files.map((key) => {
            const array = file.get(key);
            return [key, key === "metadata_json" ? (array.data as string[])[0] : spec(array)];
          }));
        }
      }
      const sources = stats.entry_sources;
      return {
        rgb: summary(rgb),
        stacks: summary(stacks),
        stats: {
          total_before: stats.total_before, total_after: stats.total_after, exact_dupes: stats.exact_dupes,
          similar_removed: stats.similar_removed, warnings: stats.warnings,
        },
        merged_metadata: metaText(stats.merged_metadata),
        entry_sources: sources.length <= 60 ? sources : { count: sources.length, joined: sources.join("\n") },
        saved,
        inputs_unchanged: metadata === null ? null
          : metadata.map((m, i) => metaText(m) === metaText(meta((c.metadata as string[])[i]!))),
      };
    });
    expect(result).toEqual(wanted);
  }, 120_000);
});

describe("save_merged_lut", () => {
  it.each(expected.save_merged as [[string, Spec, Spec], Outcome][])("%s", async ([name, rgb, stacks], wanted) => {
    const result = await attempt(async () => {
      const path = await LUTMerger.saveMergedLut(fromSpec(rgb), fromSpec(stacks), `lut-preset/Custom/merger/${name}`);
      const file = npLoad(await readUserFileBytes(path)) as NpzFile;
      return {
        path: path.slice("lut-preset/Custom/merger/".length),
        arrays: Object.fromEntries(file.files.map((key) => [key, spec(file.get(key))])),
      };
    });
    expect(result).toEqual(wanted);
  });
});
