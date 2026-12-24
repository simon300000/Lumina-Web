// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_five_color.py (the original core/five_color_combination.py and core/recipe_swatch.py),
// tests/fixtures/five_color/expected.json.gz.
//
// Pass criteria, fixed before the implementation was written:
// - Level E (exact) for: detect_color_count, find_stack_file, validate_stack_format, _parse_stack_recipe_integer,
//   the engine fields (color_count, normalized stack, base colours with Python int/float/bool kinds, colour names,
//   combinations, accepted and expected lengths, dynamic decoding), every query and match_color result (all fields,
//   delta_e as the same float64, coordinate and neighborhood), reverse_selection, rgb_to_hex,
//   format_selection_sequence and get_color_name_from_rgb over the whole value grid.
// - Loaders: success flag and returned arrays (dtype, shape, array_digest and values when recorded) exact; messages
//   exact, except `加载失败: <exception text>`, where only the prefix is compared (level N: texts of exceptions on
//   corrupt files, see agent-brief-priority.md). Errors of engine construction and match_color: same Python type
//   name and message.
// - Recipe swatch: the exporter arguments (without the scene; output_path with the timestamp masked) exact; the scene
//   (geometry names and order, float64 vertex bytes, int32 faces, distinct face colours, string/number metadata)
//   exact; the 3MF package as described by threemf_common.describe (entries, methods, times, sizes and SHA-256,
//   decoded PNG pixels, L1/L2 watermark) exact with the fixed UUIDs; the legend image mode, size and SHA-256 of the
//   raw pixels exact; status message exact (timestamp masked).
// - The legend uses ImageFont.load_default() on both sides (the reference replaced truetype("arial.ttf") by an
//   OSError; see the generator). Known difference, not tested: with Arial installed the original legend font differs.
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  ColorCountDetector, ColorQueryEngine, StackFileManager, StackLUTLoader, formatSelectionSequence,
  getColorNameFromRgb, parseStackRecipeInteger, rgbToHex,
} from "../src/core/five_color_combination.ts";
import { generateRecipeSwatch } from "../src/core/recipe_swatch.ts";
import { readFileBytes } from "../src/engine/storage.ts";
import type { NpyArray } from "../src/lib/npy.ts";
import { PyFloat } from "../src/lib/python_json.ts";
import { digest, expected, installLibrary, makeArray, maskTimestamp, pyval, sha256 } from "./support/five_color.ts";
import { errorTypeOf } from "./support/threemf.ts";
import { installMachineRegistry } from "./support/threemf_package.ts";

const exports = vi.hoisted(() => ({ records: [] as any[] }));

vi.mock("../src/utils/bambu_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/bambu_3mf_writer.ts")>();
  const { describeScene, exporterKwargs } = await import("./support/five_color.ts");
  const { METADATA_DATE, describePackage, fixedUuids } = await import("./support/threemf_package.ts");
  const { readFileBytes: read } = await import("../src/engine/storage.ts");
  return {
    ...original,
    exportSceneWithBambuMetadata: async (options: any) => {
      const record: any = { scene: describeScene(options.scene), kwargs: exporterKwargs(options) };
      exports.records.push(record);
      const path = await original.exportSceneWithBambuMetadata({ ...options, uuid4: fixedUuids().next, metadataDate: METADATA_DATE });
      record.package = await describePackage(await read(path));
      return path;
    },
  };
});

const core = expected.core;

async function outcome(fn: () => unknown): Promise<unknown> {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: [errorTypeOf(error), (error as Error).message] };
  }
}

beforeAll(async () => {
  installMachineRegistry();
  await installLibrary();
});

describe("detector and helpers", () => {
  it("detect_color_count", async () => {
    for (const c of core.detect) {
      const result = await outcome(() => ColorCountDetector.detectColorCount(makeArray(c.input)));
      expect(result, JSON.stringify(c.input)).toEqual(c.error ? { error: c.error } : { value: c.value });
    }
  });

  it("find_stack_file and validate_stack_format", () => {
    for (const [n, path] of Object.entries(core.find_stack_file)) {
      expect(StackFileManager.findStackFile(Number(n)), n).toBe(path);
    }
    for (const c of core.validate_stack_format) {
      expect(StackFileManager.validateStackFormat(makeArray(c.input), c.color_count)).toBe(c.value);
    }
  });

  it("_parse_stack_recipe_integer", () => {
    const toValue = (value: any): unknown => {
      if (value !== null && typeof value === "object") {
        if ("bool" in value) return value.bool;
        if ("float" in value) return new PyFloat(value.float);
        if ("bytes" in value) return new Uint8Array(Buffer.from(value.bytes, "base64"));
      }
      return value;
    };
    for (const c of core.parse_integer) {
      expect(parseStackRecipeInteger(toValue(c.value)), JSON.stringify(c.value)).toBe(c.result);
    }
  });

  it("colour names, hex and selection text", () => {
    const grid: number[] = core.color_names.values;
    const names: string[] = [];
    for (const r of grid) for (const g of grid) for (const b of grid) names.push(getColorNameFromRgb([r, g, b]));
    expect(names).toEqual(core.color_names.names);
    for (const c of core.hex) expect(rgbToHex(c.rgb)).toBe(c.value);
    for (const c of core.format_selection_sequence) expect(formatSelectionSequence(c.indices, c.names)).toBe(c.value);
  });
});

/** Loader results: arrays by digest (or values for text). */
function loaderResult(result: unknown[]): unknown[] {
  return result.map((item) => {
    if (item === null || typeof item !== "object" || !("dtype" in (item as object))) return item;
    const array = item as NpyArray;
    if (array.dtype === "str") return { shape: array.shape, data: [...array.data] };
    return { shape: array.shape, digest: digest(array) };
  });
}

