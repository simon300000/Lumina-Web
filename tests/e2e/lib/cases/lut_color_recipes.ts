// SPDX-License-Identifier: AGPL-3.0-only
// Runs utils/color_recipe_logger.ts on the stored inputs. Used in Node by web/test/lut_color_recipes.test.ts and
// in the Worker of each browser by lut_color_recipes.spec.ts.
import { LUTMetadata, paletteEntry } from "../../../../web/src/config/lut_metadata.ts";
import { serializeError } from "../../../../web/src/engine/errors.ts";
import { readFileBytes, removeFile } from "../../../../web/src/engine/storage.ts";
import type { TypedArray } from "../../../../web/src/lib/types.ts";
import {
  type ColorMapping, ColorRecipeLogger, countUniqueColorStackCombinations,
} from "../../../../web/src/utils/color_recipe_logger.ts";

interface Stored {
  dtype: string;
  shape: number[];
  data: string;
}

export type Outcome = { value: unknown } | { error: [type: string | null, message: string] };

export interface RecipesFixture {
  counts: { rgb: Stored; stacks: Stored; mask: Stored; result: Outcome }[];
  names: { names: string[]; colors: Stored; found: string };
  reports: {
    lut_rgb: Stored; ref_stacks: Stored; matched_rgb: Stored; material: Stored; mask: Stored;
    lut_path: string | null; model: string; mode: string;
    /** The code points of each name, because JSON cannot pass on lone surrogates in every tool. */
    palette: number[][] | null;
    time: [number, number, number, number, number, number]; result: Outcome;
  }[];
  direct: {
    lut_rgb: Stored; ref_stacks: Stored; mappings: [number[], number[], number, number][];
    records: ColorMapping[]; text: string;
  };
}

const TYPES: Record<string, new (buffer: ArrayBuffer) => TypedArray> = {
  bool: Uint8Array, uint8: Uint8Array, int8: Int8Array, uint16: Uint16Array, int16: Int16Array,
  uint32: Uint32Array, int32: Int32Array, uint64: BigUint64Array, int64: BigInt64Array,
  float16: Float32Array, float32: Float32Array, float64: Float64Array,
};

const inputs: { text: string; data: TypedArray }[] = [];

function load({ dtype, shape, data: text }: Stored) {
  const decode = () => new TYPES[dtype]!(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer);
  const data = decode();
  inputs.push({ text, data });
  return { data, shape };
}

/** Fails if a function changed one of its inputs. */
function checkInputs(): void {
  for (const { text, data } of inputs.splice(0)) {
    const bytes = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
    const same = atob(text);
    if (same.length !== bytes.length || bytes.some((value, i) => value !== same.charCodeAt(i))) {
      throw new Error("an input array was changed");
    }
  }
}

async function attempt(call: () => unknown): Promise<Outcome> {
  try {
    return { value: await call() };
  } catch (error) {
    return { error: [serializeError(error).registered, (error as Error).message] };
  }
}

/** `repr()` of a tuple of integers. */
const tuple = (values: readonly (number | bigint)[]) => `(${values.join(", ")}${values.length === 1 ? "," : ""})`;

/** The results, in the same form as the fixture. */
export async function run(fixture: RecipesFixture): Promise<unknown> {
  const counts: unknown[] = [];
  for (const item of fixture.counts) {
    const mask = load(item.mask) as { data: Uint8Array; shape: number[] };
    const result = await attempt(() =>
      countUniqueColorStackCombinations(load(item.rgb), load(item.stacks), mask)
        .map(({ rgb, stack, count }) => `(${tuple(rgb)}, ${tuple(stack)}, ${count})`));
    checkInputs();
    counts.push({ ...item, result });
  }

  const colors = load(fixture.names.colors).data as Uint8Array;
  let found = "";
  for (let i = 0; i < colors.length; i += 24) {
    const logger = new ColorRecipeLogger(
      "a.npy", { data: colors.slice(i, i + 24), shape: [8, 3] }, { data: new Int32Array(40), shape: [8, 5] }, "x");
    found += logger.color_names!.map((name) => fixture.names.names.indexOf(name).toString(16)).join("");
  }

  const reports: unknown[] = [];
  for (const item of fixture.reports) {
    const [year, month, ...time] = item.time;
    const now = new Date(2000, 0, 1);
    now.setFullYear(year, month - 1, time[0]);
    now.setHours(time[1]!, time[2], time[3]);
    const metadata = item.palette && new LUTMetadata({
      // Not String.fromCodePoint() on all values: two surrogates of one name could become a pair.
      palette: item.palette.map((name) => paletteEntry({ color: name.map((c) => String.fromCodePoint(c)).join("") })),
    });
    const mask = load(item.mask) as { data: Uint8Array; shape: number[] };
    const result = await attempt(async () => {
      const { path, filename } = await ColorRecipeLogger.createFromProcessor(
        {
          ...(item.lut_path === null ? {} : { lut_path: item.lut_path }),
          lut_rgb: load(item.lut_rgb), ref_stacks: load(item.ref_stacks), color_mode: item.mode,
        },
        item.model, load(item.matched_rgb), load(item.material), mask, metadata, now,
      );
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFileBytes(path));
      await removeFile(path);
      return [filename, text];
    });
    checkInputs();
    reports.push({ ...item, result });
  }

  const { direct } = fixture;
  const logger = new ColorRecipeLogger("/a/b.json", load(direct.lut_rgb), load(direct.ref_stacks), "mode");
  for (const [original, matched, index, pixels] of direct.mappings) logger.addMapping(original, matched, index, pixels);
  const text = logger.formatReport("model", new Date(2026, 9, 20));
  return {
    counts,
    names: { ...fixture.names, found },
    reports,
    direct: { ...direct, records: logger.mappings, text },
  };
}