function expectedLoaderResult(result: unknown[]): unknown[] {
  return result.map((item: any) => {
    if (item === null || typeof item !== "object") return item;
    if (item.dtype.startsWith("<U")) return { shape: item.shape, data: item.data };
    return { shape: item.shape, digest: item.digest };
  });
}

/** Only the prefix of `加载失败: <exception text>` is compared. */
function messageRule(actual: unknown[], reference: unknown[]): [unknown[], unknown[]] {
  const prefix = "加载失败: ";
  if (typeof reference[1] === "string" && reference[1].startsWith(prefix) && typeof actual[1] === "string"
    && actual[1].startsWith(prefix)) {
    return [[actual[0], prefix, ...actual.slice(2)], [reference[0], prefix, ...reference.slice(2)]];
  }
  return [actual, reference];
}

const LOADERS = {
  load_stack_lut: StackLUTLoader.loadStackLut,
  load_npz_file: StackLUTLoader.loadNpzFile,
  load_lut_rgb: StackLUTLoader.loadLutRgb,
};

it.each((core.loaders as any[]).map((c): [string, any] => [c.path, c]))("loaders %s", async (_path, c: any) => {
  for (const [name, fn] of Object.entries(LOADERS)) {
    const [actual, reference] = messageRule(loaderResult(await fn(c.path)), expectedLoaderResult(c[name]));
    expect(actual, name).toEqual(reference);
  }
  expect(await StackLUTLoader.loadSourcesFromJson(c.path)).toEqual(c.load_sources_from_json);
});

function describeEngine(engine: ColorQueryEngine): unknown {
  const stack = engine.stackLut;
  let names: unknown;
  try {
    names = { value: engine.getColorNames() };
  } catch (error) {
    names = { error: [errorTypeOf(error), (error as Error).message] };
  }
  return {
    color_count: engine.colorCount,
    stack_lut: stack === null ? null : { shape: [stack.rows.length, stack.width], data: stack.rows.flat() },
    base_colors: pyval(engine.getBaseColors()),
    color_names: names,
    combinations: engine.getCombinations(),
    accepted: engine.acceptedSelectionLengths(),
    expected: engine.expectedSelectionLength(),
    dynamic: engine.supportsDynamicFiveLayerRowDecoding(),
  };
}

it.each((core.engines as any[]).map((c): [string, any] => [c.id, c]))("engine %s", async (_id, c: any) => {
  let engine: ColorQueryEngine;
  try {
    engine = new ColorQueryEngine(c.stack === null ? null : makeArray(c.stack), makeArray(c.rgb), c.color_count,
      c.sources, c.widths);
  } catch (error) {
    expect([errorTypeOf(error), (error as Error).message]).toEqual(c.error);
    return;
  }
  expect(c.error).toBeUndefined();
  expect(describeEngine(engine)).toEqual(c.engine);
  for (const q of c.queries) {
    const result = await outcome(() => {
      const r = engine.query(q.indices);
      return { ...r, result_rgb: pyval(r.result_rgb), selected_indices: pyval(r.selected_indices) };
    });
    expect(result, JSON.stringify(q.indices)).toEqual(q.error ? { error: q.error } : { value: q.value });
  }
  for (const m of c.matches) {
    const result = await outcome(() => engine.matchColor(m.target, { neighborhoodRadius: m.radius }));
    expect(result, JSON.stringify(m.target)).toEqual(m.error ? { error: m.error } : { value: m.value });
  }
  expect(c.queries.slice(0, 2).map((q: any) => engine.reverseSelection(q.indices))).toEqual(c.reverse);
});

it("match_color target errors", async () => {
  for (const c of core.target_errors) {
    const engine = new ColorQueryEngine(null, makeArray({ dtype: "|u1", shape: [32, 3], zeros: true }));
    const result = await outcome(() => engine.matchColor(c.target));
    expect(result, JSON.stringify(c.target)).toEqual(c.error ? { error: c.error } : { value: c.value });
  }
});

it.each((expected.swatch as any[]).map((c): [string, any] => [c.id, c]))("recipe swatch %s", async (_id, c: any) => {
  exports.records.length = 0;
  const options: Record<string, unknown> = {
    blockSizeMm: c.kwargs.block_size_mm, gapMm: c.kwargs.gap_mm, cols: c.kwargs.cols,
    structureMode: c.kwargs.structure_mode, printerId: c.kwargs.printer_id, slicer: c.kwargs.slicer,
    nozzleSize: c.kwargs.nozzle_size,
  };
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
  // The reference fixes the file name time (it is written into the package).
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 0, 2, 3, 4, 5) });
  let result: Awaited<ReturnType<typeof generateRecipeSwatch>>;
  try {
    result = await generateRecipeSwatch(c.recipes, options);
  } finally {
    vi.useRealTimers();
  }
  const [path, legend, message, filename] = result;
  expect({
    path: path === null ? null : `<models>/${maskTimestamp(filename!)}`,
    legend: legend === null ? null : [legend.mode, legend.width, legend.height, sha256(legend.load().data as Uint8Array)],
    message: maskTimestamp(message),
  }).toEqual(c.result);
  expect(exports.records.length).toBe(c.exports.length);
  c.exports.forEach((reference: any, index: number) => {
    const record = exports.records[index];
    expect(record.kwargs, "exporter arguments").toEqual(reference.kwargs);
    expect(record.scene, "scene").toEqual(reference.scene);
    if (reference.package) expect(record.package, "3MF package").toEqual(reference.package);
  });
  if (path !== null) expect((await readFileBytes(path)).length).toBeGreaterThan(0);
});
